import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AgentRemoteHub } from "./hub.js";
import { HubStore } from "./store.js";

const GO_NODE_BIN = path.resolve(
  import.meta.dirname,
  process.platform === "win32"
    ? "../../remote-node/bin/agent-remote-node.exe"
    : "../../remote-node/bin/agent-remote-node",
);

/**
 * Integration coverage below needs the compiled Go node (`make go-build`). Without it the
 * assertions cannot run, so they are reported as SKIPPED rather than silently passing.
 * Set `AGENT_REMOTE_REQUIRE_GO_E2E=1` (CI) to turn a missing binary into a hard failure.
 */
const GO_NODE_AVAILABLE = fs.existsSync(GO_NODE_BIN);
if (!GO_NODE_AVAILABLE) {
  if (process.env.AGENT_REMOTE_REQUIRE_GO_E2E === "1") {
    throw new Error(
      `AGENT_REMOTE_REQUIRE_GO_E2E=1 but ${GO_NODE_BIN} is missing; run \`make go-build\` first.`,
    );
  }
  console.warn(
    `[skip] ${GO_NODE_BIN} not built: Go remote-node integration assertions are skipped (run \`make go-build\`).`,
  );
}

const NO_CONFIG = path.join(os.tmpdir(), "agent-remote-nonexistent-test-config.toml");

