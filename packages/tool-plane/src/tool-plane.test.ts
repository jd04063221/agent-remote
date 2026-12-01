import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LocalToolEngine,
  McpJsonRpcHandler,
  PolicyEngine,
  SandboxViolationError,
  WorkspaceSandbox,
} from "./index.js";

describe("@agent-remote/tool-plane", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ar-tp-test-"));
    fs.writeFileSync(path.join(tmpRoot, "hello.ts"), "export const x = 1;\nexport const y = 2;\n");
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("blocks path traversal and protected .git/hooks writes", () => {
    const sandbox = new WorkspaceSandbox({ workspaceRoot: tmpRoot });
    expect(() => sandbox.resolvePath("../../etc/passwd", "read")).toThrow(SandboxViolationError);
    expect(() => sandbox.resolvePath(".git/hooks/pre-commit", "write")).toThrow(
      SandboxViolationError,
    );
    expect(sandbox.resolvePath("hello.ts", "read")).toBe(
      path.join(fs.realpathSync.native(tmpRoot), "hello.ts"),
    );
  });

  it("enforces PolicyEngine deny > ask > allow and destructive command blocks", () => {
    const policy = new PolicyEngine({
      mode: "auto",
      rules: [
        { action: "write", pattern: "*.secret", decision: "deny", reason: "no secret edits" },
        { action: "write", pattern: "**", decision: "allow" },
      ],
    });

    expect(policy.evaluate("write", "foo.secret").decision).toBe("deny");
    expect(policy.evaluate("write", "src/app.ts").decision).toBe("allow");
    expect(policy.evaluate("command", "rm -rf /").decision).toBe("deny");
    expect(policy.evaluate("command", "sudo apt update").decision).toBe("deny");
    expect(policy.evaluate("command", "git status").decision).toBe("allow");
  });

  it("supports workspace-full (sandboxed autonomous) and full-access (unrestricted) permission modes", () => {
    const wsPolicy = new PolicyEngine({
      mode: "workspace-full",
      rules: [
        { action: "command", pattern: "pnpm *", decision: "ask" },
        { action: "write", pattern: "*.secret", decision: "deny", reason: "secret protected" },
      ],
    });
    expect(wsPolicy.evaluate("write", "src/index.ts").decision).toBe("allow");
    expect(wsPolicy.evaluate("write", "prod.secret").decision).toBe("deny");
    expect(wsPolicy.evaluate("delete", "src/old.ts").decision).toBe("allow");
    expect(wsPolicy.evaluate("command", "pnpm test && go test ./...").decision).toBe("allow");
    expect(wsPolicy.evaluate("command", "python scripts/deploy.py").decision).toBe("allow");
    expect(wsPolicy.evaluate("mcp", "local_mcp__postgres__query").decision).toBe("allow");
    expect(wsPolicy.evaluate("command", "sudo apt update").decision).toBe("deny");
    expect(wsPolicy.evaluate("command", "rm -rf /").decision).toBe("deny");

    const fullPolicy = new PolicyEngine({ mode: "full-access" });
    expect(fullPolicy.evaluate("write", "/tmp/any-file.txt").decision).toBe("allow");
    expect(fullPolicy.evaluate("delete", "/tmp/any-file.txt").decision).toBe("allow");
    expect(fullPolicy.evaluate("command", "sudo systemctl restart demo").decision).toBe("allow");
    expect(fullPolicy.evaluate("mcp", "postgres_query").decision).toBe("allow");
    // Catastrophic accidental root wipe remains guarded even in full-access
    expect(fullPolicy.evaluate("command", "rm -rf /").decision).toBe("deny");
    expect(fullPolicy.evaluate("command", "mkfs.ext4 /dev/sda").decision).toBe("deny");

    // WorkspaceSandbox enforces containment by default and toggles cleanly for full-access
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-outside-test-"));
    const outsideFile = path.join(outsideDir, "note.txt");
    fs.writeFileSync(outsideFile, "outside");
    try {
      const sandbox = new WorkspaceSandbox({ workspaceRoot: tmpRoot });
      expect(() => sandbox.resolvePath(outsideFile, "read")).toThrow(SandboxViolationError);
      sandbox.setAllowOutsideWorkspace(true);
      // The sandbox canonicalizes through the OS resolver (needed to defeat Windows 8.3
      // short names), so expectations must use the same native resolution.
      expect(sandbox.resolvePath(outsideFile, "read")).toBe(fs.realpathSync.native(outsideFile));
      expect(sandbox.resolvePath(outsideFile, "write")).toBe(fs.realpathSync.native(outsideFile));
      sandbox.setAllowOutsideWorkspace(false);
      expect(() => sandbox.resolvePath(outsideFile, "read")).toThrow(SandboxViolationError);

      // Read-only subagent sandbox still blocks writes even when unrestricted for reads
      const roUnrestricted = new WorkspaceSandbox({
        workspaceRoot: tmpRoot,
        readOnly: true,
        allowOutsideWorkspace: true,
      });
      expect(roUnrestricted.resolvePath(outsideFile, "read")).toBe(
        fs.realpathSync.native(outsideFile),
      );
      expect(() => roUnrestricted.resolvePath(outsideFile, "write")).toThrow(SandboxViolationError);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("executes read/edit/grep/command and MCP JSON-RPC calls with approval gating", async () => {
    const sandbox = new WorkspaceSandbox({ workspaceRoot: tmpRoot });
    const policy = new PolicyEngine({ mode: "default" });
    const approvals: string[] = [];

    const engine = new LocalToolEngine({
      sandbox,
      policy,
      onApprovalNeeded: async (req) => {
        approvals.push(req.toolName);
        return { approved: true, scope: "once" };
      },
    });

    const mcp = new McpJsonRpcHandler(engine);

    // 1. tools/list over MCP JSON-RPC
    const listRes = await mcp.handleRpc(
      {
        rpcId: "r1",
        sessionId: "s1",
        method: "POST",
        path: "/mcp",
        headers: {},
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      { sessionId: "s1" },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.body).toContain("read_file");
    expect(listRes.body).toContain("run_command");

    // 2. edit_file triggers approval and produces unified diff
    const editRes = await engine.executeTool(
      "edit_file",
      { path: "hello.ts", target: "x = 1", replacement: "x = 42" },
      { sessionId: "s1" },
    );
    expect(editRes.ok).toBe(true);
    expect(editRes.diff).toContain("-export const x = 1;");
    expect(editRes.diff).toContain("+export const x = 42;");
    expect(approvals).toContain("edit_file");

    // 3. grep finds updated value
    const grepRes = await engine.executeTool(
      "grep",
      { pattern: "x = 42" },
      { sessionId: "s1" },
    );
    expect(grepRes.ok).toBe(true);
    expect(grepRes.content).toContain("hello.ts:1:");

    // 4. run_command executes inside workspace
    const cmdRes = await engine.executeTool(
      "run_command",
      { command: "echo hi-from-local" },
      { sessionId: "s1" },
    );
    expect(cmdRes.ok).toBe(true);
    expect(cmdRes.content).toContain("hi-from-local");
  });

  it("resets run_command inactivity timer while script emits output and times out silent hangs", async () => {
    const sandbox = new WorkspaceSandbox({ workspaceRoot: tmpRoot });
    const policy = new PolicyEngine({ mode: "workspace-full" });
    const engine = new LocalToolEngine({ sandbox, policy });

    const isWin = process.platform === "win32";
    const idleTimeout = isWin ? 3500 : 2500;
    const tickInterval = isWin ? 1300 : 1000;
    const hangMs = 9000;

    // Emits 3 ticks (total > idleTimeout) -> must succeed because output resets the idle timer
    const activeRes = await engine.executeTool(
      "run_command",
      {
        command: `node -e "let n=0; const t=setInterval(()=>{ console.log('tick',++n); if(n===3){ clearInterval(t); } }, ${tickInterval});"`,
        timeout_ms: idleTimeout,
      },
      { sessionId: "s-active" },
    );
    expect(activeRes.ok).toBe(true);
    expect(activeRes.content).toContain("tick 3");

    // Silent hang -> must time out after idleTimeout of inactivity
    const hangRes = await engine.executeTool(
      "run_command",
      {
        command: `node -e "setTimeout(()=>{}, ${hangMs})"`,
        timeout_ms: idleTimeout,
      },
      { sessionId: "s-hang" },
    );
    expect(hangRes.ok).toBe(false);
    expect(hangRes.content).toContain("inactivity");
  }, 20_000);

  it("blocks case-insensitive .GIT paths, auto command chaining, rm -fr / ~, (sudo), and grep on denied .env", async () => {
    const sandbox = new WorkspaceSandbox({ workspaceRoot: tmpRoot });
    expect(() => sandbox.resolvePath(".GIT/hooks/pre-commit", "write")).toThrow(
      SandboxViolationError,
    );
    expect(() => sandbox.resolvePath(".Git/HEAD", "write")).toThrow(SandboxViolationError);

    const autoPolicy = new PolicyEngine({ mode: "auto" });
    expect(autoPolicy.evaluate("command", "ls ; rm -rf ~/important").decision).not.toBe("allow");
    expect(autoPolicy.evaluate("command", "ls $(touch pwned)").decision).toBe("ask");
    expect(autoPolicy.evaluate("command", "git branch -D main").decision).toBe("ask");
    expect(autoPolicy.evaluate("command", "git branch feature-x").decision).toBe("ask");
    expect(autoPolicy.evaluate("command", "git branch --show-current").decision).toBe("allow");
    expect(autoPolicy.evaluate("command", "git status -sb").decision).toBe("allow");
    expect(autoPolicy.evaluate("command", "ls -la").decision).toBe("allow");

    const wsFull = new PolicyEngine({ mode: "workspace-full" });
    expect(wsFull.evaluate("command", "rm -fr /").decision).toBe("deny");
    expect(wsFull.evaluate("command", "rm -rf ~").decision).toBe("deny");
    expect(wsFull.evaluate("command", "(sudo id)").decision).toBe("deny");
    expect(wsFull.evaluate("command", "cat ~/.ssh/id_ed25519").decision).toBe("deny");

    // grep must respect read deny rules
    fs.writeFileSync(path.join(tmpRoot, ".env"), "API_SECRET=super_secret_token_999\n");
    const denyEnvPolicy = new PolicyEngine({
      mode: "workspace-full",
      rules: [{ action: "read", pattern: ".env", decision: "deny", reason: "no reading .env" }],
    });
    const engine = new LocalToolEngine({ sandbox, policy: denyEnvPolicy });
    const grepRes = await engine.executeTool(
      "grep",
      { pattern: "super_secret_token" },
      { sessionId: "s-grep-deny" },
    );
    expect(grepRes.ok).toBe(true);
    expect(grepRes.content).not.toContain("super_secret_token");
  });

  it("handles edit_file literal $, CRLF multiline edits, TOCTOU conflicts, scoped MCP approvals, and UTF-8 command chunks", async () => {
    const sandbox = new WorkspaceSandbox({ workspaceRoot: tmpRoot });

    // 1. Literal $& and $$HOME + CRLF multi-line edit
    const crlfPath = path.join(tmpRoot, "crlf.txt");
    fs.writeFileSync(crlfPath, "line1\r\nOLD_TOKEN\r\nline3\r\n", "utf8");
    const autoEngine = new LocalToolEngine({
      sandbox,
      policy: new PolicyEngine({ mode: "workspace-full" }),
    });
    const crlfRes = await autoEngine.executeTool(
      "edit_file",
      {
        path: "crlf.txt",
        target: "line1\nOLD_TOKEN",
        replacement: "line1\n$$HOME and $& literal",
      },
      { sessionId: "s-edit" },
    );
    expect(crlfRes.ok).toBe(true);
    expect(fs.readFileSync(crlfPath, "utf8")).toBe("line1\r\n$$HOME and $& literal\r\nline3\r\n");

    // 2. TOCTOU guard: file changed while awaiting approval must fail instead of overwriting
    const racePath = path.join(tmpRoot, "race.txt");
    fs.writeFileSync(racePath, "a = 1\n", "utf8");
    const raceEngine = new LocalToolEngine({
      sandbox,
      policy: new PolicyEngine({ mode: "default" }),
      onApprovalNeeded: async () => {
        fs.writeFileSync(racePath, "a = 1\nuser_added_line = true\n", "utf8");
        return { approved: true, scope: "once" };
      },
    });
    const raceRes = await raceEngine.executeTool(
      "edit_file",
      { path: "race.txt", target: "a = 1", replacement: "a = 2" },
      { sessionId: "s-race" },
    );
    expect(raceRes.ok).toBe(false);
    expect(raceRes.content).toContain("Conflict");
    expect(fs.readFileSync(racePath, "utf8")).toContain("user_added_line = true");

    // 3. Scoped MCP approvals: approving SELECT for session must still prompt on DROP TABLE
    const seenSummaries: string[] = [];
    const mcpEngine = new LocalToolEngine({
      sandbox,
      policy: new PolicyEngine({ mode: "default" }),
      onApprovalNeeded: async (req) => {
        seenSummaries.push(req.summary);
        if (req.summary.includes("DROP TABLE")) {
          return { approved: false, reason: "dangerous SQL" };
        }
        return { approved: true, scope: "session" };
      },
    });
    mcpEngine.registerCustomTool({
      definition: {
        name: "local_mcp__db__query",
        description: "Run SQL",
        inputSchema: { type: "object" },
      },
      action: "mcp",
      execute: async (args) => ({ ok: true, content: `ran ${String(args.sql)}` }),
    });
    const sel1 = await mcpEngine.executeTool(
      "local_mcp__db__query",
      { sql: "SELECT * FROM users" },
      { sessionId: "s-mcp" },
    );
    expect(sel1.ok).toBe(true);
    expect(seenSummaries[0]).toContain("SELECT * FROM users");
    // Same args allowed without re-prompting
    const sel2 = await mcpEngine.executeTool(
      "local_mcp__db__query",
      { sql: "SELECT * FROM users" },
      { sessionId: "s-mcp" },
    );
    expect(sel2.ok).toBe(true);
    expect(seenSummaries).toHaveLength(1);
    // Different destructive args MUST trigger a new approval prompt
    const dropRes = await mcpEngine.executeTool(
      "local_mcp__db__query",
      { sql: "DROP TABLE users" },
      { sessionId: "s-mcp" },
    );
    expect(dropRes.ok).toBe(false);
    expect(seenSummaries).toHaveLength(2);
    expect(seenSummaries[1]).toContain("DROP TABLE users");

    // 4. Multi-byte UTF-8 stdout decoding across chunk boundaries has zero replacement chars
    const utf8Res = await autoEngine.executeTool(
      "run_command",
      {
        command: `node -e "process.stdout.write('中文测试主机名'.repeat(3000))"`,
      },
      { sessionId: "s-utf8" },
    );
    expect(utf8Res.ok).toBe(true);
    expect(utf8Res.content).toContain("中文测试主机名");
    expect(utf8Res.content).not.toContain("\uFFFD");
  });
});
