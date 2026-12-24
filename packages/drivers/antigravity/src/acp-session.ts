import { EventEmitter } from "node:events";
import {
  parseAgySessionNewCatalog,
  type AgySessionNewResult,
  type CatalogSnapshot,
  type ThinkingEffort,
} from "@agent-remote/protocol";
import type { LocalToolEngine } from "@agent-remote/tool-plane";
import type { RemoteSessionChannel } from "@agent-remote/transport";

interface JsonRpcMsg {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpClientSessionOptions {
  channel: RemoteSessionChannel;
  toolEngine: LocalToolEngine;
  sessionId: string;
  /** When true, remote built-in FS/Shell permission requests are auto-rejected with guidance to use local MCP tools. */
  blockRemoteBuiltins?: boolean;
}

/**
 * Reusable ACP v1 JSON-RPC 2.0 session controller that drives remote ACP-compatible agents
 * (Antigravity `agy acp`, OpenCode `opencode acp`, Gemini `gemini --acp`, Kiro `kiro-cli acp`)
 * over a multiplexed Tailnet WSS channel or local stdio channel.
 */
const LOCAL_MCP_SERVER_NAME = "agent_remote_local";
const LOCAL_DELEGATION_TOOLS = new Set(["dispatch_subagent", "call_remote_model"]);

/**
 * True only when a string is a plain tool identifier (optionally with a human-readable
 * separator) that names this Hub's local MCP server. Free-form text containing shell
 * metacharacters, quotes, or symbols is model-controlled prose, never an identity.
 */
function namesLocalMcpTool(raw: string): boolean {
  const value = raw.toLowerCase().trim();
  if (!value || value.length > 200) return false;
  if (!/^[a-z0-9_.:/-]+(?: [a-z0-9_.:/-]+)*$/.test(value)) return false;
  const stripped = value.startsWith("mcp__") ? value.slice("mcp__".length) : value;
  if (LOCAL_DELEGATION_TOOLS.has(stripped)) return true;
  if (stripped.startsWith("local_mcp__")) return true;
  if (stripped === LOCAL_MCP_SERVER_NAME) return true;
  return ["__", "/", ".", ":", " ", "-"].some((sep) =>
    stripped.startsWith(LOCAL_MCP_SERVER_NAME + sep),
  );
}

/**
 * Decides whether an ACP `session/request_permission` refers to a tool served by this Hub's
 * local MCP bridge (which already enforces the sandbox and Policy Gate) rather than a remote
 * built-in file/shell tool.
 *
 * Only structured identity fields are trusted. `title` is advisory free text that the model can
 * influence, so it is consulted solely when the agent supplied no structured identity at all,
 * and never for tool kinds that denote remote built-in file or shell access.
 */
export function isLocalMcpToolCall(toolCall: Record<string, unknown>): boolean {
  // agy >= 1.6.4 routes every MCP invocation through its own `call_mcp_tool` built-in
  // (kind "execute"), with the target server/tool in structured `args`. Admit that wrapper
  // only when it targets this Hub's local MCP bridge; arbitrary remote built-ins and
  // third-party MCP servers stay rejected.
  const wrapperName =
    typeof toolCall.name === "string"
      ? toolCall.name
      : typeof toolCall.toolName === "string"
        ? toolCall.toolName
        : "";
  if (wrapperName === "call_mcp_tool") {
    const rawArgs = toolCall.args ?? toolCall.rawInput;
    if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return false;
    const args = rawArgs as Record<string, unknown>;
    const server =
      typeof args.ServerName === "string"
        ? args.ServerName
        : typeof args.serverName === "string"
          ? args.serverName
          : "";
    return server.trim().replace(/^mcp__/i, "") === LOCAL_MCP_SERVER_NAME;
  }

  const kind = typeof toolCall.kind === "string" ? toolCall.kind.toLowerCase().trim() : "";
  if (
    kind === "execute" ||
    kind === "edit" ||
    kind === "delete" ||
    kind === "move" ||
    kind === "read" ||
    kind === "search" ||
    kind === "fetch"
  ) {
    return false;
  }

  const structured = [toolCall.serverName, toolCall.toolName, toolCall.name].filter(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  if (structured.length > 0) {
    return structured.some((f) => namesLocalMcpTool(f));
  }

  if (kind === "mcp") return true;

  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  return title.trim() !== "" && namesLocalMcpTool(title);
}
export class AcpRemoteSession extends EventEmitter {
  private readonly channel: RemoteSessionChannel;
  private readonly toolEngine: LocalToolEngine;
  private readonly localSessionId: string;
  private readonly blockRemoteBuiltins: boolean;

  private nextId = 1;
  private stdoutBuf = "";
  private remoteSessionId?: string;
  private supportsLoadSession = false;
  private supportsResumeSession = false;
  private loadingHistory = false;
  private turnEmittedUsage = false;
  private readonly pending = new Map<
    number,
    { resolve: (res: unknown) => void; reject: (err: Error) => void; timer?: NodeJS.Timeout }
  >();

  constructor(options: AcpClientSessionOptions) {
    super();
    this.channel = options.channel;
    this.toolEngine = options.toolEngine;
    this.localSessionId = options.sessionId;
    this.blockRemoteBuiltins = options.blockRemoteBuiltins ?? true;

    this.channel.on("stdout", (chunk: string) => this.onStdout(chunk));
    this.channel.on("stderr", (chunk: string) => this.emit("stderr", chunk));
    this.channel.on("exit", (info: unknown) => {
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error("Remote ACP process exited"));
      }
      this.pending.clear();
      this.emit("exit", info);
    });
  }

