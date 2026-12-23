import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { PRUNE_MARKER, pruneText, takeBytesTail } from "./prune.js";
import { LocalSpillStore, type SpillStore } from "./spill.js";
import { Pipeline } from "./pipeline.js";

let cachedWinShell: string | undefined;

const POWERSHELL_UTF8_PREAMBLE =
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ";

/**
 * Resolves the local shell binary and arguments for `run_command`:
 * - On Windows (`win32`): uses PowerShell (`pwsh` if available, else `powershell.exe`) with `-NoProfile -NonInteractive -Command`
 *   and forces UTF-8 stdout encoding so Chinese/Unicode output never corrupts under Windows CP936/OEM codepages.
 * - On Linux/macOS: uses `bash -lc`.
 */
export function resolveLocalShell(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  hasBinary?: (name: string) => boolean,
): { bin: string; args: string[] } {
  const override = env.AGENT_REMOTE_SHELL?.trim();
  if (override) {
    const lower = path.basename(override).toLowerCase();
    if (lower.includes("pwsh") || lower.includes("powershell")) {
      return {
        bin: override,
        args: ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_UTF8_PREAMBLE + command],
      };
    }
    if (lower === "cmd" || lower === "cmd.exe") {
      return { bin: override, args: ["/d", "/s", "/c", command] };
    }
    return { bin: override, args: ["-lc", command] };
  }

  if (platform === "win32") {
    const check =
      hasBinary ??
      ((name: string) => {
        try {
          execFileSync("where", [name], { stdio: "ignore" });
          return true;
        } catch {
          return false;
        }
      });
    const shellBin =
      hasBinary !== undefined
        ? check("pwsh")
          ? "pwsh"
          : "powershell.exe"
        : (cachedWinShell ??= check("pwsh") ? "pwsh" : "powershell.exe");
    return {
      bin: shellBin,
      args: ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_UTF8_PREAMBLE + command],
    };
  }

  return { bin: "bash", args: ["-lc", command] };
}

import { createUnifiedDiff } from "./diff.js";
import { createLineMatcher } from "./regex-matcher.js";
import {
  type ApprovalCallback,
  type PolicyAction,
  PolicyEngine,
} from "./policy.js";
import { WorkspaceSandbox } from "./sandbox.js";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

function formatArgsPreview(args: Record<string, unknown>, maxLen = 400): string {
  try {
    const text = JSON.stringify(args);
    if (!text || text === "{}") return "{}";
    return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
  } catch {
    return "{...}";
  }
}

interface FileFingerprint {
  exists: boolean;
  mtimeMs: number;
  sha256: string;
}

function captureFileFingerprint(absPath: string): FileFingerprint {
  if (!fs.existsSync(absPath)) {
    return { exists: false, mtimeMs: 0, sha256: "" };
  }
  const stat = fs.statSync(absPath);
  const buf = fs.readFileSync(absPath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { exists: true, mtimeMs: stat.mtimeMs, sha256 };
}

function fileChangedSince(absPath: string, before: FileFingerprint): boolean {
  const after = captureFileFingerprint(absPath);
  if (before.exists !== after.exists) return true;
  if (!before.exists) return false;
  return before.sha256 !== after.sha256;
}

function summarizeToolArgs(toolName: string, args: Record<string, unknown>): string {
  const pick =
    args.path ??
    args.command ??
    args.pattern ??
    args.subagent ??
    args.query ??
    "";
  const raw = typeof pick === "string" ? pick.trim() : "";
  if (!raw) return toolName;
  const compact = raw.replace(/\s+/g, " ");
  return compact.length > 100 ? `${compact.slice(0, 97)}...` : compact;
}

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_SPILL_CAPTURE_BYTES = 4 * 1024 * 1024;
/**
 * Wall-clock budget for one `glob` / `grep` call, enforced by terminating the matcher worker.
 * `AGENT_REMOTE_SEARCH_BUDGET_MS` lets operators and tests shorten it (clamped to 1s..60s).
 */
const SEARCH_BUDGET_MS = (() => {
  const raw = Number(process.env.AGENT_REMOTE_SEARCH_BUDGET_MS ?? 15_000);
  if (!Number.isFinite(raw)) return 15_000;
  return Math.max(1_000, Math.min(60_000, Math.floor(raw)));
})();
/** Upper bound on paths collected for one `glob` call before reporting truncation. */
const MAX_GLOB_CANDIDATES = 20_000;
const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".pnpm-store",
  ".agent-remote",
]);

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolExecutionContext {
  sessionId: string;
  signal?: AbortSignal;
  onTerminalOutput?: (chunk: string) => void;
}

