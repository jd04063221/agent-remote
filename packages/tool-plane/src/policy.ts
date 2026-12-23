export type PolicyAction = "read" | "search" | "write" | "delete" | "command" | "mcp";
export type PolicyDecision = "allow" | "ask" | "deny";
export const PERMISSION_MODES = [
  "plan",
  "default",
  "accept-edits",
  "auto",
  "workspace-full",
  "full-access",
] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface PolicyRule {
  action: PolicyAction | "*";
  pattern: string;
  decision: PolicyDecision;
  reason?: string;
}

export interface PolicyEvaluation {
  decision: PolicyDecision;
  reason: string;
  signature: string;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  threadId?: string;
  subagentName?: string;
  action: PolicyAction;
  toolName: string;
  target: string;
  summary: string;
  diff?: string;
  command?: string;
  signature: string;
}

export type ApprovalOutcome =
  | { approved: true; scope: "once" | "session" }
  | { approved: false; reason?: string };

export type ApprovalCallback = (req: ApprovalRequest) => Promise<ApprovalOutcome>;

// Always blocked in every mode to prevent catastrophic irreversible system destruction.
const CATASTROPHIC_COMMAND_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|[;&|(`\n\r][ \t]*|\$\([ \t]*)mkfs(?:\.[a-z0-9]+)?[ \t]+/, reason: "filesystem formatting blocked" },
  { re: /:\(\)[ \t]*\{[ \t]*:\|:[ \t]*&[ \t]*\}[ \t]*;[ \t]*:/, reason: "fork bomb blocked" },
  { re: /(?:^|[;&|(`\n\r][ \t]*|\$\([ \t]*)format(?:\.com)?[ \t]+[a-zA-Z]:/i, reason: "disk formatting blocked" },
];

// Blocked in workspace-scoped modes; permitted when the user explicitly selects `full-access`.
const PRIVILEGED_COMMAND_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|[;&|(`\n\r][ \t]*|\$\([ \t]*|env[ \t]+)(?:sudo|doas|pkexec)(?:[ \t]|$)/, reason: "privileged execution blocked by policy" },
  { re: /(?:^|[;&|(`\n\r][ \t]*|\$\([ \t]*)su(?:[ \t]+-|[ \t]+root\b)/, reason: "privileged su execution blocked by policy" },
];

// Host credential / sensitive system paths blocked outside `full-access`.
// Note: run_command executes in the host OS shell (not a kernel container), so these guards
// provide defense-in-depth rather than an OS-level VM/container boundary.
const SENSITIVE_HOST_PATH_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /(~|\$HOME|\$\{HOME\}|\/home\/[^/\s'"]+|\/root|\/Users\/[^/\s'"]+|%USERPROFILE%|\$env:USERPROFILE)[\\/]\.(ssh|aws|gnupg|kube)\b/i,
    reason: "accessing sensitive host credential directory is blocked outside full-access",
  },
  {
    re: /\/etc\/shadow\b/,
    reason: "accessing /etc/shadow is blocked outside full-access",
  },
  {
    re: /(^|[\s/\\'"=])id_(rsa|ed25519|ecdsa)([\s'"]|$)/,
    reason: "accessing SSH private key files is blocked outside full-access",
  },
];

const SHELL_METACHARS_RE = /[;&|`$<>()\r\n\0\\]/;

const SAFE_GIT_BRANCH_READONLY_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--list",
  "--show-current",
  "--merged",
  "--no-merged",
  "--abbrev",
  "--no-abbrev",
  "--no-color",
  "--color=never",
]);

function splitSimpleTokens(input: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null; // unclosed quote
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function trimWrapperChars(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end) {
    const ch = input[start]!;
    if (ch === "(" || ch === "`" || ch === "$" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      start++;
    } else {
      break;
    }
  }
  while (end > start) {
    const ch = input[end - 1]!;
    if (ch === ")" || ch === "`" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      end--;
    } else {
      break;
    }
  }
  return input.slice(start, end).trim();
}

