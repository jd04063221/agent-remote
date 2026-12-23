#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runAcpStdioBridge } from "@agent-remote/acp-server";
import {
  compileConfiguredPermissionRules,
  getDefaultConfigPath,
  loadAgentRemoteConfig,
  STARTER_CONFIG_TOML,
} from "@agent-remote/core";
import { reduceRoom, type HiveRecord } from "@agent-remote/hive";
import {
  AgentRemoteHub,
  attachDriverSession,
  buildSpawnSpecForAgent,
  getDefaultDbPath,
  HubStore,
  probeCodexRateLimitsOverChannel,
} from "@agent-remote/hub-server";
import {
  parseAgyModelsOutput,
  type AgentKind,
  type ThinkingEffort,
} from "@agent-remote/protocol";
import {
  LocalToolEngine,
  McpJsonRpcHandler,
  PolicyEngine,
  WorkspaceSandbox,
  type PermissionMode,
} from "@agent-remote/tool-plane";
import { TailnetDirectClient } from "@agent-remote/transport";
import { runInteractiveChat } from "./chat.js";

const args = process.argv.slice(2);
const cmd = args[0] ?? "help";

function getCliVersion(): string {
  if (process.env.AGENT_REMOTE_VERSION?.trim()) {
    return process.env.AGENT_REMOTE_VERSION.trim();
  }
  try {
    const pkgPath = path.resolve(import.meta.dirname, "../package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      displayVersion?: string;
      version?: string;
    };
    if (pkg.displayVersion) return pkg.displayVersion;
    if (pkg.version) return pkg.version;
  } catch {
    // fallback below
  }
  return "0.1.5-e";
}

function shellQuotePosix(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function xmlEscape(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function parseBindHostPort(bind?: string): { host?: string; port?: number } {
  if (!bind?.trim()) return {};
  const trimmed = bind.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx === -1) return { host: trimmed };
  const h = trimmed.slice(0, idx).replace(/^\[|\]$/g, "");
  const p = Number(trimmed.slice(idx + 1));
  return {
    host: h || undefined,
    port: Number.isFinite(p) && p > 0 ? p : undefined,
  };
}

function getFlag(name: string, fallback?: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1]) return args[idx + 1];
  return fallback;
}