export interface ToolCallResult {
  ok: boolean;
  content: string;
  diff?: string;
  metadata?: Record<string, unknown>;
}

export interface CustomToolHandler {
  definition: ToolDefinition;
  action: PolicyAction;
  execute: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolCallResult>;
}

export interface ToolProgressEvent {
  phase: "start" | "end";
  toolName: string;
  summary: string;
  ok?: boolean;
}

/** 一次工具调用的可变上下文，沿中间件链传递。 */
export interface ToolRun {
  toolName: string;
  args: Record<string, unknown>;
  ctx: ToolExecutionContext;
  result: ToolCallResult;
}

export interface LocalToolEngineOptions {
  sandbox: WorkspaceSandbox;
  policy: PolicyEngine;
  onApprovalNeeded?: ApprovalCallback;
  onToolEvent?: (ev: ToolProgressEvent) => void;
  /** 覆盖默认的 spill 存储（默认写入 ~/.config/agent-remote/spill）。 */
  spillStore?: SpillStore;
}

export class LocalToolEngine {
  readonly sandbox: WorkspaceSandbox;
  readonly policy: PolicyEngine;
  readonly spill: SpillStore;
  private readonly onApprovalNeeded?: ApprovalCallback;
  private readonly onToolEvent?: (ev: ToolProgressEvent) => void;
  private readonly customTools = new Map<string, CustomToolHandler>();
  /** 工具调用的拦截链：abort → 自定义工具授权 → 执行。内置工具在自身实现里做策略校验。 */
  private readonly toolPipeline: Pipeline<ToolRun>;

  constructor(options: LocalToolEngineOptions) {
    this.sandbox = options.sandbox;
    this.policy = options.policy;
    this.onApprovalNeeded = options.onApprovalNeeded;
    this.onToolEvent = options.onToolEvent;
    this.spill = options.spillStore ?? new LocalSpillStore();
    this.toolPipeline = new Pipeline<ToolRun>()
      .use(async (run, next) => {
        if (run.ctx.signal?.aborted) {
          run.result = { ok: false, content: "Cancelled by user." };
          return;
        }
        await next();
      })
      .use(async (run, next) => {
        const custom = this.customTools.get(run.toolName);
        if (!custom) return next();
        const gate = await this.authorizeCustomTool(custom, run);
        if (gate) {
          run.result = gate;
          return;
        }
        await next();
      })
      .use(async (run) => {
        run.result = await this.invokeTool(run);
      });
  }

  registerCustomTool(handler: CustomToolHandler): void {
    this.customTools.set(handler.definition.name, handler);
  }

