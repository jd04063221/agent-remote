import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalProcessChannel, resolveLocalDirectSpawn } from "./local-channel.js";
import { buildSshRemoteWrapperCommand, MotdSentinelFilter, validateSshTarget } from "./ssh-channel.js";

describe("@agent-remote/transport SSH MOTD sentinel & wrapper", () => {
  it("strips MOTD noise across chunk boundaries and unlocks cleanly at sentinel", () => {
    const filter = new MotdSentinelFilter("__AR_READY_abc__");
    expect(filter.push("Welcome to Ubuntu 24.04 LTS\nLast login: Tue\n")).toBe("");
    expect(filter.isUnlocked()).toBe(false);
    expect(filter.push("__AR_WORKDIR__=/home/dev/snap/antigravity-cli/common/ar-sessions/ar-ssh-s1/empty\n")).toBe("");
    expect(filter.push("__AR_READY_")).toBe("");
    const out = filter.push('abc__\n{"jsonrpc":"2.0","id":1}\n');
    expect(filter.isUnlocked()).toBe(true);
    expect(filter.getDiscoveredWorkdir()).toBe("/home/dev/snap/antigravity-cli/common/ar-sessions/ar-ssh-s1/empty");
    expect(out).toBe('{"jsonrpc":"2.0","id":1}\n');
    expect(filter.push('{"next":true}\n')).toBe('{"next":true}\n');
  });

  it("generates self-cleaning remote wrapper expanding MCP placeholders and handling Snap workdirs", () => {
    const cmd = buildSshRemoteWrapperCommand({
      sentinel: "__AR_READY_123__",
      mcpUrl: "http://127.0.0.1:29999/mcp",
      mcpToken: "tok-xyz",
      spec: {
        sessionId: "s1",
        agent: "gemini",
        command: "gemini",
        args: ["--acp"],
        env: {},
        ephemeralFiles: {
          "empty/.gemini/settings.json": '{"url":"{{MCP_URL}}","token":"{{MCP_TOKEN}}"}',
        },
        enableMcpBridge: true,
      },
    });
    expect(cmd).toContain("trap 'rm -rf \"$WORKDIR\"' EXIT INT TERM HUP");
    expect(cmd).toContain("__AR_WORKDIR__=%s");
    expect(cmd).toContain("/snap/*|/var/lib/snapd/snap/*");
    expect(cmd).toContain("__AR_READY_123__");
    expect(cmd).toContain("exec 'gemini' '--acp'");
    expect(cmd).toContain("AGENT_REMOTE_MCP_URL='http://127.0.0.1:29999/mcp'");
    expect(cmd).toContain("umask 077");
  });

  it("rejects option-like SSH targets and resolves Windows shims without cmd.exe shell injection", () => {
    expect(() => validateSshTarget("-oProxyCommand=id")).toThrow(/must not start with "-"/);
    expect(() => validateSshTarget("user@host evil")).toThrow(/whitespace/);
    expect(validateSshTarget("dev@us-vps.ts.net")).toBe("dev@us-vps.ts.net");

    // Direct .cjs execution uses process.execPath without shell on every OS
    const cjsSpawn = resolveLocalDirectSpawn(
      "/tmp/fake-agent.cjs",
      ["--model", "sonnet & echo pwned"],
      {},
      "win32",
    );
    expect(cjsSpawn.bin).toBe(process.execPath);
    expect(cjsSpawn.args).toEqual(["/tmp/fake-agent.cjs", "--model", "sonnet & echo pwned"]);

    // Windows npm .cmd shim resolves directly to node + underlying cli.js
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-winshim-"));
    try {
      const jsTarget = path.join(tmpDir, "node_modules", "demo", "cli.js");
      fs.mkdirSync(path.dirname(jsTarget), { recursive: true });
      fs.writeFileSync(jsTarget, "console.log('ok');", "utf8");
      const shimPath = path.join(tmpDir, "demo.cmd");
      fs.writeFileSync(
        shimPath,
        `@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\demo\\cli.js" %*\r\n`,
        "utf8",
      );
      const winSpawn = resolveLocalDirectSpawn(
        shimPath,
        ["--model", "sonnet & echo pwned"],
        {},
        "win32",
      );
      expect(winSpawn.bin).toBe(process.execPath);
      expect(winSpawn.args[0]).toBe(jsTarget);
      expect(winSpawn.args.slice(1)).toEqual(["--model", "sonnet & echo pwned"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("resolves npm shims of native packages straight to the packaged .exe, with a plain argv", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-winexe-"));
    try {
      const exeTarget = path.join(tmpDir, "node_modules", "demo", "bin", "demo.exe");
      fs.mkdirSync(path.dirname(exeTarget), { recursive: true });
      fs.writeFileSync(exeTarget, "", "utf8");
      const shimPath = path.join(tmpDir, "demo.cmd");
      // The `IF EXIST ... node.exe` probe present in npm shims must not be mistaken for the target.
      fs.writeFileSync(
        shimPath,
        [
          "@ECHO off",
          "SETLOCAL",
          'IF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe") ELSE (SET "_prog=node")',
          '"%dp0%\\node_modules\\demo\\bin\\demo.exe"   %*',
          "",
        ].join("\r\n"),
        "utf8",
      );

      const hostile = ["--model", "sonnet&echo.pwned>C:\\tmp\\INJ.txt", "%PATH%", "a\nb"];
      const plan = resolveLocalDirectSpawn(shimPath, hostile, {}, "win32");
      expect(plan.bin).toBe(exeTarget);
      // No command line is ever assembled for a shell to re-parse: arguments stay untouched.
      expect(plan.args).toEqual(hostile);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses non-npm .cmd/.bat wrappers instead of routing arguments through cmd.exe", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-winbat-"));
    try {
      const batPath = path.join(tmpDir, "fakeagent.cmd");
      fs.writeFileSync(batPath, "@echo off\r\necho ARGS:%*\r\n", "utf8");
      expect(() =>
        resolveLocalDirectSpawn(batPath, ["--model", "sonnet&echo.pwned"], {}, "win32"),
      ).toThrow(/re-parse the agent arguments/);
      // A native-package shim whose target is missing on disk is refused as well.
      const dangling = path.join(tmpDir, "dangling.cmd");
      fs.writeFileSync(dangling, '"%dp0%\\node_modules\\gone\\gone.exe" %*\r\n', "utf8");
      expect(() => resolveLocalDirectSpawn(dangling, [], {}, "win32")).toThrow(
        /re-parse the agent arguments/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")(
    "never runs the payload nor leaks the session workdir when a wrapper is refused (Windows)",
    () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-winrefuse-"));
      // Point os.tmpdir() at a private directory so concurrent test processes cannot add
      // `ar-local-sess-*` entries while we count them.
      const sandboxTmp = path.join(tmpDir, "tmp");
      fs.mkdirSync(sandboxTmp);
      const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP };
      process.env.TEMP = sandboxTmp;
      process.env.TMP = sandboxTmp;
      try {
        const batPath = path.join(tmpDir, "fakeagent.cmd");
        const marker = path.join(tmpDir, "INJ.txt");
        fs.writeFileSync(batPath, "@echo off\r\necho ARGS:%*\r\n", "utf8");
        expect(
          () =>
            new LocalProcessChannel({
              sessionId: "refused",
              command: batPath,
              args: ["--model", `sonnet&echo.pwned>${marker}`],
            }),
        ).toThrow(/re-parse the agent arguments/);
        expect(fs.readdirSync(sandboxTmp)).toEqual([]);
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it("runs Node entry scripts through the Electron runtime in ELECTRON_RUN_AS_NODE mode", () => {
    const original = process.versions.electron;
    Object.defineProperty(process.versions, "electron", {
      value: "38.1.0",
      configurable: true,
      writable: true,
    });
    try {
      const plan = resolveLocalDirectSpawn("/tmp/agent.cjs", ["acp"], { PATH: "/usr/bin" }, "linux");
      expect(plan.bin).toBe(process.execPath);
      // Without this the desktop app would relaunch itself instead of running the agent CLI.
      expect(plan.env.ELECTRON_RUN_AS_NODE).toBe("1");
    } finally {
      if (original === undefined) {
        delete (process.versions as Record<string, unknown>).electron;
      } else {
        Object.defineProperty(process.versions, "electron", {
          value: original,
          configurable: true,
          writable: true,
        });
      }
    }
    const plain = resolveLocalDirectSpawn("/tmp/agent.cjs", ["acp"], {}, "linux");
    expect(plain.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });
});