async function main(): Promise<void> {
  switch (cmd) {
    case "init": {
      const targetPath = getFlag("--path") ?? getDefaultConfigPath();
      const force = args.includes("--force");
      if (fs.existsSync(targetPath) && !force) {
        console.log(`Config already exists at ${targetPath} (pass --force to overwrite).`);
        break;
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, STARTER_CONFIG_TOML, "utf8");
      console.log(`Created starter config at ${targetPath}`);
      break;
    }

    case "threads": {
      const cfg = loadAgentRemoteConfig();
      const dbPath = getDefaultDbPath(getFlag("--db") ?? cfg.hub.db_path);
      const limit = Number(getFlag("--limit", "25"));
      const store = new HubStore(dbPath);
      try {
        const threads = store.listThreads().slice(0, limit);
        if (threads.length === 0) {
          console.log(`No saved threads in ${dbPath}`);
          break;
        }
        console.log(`Local Threads (${dbPath}):`);
        for (const t of threads) {
          const tokens = t.usage.mainInputTokens + t.usage.mainOutputTokens;
          const flags = [
            t.ephemeralRemote ? "incognito" : t.remoteSessionId ? "resumable" : "local-only",
            t.usage.exact ? `${tokens} tok (exact)` : `~${tokens} tok`,
          ].join(" | ");
          console.log(
            `  ${t.id}  ${t.profileId.padEnd(14)}  ${t.branch.padEnd(12)}  [${flags}]  ${t.title}`,
          );
        }
      } finally {
        store.close();
      }
      break;
    }

    case "chat": {
      const cfg = loadAgentRemoteConfig();
      const dbPath = getDefaultDbPath(getFlag("--db") ?? cfg.hub.db_path);
      const resumeThreadId = getFlag("--resume") ?? getFlag("--thread");
      const noSave = args.includes("--no-save");
      const ephemeralFlag = args.includes("--ephemeral") || args.includes("--incognito");

      let hostId: string | undefined;
      let profileKey = getFlag("--profile") ?? cfg.hub.default_profile;
      let endpoint = getFlag("--endpoint");
      let bearerToken = getFlag("--token");
      const keyFileFlag = getFlag("--key-file");
      let privateKeyPem = keyFileFlag ? fs.readFileSync(keyFileFlag, "utf8") : undefined;
      let agent = getFlag("--agent") as AgentKind | undefined;
      let remoteBin = getFlag("--remote-bin");
      let model = getFlag("--model");
      let effort = getFlag("--effort") as ThinkingEffort | undefined;
      let cwd = getFlag("--cwd");

      if (resumeThreadId) {
        const peekStore = new HubStore(dbPath);
        try {
          const existing = peekStore.getThread(resumeThreadId);
          if (!existing) {
            console.error(`Thread not found in ${dbPath}: ${resumeThreadId}`);
            process.exit(1);
          }
          hostId = existing.hostId;
          profileKey = profileKey ?? existing.profileId;
          const storedProf = peekStore.getProfile(existing.profileId);
          const storedHost = peekStore.getHost(existing.hostId);
          endpoint = endpoint ?? storedHost?.endpoint;
          bearerToken = bearerToken ?? storedHost?.bearerToken;
          privateKeyPem = privateKeyPem ?? storedHost?.privateKeyPem;
          agent = agent ?? storedProf?.agent;
          remoteBin = remoteBin ?? storedProf?.remoteBin;
          model = model ?? existing.model ?? storedProf?.defaultModel;
          effort = effort ?? existing.effort ?? storedProf?.defaultEffort;
          cwd = cwd ?? existing.worktreePath;
        } finally {
          peekStore.close();
        }
      }

      const prof = profileKey ? cfg.profiles[profileKey] : undefined;
      const host = prof ? cfg.hosts[prof.host] : hostId ? cfg.hosts[hostId] : undefined;
      endpoint = endpoint ?? host?.endpoint;
      if (!privateKeyPem) {
        privateKeyPem =
          host?.private_key_pem ??
          (host?.private_key_path ? fs.readFileSync(host.private_key_path, "utf8") : undefined) ??
          process.env.AGENT_REMOTE_PRIVATE_KEY;
      }

      if (!endpoint) {
        console.error(
          "Usage: ar chat [--resume <threadId>] [--profile <id> | --endpoint wss://<node>.ts.net/v1/ws] [--key-file <ed25519-privkey>] [--token <api-key>] [--agent antigravity] [--ephemeral]",
        );
        process.exit(1);
      }

      await runInteractiveChat({
        endpoint,
        bearerToken:
          bearerToken ?? host?.bearer_token ?? process.env.AGENT_REMOTE_TOKEN ?? process.env.AGENT_REMOTE_DEV_TOKEN,
        privateKeyPem,
        hostId: hostId ?? prof?.host,
        profileId: profileKey,
        agent: agent ?? prof?.agent ?? "antigravity",
        remoteBin: remoteBin ?? prof?.remote_bin,
        model: model ?? prof?.default_model,
        effort: effort ?? prof?.default_effort,
        mode: (getFlag("--mode") as PermissionMode | undefined) ?? cfg.permissions.default_mode,
        policyRules: compileConfiguredPermissionRules(cfg.permissions),
        cwd: cwd ?? process.cwd(),
        dbPath,
        noSave,
        resumeThreadId,
        title: getFlag("--title"),
        ephemeralRemote: ephemeralFlag ? true : resumeThreadId ? undefined : cfg.hub.ephemeral_remote,
      });
      break;
    }

    case "hub":
    case "ui": {
      const cfg = loadAgentRemoteConfig();
      const fromBind = parseBindHostPort(cfg.hub.bind);
      const port = Number(getFlag("--port") ?? fromBind.port ?? 3775);
      const host = getFlag("--host") ?? fromBind.host ?? "127.0.0.1";
      const dbPath = getDefaultDbPath(getFlag("--db") ?? cfg.hub.db_path);
      const webCandidates = [
        ...(process.env.AGENT_REMOTE_WEB_DIST ? [process.env.AGENT_REMOTE_WEB_DIST] : []),
        path.resolve(import.meta.dirname, "../web/dist"),
        path.resolve(import.meta.dirname, "../../web"),
        path.resolve(import.meta.dirname, "../../web/dist"),
      ];
      const webDistDir = webCandidates.find((p) => fs.existsSync(p)) ?? webCandidates[webCandidates.length - 1]!;

      if (!process.env.AGENT_REMOTE_VERSION) {
        process.env.AGENT_REMOTE_VERSION = getCliVersion();
      }
      const hub = new AgentRemoteHub({ dbPath, webDistDir });
      const info = await hub.listen(port, host);
      console.log(`agent-remote Hub running at ${info.url}`);
      console.log(`SQLite store: ${dbPath}`);
      console.log(`Authenticated Workbench URL (sets HttpOnly session cookie):`);
      console.log(`  ${info.authUrl}`);
      console.log(`Hub API Token (for CLI/manual unlock): ${info.authToken}`);
      if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
        console.warn(
          `[WARNING] Hub is bound to ${host}. Keep the Hub token secret and restrict access with a firewall or Tailscale/VPN.`,
        );
      }

      const shutdown = async () => {
        await hub.close();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      break;
    }

    case "acp": {
      const cfg = loadAgentRemoteConfig();
      const profileKey = getFlag("--profile") ?? cfg.hub.default_profile;
      const prof = profileKey ? cfg.profiles[profileKey] : undefined;
      const host = prof ? cfg.hosts[prof.host] : undefined;
      const endpoint = getFlag("--endpoint") ?? host?.endpoint;
      if (!endpoint) {
        console.error(
          "Usage: ar acp [--profile <id> | --endpoint wss://<node>.ts.net/v1/ws] [--token ...] [--agent antigravity|opencode|claude|codex|gemini|kiro|factory-droid] [--mode plan|default|accept-edits|auto|workspace-full|full-access]",
        );
        process.exit(1);
      }
      const agent = (getFlag("--agent") as AgentKind | undefined) ?? prof?.agent ?? "antigravity";
      const acpKeyFile = getFlag("--key-file");
      const acpPrivateKeyPem =
        (acpKeyFile ? fs.readFileSync(acpKeyFile, "utf8") : undefined) ??
        host?.private_key_pem ??
        (host?.private_key_path ? fs.readFileSync(host.private_key_path, "utf8") : undefined) ??
        process.env.AGENT_REMOTE_PRIVATE_KEY;
      await runAcpStdioBridge({
        endpoint,
        bearerToken:
          getFlag("--token") ??
          host?.bearer_token ??
          process.env.AGENT_REMOTE_TOKEN ??
          process.env.AGENT_REMOTE_DEV_TOKEN,
        privateKeyPem: acpPrivateKeyPem,
        agent,
        remoteBin: getFlag("--remote-bin") ?? prof?.remote_bin,
        defaultModel: getFlag("--model") ?? prof?.default_model,
        defaultEffort: (getFlag("--effort") as ThinkingEffort | undefined) ?? prof?.default_effort,
        defaultMode: (getFlag("--mode") as PermissionMode | undefined) ?? cfg.permissions.default_mode,
        policyRules: compileConfiguredPermissionRules(cfg.permissions),
        version: getCliVersion(),
        driverFactory: async (p) => {
          const built = buildSpawnSpecForAgent({
            sessionId: p.sessionId,
            hostId: prof?.host ?? "acp-remote",
            profileId: profileKey ?? p.agent,
            agent: p.agent,
            remoteBin: p.remoteBin,
            localWorkspaceRoot: p.cwd,
            model: p.defaultModel,
            effort: p.defaultEffort,
            ephemeralRemote: cfg.hub.ephemeral_remote,
            nativePlans: [],
          });
          const ch = await p.client.spawnSession(built.spawn);
          ch.setMcpHandler((rpcReq) => p.mcpHandler.handleRpc(rpcReq, { sessionId: p.sessionId }));
          const drv = await attachDriverSession({
            agent: p.agent,
            hostId: prof?.host ?? "acp-remote",
            profileId: profileKey ?? p.agent,
            sessionId: p.sessionId,
            channel: ch,
            toolEngine: p.toolEngine,
            model: p.defaultModel,
            effort: p.defaultEffort,
            ephemeralRemote: cfg.hub.ephemeral_remote,
            systemPromptAppend: built.systemPromptAppend,
            developerInstructions: built.developerInstructions,
          });
          return {
            channel: ch,
            initialCatalog: drv.getInitialCatalog?.(),
            session: {
              onEvent: (cb) => drv.onEvent(cb),
              prompt: async (text, opts) => {
                await drv.prompt(text, opts);
                return { stopReason: "end_turn" };
              },
              cancel: () => drv.cancel(),
            },
          };
        },
      });
      break;
    }

    case "exec": {
      const cfg = loadAgentRemoteConfig();
      const endpoint = getFlag("--endpoint");
      const prompt = getFlag("-p") ?? getFlag("--prompt");
      if (!endpoint || !prompt) {
        console.error(
          'Usage: ar exec --endpoint wss://<node>.ts.net/v1/ws -p "<prompt>" [--agent antigravity] [--model ...] [--effort high] [--mode plan|default|accept-edits|auto|workspace-full|full-access] [--key-file <ed25519-privkey>] [--token <api-key>] [--cwd .] [--output-format text|json]',
        );
        process.exit(1);
      }
      const agent = (getFlag("--agent", "antigravity") as AgentKind);
      const cwd = path.resolve(getFlag("--cwd", process.cwd())!);
      const format = getFlag("--output-format", "text");
      const model = getFlag("--model");
      const effort = getFlag("--effort") as ThinkingEffort | undefined;
      const execKeyFile = getFlag("--key-file");
      const execPrivateKeyPem =
        (execKeyFile ? fs.readFileSync(execKeyFile, "utf8") : undefined) ??
        process.env.AGENT_REMOTE_PRIVATE_KEY;

      const client = new TailnetDirectClient({
        hostId: "exec",
        endpoint,
        bearerToken:
          getFlag("--token") ?? process.env.AGENT_REMOTE_TOKEN ?? process.env.AGENT_REMOTE_DEV_TOKEN,
        privateKeyPem: execPrivateKeyPem,
        autoReconnect: false,
      });
      await client.connect();

      const sessionId = `exec_${crypto.randomBytes(4).toString("hex")}`;
      // Honor configured default_mode (defaults to safe `default`) and permission rules
      // rather than silently escalating headless exec to `workspace-full`.
      const execMode = (getFlag("--mode") as PermissionMode | undefined) ?? cfg.permissions.default_mode;
      const engine = new LocalToolEngine({
        sandbox: new WorkspaceSandbox({
          workspaceRoot: cwd,
          allowOutsideWorkspace: execMode === "full-access",
        }),
        policy: new PolicyEngine({
          mode: execMode,
          rules: compileConfiguredPermissionRules(cfg.permissions),
        }),
      });
      const mcp = new McpJsonRpcHandler(engine);

      const built = buildSpawnSpecForAgent({
        sessionId,
        hostId: "exec",
        profileId: agent,
        agent,
        remoteBin: getFlag("--remote-bin"),
        localWorkspaceRoot: cwd,
        model,
        effort,
        nativePlans: [],
      });

      const ch = await client.spawnSession(built.spawn);
      ch.setMcpHandler((req) => mcp.handleRpc(req, { sessionId }));

      const driver = await attachDriverSession({
        agent,
        hostId: "exec",
        profileId: agent,
        sessionId,
        channel: ch,
        toolEngine: engine,
        model,
        effort,
        systemPromptAppend: built.systemPromptAppend,
        developerInstructions: built.developerInstructions,
      });

      let fullText = "";
      driver.onEvent((ev) => {
        if (ev.type === "text_delta" && ev.text) {
          fullText += ev.text;
          if (format === "text") process.stdout.write(ev.text);
        }
      });

      await driver.prompt(prompt, { model, effort });
      if (format === "json") {
        console.log(JSON.stringify({ ok: true, agent, model, effort, text: fullText }, null, 2));
      } else {
        process.stdout.write("\n");
      }
      ch.kill();
      client.close();
      break;
    }

    case "doctor": {
      const endpoint = getFlag("--endpoint");
      if (!endpoint) {
        console.error("Usage: ar doctor --endpoint wss://<node>.ts.net/v1/ws [--token ...]");
        process.exit(1);
      }
      const client = new TailnetDirectClient({
        hostId: "doctor",
        endpoint,
        bearerToken: getFlag("--token", process.env.AGENT_REMOTE_DEV_TOKEN),
        autoReconnect: false,
      });
      const ack = await client.connect();
      const rtt = await client.ping();
      const probe = await client.probe();
      console.log(
        `Node: ${ack.hostname} (${ack.os}/${ack.arch}) v${ack.nodeVersion} | RTT: ${rtt}ms | Peer: ${ack.peerUser ?? "n/a"}`,
      );
      console.log(`Sessions: ${probe.activeSessions}/${probe.maxSessions}`);
      const featList = Object.entries(probe.features ?? {})
        .filter(([, v]) => Number(v) >= 1)
        .map(([k]) => k)
        .join(", ");
      console.log(
        `Protocol: v${probe.protocolVersion ?? 1} | Features: ${featList || "base"}`,
      );
      for (const a of probe.agents) {
        console.log(
          `  ${a.installed ? "✓" : "✗"} ${a.agent.padEnd(14)} (${a.binary}) ${a.installed ? a.version || a.binaryPath : "not installed"}`,
        );
      }
      client.close();
      break;
    }

    case "models": {
      const endpoint = getFlag("--endpoint");
      const agent = getFlag("--agent", "antigravity")!;
      const remoteBin = getFlag("--remote-bin");
      if (!endpoint) {
        console.error(
          "Usage: ar models --endpoint wss://<node>.ts.net/v1/ws [--agent antigravity] [--remote-bin /snap/bin/agy] [--token ...]",
        );
        process.exit(1);
      }
      const client = new TailnetDirectClient({
        hostId: "models",
        endpoint,
        bearerToken: getFlag("--token", process.env.AGENT_REMOTE_DEV_TOKEN),
        autoReconnect: false,
      });
      await client.connect();
      const raw = await client.discoverCatalogRaw(agent, remoteBin);
      client.close();
      if (raw.error) {
        console.error("Catalog probe error:", raw.error);
        if (raw.rawOutput?.trim()) {
          console.error(raw.rawOutput.trim());
        }
        process.exit(1);
      }
      if (agent === "antigravity") {
        const parsed = parseAgyModelsOutput(raw.rawOutput);
        if (parsed.length === 0 && raw.rawOutput?.trim()) {
          console.log(raw.rawOutput.trim());
        } else {
          for (const m of parsed) {
            console.log(
              `${m.id.padEnd(32)} ${m.displayName.padEnd(28)} efforts=[${m.capabilities.supportedEfforts.join(",")}]`,
            );
          }
        }
      } else {
        console.log(raw.rawOutput);
      }
      break;
    }

    case "quota": {
      const cfg = loadAgentRemoteConfig();
      const profileKey = getFlag("--profile");
      const prof = profileKey ? cfg.profiles[profileKey] : undefined;
      const host = prof ? cfg.hosts[prof.host] : undefined;
      const endpoint = getFlag("--endpoint") ?? host?.endpoint;
      const agent = getFlag("--agent") ?? prof?.agent ?? "antigravity";
      const remoteBin = getFlag("--remote-bin") ?? prof?.remote_bin;
      if (!endpoint) {
        console.error(
          "Usage: ar quota [--profile <id> | --endpoint wss://<node>.ts.net/v1/ws] [--agent claude|codex|opencode|antigravity] [--token ...]",
        );
        process.exit(1);
      }
      const client = new TailnetDirectClient({
        hostId: prof?.host ?? "quota",
        endpoint,
        bearerToken: getFlag("--token") ?? host?.bearer_token ?? process.env.AGENT_REMOTE_DEV_TOKEN,
        autoReconnect: false,
      });
      await client.connect();
      let q;
      if (agent === "codex") {
        const sid = `quota-codex-${crypto.randomBytes(3).toString("hex")}`;
        const ch = await client.spawnSession({
          sessionId: sid,
          agent: "codex",
          command: remoteBin ?? "codex",
          args: ["app-server", "-c", 'sandbox_mode="read-only"', "-c", "ephemeral=true"],
          env: {},
          ephemeralFiles: {},
          enableMcpBridge: false,
        });
        try {
          q = await probeCodexRateLimitsOverChannel({
            hostId: prof?.host ?? "quota",
            profileId: profileKey ?? "codex",
            sessionId: sid,
            channel: ch,
          });
        } finally {
          ch.kill();
        }
      } else {
        q = await client.fetchQuota(agent, remoteBin);
      }
      console.log(`Agent: ${q.agent} | Available: ${q.available} | Source: ${q.source}${q.planTier ? ` | Tier: ${q.planTier}` : ""}`);
      for (const w of q.windows) {
        const val =
          w.remainingAmount ??
          (w.remainingPercent !== undefined ? `${w.remainingPercent.toFixed(1)}% remaining` : "n/a");
        console.log(`  - ${w.label}: ${val}${w.resetsAt ? ` (resets ${w.resetsAt})` : ""}`);
      }
      if (q.note) console.log(`Note: ${q.note}`);
      client.close();
      break;
    }

    case "node": {
      const sub = args[1];
      if (sub === "deploy-script") {
        const portRaw = getFlag("--port", "19420")!;
        if (!/^\d{1,5}$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
          console.error(`Invalid --port: ${portRaw}`);
          process.exit(1);
        }
        const port = portRaw;
        const auth = getFlag("--auth", "tailscale-serve")!;
        const allowedAuthModes = new Set(["tailscale-serve", "tailscaled-whois", "pubkey", "token", "dev-token"]);
        if (!allowedAuthModes.has(auth)) {
          console.error(`Invalid --auth mode: ${auth}`);
          process.exit(1);
        }
        // Safe-by-default loopback bind; pass --listen-host 0.0.0.0 explicitly for LAN/OpenVPN deployments.
        const listenHost = getFlag("--listen-host", "127.0.0.1")!;
        if (!/^[a-zA-Z0-9.:_-]+$/.test(listenHost)) {
          console.error(`Invalid --listen-host: ${listenHost}`);
          process.exit(1);
        }
        const targetOs = getFlag("--os", "linux")!;
        const runUser = getFlag("--user");
        if (runUser && !/^[a-zA-Z0-9._-]+$/.test(runUser)) {
          console.error(`Invalid --user: ${runUser}`);
          process.exit(1);
        }
        const allowedUsers = getFlag("--allowed-users");
        const workBaseDir = getFlag("--work-base-dir");
        const isTokenAuth = auth === "token" || auth === "dev-token";
        const generatedToken = isTokenAuth
          ? (getFlag("--token") ?? `ar_sk_${crypto.randomBytes(32).toString("base64url")}`)
          : undefined;

        const extraFlags = [
          allowedUsers ? `--allowed-users ${shellQuotePosix(allowedUsers)}` : "",
          workBaseDir ? `--work-base-dir ${shellQuotePosix(workBaseDir)}` : "",
        ]
          .filter(Boolean)
          .join(" ");

        if (targetOs === "macos" || targetOs === "darwin") {
          const xmlExtraArgs = [
            ...(allowedUsers
              ? [`    <string>--allowed-users</string>`, `    <string>${xmlEscape(allowedUsers)}</string>`]
              : []),
            ...(workBaseDir
              ? [`    <string>--work-base-dir</string>`, `    <string>${xmlEscape(workBaseDir)}</string>`]
              : []),
          ].join("\n");
          const envFileSetup = isTokenAuth
            ? `umask 077\ncat <<'ENVEOF' > "$HOME/.config/agent-remote/node.env"\nAGENT_REMOTE_TOKEN=${generatedToken}\nENVEOF\nchmod 600 "$HOME/.config/agent-remote/node.env"\n`
            : "";
          console.log(`#!/usr/bin/env bash
set -euo pipefail
# Run on your remote macOS host (as the logged-in user who authenticated agy/claude/codex)
# after copying agent-remote-node-darwin-* to /usr/local/bin/agent-remote-node
# Note: defaults to --listen 127.0.0.1:${port}; re-run deploy-script with --listen-host 0.0.0.0 for LAN/VPN.
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/agent-remote" "$HOME/.config/agent-remote"
chmod 700 "$HOME/.config/agent-remote"
${envFileSetup}cat <<EOF > "$HOME/Library/LaunchAgents/io.agent-remote.node.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.agent-remote.node</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/agent-remote-node</string>
    <string>--listen</string>
    <string>${xmlEscape(listenHost)}:${port}</string>
    <string>--auth-mode</string>
    <string>${xmlEscape(auth)}</string>
${xmlExtraArgs ? xmlExtraArgs + "\n" : ""}  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.local/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$HOME/Library/Logs/agent-remote/node.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>$HOME/Library/Logs/agent-remote/node.stderr.log</string>
</dict>
</plist>
EOF
launchctl unload "$HOME/Library/LaunchAgents/io.agent-remote.node.plist" 2>/dev/null || true
launchctl load -w "$HOME/Library/LaunchAgents/io.agent-remote.node.plist"
${auth === "tailscale-serve" ? `tailscale serve --bg http://127.0.0.1:${port}` : auth === "pubkey" ? `# Append client public keys (one per line) to ~/.config/agent-remote/authorized_keys (hot-reloaded automatically)` : `# Bearer token saved in ~/.config/agent-remote/node.env (chmod 600)`}
echo "Done! Connect via ${auth === "tailscale-serve" ? "wss://<your-mac>.<your-tailnet>.ts.net/v1/ws" : `ws://<lan-or-vpn-ip>:${port}/v1/ws`}"
`);
          break;
        }

        const systemdEnvFileSetup = isTokenAuth
          ? `umask 077\ncat <<'ENVEOF' | sudo tee "\${RUN_HOME}/.config/agent-remote/node.env" >/dev/null\nAGENT_REMOTE_TOKEN=${generatedToken}\nENVEOF\nsudo chown "\${RUN_USER}:\${RUN_USER}" "\${RUN_HOME}/.config/agent-remote/node.env"\nsudo chmod 600 "\${RUN_HOME}/.config/agent-remote/node.env"\n`
          : "";
        const systemdEnvLine = isTokenAuth
          ? `EnvironmentFile=\${RUN_HOME}/.config/agent-remote/node.env\n`
          : "";
        console.log(`#!/usr/bin/env bash
set -euo pipefail
# Run on your remote Linux server after copying agent-remote-node-linux-* to /usr/local/bin/agent-remote-node
# Runs under the same user account that logged in to agy / claude / codex so OAuth credentials and /snap/bin are accessible.
# Note: defaults to --listen 127.0.0.1:${port}; pass --listen-host 0.0.0.0 explicitly for LAN/VPN.
RUN_USER=${runUser ? shellQuotePosix(runUser) : `"${"${SUDO_USER:-$(whoami)}"}"`}
RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"
mkdir -p "\${RUN_HOME}/.config/agent-remote"
chmod 700 "\${RUN_HOME}/.config/agent-remote"
${systemdEnvFileSetup}cat <<EOF | sudo tee /etc/systemd/system/agent-remote-node.service
[Unit]
Description=agent-remote Remote Node
After=network-online.target

[Service]
Type=simple
User=\${RUN_USER}
Environment="HOME=\${RUN_HOME}"
Environment="PATH=\${RUN_HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
${systemdEnvLine}ExecStart=/usr/local/bin/agent-remote-node --listen ${listenHost}:${port} --auth-mode ${auth}${extraFlags ? " " + extraFlags : ""}
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now agent-remote-node
${auth === "tailscale-serve" ? `sudo tailscale serve --bg http://127.0.0.1:${port}` : auth === "pubkey" ? `# Append client public keys (one per line) to \${RUN_HOME}/.config/agent-remote/authorized_keys (hot-reloaded automatically)` : `# Bearer token saved in \${RUN_HOME}/.config/agent-remote/node.env (chmod 600)`}
echo "Done! Connect via ${auth === "tailscale-serve" ? "wss://<your-host>.<your-tailnet>.ts.net/v1/ws" : `ws://<lan-or-vpn-ip>:${port}/v1/ws`}"
`);
        break;
      }
      console.error("Usage: ar node deploy-script [--os linux|macos] [--user <user>] [--port 19420] [--listen-host 0.0.0.0|127.0.0.1] [--auth tailscale-serve|tailscaled-whois|pubkey|token] [--allowed-users <csv>] [--work-base-dir <dir>]");
      process.exit(1);
    }

    case "search": {
      const cfg = loadAgentRemoteConfig();
      const dbPath = getDefaultDbPath(getFlag("--db") ?? cfg.hub.db_path);
      const query = args.slice(1).filter((a, i, arr) => {
        if (a.startsWith("--")) return false;
        const prev = arr[i - 1];
        if (prev && ["--thread", "--kind", "--limit", "--offset", "--db"].includes(prev)) return false;
        return true;
      }).join(" ").trim();
      if (!query) {
        console.error(
          'Usage: ar search "<query>" [--thread <id>] [--kind <kind>] [--limit 20] [--offset 0] [--db <sqlite>]',
        );
        process.exit(1);
      }
      const store = new HubStore(dbPath);
      try {
        const hits = store.searchEvents(query, {
          threadId: getFlag("--thread"),
          kind: getFlag("--kind"),
          limit: Number(getFlag("--limit", "20")),
          offset: Number(getFlag("--offset", "0")),
        });
        if (hits.length === 0) {
          console.log(`No matches for "${query}" in ${dbPath}`);
          break;
        }
        for (const h of hits) {
          console.log(`[${h.threadId} #${h.eventId} ${h.kind}] ${h.snippet}`);
        }
      } finally {
        store.close();
      }
      break;
    }

    case "hive": {
      const cfg = loadAgentRemoteConfig();
      const dbPath = getDefaultDbPath(getFlag("--db") ?? cfg.hub.db_path);
      const sub = args[1] ?? "list";
      const store = new HubStore(dbPath);
      try {
        if (sub === "list") {
          const rooms = store.listHiveRoomMetas(false);
          if (rooms.length === 0) {
            console.log(`No Hive rooms in ${dbPath}`);
            break;
          }
          console.log(`Hive Rooms (${dbPath}):`);
          for (const rm of rooms) {
            const state = reduceRoom(store.listHiveRecords<HiveRecord>(rm.id).map((r) => r.record));
            const done = state.tasks.filter((t) => t.state === "done").length;
            console.log(
              `  ${rm.id}  [${rm.each ? "each" : "collab"}${rm.paused ? " paused" : ""}]  ${done}/${state.tasks.length} tasks  ${rm.turnsSinceHuman}/${rm.relayBudget} turns  ${state.title || rm.title}`,
            );
          }
          break;
        }
        if (sub === "show") {
          const roomId = args[2];
          if (!roomId) {
            console.error("Usage: ar hive show <roomId> [--db <sqlite>]");
            process.exit(1);
          }
          const meta = store.getHiveRoomMeta(roomId);
          if (!meta) {
            console.error(`Hive room not found: ${roomId}`);
            process.exit(1);
          }
          const state = reduceRoom(store.listHiveRecords<HiveRecord>(roomId).map((r) => r.record));
          console.log(`Room: ${meta.id} — ${state.title || meta.title}`);
          console.log(`Mode: ${state.each ? "each" : "collab"} | Paused: ${state.paused} | Turns: ${meta.turnsSinceHuman}/${meta.relayBudget}`);
          console.log(`Seats (${state.seats.length}):`);
          for (const s of state.seats) {
            console.log(`  ${s.id}  ${(s.name ?? s.label ?? s.agent).padEnd(12)}  ${s.agent}@${s.node}  mode=${s.mode ?? "default"}`);
          }
          console.log(`Tasks (${state.tasks.length}):`);
          for (const t of state.tasks) {
            console.log(`  [${t.state}] ${t.id} ${t.title}${t.seat ? ` (${t.seat})` : ""}`);
          }
          if (state.asks.length > 0) {
            console.log(`Asks (${state.asks.length}):`);
            for (const a of state.asks) {
              console.log(`  ${a.id} [${a.answeredBy ? `answered by ${a.answeredBy}` : "pending"}] ${a.title}`);
            }
          }
          console.log(`Recent Messages (${Math.min(10, state.messages.length)}/${state.messages.length}):`);
          for (const m of state.messages.slice(-10)) {
            console.log(`  ${m.by}: ${m.text.replace(/\s+/g, " ").slice(0, 140)}`);
          }
          break;
        }
        console.error("Usage: ar hive <list|show <roomId>> [--db <sqlite>]");
        process.exit(1);
      } finally {
        store.close();
      }
      break;
    }

    case "--version":
    case "-v":
    case "version": {
      console.log(`agent-remote (ar) v${getCliVersion()}`);
      break;
    }

    default:
      console.log(`agent-remote (ar) v${getCliVersion()}

Commands:
  ar init [--path <toml>] [--force]            Create starter ~/.config/agent-remote/config.toml
  ar ui [--port 3775] [--host 127.0.0.1]       Start Local Hub + t3code-style Web Workbench
  ar chat [--resume <id> | --profile <id>]     Interactive chat (shared local SQLite + --ephemeral)
  ar threads [--limit 25] [--db <sqlite>]      List locally persisted threads shared by CLI & Web
  ar search "<query>" [--thread <id>]          Full-text search local thread history (FTS5)
  ar hive <list|show <roomId>> [--db <sqlite>] Inspect persisted Hive collaboration rooms
  ar hub [--port 3775] [--db <sqlite>]         Start Local Hub Server
  ar exec --endpoint <ws> -p "<prompt>"        Headless remote execution with local tools
  ar acp --endpoint <ws> [options]             Run standard ACP stdio bridge (Zed/JetBrains)
  ar doctor --endpoint <ws> [--token ...]      Probe remote Tailnet node & all 7 CLIs
  ar models --endpoint <ws> [--agent agy]      Fetch live remote model & effort catalog
  ar quota [--profile <id> | --endpoint <ws>]  Query remote remaining quota / balance (incl. Codex)
  ar node deploy-script [--port 19420]         Generate remote systemd + tailscale serve script
`);
  }
}

// Last-resort handlers for every `ar` subcommand: an unhandled rejection or uncaught exception
// must be reported, never take down a Hub or an interactive session silently.
process.on("unhandledRejection", (reason) => {
  console.error("[agent-remote] Unhandled rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[agent-remote] Uncaught exception:", err);
});

void main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