  listToolDefinitions(): ToolDefinition[] {
    const builtins: ToolDefinition[] = [
      {
        name: "read_file",
        description: "Read a UTF-8 text file inside the local workspace/worktree with optional 1-based line slicing.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative or workspace-absolute file path" },
            start_line: { type: "integer", minimum: 1 },
            end_line: { type: "integer", minimum: 1 },
          },
          required: ["path"],
        },
      },
      {
        name: "write_file",
        description: "Create or overwrite a file inside the local workspace/worktree.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
      },
      {
        name: "edit_file",
        description: "Replace an exact text target inside an existing local file.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            target: { type: "string" },
            replacement: { type: "string" },
            replace_all: { type: "boolean" },
          },
          required: ["path", "target", "replacement"],
        },
      },
      {
        name: "delete_file",
        description: "Delete a file inside the local workspace/worktree.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
          },
          required: ["path"],
        },
      },
      {
        name: "list_dir",
        description: "List files and directories inside a local workspace directory.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", default: "." },
            max_entries: { type: "integer", default: 200 },
          },
        },
      },
      {
        name: "glob",
        description: "Find files matching a glob pattern inside the local workspace.",
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string" },
            max_results: { type: "integer", default: 200 },
          },
          required: ["pattern"],
        },
      },
      {
        name: "grep",
        description: "Search file contents inside the local workspace using a regex pattern.",
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string" },
            path: { type: "string", default: "." },
            max_matches: { type: "integer", default: 100 },
          },
          required: ["pattern"],
        },
      },
      {
        name: "run_command",
        description: "Execute a shell command in the local workspace/worktree.",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string" },
            cwd: { type: "string" },
            timeout_ms: { type: "integer", default: 300000 },
          },
          required: ["command"],
        },
      },
      {
        name: "read_spill",
        description:
          "Read a spilled tool output by its opaque locator (from a previous spill hint), in slices.",
        inputSchema: {
          type: "object",
          properties: {
            locator: { type: "string", description: "Opaque locator returned by a spill hint" },
            offset: { type: "integer", minimum: 0, default: 0 },
            limit: { type: "integer", minimum: 1, default: 200000 },
          },
          required: ["locator"],
        },
      },
    ];

    const custom = Array.from(this.customTools.values()).map((h) => h.definition);
    return [...builtins, ...custom];
  }

  async executeTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const summary = summarizeToolArgs(toolName, args);
    this.onToolEvent?.({ phase: "start", toolName, summary });
    const run: ToolRun = { toolName, args, ctx, result: { ok: false, content: "Tool failed" } };
    try {
      await this.toolPipeline.run(run);
      return run.result;
    } finally {
      this.onToolEvent?.({ phase: "end", toolName, summary, ok: run.result.ok });
    }
  }

  /** 自定义工具（MCP / 委派 / 溢出读取）的统一授权。 */
  private async authorizeCustomTool(custom: CustomToolHandler, run: ToolRun): Promise<ToolCallResult | null> {
    const toolName = run.toolName;
    const isInternalDelegation = toolName === "dispatch_subagent" || toolName === "call_remote_model";
    const argsPreview = isInternalDelegation ? "" : formatArgsPreview(run.args);
    const sessionScopeKey = isInternalDelegation
      ? undefined
      : crypto.createHash("sha256").update(canonicalJson(run.args)).digest("hex").slice(0, 16);
    return this.enforcePolicy(
      run.ctx.sessionId,
      custom.action,
      toolName,
      toolName,
      isInternalDelegation ? `Invoke tool ${toolName}` : `Invoke tool ${toolName} ${argsPreview}`,
      isInternalDelegation ? undefined : { command: `${toolName}(${argsPreview})` },
      sessionScopeKey,
    );
  }

  private async invokeTool(run: ToolRun): Promise<ToolCallResult> {
    const custom = this.customTools.get(run.toolName);
    if (custom) return custom.execute(run.args, run.ctx);

    switch (run.toolName) {
      case "read_file":
        return this.readFile(run.args, run.ctx);
      case "write_file":
        return this.writeFile(run.args, run.ctx);
      case "edit_file":
        return this.editFile(run.args, run.ctx);
      case "delete_file":
        return this.deleteFile(run.args, run.ctx);
      case "list_dir":
        return this.listDir(run.args, run.ctx);
      case "glob":
        return this.globFiles(run.args, run.ctx);
      case "grep":
        return this.grepFiles(run.args, run.ctx);
      case "run_command":
        return this.runCommand(run.args, run.ctx);
      case "read_spill":
        return this.readSpill(run.args, run.ctx);
      default:
        return { ok: false, content: `Unknown local tool "${run.toolName}".` };
    }
  }

  private async enforcePolicy(
    sessionId: string,
    action: PolicyAction,
    toolName: string,
    target: string,
    summary: string,
    extra?: { diff?: string; command?: string },
    sessionScopeKey?: string,
  ): Promise<ToolCallResult | null> {
    const evalRes = this.policy.evaluate(action, target, sessionScopeKey);
    if (evalRes.decision === "allow") return null;
    if (evalRes.decision === "deny") {
      return { ok: false, content: `Policy denied (${evalRes.reason}).` };
    }
    if (!this.onApprovalNeeded) {
      return {
        ok: false,
        content: `Approval required for ${summary} (${evalRes.reason}), but no approval handler is attached.`,
      };
    }

    const outcome = await this.onApprovalNeeded({
      id: crypto.randomUUID(),
      sessionId,
      action,
      toolName,
      target,
      summary,
      diff: extra?.diff,
      command: extra?.command,
      signature: evalRes.signature,
    });
    if (!outcome.approved) {
      return {
        ok: false,
        content: outcome.reason
          ? `User rejected action: ${outcome.reason}`
          : "User rejected action.",
      };
    }
    if (outcome.scope === "session") {
      this.policy.allowForSession(evalRes.signature);
    }
    return null;
  }

  private async readFile(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const rawPath = String(args.path ?? "");
    const abs = this.sandbox.resolvePath(rawPath, "read");
    const rel = this.sandbox.toRelative(abs);

    const gate = await this.enforcePolicy(ctx.sessionId, "read", "read_file", rel, `Read ${rel}`);
    if (gate) return gate;

    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      return { ok: false, content: `File not found or is a directory: ${rel}` };
    }

    const buf = fs.readFileSync(abs);
    if (buf.subarray(0, 8192).includes(0)) {
      return {
        ok: false,
        content: `Binary file detected (${rel}, ${buf.byteLength} bytes); refusing text read.`,
      };
    }

    const fullText = buf.toString("utf8");
    const rawMode = args.raw === true;
    const hasRange = args.start_line !== undefined || args.end_line !== undefined;

    if (rawMode && !hasRange) {
      return this.renderTextOutput(rel, fullText, ctx);
    }

    const lines = fullText.split(/\r?\n/);
    const start = Math.max(1, Number(args.start_line ?? 1));
    const end = Math.min(lines.length, Number(args.end_line ?? lines.length));
    if (rawMode) {
      const rawSliced = lines.slice(start - 1, end).join("\n");
      return this.renderTextOutput(rel, rawSliced, ctx);
    }

    const sliced = lines
      .slice(start - 1, end)
      .map((line, i) => `${start + i}: ${line}`)
      .join("\n");

    return this.renderTextOutput(rel, sliced, ctx, `File: ${rel} (lines ${start}-${end} of ${lines.length})`);
  }

  /**
   * 统一的文本出口：预算内原样返回；超预算时头尾保留（不再只截尾），
   * 并把完整内容溢出到 spill，事件里只留预览与取回提示。
   */
  private renderTextOutput(
    name: string,
    body: string,
    ctx: ToolExecutionContext,
    header?: string,
  ): ToolCallResult {
    const pruned = pruneText(body, MAX_OUTPUT_BYTES);
    const head = header ? `${header}\n` : "";
    if (!pruned.wasPruned) {
      return { ok: true, content: `${head}${body}` };
    }

    let note: string;
    try {
      const saved = this.spill.save({ sessionId: ctx.sessionId, name, text: body });
      note = `\n[已省略 ${pruned.omittedBytes} 字节] ${saved.hint}`;
    } catch {
      note = `\n[已省略 ${pruned.omittedBytes} 字节；溢出存储不可用，请缩小读取范围后重试]`;
    }
    return {
      ok: true,
      content: `${head}${pruned.text}${note}`,
      metadata: { prunedBytes: pruned.omittedBytes },
    };
  }

  /** 读取此前溢出保存的工具输出（按码点 offset/limit 分段）。 */
  private async readSpill(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const locator = String(args.locator ?? "").trim();
    if (!locator) {
      return { ok: false, content: "read_spill requires the locator returned by an earlier tool call." };
    }
    const base = path.basename(locator);
    const gate = await this.enforcePolicy(ctx.sessionId, "read", "read_spill", `spill:${base}`, `Read spill file ${base}`);
    if (gate) return gate;

    const offsetRaw = Number(args.offset ?? 0);
    const limitRaw = Number(args.limit ?? 200_000);
    try {
      const text = this.spill.read(locator, {
        sessionId: ctx.sessionId,
        offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
        limit: Number.isFinite(limitRaw) ? limitRaw : 200_000,
      });
      return { ok: true, content: text };
    } catch (err) {
      return { ok: false, content: `read_spill failed: ${(err as Error).message}` };
    }
  }

  private async writeFile(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const rawPath = String(args.path ?? "");
    const content = String(args.content ?? "");
    const abs = this.sandbox.resolvePath(rawPath, "write");
    const rel = this.sandbox.toRelative(abs);
    const fingerprintBefore = captureFileFingerprint(abs);
    const before = fingerprintBefore.exists ? fs.readFileSync(abs, "utf8") : "";
    const diff = createUnifiedDiff(rel, before, content);

    const gate = await this.enforcePolicy(
      ctx.sessionId,
      "write",
      "write_file",
      rel,
      `Write ${rel}`,
      { diff },
    );
    if (gate) return gate;

    if (fileChangedSince(abs, fingerprintBefore)) {
      return {
        ok: false,
        content: `Conflict: ${rel} was modified on disk while awaiting approval. Re-read the file and retry.`,
      };
    }

    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    return { ok: true, content: `Wrote ${rel} (${Buffer.byteLength(content)} bytes).`, diff };
  }

  private async editFile(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const rawPath = String(args.path ?? "");
    const target = String(args.target ?? "");
    const replacement = String(args.replacement ?? "");
    const replaceAll = Boolean(args.replace_all);

    const abs = this.sandbox.resolvePath(rawPath, "write");
    const rel = this.sandbox.toRelative(abs);
    if (!fs.existsSync(abs)) {
      return { ok: false, content: `File not found: ${rel}` };
    }

    const fingerprintBefore = captureFileFingerprint(abs);
    const before = fs.readFileSync(abs, "utf8");
    let effectiveTarget = target;
    let effectiveReplacement = replacement;

    if (!effectiveTarget) {
      return { ok: false, content: `Target snippet must not be empty for ${rel}.` };
    }

    // Handle CRLF files when callers copy LF-normalized lines from read_file output.
    if (
      !before.includes(effectiveTarget) &&
      before.includes("\r\n") &&
      effectiveTarget.includes("\n") &&
      !effectiveTarget.includes("\r\n")
    ) {
      const crlfTarget = effectiveTarget.replace(/\n/g, "\r\n");
      if (before.includes(crlfTarget)) {
        effectiveTarget = crlfTarget;
        effectiveReplacement = effectiveReplacement.replace(/\r?\n/g, "\r\n");
      }
    }

    if (!before.includes(effectiveTarget)) {
      return { ok: false, content: `Target snippet not found in ${rel}.` };
    }

    const occurrences = before.split(effectiveTarget).length - 1;
    if (!replaceAll && occurrences > 1) {
      return {
        ok: false,
        content: `Target snippet matched ${occurrences} times in ${rel}; provide more context or set replace_all=true.`,
      };
    }

    // Use functional replacer so special sequences like `$&`, `$$`, `$'` in replacement are written literally.
    const after = replaceAll
      ? before.split(effectiveTarget).join(effectiveReplacement)
      : before.replace(effectiveTarget, () => effectiveReplacement);
    const diff = createUnifiedDiff(rel, before, after);

    const gate = await this.enforcePolicy(
      ctx.sessionId,
      "write",
      "edit_file",
      rel,
      `Edit ${rel}`,
      { diff },
    );
    if (gate) return gate;

    if (fileChangedSince(abs, fingerprintBefore)) {
      return {
        ok: false,
        content: `Conflict: ${rel} was modified on disk while awaiting approval. Re-read the file and retry.`,
      };
    }

    fs.writeFileSync(abs, after, "utf8");
    return { ok: true, content: `Edited ${rel} (${occurrences} replacement(s)).`, diff };
  }

  private async deleteFile(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const rawPath = String(args.path ?? "");
    const abs = this.sandbox.resolvePath(rawPath, "write");
    const rel = this.sandbox.toRelative(abs);

    const gate = await this.enforcePolicy(
      ctx.sessionId,
      "delete",
      "delete_file",
      rel,
      `Delete ${rel}`,
    );
    if (gate) return gate;

    if (!fs.existsSync(abs)) {
      return { ok: false, content: `File not found: ${rel}` };
    }
    fs.unlinkSync(abs);
    return { ok: true, content: `Deleted ${rel}.` };
  }

  private async listDir(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const rawPath = String(args.path ?? ".");
    const maxEntries = Math.max(1, Math.min(1000, Number(args.max_entries ?? 200)));
    const abs = this.sandbox.resolvePath(rawPath, "read");
    const rel = this.sandbox.toRelative(abs);

    const gate = await this.enforcePolicy(ctx.sessionId, "search", "list_dir", rel, `List ${rel}`);
    if (gate) return gate;

    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { ok: false, content: `Not a directory: ${rel}` };
    }

    const entries = fs
      .readdirSync(abs, { withFileTypes: true })
      .filter((e) => !DEFAULT_IGNORED_DIRS.has(e.name))
      .slice(0, maxEntries)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));

    return this.renderTextOutput("list_dir", entries.join("\n") || "(empty directory)", ctx);
  }

  private async globFiles(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const pattern = String(args.pattern ?? "**/*").replaceAll("\\", "/");
    const maxResults = Math.max(1, Math.min(1000, Number(args.max_results ?? 200)));

    const gate = await this.enforcePolicy(ctx.sessionId, "search", "glob", pattern, `Glob ${pattern}`);
    if (gate) return gate;

    const deadline = Date.now() + SEARCH_BUDGET_MS;
    const candidates: string[] = [];
    let truncated = false;
    await walkFilesAsync(
      this.sandbox.root,
      this.sandbox.root,
      async (rel) => {
        if (ctx.signal?.aborted || Date.now() > deadline) return false;
        if (candidates.length >= MAX_GLOB_CANDIDATES) {
          truncated = true;
          return false;
        }
        if (this.policy.evaluate("read", rel).decision === "deny") {
          return true;
        }
        candidates.push(rel);
        return true;
      },
      ctx.signal,
    );

    // Glob patterns compile to regexes with many `.*` groups, so match them in the terminable
    // worker too instead of risking a pathological backtrack on the Hub's event loop.
    const matcher = await createLineMatcher(globToRegExpSource(pattern));
    try {
      const outcome = await matcher.match(
        candidates,
        maxResults,
        Math.max(1, deadline - Date.now()),
      );
      const matches = outcome.matched.map((i) => candidates[i]!);
      const body = matches.join("\n") || "(no matches)";
      const rendered =
        outcome.timedOut || truncated
          ? `${body}\n...[search budget reached; narrow the glob pattern]`
          : body;
      return this.renderTextOutput("glob", rendered, ctx);
    } finally {
      matcher.dispose();
    }
  }

  private async grepFiles(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const pattern = String(args.pattern ?? "");
    const rawPath = String(args.path ?? ".");
    const maxMatches = Math.max(1, Math.min(500, Number(args.max_matches ?? 100)));
    const abs = this.sandbox.resolvePath(rawPath, "read");
    const relRoot = this.sandbox.toRelative(abs);

    if (pattern.length > 500) {
      return { ok: false, content: "Regex pattern too long (max 500 chars)." };
    }

    const gate = await this.enforcePolicy(
      ctx.sessionId,
      "search",
      "grep",
      relRoot,
      `Grep "${pattern}" in ${relRoot}`,
    );
    if (gate) return gate;

    try {
      new RegExp(pattern);
    } catch (err) {
      return { ok: false, content: `Invalid regex "${pattern}": ${(err as Error).message}` };
    }

    const hits: string[] = [];
    const deadline = Date.now() + SEARCH_BUDGET_MS;
    let timedOut = false;

    // Remote agents choose this pattern, so it is never evaluated on the Hub's event loop:
    // the worker gets terminated when the budget expires mid-backtrack.
    const matcher = await createLineMatcher(pattern);

    const scanFile = async (fileAbs: string) => {
      if (hits.length >= maxMatches || ctx.signal?.aborted) return;
      if (Date.now() > deadline) {
        timedOut = true;
        return;
      }
      const rel = this.sandbox.toRelative(fileAbs);
      // Enforce read deny rules so `grep` cannot leak contents of denied files like `.env`.
      if (this.policy.evaluate("read", rel).decision === "deny") {
        return;
      }
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(fileAbs);
      } catch {
        return;
      }
      if (!stat.isFile() || stat.size > 1024 * 1024) return;
      let buf: Buffer;
      try {
        buf = await fs.promises.readFile(fileAbs);
      } catch {
        return;
      }
      if (buf.subarray(0, 4096).includes(0)) return;
      const lines = buf.toString("utf8").split(/\r?\n/);
      const outcome = await matcher.match(
        lines,
        maxMatches - hits.length,
        Math.max(1, deadline - Date.now()),
      );
      if (outcome.timedOut) {
        timedOut = true;
      }
      for (const i of outcome.matched) {
        if (hits.length >= maxMatches) break;
        hits.push(`${rel}:${i + 1}: ${lines[i]!.slice(0, 300)}`);
      }
    };

    try {
      let rootStat: fs.Stats;
      try {
        rootStat = await fs.promises.stat(abs);
      } catch {
        return { ok: false, content: `Path not found: ${relRoot}` };
      }

      if (rootStat.isFile()) {
        const readEval = this.policy.evaluate("read", relRoot);
        if (readEval.decision === "deny") {
          return { ok: false, content: `Policy denied (${readEval.reason}).` };
        }
        await scanFile(abs);
      } else {
        await walkFilesAsync(
          abs,
          this.sandbox.root,
          async (_rel, fullAbs) => {
            await scanFile(fullAbs);
            return hits.length < maxMatches && !timedOut && !ctx.signal?.aborted;
          },
          ctx.signal,
        );
      }

      const body = hits.join("\n") || "(no matches)";
      const rendered = timedOut
        ? `${body}\n...[search time budget reached; narrow path or pattern]`
        : body;
      return this.renderTextOutput("grep", rendered, ctx);
    } finally {
      matcher.dispose();
    }
  }

  private async runCommand(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolCallResult> {
    const command = String(args.command ?? "").trim();
    if (!command) return { ok: false, content: "Command must not be empty." };

    const cwd = args.cwd
      ? this.sandbox.resolvePath(String(args.cwd), "read")
      : this.sandbox.root;
    const timeoutMs = Math.max(1000, Math.min(3_600_000, Number(args.timeout_ms ?? 300_000)));
    const maxWallMs = Math.max(timeoutMs, 3_600_000);

    const gate = await this.enforcePolicy(
      ctx.sessionId,
      "command",
      "run_command",
      command,
      `Run command: ${command}`,
      { command },
    );
    if (gate) return gate;

    return await new Promise<ToolCallResult>((resolve) => {
      const shell = resolveLocalShell(command);
      const child = spawn(shell.bin, shell.args, {
        cwd,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      // 超预算时保留头尾：头部顺序累加，尾部只留最近 tailCap 字节，同时在 4 MiB 上限内留存完整输出到 spill。
      const headCap = Math.floor(MAX_OUTPUT_BYTES / 2);
      const tailCap = MAX_OUTPUT_BYTES - headCap;
      let head = "";
      let tail = "";
      let spillCapture = "";
      let spillCaptureBytes = 0;
      let spillOverflow = false;
      let truncated = false;
      let killedReason: string | undefined;

      const killGroup = (reason: string) => {
        killedReason = reason;
        if (child.pid) {
          try {
            if (process.platform !== "win32") {
              process.kill(-child.pid, "SIGTERM");
            } else {
              // On Windows, terminate the entire spawned PowerShell/subcommand process tree cleanly
              const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                stdio: "ignore",
                windowsHide: true,
              });
              killer.on("error", () => {});
              killer.unref();
            }
          } catch {
            // already exited
          }
          setTimeout(() => {
            if (child.pid && child.exitCode === null) {
              try {
                if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
                else child.kill("SIGKILL");
              } catch {
                // already exited
              }
            }
          }, 1500).unref();
        }
      };

      // Inactivity timer resets whenever the command emits stdout/stderr so active long-running
      // scripts (builds, tests, training jobs) do not get prematurely killed; hard wall-clock ceiling still applies.
      let idleTimer = setTimeout(() => killGroup(`Timed out after ${timeoutMs}ms of inactivity`), timeoutMs);
      idleTimer.unref?.();
      const resetIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => killGroup(`Timed out after ${timeoutMs}ms of inactivity`), timeoutMs);
        idleTimer.unref?.();
      };
      const wallTimer = setTimeout(() => killGroup(`Exceeded max execution limit of ${maxWallMs}ms`), maxWallMs);
      wallTimer.unref?.();

      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      const appendText = (text: string) => {
        if (!text) return;
        resetIdleTimer();
        ctx.onTerminalOutput?.(text);
        const textBytes = Buffer.byteLength(text, "utf8");
        if (!spillOverflow) {
          if (spillCaptureBytes + textBytes <= MAX_SPILL_CAPTURE_BYTES) {
            spillCapture += text;
            spillCaptureBytes += textBytes;
          } else {
            spillOverflow = true;
            spillCapture = "";
          }
        }
        if (!truncated && Buffer.byteLength(head, "utf8") + textBytes <= headCap) {
          head += text;
          return;
        }
        truncated = true;
        tail += text;
        if (Buffer.byteLength(tail, "utf8") > tailCap * 2) {
          tail = takeBytesTail(tail, tailCap);
        }
      };

      child.stdout?.on("data", (buf: Buffer) => appendText(stdoutDecoder.write(buf)));
      child.stderr?.on("data", (buf: Buffer) => appendText(stderrDecoder.write(buf)));

      const onAbort = () => killGroup("Cancelled by user");
      ctx.signal?.addEventListener("abort", onAbort, { once: true });

      const clearAllTimers = () => {
        clearTimeout(idleTimer);
        clearTimeout(wallTimer);
      };

      child.on("error", (err) => {
        clearAllTimers();
        ctx.signal?.removeEventListener("abort", onAbort);
        resolve({ ok: false, content: `Failed to spawn command: ${err.message}` });
      });

      child.on("close", (code) => {
        clearAllTimers();
        ctx.signal?.removeEventListener("abort", onAbort);
        appendText(stdoutDecoder.end());
        appendText(stderrDecoder.end());
        const renderedOutput = truncated ? head + PRUNE_MARKER + takeBytesTail(tail, tailCap) : head + tail;
        let note = "";
        if (truncated) {
          if (!spillOverflow && spillCapture) {
            try {
              const saved = this.spill.save({
                sessionId: ctx.sessionId,
                name: "run_command",
                text: spillCapture,
              });
              note = `\n[输出超过 ${Math.round(MAX_OUTPUT_BYTES / 1024)}KB：已保留头尾] ${saved.hint}`;
            } catch {
              note = `\n[输出超过 ${Math.round(MAX_OUTPUT_BYTES / 1024)}KB：已保留头尾；溢出存储不可用，请重定向到文件后分段读取]`;
            }
          } else {
            note = `\n[输出超过 ${Math.round(MAX_SPILL_CAPTURE_BYTES / (1024 * 1024))}MB：已保留头尾，完整输出请重定向到文件后分段读取]`;
          }
        }
        if (killedReason) {
          resolve({
            ok: false,
            content: `${killedReason}\n${renderedOutput}${note}`,
            metadata: { exitCode: code ?? -1, truncated },
          });
          return;
        }
        resolve({
          ok: code === 0,
          content: `Exit code: ${code ?? -1}\n${renderedOutput}${note}`,
          metadata: { exitCode: code ?? -1, truncated },
        });
      });
    });
  }
}

async function walkFilesAsync(
  dir: string,
  root: string,
  visit: (rel: string, fullAbs: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return true;
  }
  let visitedSinceYield = 0;
  for (const e of entries) {
    if (signal?.aborted) return false;
    if (DEFAULT_IGNORED_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!(await walkFilesAsync(full, root, visit, signal))) return false;
    } else if (e.isFile()) {
      const rel = path.relative(root, full).replaceAll(path.sep, "/");
      if (!(await visit(rel, full))) return false;
      visitedSinceYield++;
      if (visitedSinceYield >= 32) {
        visitedSinceYield = 0;
        await new Promise<void>((r) => setImmediate(r));
      }
    }
  }
  return true;
}

function globToRegExpSource(pattern: string): string {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__DOUBLE_STAR_SLASH__")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR_SLASH__/g, "(?:.*/)?")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return `^${escaped}$`;
}
