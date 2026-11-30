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
  { re: /(^|[;&|(`\n\r]\s*|\$\(\s*)mkfs(\.[a-z0-9]+)?\s+/, reason: "filesystem formatting blocked" },
  { re: /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;\s*:/, reason: "fork bomb blocked" },
  { re: /(^|[;&|(`\n\r]\s*|\$\(\s*)(remove-item|ri|rd|rmdir)\b.*\s+([a-zA-Z]:\\(\s|$|\*)|\/(\s|$))/i, reason: "destructive Windows root deletion blocked" },
  { re: /(^|[;&|(`\n\r]\s*|\$\(\s*)format(\.com)?\s+[a-zA-Z]:/i, reason: "disk formatting blocked" },
];

// Blocked in workspace-scoped modes; permitted when the user explicitly selects `full-access`.
const PRIVILEGED_COMMAND_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(^|[;&|(`\n\r]\s*|\$\(\s*|env\s+)(sudo|doas|pkexec)(\s|$)/, reason: "privileged execution blocked by policy" },
  { re: /(^|[;&|(`\n\r]\s*|\$\(\s*)su(\s+-|\s+root\b)/, reason: "privileged su execution blocked by policy" },
  { re: /(curl|wget)\s+[^|]+\|\s*(ba|z|da)?sh(\s|$)/, reason: "piping remote script to shell blocked" },
  { re: /(irm|iwr|invoke-restmethod|invoke-webrequest)\s+[^|]+\|\s*(iex|invoke-expression)(\s|$)/i, reason: "piping remote script to PowerShell Invoke-Expression blocked" },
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

function isCatastrophicRm(command: string): boolean {
  // Split across common command separators and strip subshell wrappers so `(rm -fr /)`
  // or `echo ok; rm -r -f ~` are inspected token-by-token.
  const segments = command.split(/[;&|\r\n]+/);
  for (const rawSeg of segments) {
    const seg = rawSeg.replace(/^[(\s`$]+/, "").replace(/[)\s`]+$/, "").trim();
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
      paths.push(tok.replace(/^['"]|['"]$/g, ""));
    }
    if (!hasRecursive) continue;
    for (const p of paths) {
      const cleaned = p.replace(/\/+$/, "") || "/";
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
      for (const guard of CATASTROPHIC_COMMAND_PATTERNS) {
        if (guard.re.test(target)) {
          return { decision: "deny", reason: guard.reason, signature };
        }
      }
      if (this.mode !== "full-access") {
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