async function waitForHealthz(port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch {
      // retry until node finishes startup
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for agent-remote-node on port ${port}`);
}

describe("AgentRemoteHub + Go remote-node live integration", () => {
  let nodeProc: ChildProcess | undefined;
  let hub: AgentRemoteHub;
  let hubUrl: string;
  let hubToken: string;
  const nodePort = 19491;
  const devToken = "hub-integration-secret";

  const authJson = () => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${hubToken}`,
  });
  const authOnly = () => ({ Authorization: `Bearer ${hubToken}` });

  beforeAll(async () => {
    if (GO_NODE_AVAILABLE) {
      nodeProc = spawn(
        GO_NODE_BIN,
        [
          "--listen",
          `127.0.0.1:${nodePort}`,
          "--auth-mode",
          "dev-token",
          "--dev-token",
          devToken,
        ],
        { stdio: "ignore" },
      );
      await waitForHealthz(nodePort);
    }

    hub = new AgentRemoteHub({ dbPath: ":memory:", configPath: NO_CONFIG });
    const started = await hub.listen(0, "127.0.0.1");
    hubUrl = started.url;
    hubToken = started.authToken;
  }, 120_000);

  afterAll(async () => {
    await hub?.close();
    nodeProc?.kill("SIGTERM");
  }, 120_000);

  it("manages hosts, profiles, subagent blueprints, and connects to real Go remote-node", async () => {
    // 1. Register host & profile via REST API
    const hostRes = await fetch(`${hubUrl}/api/hosts`, {
      method: "POST",
      headers: authJson(),
      body: JSON.stringify({
        id: "test-vps",
        name: "Test Tailnet Node",
        transport: "tailnet-direct",
        endpoint: `ws://127.0.0.1:${nodePort}/v1/ws`,
        authMode: "dev-token",
        bearerToken: devToken,
        maxSessions: 6,
      }),
    });
    expect(hostRes.status).toBe(200);

    const profRes = await fetch(`${hubUrl}/api/profiles`, {
      method: "POST",
      headers: authJson(),
      body: JSON.stringify({
        id: "test-agy",
        name: "Antigravity @ Test Node",
        hostId: "test-vps",
        agent: "antigravity",
        remoteBin: "agy",
        defaultEffort: "high",
      }),
    });
    expect(profRes.status).toBe(200);

    // 2. Verify default blueprints seeded
    const stateRes = await fetch(`${hubUrl}/api/state`, { headers: authOnly() });
    const state = (await stateRes.json()) as {
      hosts: Array<{ id: string }>;
      profiles: Array<{ id: string }>;
      blueprints: Array<{ name: string }>;
    };
    expect(state.hosts.some((h) => h.id === "test-vps")).toBe(true);
    expect(state.profiles.some((p) => p.id === "test-agy")).toBe(true);
    expect(state.blueprints.map((b) => b.name)).toContain("explorer");

    // 3. Connect & probe live Go remote-node if built
    if (nodeProc) {
      const probeRes = await fetch(`${hubUrl}/api/hosts/test-vps/probe`, {
        method: "POST",
        headers: authOnly(),
      });
      expect(probeRes.status).toBe(200);
      const probeBody = (await probeRes.json()) as {
        ok: boolean;
        probe: { agents: Array<{ agent: string; installed: boolean }> };
        state: { hosts: Array<{ id: string; connected: boolean; rttMs?: number }> };
      };
      expect(probeBody.ok).toBe(true);
      expect(probeBody.probe.agents.some((a) => a.agent === "antigravity")).toBe(true);
      const liveHost = probeBody.state.hosts.find((h) => h.id === "test-vps");
      expect(liveHost?.connected).toBe(true);
      expect(typeof liveHost?.rttMs).toBe("number");
    }

    // 4. Normalizes endpoint URL, surfaces error on bad token, evicts stale client on edit, and cascades on delete
    const badHostRes = await fetch(`${hubUrl}/api/hosts`, {
      method: "POST",
      headers: authJson(),
      body: JSON.stringify({
        id: "edit-vps",
        name: "Editable Node",
        transport: "tailnet-direct",
        endpoint: `http://127.0.0.1:${nodePort}/healthz`,
        authMode: "dev-token",
        bearerToken: "wrong-token",
        maxSessions: 4,
      }),
    });
    expect(badHostRes.status).toBe(200);
    const badHostJson = (await badHostRes.json()) as { host: { endpoint: string } };
    expect(badHostJson.host.endpoint).toBe(`ws://127.0.0.1:${nodePort}/v1/ws`);

    await fetch(`${hubUrl}/api/profiles`, {
      method: "POST",
      headers: authJson(),
      body: JSON.stringify({
        id: "edit-prof",
        name: "Temp Profile",
        hostId: "edit-vps",
        agent: "antigravity",
      }),
    });

    if (nodeProc) {
      const failProbe = await fetch(`${hubUrl}/api/hosts/edit-vps/probe`, {
        method: "POST",
        headers: authOnly(),
      });
      expect(failProbe.status).toBe(500);
      const errState = (await (
        await fetch(`${hubUrl}/api/state`, { headers: authOnly() })
      ).json()) as {
        hosts: Array<{ id: string; connected: boolean; lastError?: string }>;
      };
      const failingHost = errState.hosts.find((h) => h.id === "edit-vps");
      expect(failingHost?.connected).toBe(false);
      expect(failingHost?.lastError).toMatch(/HTTP 401/);

      // Edit host with correct token -> stale client evicted, probe succeeds & clears lastError
      const fixRes = await fetch(`${hubUrl}/api/hosts`, {
        method: "POST",
        headers: authJson(),
        body: JSON.stringify({
          id: "edit-vps",
          name: "Editable Node",
          transport: "tailnet-direct",
          endpoint: `http://127.0.0.1:${nodePort}`,
          authMode: "dev-token",
          bearerToken: devToken,
          maxSessions: 4,
        }),
      });
      expect(fixRes.status).toBe(200);
      const fixedProbe = await fetch(`${hubUrl}/api/hosts/edit-vps/probe`, {
        method: "POST",
        headers: authOnly(),
      });
      expect(fixedProbe.status).toBe(200);
      const fixedJson = (await fixedProbe.json()) as {
        state: { hosts: Array<{ id: string; connected: boolean; lastError?: string }> };
      };
      const okHost = fixedJson.state.hosts.find((h) => h.id === "edit-vps");
      expect(okHost?.connected).toBe(true);
      expect(okHost?.lastError).toBeUndefined();
    }

    // Delete host cascades its profiles
    const delRes = await fetch(`${hubUrl}/api/hosts/edit-vps`, {
      method: "DELETE",
      headers: authOnly(),
    });
    expect(delRes.status).toBe(200);
    const afterDel = (await delRes.json()) as {
      ok: boolean;
      state: { hosts: Array<{ id: string }>; profiles: Array<{ id: string }> };
    };
    expect(afterDel.state.hosts.some((h) => h.id === "edit-vps")).toBe(false);
    expect(afterDel.state.profiles.some((p) => p.id === "edit-prof")).toBe(false);
  }, 60_000);

  it("closes immediately with open HTTP Keep-Alive & WebSocket clients and releases the port for instant rebind", async () => {
    const hub1 = new AgentRemoteHub({ dbPath: ":memory:", configPath: NO_CONFIG });
    const started1 = await hub1.listen(0, "127.0.0.1");

    // 1. Hold an open HTTP/1.1 Keep-Alive connection + open /ws UI socket (simulating Electron renderer)
    const keepAliveAgent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `${started1.url}/api/state`,
        { agent: keepAliveAgent, headers: { Authorization: `Bearer ${started1.authToken}` } },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
    });

    const uiWs = new WebSocket(`ws://127.0.0.1:${started1.port}/ws`, {
      headers: { Authorization: `Bearer ${started1.authToken}` },
    });
    await new Promise<void>((resolve, reject) => {
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });

    // 2. Verify a conflicting listen() on the same port rejects cleanly with EADDRINUSE
    const conflictHub = new AgentRemoteHub({ dbPath: ":memory:", configPath: NO_CONFIG });
    await expect(conflictHub.listen(started1.port, "127.0.0.1")).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    await conflictHub.close();

    // 3. Close hub1: must NOT hang on keep-alive or WS sockets and must free the exact port right away
    const t0 = Date.now();
    await hub1.close();
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(1000);

    keepAliveAgent.destroy();
    uiWs.terminate();

    // 4. Immediately rebind the exact same port with a brand-new Hub
    const hub2 = new AgentRemoteHub({ dbPath: ":memory:", configPath: NO_CONFIG });
    const started2 = await hub2.listen(started1.port, "127.0.0.1");
    expect(started2.port).toBe(started1.port);
    await hub2.close();
  });

  it.skipIf(!GO_NODE_AVAILABLE)("authenticates live against Go remote-node using Ed25519 pubkey auth with hot-reloaded authorized_keys", async () => {

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-pubkey-test-"));
    const authKeysFile = path.join(tmpDir, "authorized_keys");
    fs.writeFileSync(authKeysFile, "# initially empty\n", "utf8");
    const pkPort = 19493;

    const pkNode = spawn(
      GO_NODE_BIN,
      [
        "--listen",
        `127.0.0.1:${pkPort}`,
        "--auth-mode",
        "pubkey",
        "--authorized-keys-file",
        authKeysFile,
      ],
      { stdio: "ignore" },
    );

    try {
      await waitForHealthz(pkPort);

      // 1. Verify API key & Ed25519 keygen endpoints
      const tokRes = await fetch(`${hubUrl}/api/auth/keygen`, {
        method: "POST",
        headers: authJson(),
        body: JSON.stringify({ type: "token" }),
      });
      expect(tokRes.status).toBe(200);
      const tokBody = (await tokRes.json()) as { token: string };
      expect(tokBody.token).toMatch(/^ar_sk_/);

      const kgRes = await fetch(`${hubUrl}/api/auth/keygen`, {
        method: "POST",
        headers: authJson(),
        body: JSON.stringify({ type: "ed25519", comment: "lan-win-gui" }),
      });
      expect(kgRes.status).toBe(200);
      const kg = (await kgRes.json()) as {
        privateKeyPem: string;
        publicKey: string;
        fingerprint: string;
      };
      expect(kg.publicKey).toMatch(/^ssh-ed25519 /);

      // 2. Save host with bare IP:port (tests LAN auto-ws:// normalization) + pubkey auth
      const saveRes = await fetch(`${hubUrl}/api/hosts`, {
        method: "POST",
        headers: authJson(),
        body: JSON.stringify({
          id: "lan-pubkey-node",
          name: "lan-win-gui",
          transport: "tailnet-direct",
          endpoint: `127.0.0.1:${pkPort}`,
          authMode: "pubkey",
          privateKeyPem: kg.privateKeyPem,
          maxSessions: 4,
        }),
      });
      expect(saveRes.status).toBe(200);
      const saveBody = (await saveRes.json()) as {
        host: { endpoint: string; privateKeyPem?: string; hasPrivateKey?: boolean; publicKey?: string };
      };
      expect(saveBody.host.endpoint).toBe(`ws://127.0.0.1:${pkPort}/v1/ws`);
      expect(saveBody.host.privateKeyPem).toBeUndefined();
      expect(saveBody.host.hasPrivateKey).toBe(true);
      expect(saveBody.host.publicKey).toBe(kg.publicKey);

      // 3. Before adding publicKey to remote authorized_keys -> rejected with HTTP 401
      const failProbe = await fetch(`${hubUrl}/api/hosts/lan-pubkey-node/probe`, {
        method: "POST",
        headers: authOnly(),
      });
      expect(failProbe.status).toBe(500);

      // 4. Append publicKey to authorized_keys WITHOUT restarting Go remote-node -> hot-reloads & succeeds!
      fs.writeFileSync(authKeysFile, `${kg.publicKey}\n`, "utf8");
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(authKeysFile, future, future);

      const okProbe = await fetch(`${hubUrl}/api/hosts/lan-pubkey-node/probe`, {
        method: "POST",
        headers: authOnly(),
      });
      expect(okProbe.status).toBe(200);
      const okBody = (await okProbe.json()) as {
        ok: boolean;
        state: { hosts: Array<{ id: string; connected: boolean; peerUser?: string; hasPrivateKey?: boolean }> };
      };
      expect(okBody.ok).toBe(true);
      const liveHost = okBody.state.hosts.find((h) => h.id === "lan-pubkey-node");
      expect(liveHost?.connected).toBe(true);
      expect(liveHost?.peerUser).toBe("lan-win-gui");
      expect(liveHost?.hasPrivateKey).toBe(true);

      await fetch(`${hubUrl}/api/hosts/lan-pubkey-node`, {
        method: "DELETE",
        headers: authOnly(),
      });
    } finally {
      pkNode.kill("SIGTERM");
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces Hub auth, rejects cross-origin/DNS-rebinding/text-plain CSRF, preserves UTF-8 CJK bodies, and survives malformed WS frames", async () => {
    const secHub = new AgentRemoteHub({ dbPath: ":memory:", configPath: NO_CONFIG });
    const started = await secHub.listen(0, "127.0.0.1");

    try {
      // 1. Unauthenticated /api/state -> 401 and no Access-Control-Allow-Origin: *
      const unauthRes = await fetch(`${started.url}/api/state`);
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get("access-control-allow-origin")).toBeNull();

      // 2. Cross-origin text/plain CSRF POST -> 403
      const csrfRes = await fetch(`${started.url}/api/hosts`, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ id: "evil", name: "evil", transport: "local", endpoint: "", authMode: "none", maxSessions: 2 }),
      });
      expect(csrfRes.status).toBe(403);

      // 3. Even with valid token, text/plain POST -> 415
      const ctRes = await fetch(`${started.url}/api/hosts`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${started.authToken}`,
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ id: "evil2", name: "evil2", transport: "local", endpoint: "", authMode: "none", maxSessions: 2 }),
      });
      expect(ctRes.status).toBe(415);

      // 4. Spoofed Host header (DNS rebinding) -> 403
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: started.port,
            path: "/api/state",
            method: "GET",
            headers: {
              Host: "evil.example:3775",
              Authorization: `Bearer ${started.authToken}`,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(rebindStatus).toBe(403);

      // 5. Cross-origin WebSocket upgrade -> rejected (403)
      await expect(
        new Promise<void>((resolve, reject) => {
          const evilWs = new WebSocket(`ws://127.0.0.1:${started.port}/ws`, {
            headers: {
              Origin: "https://evil.example",
              Authorization: `Bearer ${started.authToken}`,
            },
          });
          evilWs.once("open", () => {
            evilWs.close();
            resolve();
          });
          evilWs.once("error", reject);
        }),
      ).rejects.toThrow();

      // 6. Bootstrap URL `/?token=...` sets HttpOnly SameSite=Strict cookie & redirects to `/`
      const bootRes = await fetch(started.authUrl, { redirect: "manual" });
      expect(bootRes.status).toBe(302);
      const setCookie = bootRes.headers.get("set-cookie") ?? "";
      // The session cookie name is scoped by bound port so two local Hubs cannot
      // overwrite each other's login (cookies ignore port by themselves).
      expect(setCookie).toContain(`ar_session_${started.port}=`);
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      const cookiePair = setCookie.split(";")[0]!;

      const cookieStateRes = await fetch(`${started.url}/api/state`, {
        headers: { Cookie: cookiePair },
      });
      expect(cookieStateRes.status).toBe(200);

      // 7. Chunked multi-byte UTF-8 CJK JSON body (split across TCP writes mid-character!) decodes losslessly
      const cjkPayload = Buffer.from(
        JSON.stringify({
          id: "cjk-host",
          name: "中文主机名测试",
          transport: "local",
          endpoint: "",
          authMode: "none",
          maxSessions: 4,
        }),
        "utf8",
      );
      const cjkStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: started.port,
            path: "/api/hosts",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": cjkPayload.length,
              Authorization: `Bearer ${started.authToken}`,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        // Split right inside the first 3-byte UTF-8 Chinese character ("中")
        const idx = cjkPayload.indexOf(Buffer.from("中", "utf8"));
        req.write(cjkPayload.subarray(0, idx + 1));
        setTimeout(() => {
          req.end(cjkPayload.subarray(idx + 1));
        }, 10);
      });
      expect(cjkStatus).toBe(200);
      expect(secHub.store.getHost("cjk-host")?.name).toBe("中文主机名测试");

      // 8. Unmasked / malformed WebSocket client frame does NOT crash Hub process
      await new Promise<void>((resolve) => {
        const sock = net.connect(started.port, "127.0.0.1", () => {
          const key = Buffer.from("0123456789abcdef").toString("base64");
          sock.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${started.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${started.authToken}\r\n\r\n`,
          );
        });
        let upgraded = false;
        sock.on("data", () => {
          if (!upgraded) {
            upgraded = true;
            // Send an illegal unmasked client frame (FIN=1, text=0x81, MASK=0, len=2, "hi")
            sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
          }
        });
        sock.on("close", () => resolve());
        sock.on("error", () => resolve());
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 500);
      });
      // Hub must still be alive and responding 200
      const aliveRes = await fetch(`${started.url}/api/state`, {
        headers: { Authorization: `Bearer ${started.authToken}` },
      });
      expect(aliveRes.status).toBe(200);
    } finally {
      await secHub.close();
    }
  });

  it("maintains single source of truth across multi-turn usage, enforces subagent approvals in default mode, prevents deleted-thread resurrection, returns latest 500 events, and recovers stale running threads", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-ssot-test-"));
    const dbPath = path.join(tmpDir, "ssot.sqlite");
    const fakeAgentPath = path.join(tmpDir, "fake-ssot-agent.cjs");

    const FAKE_AGENT = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let mcpAuth = "";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
async function mcpCall(method, params, id) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: mcpAuth },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return await res.json();
}
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    const mcp = (msg.params?.mcpServers || [])[0];
    if (mcp) {
      mcpUrl = mcp.url;
      const auth = (mcp.headers || []).find((h) => h.name === "Authorization");
      mcpAuth = auth ? auth.value : "";
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ssot-sess-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const prompt = msg.params?.prompt?.[0]?.text || "";
    if (prompt.includes("DELEGATE_WRITE")) {
      const subRes = await mcpCall("tools/call", {
        name: "dispatch_subagent",
        arguments: { subagent: "implementer", task: "CHILD_WRITE_FILE" },
      }, 10);
      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: subRes.result?.content?.[0]?.text || "" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (prompt.includes("CHILD_WRITE_FILE")) {
      const wr = await mcpCall("tools/call", {
        name: "write_file",
        arguments: { path: "subagent-out.txt", content: "from-subagent" },
      }, 11);
      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: wr.result?.content?.[0]?.text || "" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (prompt.includes("HANG_FOR_DELETE")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "running..." } } } });
      return;
    }
    // Emit exact 500 input token usage per turn on a reused live ACP runtime
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "usage_update", usage: { inputTokens: 500, outputTokens: 100 } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
    fs.writeFileSync(fakeAgentPath, FAKE_AGENT, { mode: 0o755 });

    // Seed a stale `running` thread in SQLite to verify crash recovery on Hub startup
    const seedStore = new HubStore(dbPath);
    seedStore.upsertThread({
      id: "thr_crashed",
      title: "Stale Crashed Thread",
      workspaceRoot: tmpDir,
      worktreePath: tmpDir,
      branch: "main",
      hostId: "local-ssot",
      profileId: "agy-ssot",
      mode: "default",
      quotaSaverMode: false,
      ephemeralRemote: false,
      subagentOverrides: {},
      usage: {
        mainInputTokens: 0,
        mainOutputTokens: 0,
        mainCachedInputTokens: 0,
        mainReasoningTokens: 0,
        offloadedInputTokens: 0,
        offloadedOutputTokens: 0,
        exact: false,
      },
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    seedStore.close();

    const ssotHub = new AgentRemoteHub({ dbPath, configPath: NO_CONFIG });
    const started = await ssotHub.listen(0, "127.0.0.1");

    try {
      // 1. Crash recovery reset stale `running` thread back to `idle`
      expect(ssotHub.store.getThread("thr_crashed")?.status).toBe("idle");

      // 2. Latest-500 event pagination: write 600 events, API must return 101..600 in order
      for (let i = 1; i <= 600; i++) {
        ssotHub.store.appendEvent("thr_crashed", "text_delta", { text: `msg-${i}` });
      }
      const evRes = await fetch(`${started.url}/api/threads/thr_crashed`, {
        headers: { Authorization: `Bearer ${started.authToken}` },
      });
      expect(evRes.status).toBe(200);
      const evJson = (await evRes.json()) as {
        events: Array<{ payload: { text: string } }>;
      };
      expect(evJson.events).toHaveLength(500);
      expect(evJson.events[0]?.payload.text).toBe("msg-101");
      expect(evJson.events[499]?.payload.text).toBe("msg-600");

      // Setup local host & profile
      ssotHub.store.upsertHost({
        id: "local-ssot",
        name: "Local SSOT",
        transport: "local",
        endpoint: "",
        authMode: "none",
        maxSessions: 4,
      });
      ssotHub.store.upsertProfile({
        id: "agy-ssot",
        name: "Fake AGY",
        hostId: "local-ssot",
        agent: "antigravity",
        remoteBin: fakeAgentPath,
      });

      // 3. Multi-turn token accumulation on reused runtime (500 -> 1000 -> 1500) + never mid-turn idle
      const usageThr = await ssotHub.createThread({
        title: "Multi-Turn Usage",
        workspaceRoot: tmpDir,
        hostId: "local-ssot",
        profileId: "agy-ssot",
        mode: "default",
      });

      for (let turn = 1; turn <= 3; turn++) {
        await ssotHub.sendPrompt(usageThr.id, { prompt: `Turn ${turn}` });
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline && ssotHub.store.getThread(usageThr.id)?.status !== "idle") {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(ssotHub.store.getThread(usageThr.id)?.usage.mainInputTokens).toBe(turn * 500);
      }

      // 4. Default-mode subagent delegation MUST require approval before writing a file
      const subThr = await ssotHub.createThread({
        title: "Subagent Approval Gate",
        workspaceRoot: tmpDir,
        hostId: "local-ssot",
        profileId: "agy-ssot",
        mode: "default",
      });
      await ssotHub.sendPrompt(subThr.id, { prompt: "DELEGATE_WRITE" });
      const apprDeadline = Date.now() + 8000;
      let pendingReq: { id: string; threadId?: string; subagentName?: string; toolName: string } | undefined;
      while (Date.now() < apprDeadline) {
        const st = ssotHub.getFullState();
        pendingReq = st.pendingApprovals.find((a) => a.threadId === subThr.id);
        if (pendingReq) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(pendingReq).toBeDefined();
      expect(pendingReq?.subagentName).toBe("implementer");
      expect(pendingReq?.toolName).toBe("write_file");
      // File MUST NOT exist prior to approval
      expect(fs.existsSync(path.join(tmpDir, "subagent-out.txt"))).toBe(false);
      // Rejecting approval keeps file unwritten
      ssotHub.resolveApproval(pendingReq!.id, { approved: false, reason: "denied in test" });
      const subDoneDeadline = Date.now() + 8000;
      while (Date.now() < subDoneDeadline && ssotHub.store.getThread(subThr.id)?.status !== "idle") {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(fs.existsSync(path.join(tmpDir, "subagent-out.txt"))).toBe(false);

      // 5. Deleting a running thread must NEVER resurrect it or write post-delete turn_cancelled events
      const delThr = await ssotHub.createThread({
        title: "Delete While Running",
        workspaceRoot: tmpDir,
        hostId: "local-ssot",
        profileId: "agy-ssot",
        mode: "default",
      });
      await ssotHub.sendPrompt(delThr.id, { prompt: "HANG_FOR_DELETE" });
      await new Promise((r) => setTimeout(r, 200));

      const delRes = await fetch(`${started.url}/api/threads/${delThr.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${started.authToken}` },
      });
      expect(delRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 500));
      expect(ssotHub.store.getThread(delThr.id)).toBeUndefined();
      expect(ssotHub.store.listEvents(delThr.id)).toHaveLength(0);
    } finally {
      await ssotHub.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("confines static Web UI file serving strictly inside webDistDir against path traversal and symlink escapes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-static-sec-"));
    const webDir = path.join(tmpDir, "web-dist");
    const secretFile = path.join(tmpDir, "secret.txt");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, "index.html"), "<html>ok</html>", "utf8");
    fs.writeFileSync(secretFile, "TOP_SECRET_VALUE", "utf8");

    const staticHub = new AgentRemoteHub({
      dbPath: ":memory:",
      webDistDir: webDir,
      configPath: NO_CONFIG,
    });
    const started = await staticHub.listen(0, "127.0.0.1");

    try {
      const okRes = await fetch(`${started.url}/`);
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await okRes.text()).toContain("<html>ok</html>");

      // Encoded `..` traversal must be rejected with 403 and never disclose sibling secret.txt
      const travRes = await fetch(`${started.url}/..%2Fsecret.txt`);
      expect(travRes.status).toBe(403);
      expect(await travRes.text()).not.toContain("TOP_SECRET_VALUE");

      // Null-byte path must be rejected with 400
      const nullRes = await fetch(`${started.url}/index.html%00.txt`);
      expect(nullRes.status).toBe(400);

      // Symlink inside webDistDir pointing outside must be rejected with 403
      try {
        fs.symlinkSync(secretFile, path.join(webDir, "leak.txt"));
        const symRes = await fetch(`${started.url}/leak.txt`);
        expect(symRes.status).toBe(403);
        expect(await symRes.text()).not.toContain("TOP_SECRET_VALUE");
      } catch {
        // Windows without symlink privileges may skip symlink creation
      }
    } finally {
      await staticHub.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
