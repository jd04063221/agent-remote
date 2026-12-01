import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpRpcReqPayload, McpRpcResPayload } from "@agent-remote/protocol";
import type { RemoteSessionChannel } from "./tailnet-client.js";

/**
 * Local child-process session channel for running drivers against CLIs installed directly on this machine
 * (or over SSH when using zero-install Tailscale SSH / OpenSSH mode).
 */
export class LocalProcessChannel extends EventEmitter implements RemoteSessionChannel {
  readonly sessionId: string;
  readonly channel = 1;
  readonly workdir: string;
  readonly mcpEndpointUrl?: string;
  readonly mcpBearerToken?: string;

  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly ownsWorkdir: boolean;

  constructor(options: {
    sessionId: string;
    agent?: string;
    command: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    ephemeralRemote?: boolean;
    mcpEndpointUrl?: string;
    mcpBearerToken?: string;
  }) {
    super();
    this.sessionId = options.sessionId;
    this.ownsWorkdir = !options.cwd;
    this.workdir =
      options.cwd ?? fs.mkdtempSync(path.join(os.tmpdir(), "ar-local-sess-"));
    this.mcpEndpointUrl = options.mcpEndpointUrl;
    this.mcpBearerToken = options.mcpBearerToken;

    const launchArgs = [...(options.args ?? [])];
    const launchEnv: Record<string, string | undefined> = {
      ...process.env,
      ...(options.env ?? {}),
    };

    if (options.ephemeralRemote && this.ownsWorkdir) {
      applyLocalEphemeralIsolation(options.agent, this.workdir, launchArgs, launchEnv);
    }

    const direct = resolveLocalDirectSpawn(options.command, launchArgs, launchEnv);
    this.proc = spawn(direct.bin, direct.args, {
      cwd: this.workdir,
      env: direct.env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: direct.windowsVerbatimArguments ?? false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stdout.on("data", (chunk: string) => this.emit("stdout", chunk));
    this.proc.stderr.on("data", (chunk: string) => this.emit("stderr", chunk));
    this.proc.on("error", (err: Error) => {
      this.emit("stderr", err.message);
      this.cleanupWorkdir();
      this.emit("exit", { sessionId: this.sessionId, exitCode: -1, error: err.message });
    });
    this.proc.on("close", (code) => {
      this.cleanupWorkdir();
      this.emit("exit", { sessionId: this.sessionId, exitCode: code ?? 0 });
    });
  }

  private cleanupWorkdir(): void {
    if (!this.ownsWorkdir) return;
    try {
      fs.rmSync(this.workdir, { recursive: true, force: true });
    } catch {
      // ignore cleanup race on Windows
    }
  }

  writeStdin(data: string): void {
    this.proc.stdin.write(data);
  }

  kill(): void {
    try {
      this.proc.stdin.destroy();
      this.proc.stdout.destroy();
      this.proc.stderr.destroy();
    } catch {
      // ignore pipe destroy errors
    }
    if (process.platform === "win32" && this.proc.pid) {
      try {
        const killer = spawn("taskkill", ["/PID", String(this.proc.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {});
        killer.unref();
      } catch {
        // ignore taskkill spawn error
      }
      try {
        this.proc.kill();
      } catch {
        // already exited
      }
    } else {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // already exited
      }
    }
    this.proc.unref();
    this.cleanupWorkdir();
    if (this.ownsWorkdir) {
      // Retry cleanup briefly after process teardown in case Windows held a handle on workdir
      setTimeout(() => this.cleanupWorkdir(), 300).unref?.();
    }
  }

  setMcpHandler(_handler: (req: McpRpcReqPayload) => Promise<McpRpcResPayload>): void {
    // Local process uses loopback HTTP MCP directly if configured
  }
}

export interface LocalSpawnPlan {
  bin: string;
  args: string[];
  env: Record<string, string | undefined>;
  /** When true the caller MUST pass `windowsVerbatimArguments: true` so `args` reach cmd.exe unmodified. */
  windowsVerbatimArguments?: boolean;
}

/**
 * Builds the spawn plan for running a Node script through the current runtime.
 * Inside Electron (desktop app) `process.execPath` is the Electron binary, so
 * `ELECTRON_RUN_AS_NODE=1` is required or the spawn would launch a second app window
 * instead of the agent CLI.
 */
function nodeRuntimePlan(
  scriptPath: string,
  args: string[],
  env: Record<string, string | undefined>,
): LocalSpawnPlan {
  const nextEnv = { ...env };
  if (process.versions.electron) {
    nextEnv.ELECTRON_RUN_AS_NODE = "1";
  }
  return { bin: process.execPath, args: [scriptPath, ...args], env: nextEnv };
}

/**
 * Quotes one argument for a `cmd.exe /c` command line invoking a batch file.
 * Inside double quotes cmd.exe treats `&`, `|`, `<`, `>`, `(`, `)` literally, and `^` is NOT an
 * escape character, so quoting is the only reliable neutralizer. `%` (environment expansion) and
 * raw newlines cannot be neutralized inside quotes at all and are therefore rejected outright.
 */
export function quoteWindowsCmdArgument(arg: string): string {
  if (/[%\r\n\u0000]/.test(arg)) {
    throw new Error(
      `Refusing to pass argument containing %, newline, or NUL to a Windows .cmd/.bat wrapper: ${JSON.stringify(
        arg.slice(0, 80),
      )}. Point the profile at the real executable (.exe) or a Node entry script instead.`,
    );
  }
  return `"${arg.replaceAll('"', '""')}"`;
}

/**
 * Resolves a local CLI command so it ALWAYS spawns with `shell: false`, preventing Windows
 * `cmd.exe` metacharacter/argument injection (e.g. `--model "sonnet&calc"`).
 * - `.js`/`.cjs`/`.mjs` scripts execute via the current Node runtime directly on all platforms.
 * - On Windows, npm/pnpm `.cmd` shims are parsed to invoke `node <script.js>` directly without `cmd.exe`.
 * - Other `.cmd`/`.bat` wrappers run through `cmd.exe /d /s /c` with an explicitly quoted verbatim
 *   command line, rejecting arguments that cmd.exe quoting cannot neutralize.
 */
export function resolveLocalDirectSpawn(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): LocalSpawnPlan {
  const lower = command.toLowerCase();
  if (lower.endsWith(".cjs") || lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return nodeRuntimePlan(command, args, env);
  }

  if (platform !== "win32") {
    return { bin: command, args, env };
  }

  const resolved = findWindowsExecutable(command, env);
  const target = resolved ?? command;
  const targetLower = target.toLowerCase();

  if (targetLower.endsWith(".exe") || targetLower.endsWith(".com")) {
    return { bin: target, args, env };
  }
  if (targetLower.endsWith(".cjs") || targetLower.endsWith(".js") || targetLower.endsWith(".mjs")) {
    return nodeRuntimePlan(target, args, env);
  }
  if (targetLower.endsWith(".ps1")) {
    return {
      bin: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", target, ...args],
      env,
    };
  }
  if (targetLower.endsWith(".cmd") || targetLower.endsWith(".bat")) {
    const jsEntry = extractNodeScriptFromWinCmdShim(target);
    if (jsEntry) {
      return nodeRuntimePlan(jsEntry, args, env);
    }
    // cmd.exe /s strips exactly the outer quote pair and passes the rest through unparsed,
    // so every token stays inside its own quotes and metacharacters never reach the parser.
    const commandLine = `"${[target, ...args].map(quoteWindowsCmdArgument).join(" ")}"`;
    return {
      bin: "cmd.exe",
      args: ["/d", "/s", "/c", commandLine],
      env,
      windowsVerbatimArguments: true,
    };
  }

  return { bin: target, args, env };
}

function findWindowsExecutable(
  command: string,
  env: Record<string, string | undefined>,
): string | undefined {
  const exts = [".exe", ".com", ".cmd", ".bat", ".ps1", ".cjs", ".js", ".mjs"];
  const hasDirSep = command.includes("\\") || command.includes("/");
  const checkBase = (base: string): string | undefined => {
    if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
    for (const ext of exts) {
      const candidate = base + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return undefined;
  };
  if (hasDirSep) {
    return checkBase(command);
  }
  const pathVal = env.PATH ?? env.Path ?? "";
  for (const dir of pathVal.split(";")) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    const hit = checkBase(path.join(trimmed, command));
    if (hit) return hit;
  }
  return undefined;
}

function extractNodeScriptFromWinCmdShim(cmdPath: string): string | undefined {
  try {
    const content = fs.readFileSync(cmdPath, "utf8");
    const dir = path.dirname(cmdPath);
    // Match standard npm/pnpm/yarn shims like `"%dp0%\node_modules\...\cli.js"` or `"%~dp0\..."`
    const m = /"%~?dp0%?[\\/]([^"\r\n]+?\.(?:c|m)?js)"/i.exec(content);
    if (!m?.[1]) return undefined;
    const scriptPath = path.resolve(dir, m[1].replaceAll("\\", path.sep));
    return fs.existsSync(scriptPath) ? scriptPath : undefined;
  } catch {
    return undefined;
  }
}

function linkOrCopyEntry(src: string, dst: string): void {
  if (!fs.existsSync(src)) return;
  try {
    const stat = fs.statSync(src);
    fs.symlinkSync(src, dst, stat.isDirectory() ? "junction" : "file");
  } catch {
    try {
      const stat = fs.statSync(src);
      if (stat.isFile()) {
        fs.copyFileSync(src, dst);
      }
    } catch {
      // ignore non-critical optional entry
    }
  }
}

function applyLocalEphemeralIsolation(
  agent: string | undefined,
  workdir: string,
  args: string[],
  env: Record<string, string | undefined>,
): void {
  const home = os.homedir();
  if (!home) return;

  if (agent === "opencode") {
    const candidates = [
      process.env.XDG_DATA_HOME?.trim()
        ? path.join(process.env.XDG_DATA_HOME.trim(), "opencode")
        : "",
      path.join(home, ".local", "share", "opencode"),
      process.env.LOCALAPPDATA?.trim()
        ? path.join(process.env.LOCALAPPDATA.trim(), "opencode")
        : "",
      process.env.APPDATA?.trim() ? path.join(process.env.APPDATA.trim(), "opencode") : "",
    ].filter(Boolean);
    const srcBase =
      candidates.find((c) => fs.existsSync(path.join(c, "auth.json"))) ??
      candidates.find((c) => fs.existsSync(c));
    const hadRealAuth = Boolean(srcBase && fs.existsSync(path.join(srcBase, "auth.json")));
    const ephemXdg = path.join(workdir, ".ephem-xdg-data");
    const ephemOpenCode = path.join(ephemXdg, "opencode");
    try {
      fs.mkdirSync(ephemOpenCode, { recursive: true });
      if (srcBase) {
        for (const name of ["auth.json", "mcp-auth.json"]) {
          linkOrCopyEntry(path.join(srcBase, name), path.join(ephemOpenCode, name));
        }
      }
      // Safety guard: never break user auth if real auth.json existed but could not be linked/copied
      if (!hadRealAuth || fs.existsSync(path.join(ephemOpenCode, "auth.json"))) {
        env.XDG_DATA_HOME = ephemXdg;
      }
    } catch {
      // ignore isolation failure and fall back cleanly
    }
    return;
  }

  if (agent === "antigravity") {
    const hasGeminiDir = args.some(
      (a) => a === "--gemini-dir" || a === "--gemini_dir" || a.startsWith("--gemini-dir=") || a.startsWith("--gemini_dir="),
    );
    if (hasGeminiDir) return;
    const candidates = [
      process.env.SNAP_USER_COMMON
        ? path.join(process.env.SNAP_USER_COMMON, ".gemini", "antigravity-cli")
        : "",
      path.join(home, "snap", "antigravity-cli", "common", ".gemini", "antigravity-cli"),
      path.join(home, ".gemini", "antigravity-cli"),
    ].filter(Boolean);
    const srcAppDir = candidates.find((c) => fs.existsSync(c));
    if (!srcAppDir) return;

    const ephemGemini = path.join(workdir, ".ephem-gemini");
    const ephemAppDir = path.join(ephemGemini, "antigravity-cli");
    try {
      fs.mkdirSync(ephemAppDir, { recursive: true });
      // Never copy OAuth tokens or installation_id into throwaway temp dirs;
      // require real symlinks so official `agy` updates its canonical token file in-place.
      for (const mustLink of ["antigravity-oauth-token", "installation_id"]) {
        const src = path.join(srcAppDir, mustLink);
        if (fs.existsSync(src)) {
          fs.symlinkSync(src, path.join(ephemAppDir, mustLink), "file");
        }
      }
      for (const entry of [
        "settings.json",
        "jetski_state.pbtxt",
        "builtin",
        "bin",
        "mcp",
      ]) {
        linkOrCopyEntry(path.join(srcAppDir, entry), path.join(ephemAppDir, entry));
      }
      args.push("--gemini-dir", ephemGemini);
    } catch {
      try {
        fs.rmSync(ephemGemini, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}
