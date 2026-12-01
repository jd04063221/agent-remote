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

    let direct: LocalSpawnPlan;
    try {
      direct = resolveLocalDirectSpawn(options.command, launchArgs, launchEnv);
    } catch (err) {
      // A refused wrapper must not leave an empty ar-local-sess-* directory behind.
      this.cleanupWorkdir();
      throw err;
    }
    this.proc = spawn(direct.bin, direct.args, {
      cwd: this.workdir,
      env: direct.env,
      shell: false,
      windowsHide: true,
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
 * Resolves a local CLI command so it ALWAYS spawns with `shell: false` and no shell interpreter in
 * between, which rules out Windows `cmd.exe` metacharacter/argument injection (a model name such
 * as `sonnet&calc`): arguments reach the program as a plain argv, never as a command line.
 * - `.js`/`.cjs`/`.mjs` scripts execute via the current Node runtime directly on all platforms.
 * - On Windows, npm/pnpm `.cmd` shims are parsed to the real target: `node <script.js>` for Node
 *   packages, or the packaged `.exe` for native ones.
 * - Any other `.cmd`/`.bat` wrapper cannot run without cmd.exe, so it is refused with a message
 *   telling the user to point the profile at the real executable instead.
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
    const shim = parseWindowsCmdShim(target);
    if (shim?.kind === "node") {
      return nodeRuntimePlan(shim.path, args, env);
    }
    if (shim?.kind === "exe") {
      return { bin: shim.path, args, env };
    }
    // Running an arbitrary batch file needs cmd.exe, whose parser re-interprets every argument
    // (`&`, `|`, `%VAR%`, `!`...). Quoting cannot make that fully safe, so refuse instead.
    throw new Error(
      `Cannot run "${target}": it is a Windows .cmd/.bat wrapper that is not an npm/pnpm shim, ` +
        `and running it would require cmd.exe to re-parse the agent arguments. ` +
        `Point the profile's binary at the real .exe, or at the Node entry script (.js/.cjs/.mjs).`,
    );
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

/** What a standard npm/pnpm/yarn `.cmd` shim launches once its wrapper boilerplate is stripped. */
interface WinShimTarget {
  kind: "node" | "exe";
  path: string;
}

function parseWindowsCmdShim(cmdPath: string): WinShimTarget | undefined {
  try {
    const content = fs.readFileSync(cmdPath, "utf8");
    const dir = path.dirname(cmdPath);
    const resolveEntry = (relative: string): string | undefined => {
      const entry = path.resolve(dir, relative.replaceAll("\\", path.sep));
      return fs.existsSync(entry) ? entry : undefined;
    };
    // Node packages: `"%dp0%\node_modules\...\cli.js"` or `"%~dp0\..\cli.js"`
    const nodeMatch = /"%~?dp0%?[\\/]([^"\r\n]+?\.(?:c|m)?js)"/i.exec(content);
    if (nodeMatch?.[1]) {
      const script = resolveEntry(nodeMatch[1]);
      return script ? { kind: "node", path: script } : undefined;
    }
    // Native packages: the shim runs the packaged binary and forwards `%*`. Requiring `%*` keeps
    // the `IF EXIST "%dp0%\node.exe"` probe of Node shims from being mistaken for the target.
    const exeMatch = /"%~?dp0%?[\\/]([^"\r\n]+?\.exe)"\s+%\*/i.exec(content);
    if (exeMatch?.[1]) {
      const exe = resolveEntry(exeMatch[1]);
      return exe ? { kind: "exe", path: exe } : undefined;
    }
    return undefined;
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