function trimTrailingSlashes(input: string): string {
  let end = input.length;
  while (end > 0 && input[end - 1] === "/") {
    end--;
  }
  return input.slice(0, end);
}

function stripOuterQuotes(tok: string): string {
  if (tok.length >= 2) {
    const first = tok[0];
    const last = tok[tok.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return tok.slice(1, -1);
    }
  }
  return tok;
}

function isCatastrophicWindowsDelete(command: string): boolean {
  const segments = command.split(/[;&|\r\n]+/);
  for (const rawSeg of segments) {
    const seg = trimWrapperChars(rawSeg);
    if (!seg) continue;
    const tokens = seg.split(/\s+/);
    const bin = stripOuterQuotes(tokens[0] ?? "").toLowerCase();
    if (bin !== "remove-item" && bin !== "ri" && bin !== "rd" && bin !== "rmdir") {
      continue;
    }
    for (let i = 1; i < tokens.length; i++) {
      const arg = stripOuterQuotes(tokens[i]!);
      if (arg === "/" || /^[a-zA-Z]:\\\*?$/.test(arg)) {
        return true;
      }
    }
  }
  return false;
}

function detectRemotePipeToShell(command: string): string | null {
  const statements = command.split(/[;&\r\n]+/);
  for (const stmt of statements) {
    if (!stmt.includes("|")) continue;
    const stages = stmt.split("|").map((s) => trimWrapperChars(s));
    for (let i = 0; i + 1 < stages.length; i++) {
      const leftTokens = stages[i]!.split(/\s+/).filter(Boolean);
      const rightTokens = stages[i + 1]!.split(/\s+/).filter(Boolean);
      if (leftTokens.length === 0 || rightTokens.length === 0) continue;
      let leftIdx = 0;
      while (leftIdx < leftTokens.length && (leftTokens[leftIdx] === "env" || leftTokens[leftIdx] === "command")) {
        leftIdx++;
      }
      const leftBin = stripOuterQuotes(leftTokens[leftIdx] ?? "").toLowerCase();
      let rightIdx = 0;
      while (
        rightIdx < rightTokens.length &&
        (rightTokens[rightIdx] === "env" || rightTokens[rightIdx] === "sudo" || rightTokens[rightIdx] === "command")
      ) {
        rightIdx++;
      }
      const rightBinRaw = stripOuterQuotes(rightTokens[rightIdx] ?? "").toLowerCase();
      const rightBin = rightBinRaw.replace(/^\/(?:usr\/)?bin\//, "");

      if (
        (leftBin === "curl" || leftBin === "wget") &&
        (rightBin === "sh" || rightBin === "bash" || rightBin === "zsh" || rightBin === "dash")
      ) {
        return "piping remote script to shell blocked";
      }
      if (
        (leftBin === "irm" ||
          leftBin === "iwr" ||
          leftBin === "invoke-restmethod" ||
          leftBin === "invoke-webrequest") &&
        (rightBin === "iex" || rightBin === "invoke-expression")
      ) {
        return "piping remote script to PowerShell Invoke-Expression blocked";
      }
    }
  }
  return null;
}

function isCatastrophicRm(command: string): boolean {
  // Split across common command separators and strip subshell wrappers so `(rm -fr /)`
  // or `echo ok; rm -r -f ~` are inspected token-by-token.
  const segments = command.split(/[;&|\r\n]+/);
  for (const rawSeg of segments) {
    const seg = trimWrapperChars(rawSeg);
    if (!seg) continue;
    const tokens = seg.split(/\s+/);
    let idx = 0;
    while (idx < tokens.length && (tokens[idx] === "env" || tokens[idx] === "sudo" || tokens[idx] === "command")) {
      idx++;
    }
    const bin = tokens[idx]?.replace(/^\/(usr\/)?bin\//, "");
    if (bin !== "rm") continue;

    let hasRecursive = false;
    const paths: string[] = [];
    let endOfFlags = false;
    for (let i = idx + 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (!endOfFlags && tok === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && tok.startsWith("--")) {
        if (tok === "--recursive") hasRecursive = true;
        continue;
      }
      if (!endOfFlags && tok.startsWith("-") && tok.length > 1) {
        if (/[rR]/.test(tok.slice(1))) hasRecursive = true;
        continue;
      }
      paths.push(stripOuterQuotes(tok));
    }
    if (!hasRecursive) continue;
    for (const p of paths) {
      const cleaned = trimTrailingSlashes(p) || "/";
      if (
        cleaned === "/" ||
        cleaned === "/*" ||
        cleaned === "~" ||
        cleaned === "~/*" ||
        cleaned === "$HOME" ||
        cleaned === "${HOME}" ||
        cleaned === "$HOME/*" ||
        cleaned === "${HOME}/*"
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isSafeReadonlyCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_METACHARS_RE.test(trimmed)) return false;
  const tokens = splitSimpleTokens(trimmed);
  if (!tokens || tokens.length === 0) return false;

  const cmd = tokens[0]!;
  const args = tokens.slice(1);

  if (cmd === "pwd") return args.length === 0;
  if (cmd === "which") return args.length >= 1 && args.every((a) => !a.startsWith("-"));
  if (cmd === "ls") return true;
  if (cmd === "node" || cmd === "pnpm") {
    return args.length === 1 && (args[0] === "-v" || args[0] === "--version");
  }
  if (cmd === "go") {
    return args.length === 1 && args[0] === "version";
  }
  if (cmd === "git") {
    const sub = args[0];
    const subArgs = args.slice(1);
    if (sub === "status") {
      return !subArgs.some((a) => a === "-c" || a.startsWith("--git-dir") || a.startsWith("--work-tree"));
    }
    if (sub === "diff") {
      return !subArgs.some(
        (a) =>
          a === "--ext-diff" ||
          a === "--no-index" ||
          a.startsWith("--output") ||
          a === "-o",
      );
    }
    if (sub === "log") {
      return !subArgs.some((a) => a === "--ext-diff" || a.startsWith("--output"));
    }
    if (sub === "branch") {
      if (subArgs.length === 0) return true;
      return subArgs.every(
        (a) => SAFE_GIT_BRANCH_READONLY_FLAGS.has(a) || a.startsWith("--sort="),
      );
    }
    return false;
  }

  return false;
}

export class PolicyEngine {
  private readonly rules: PolicyRule[];
  private mode: PermissionMode;
  private readonly sessionAllowed = new Set<string>();

  constructor(options?: { mode?: PermissionMode; rules?: PolicyRule[] }) {
    this.mode = options?.mode ?? "default";
    this.rules = options?.rules ?? [];
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  allowForSession(signature: string): void {
    this.sessionAllowed.add(signature);
  }

  evaluate(action: PolicyAction, target: string, sessionScopeKey?: string): PolicyEvaluation {
    const signature = sessionScopeKey
      ? `${action}:${target}:${sessionScopeKey}`
      : `${action}:${target}`;

    // 1. Hard-coded destructive command guard
    if (action === "command") {
      if (isCatastrophicRm(target)) {
        return { decision: "deny", reason: "destructive root/home deletion blocked", signature };
      }
      if (isCatastrophicWindowsDelete(target)) {
        return { decision: "deny", reason: "destructive Windows root deletion blocked", signature };
      }
      for (const guard of CATASTROPHIC_COMMAND_PATTERNS) {
        if (guard.re.test(target)) {
          return { decision: "deny", reason: guard.reason, signature };
        }
      }
      if (this.mode !== "full-access") {
        const pipeReason = detectRemotePipeToShell(target);
        if (pipeReason) {
          return { decision: "deny", reason: pipeReason, signature };
        }
        for (const guard of PRIVILEGED_COMMAND_PATTERNS) {
          if (guard.re.test(target)) {
            return { decision: "deny", reason: guard.reason, signature };
          }
        }
        for (const guard of SENSITIVE_HOST_PATH_PATTERNS) {
          if (guard.re.test(target)) {
            return { decision: "deny", reason: guard.reason, signature };
          }
        }
      }
    }

    // 2. Plan mode forbids all mutations and command executions
    if (this.mode === "plan" && (action === "write" || action === "delete" || action === "command")) {
      return {
        decision: "deny",
        reason: "Plan mode is read-only; mutations and shell commands are disabled.",
        signature,
      };
    }

    // 3. Explicit user rules with strict precedence: deny > ask > allow
    const matched = this.rules.filter(
      (r) => (r.action === "*" || r.action === action) && matchPattern(r.pattern, target),
    );
    const denyRule = matched.find((r) => r.decision === "deny");
    if (denyRule) {
      return { decision: "deny", reason: denyRule.reason ?? `Denied by rule ${denyRule.pattern}`, signature };
    }
    const askRule =
      this.mode === "workspace-full" || this.mode === "full-access"
        ? undefined
        : matched.find((r) => r.decision === "ask");
    if (askRule) {
      if (this.sessionAllowed.has(signature)) {
        return { decision: "allow", reason: "Approved earlier in this session", signature };
      }
      return { decision: "ask", reason: askRule.reason ?? `Requires approval by rule ${askRule.pattern}`, signature };
    }
    const allowRule = matched.find((r) => r.decision === "allow");
    if (allowRule) {
      return { decision: "allow", reason: allowRule.reason ?? `Allowed by rule ${allowRule.pattern}`, signature };
    }

    // 4. Session-scoped user approvals
    if (
      this.sessionAllowed.has(signature) ||
      (!sessionScopeKey && this.sessionAllowed.has(`${action}:*`))
    ) {
      return { decision: "allow", reason: "Approved earlier in this session", signature };
    }

    // 5. Default mode matrix
    if (action === "read" || action === "search") {
      return { decision: "allow", reason: "Read-only inspection", signature };
    }
    if (
      action === "mcp" &&
      (target === "dispatch_subagent" || target === "call_remote_model")
    ) {
      return {
        decision: "allow",
        reason: "Subagent delegation (child tools enforce their own sandbox & policy)",
        signature,
      };
    }
    if (
      action === "mcp" &&
      (target === "peers" ||
        target === "send" ||
        target === "wait" ||
        target === "read" ||
        target === "work")
    ) {
      return {
        decision: "allow",
        reason: "Hive room coordination (each seat's local tools enforce their own sandbox & policy)",
        signature,
      };
    }
    if (this.mode === "workspace-full" || this.mode === "full-access") {
      return {
        decision: "allow",
        reason: `Auto-allowed in ${this.mode} mode`,
        signature,
      };
    }
    if (action === "write") {
      if (this.mode === "accept-edits" || this.mode === "auto") {
        return { decision: "allow", reason: `Auto-allowed in ${this.mode} mode`, signature };
      }
      return { decision: "ask", reason: "File modification requires approval", signature };
    }
    if (action === "command") {
      if (this.mode === "auto" && isSafeReadonlyCommand(target)) {
        return { decision: "allow", reason: "Safe inspection command in auto mode", signature };
      }
      return { decision: "ask", reason: "Shell execution requires approval", signature };
    }

    return { decision: "ask", reason: `Action "${action}" requires approval`, signature };
  }
}

function matchPattern(pattern: string, value: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  if (pattern.startsWith("regex:")) {
    try {
      return new RegExp(pattern.slice("regex:".length)).test(value);
    } catch {
      return false;
    }
  }
  // Simple glob conversion (* -> [^/]*, ** -> .*)
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}