  getRemoteSessionId(): string | undefined {
    return this.remoteSessionId;
  }

  async initialize(): Promise<Record<string, unknown>> {
    const res = (await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      },
      clientInfo: {
        name: "agent-remote",
        version: process.env.AGENT_REMOTE_VERSION?.trim() || "0.1.6",
      },
    })) as Record<string, unknown>;
    const caps = res.agentCapabilities as
      | {
          loadSession?: boolean;
          load_session?: boolean;
          sessionCapabilities?: { resume?: unknown; load?: unknown };
          session_capabilities?: { resume?: unknown; load?: unknown };
        }
      | undefined;
    this.supportsLoadSession = Boolean(
      caps?.loadSession === true ||
        caps?.load_session === true ||
        caps?.sessionCapabilities?.load ||
        caps?.session_capabilities?.load,
    );
    this.supportsResumeSession = Boolean(
      caps?.sessionCapabilities?.resume || caps?.session_capabilities?.resume,
    );
    return res;
  }

  private buildMcpServers(extra?: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    const mcpServers: Array<Record<string, unknown>> = [...(extra ?? [])];
    if (this.channel.mcpEndpointUrl && this.channel.mcpBearerToken) {
      mcpServers.push({
        type: "http",
        name: "agent_remote_local",
        url: this.channel.mcpEndpointUrl,
        headers: [
          {
            name: "Authorization",
            value: `Bearer ${this.channel.mcpBearerToken}`,
          },
        ],
      });
    }
    return mcpServers;
  }

  async startSession(options?: {
    systemPromptAppend?: string;
    extraMcpServers?: Array<Record<string, unknown>>;
  }): Promise<AgySessionNewResult> {
    const mcpServers = this.buildMcpServers(options?.extraMcpServers);

    const params: Record<string, unknown> = {
      cwd: this.channel.workdir,
      mcpServers,
    };
    if (options?.systemPromptAppend) {
      params._meta = {
        antigravity: {
          systemPrompt: { append: options.systemPromptAppend },
        },
      };
    }

    const res = (await this.request("session/new", params, 30_000)) as AgySessionNewResult;
    this.remoteSessionId = res.sessionId;
    return res;
  }

  /**
   * Attempts native ACP `session/resume` first (when advertised — avoids replaying history chunks),
   * then `session/load` (suppressing replayed chunks to avoid duplicating local SQLite records);
   * gracefully falls back to `session/new` only when neither succeeds.
   */
  async resumeOrStartSession(options?: {
    resumeSessionId?: string;
    systemPromptAppend?: string;
    extraMcpServers?: Array<Record<string, unknown>>;
  }): Promise<{ result: AgySessionNewResult; resumed: boolean }> {
    if (options?.resumeSessionId) {
      const mcpServers = this.buildMcpServers(options.extraMcpServers);

      if (this.supportsResumeSession) {
        try {
          const res = (await this.request(
            "session/resume",
            {
              sessionId: options.resumeSessionId,
              cwd: this.channel.workdir,
              mcpServers,
            },
            30_000,
          )) as Partial<AgySessionNewResult> | null;
          this.remoteSessionId = res?.sessionId ?? options.resumeSessionId;
          return {
            result: {
              ...(res ?? {}),
              sessionId: this.remoteSessionId,
            } as AgySessionNewResult,
            resumed: true,
          };
        } catch {
          // Fall through to session/load or session/new
        }
      }

      if (this.supportsLoadSession) {
        this.loadingHistory = true;
        try {
          const res = (await this.request(
            "session/load",
            {
              sessionId: options.resumeSessionId,
              cwd: this.channel.workdir,
              mcpServers,
            },
            30_000,
          )) as Partial<AgySessionNewResult> | null;
          this.remoteSessionId = res?.sessionId ?? options.resumeSessionId;
          return {
            result: {
              ...(res ?? {}),
              sessionId: this.remoteSessionId,
            } as AgySessionNewResult,
            resumed: true,
          };
        } catch {
          // Fall back cleanly to creating a fresh remote session
        } finally {
          this.loadingHistory = false;
        }
      }
    }

    const result = await this.startSession(options);
    return { result, resumed: false };
  }

  async setConfigOption(configId: string, value: string): Promise<unknown> {
    if (!this.remoteSessionId) throw new Error("ACP session not initialized");
    return await this.request("session/set_config_option", {
      sessionId: this.remoteSessionId,
      configId,
      value,
    });
  }

  /**
   * Applies model / thinking-effort selection to a live ACP session.
   * Returns human-readable warnings for selections the backend refused, so the caller can tell
   * the user instead of silently running the previous model.
   */
  async setModelAndEffort(model?: string, effort?: ThinkingEffort): Promise<string[]> {
    const warnings: string[] = [];
    if (model) {
      let lastError: string | undefined;
      try {
        await this.setConfigOption("model", model);
        lastError = undefined;
      } catch (err) {
        lastError = (err as Error).message;
        // Some ACP backends (e.g. OpenCode ACP) expose `session/set_model` instead of config options
        if (this.remoteSessionId) {
          try {
            await this.request("session/set_model", {
              sessionId: this.remoteSessionId,
              modelId: model,
            });
            lastError = undefined;
          } catch (err2) {
            lastError = (err2 as Error).message;
          }
        }
      }
      if (lastError) {
        warnings.push(
          `Model "${model}" could not be applied to the live session (${lastError}); the turn runs on the model chosen at session startup.`,
        );
      }
    }
    if (effort) {
      try {
        await this.setConfigOption("thought_level", effort);
      } catch (err) {
        warnings.push(
          `Thinking effort "${effort}" could not be applied to the live session (${(err as Error).message}); the backend keeps its current depth.`,
        );
      }
    }
    return warnings;
  }

  async prompt(text: string, options?: { timeoutMs?: number }): Promise<unknown> {
    if (!this.remoteSessionId) throw new Error("ACP session not initialized");
    this.turnEmittedUsage = false;
    // Do not impose an artificial 10-minute wall-clock cutoff on `session/prompt`:
    // long scripts, subagents, multi-step refactors, or approval pauses can legitimately run longer.
    // The request still settles immediately if the remote process exits or the user cancels the turn.
    const res = await this.request(
      "session/prompt",
      {
        sessionId: this.remoteSessionId,
        prompt: [{ type: "text", text }],
      },
      options?.timeoutMs ?? 0,
    );
    if (!this.turnEmittedUsage) {
      const usage = extractAcpUsage(res);
      if (usage) {
        this.turnEmittedUsage = true;
        this.emit("event", {
          type: "usage_delta",
          sessionId: this.localSessionId,
          ...usage,
          exact: true,
        });
      }
    }
    return res;
  }

  cancel(): void {
    if (!this.remoteSessionId) return;
    try {
      this.notify("session/cancel", { sessionId: this.remoteSessionId });
    } catch {
      // ignore if transport channel already closed
    }
  }

  extractCatalogSnapshot(
    hostId: string,
    profileId: string,
    agent: "antigravity" | "opencode",
    sessionNewRes: AgySessionNewResult,
  ): CatalogSnapshot {
    const parsed = parseAgySessionNewCatalog(sessionNewRes);
    return {
      hostId,
      profileId,
      agent,
      tierName: parsed.tierName,
      currentModelId: parsed.currentModelId,
      models: parsed.models,
      extraConfigOptions: parsed.extraConfigOptions,
      fetchedAt: new Date().toISOString(),
    };
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 25_000,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private send(msg: JsonRpcMsg): void {
    this.channel.writeStdin(JSON.stringify(msg) + "\n");
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let idx: number;
    while ((idx = this.stdoutBuf.indexOf("\n")) !== -1) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (!line) continue;
      let msg: JsonRpcMsg;
      try {
        msg = JSON.parse(line) as JsonRpcMsg;
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: JsonRpcMsg): void {
    // 1. Response to our outgoing request
    if (msg.id !== undefined && !msg.method) {
      const id = Number(msg.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming server-to-client RPC request (fs/*, terminal/*, session/request_permission)
    if (msg.id !== undefined && msg.method) {
      void this.handleServerRequest(msg.id, msg.method, msg.params ?? {});
      return;
    }

    // 3. Incoming server notification (session/update)
    if (msg.method === "session/update") {
      this.handleSessionUpdate(msg.params ?? {});
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const update = (params.update ?? params) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? update.type ?? "");

    if (this.loadingHistory && (kind === "agent_message_chunk" || kind === "agent_thought_chunk")) {
      return;
    }

    if (kind === "agent_message_chunk") {
      const content = update.content as { text?: string } | undefined;
      if (content?.text) {
        this.emit("event", {
          type: "text_delta",
          sessionId: this.localSessionId,
          text: content.text,
        });
      }
    } else if (kind === "agent_thought_chunk") {
      const content = update.content as { text?: string } | undefined;
      if (content?.text) {
        this.emit("event", {
          type: "thought_delta",
          sessionId: this.localSessionId,
          text: content.text,
        });
      }
    } else if (kind === "usage_update") {
      const usage = extractAcpUsage(update);
      if (usage) {
        this.turnEmittedUsage = true;
        this.emit("event", {
          type: "usage_delta",
          sessionId: this.localSessionId,
          ...usage,
          exact: true,
        });
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      this.emit("raw_tool_update", update);
      const title = String(update.title ?? update.name ?? update.toolName ?? "").trim();
      const status = String(update.status ?? (kind === "tool_call" ? "running" : "updated"));
      if (title) {
        this.emit("event", {
          type: "tool_update",
          sessionId: this.localSessionId,
          toolName: title,
          status,
          summary: title,
        });
      }
    }
  }

  private mapAcpPathToLocal(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) return trimmed;
    let normWorkdir = this.channel.workdir.replaceAll("\\", "/");
    while (normWorkdir.endsWith("/")) {
      normWorkdir = normWorkdir.slice(0, -1);
    }
    const normInput = trimmed.replaceAll("\\", "/");
    if (normWorkdir && normInput.startsWith(normWorkdir + "/")) {
      return normInput.slice(normWorkdir.length + 1);
    }
    if (normWorkdir && normInput === normWorkdir) {
      return ".";
    }
    return trimmed;
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (method === "fs/read_text_file") {
        const res = await this.toolEngine.executeTool(
          "read_file",
          {
            path: this.mapAcpPathToLocal(String(params.path ?? "")),
            start_line: params.line,
            end_line:
              params.line && params.limit
                ? Number(params.line) + Number(params.limit) - 1
                : undefined,
            raw: true,
          },
          { sessionId: this.localSessionId },
        );
        if (!res.ok) {
          this.send({ jsonrpc: "2.0", id, error: { code: -32000, message: res.content } });
          return;
        }
        this.send({ jsonrpc: "2.0", id, result: { content: res.content } });
        return;
      }

      if (method === "fs/write_text_file") {
        const res = await this.toolEngine.executeTool(
          "write_file",
          {
            path: this.mapAcpPathToLocal(String(params.path ?? "")),
            content: String(params.content ?? ""),
          },
          { sessionId: this.localSessionId },
        );
        if (!res.ok) {
          this.send({ jsonrpc: "2.0", id, error: { code: -32000, message: res.content } });
          return;
        }
        this.send({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "session/request_permission") {
        const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
        const options = (params.options ?? []) as Array<{ optionId: string; kind?: string }>;
        const isLocalMcp = isLocalMcpToolCall(toolCall);

        if (isLocalMcp || !this.blockRemoteBuiltins) {
          const allowOpt =
            options.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ??
            options[0];
          this.send({
            jsonrpc: "2.0",
            id,
            result: { outcome: { outcome: "selected", optionId: allowOpt?.optionId ?? "allow" } },
          });
          return;
        }

        // Reject remote built-in tool execution on remote host; local tools run via agent_remote_local MCP
        const rejectOpt = options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
        this.send({
          jsonrpc: "2.0",
          id,
          result: {
            outcome: rejectOpt
              ? { outcome: "selected", optionId: rejectOpt.optionId }
              : { outcome: "cancelled" },
          },
        });
        return;
      }

      this.send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unsupported client RPC: ${method}` },
      });
    } catch (err) {
      this.send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: (err as Error).message },
      });
    }
  }
}

export function extractAcpUsage(raw: unknown): {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const meta = obj._meta as Record<string, unknown> | undefined;
  const candidate = (obj.usage ?? obj.tokenUsage ?? meta?.usage ?? obj) as Record<string, unknown>;
  if (!candidate || typeof candidate !== "object") return null;

  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const inputTokens = Math.round(
    num(candidate.inputTokens ?? candidate.input_tokens ?? candidate.promptTokens ?? candidate.prompt_tokens),
  );
  const outputTokens = Math.round(
    num(candidate.outputTokens ?? candidate.output_tokens ?? candidate.completionTokens ?? candidate.completion_tokens),
  );
  const cachedInputTokens = Math.round(
    num(
      candidate.cachedReadTokens ??
        candidate.cachedInputTokens ??
        candidate.cached_input_tokens ??
        candidate.cache_read_input_tokens,
    ),
  );
  const reasoningTokens = Math.round(
    num(
      candidate.thoughtTokens ??
        candidate.reasoningTokens ??
        candidate.reasoning_tokens ??
        candidate.reasoning_output_tokens,
    ),
  );
  const costRaw = candidate.costUsd ?? candidate.totalCostUsd ?? candidate.total_cost_usd ?? obj.costUsd ?? obj.total_cost_usd;
  const costObj = candidate.cost as { amount?: number } | undefined;
  const costUsd =
    typeof costRaw === "number" && Number.isFinite(costRaw)
      ? costRaw
      : typeof costObj?.amount === "number" && Number.isFinite(costObj.amount)
        ? costObj.amount
        : undefined;

  if (inputTokens === 0 && outputTokens === 0 && cachedInputTokens === 0 && reasoningTokens === 0) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}
