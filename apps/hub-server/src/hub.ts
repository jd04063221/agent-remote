import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";

const execFileAsync = promisify(execFile);

/** How often a Hub refreshes the liveness heartbeat of the threads it is driving. */
const ACTIVE_THREAD_HEARTBEAT_MS = 20_000;

import {
  buildQuotaSaverGuidance,
  compileConfiguredPermissionRules,
  formatLocalHistoryContext,
  loadAgentRemoteConfig,
  resolveEffortForModel,
  type AgentRemoteConfig,
} from "@agent-remote/core";
import { AcpRemoteSession } from "@agent-remote/driver-antigravity";
import { getClaudeFallbackModels } from "@agent-remote/driver-claude";
import { parseFactoryCustomModelsJson } from "@agent-remote/driver-factory-droid";
import { parseKiroModelsOutput } from "@agent-remote/driver-kiro";
import {
  AGENTS_WITH_REMOTE_INCOGNITO,
  parseAgyModelsOutput,
  supportsRemoteIncognito,
  type CatalogSnapshot,
  type QuotaSnapshot,
  type SubagentBlueprint,
  type SubagentTaskOverride,
  type ThinkingEffort,
} from "@agent-remote/protocol";
import {
  LocalHttpMcpServer,
  LocalSpillStore,
  LocalToolEngine,
  McpJsonRpcHandler,
  mountLocalMcpServersDetailed,
  PolicyEngine,
  WorkspaceSandbox,
  WorktreeManager,
  type ApprovalOutcome,
  type ApprovalRequest,
  type PermissionMode,
  type PolicyRule,
  type StdioMcpClient,
} from "@agent-remote/tool-plane";
import {
  registerFederatedSubagentTools,
  resolveDepth,
  resolveSubagentPlans,
  type FederatedSubagentCall,
  type FederatedSubagentResult,
} from "@agent-remote/subagent-orchestrator";
import type { HiveFrame, SeatRebindPatch } from "@agent-remote/hive";
import { HiveRoomManager, type HiveSeatInput } from "./hive-manager.js";
import {
  deriveEd25519PublicKey,
  generateApiKey,
  generateEd25519Keypair,
  LocalProcessChannel,
  normalizeTailnetEndpoint,
  SshSessionChannel,
  TailnetDirectClient,
  type NodeProbeResult,
  type RemoteSessionChannel,
} from "@agent-remote/transport";

import {
  attachDriverSession,
  buildSpawnSpecForAgent,
  probeCodexRateLimitsOverChannel,
  type UnifiedDriverSession,
} from "./driver-factory.js";
import {
  HubStore,
  type HostRecord,
  type ProfileRecord,
  type ThreadRecord,
} from "./store.js";

interface ProtocolMismatchInfo {
  nodeVersion?: string;
  nodeProtocolVersion?: number;
  clientProtocolVersion?: number;
}
class TurnCancelledError extends Error {
  constructor() {
    super("Turn cancelled by user");
    this.name = "TurnCancelledError";
  }
}

interface ActiveChildHandle {
  childId: string;
  cancel: () => void;
  forceKill: () => void;
}

interface ActiveTurn {
  turnId: string;
  abortController: AbortController;
  cancelled: boolean;
  children: Map<string, ActiveChildHandle>;
  forceFinish?: () => void;
  graceTimer?: NodeJS.Timeout;
}

interface ActiveRuntime {
  threadId: string;
  sessionId: string;
  profileId: string;
  hostId: string;
  channel: RemoteSessionChannel;
  driver: UnifiedDriverSession;
  engine: LocalToolEngine;
  policy: PolicyEngine;
  abortController: AbortController;
  localMcpClients: StdioMcpClient[];
  localHttpMcp?: LocalHttpMcpServer;
  pendingHistoryPrefix?: string;
  lastDelegationGuidance?: string;
  turnReceivedExactUsage: boolean;
  turnEstimatedOutputTokens: number;
}

export interface HubServerOptions {
  port?: number;
  host?: string;
  dbPath: string;
  webDistDir?: string;
  configPath?: string;
}

function resolveHubAppVersion(): string {
  const fromEnv = process.env.AGENT_REMOTE_VERSION?.trim();
  if (fromEnv) return fromEnv.replace(/^v/i, "");
  const candidates = [
    path.resolve(import.meta.dirname, "../../cli/package.json"),
    path.resolve(import.meta.dirname, "../../desktop/package.json"),
    path.resolve(import.meta.dirname, "../package.json"),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const pkg = JSON.parse(fs.readFileSync(p, "utf8")) as {
        displayVersion?: string;
        version?: string;
      };
      const ver = pkg.displayVersion?.trim() || pkg.version?.trim();
      if (ver) return ver.replace(/^v/i, "");
    } catch {
      // try next candidate
    }
  }
  return "0.1.5-e";
}

export class AgentRemoteHub {
  readonly store: HubStore;
  readonly config: AgentRemoteConfig;
  readonly authToken: string;
  readonly hive: HiveRoomManager;
  private readonly webDistDir?: string;
  private readonly appVersion: string;

  private readonly clients = new Map<string, TailnetDirectClient>();
  private readonly probeCache = new Map<string, NodeProbeResult>();
  private readonly hostErrors = new Map<string, string>();
  private readonly runtimes = new Map<string, ActiveRuntime>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly pendingApprovals = new Map<
    string,
    { threadId: string; request: ApprovalRequest; resolve: (o: ApprovalOutcome) => void }
  >();
  private readonly streamBuffers = new Map<
    string,
    { kind: "text_delta" | "thought_delta"; text: string; timer?: NodeJS.Timeout }
  >();
  private transientEventSeq = 0;
  private readonly uiSockets = new Set<WebSocket>();

  private httpServer?: http.Server;
  private wss?: WebSocketServer;
  private boundHost = "127.0.0.1";
  private boundPort = 0;
  private closed = false;
  /** Identifies this Hub process in the shared SQLite file (multi-process ownership). */
  private readonly instanceId = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  private activeHeartbeatTimer?: NodeJS.Timeout;

  constructor(options: {
    dbPath: string;
    webDistDir?: string;
    configPath?: string;
    authToken?: string;
  }) {
    this.store = new HubStore(options.dbPath);
    this.webDistDir = options.webDistDir;
    this.appVersion = resolveHubAppVersion();
    this.authToken =
      options.authToken?.trim() ||
      process.env.AGENT_REMOTE_HUB_TOKEN?.trim() ||
      crypto.randomBytes(32).toString("hex");
    this.config = loadAgentRemoteConfig({ globalPath: options.configPath });
    this.hydrateFromConfig(this.config);
    try {
      new LocalSpillStore().pruneStale(this.config.tool_plane.spill_ttl_hours * 3600_000);
    } catch {
      // Spill cleanup failure must never prevent Hub startup
    }
    this.hive = new HiveRoomManager({
      nodeId: `hub-${crypto.randomBytes(3).toString("hex")}`,
      store: this.store,
      config: {
        enabled: this.config.hive.enabled,
        maxSeats: this.config.hive.max_seats,
        roomBudget: this.config.hive.room_budget,
        askBudget: this.config.hive.ask_budget,
        roomTtlDays: this.config.hive.room_ttl_days,
      },
      createSeatThread: (input) => this.createThread(input),
      wakeSeatThread: (threadId, prompt) => this.sendPrompt(threadId, { prompt }),
      cancelSeatThread: (threadId) => this.cancelThread(threadId, true),
      broadcast: (msg) => this.broadcast(msg),
    });
    // Crash recovery: reset only threads with no live owning Hub instance, so a second Hub
    // sharing this SQLite file never cancels turns another running process still drives.
    this.store.resetStaleActiveThreads(this.instanceId);
    this.activeHeartbeatTimer = setInterval(() => {
      if (this.closed) return;
      const ids = Array.from(this.activeTurns.keys());
      if (ids.length === 0) return;
      try {
        this.store.touchActiveThreads(this.instanceId, ids);
      } catch {
        // transient SQLite lock: the next tick refreshes the heartbeat
      }
    }, ACTIVE_THREAD_HEARTBEAT_MS);
    this.activeHeartbeatTimer.unref?.();
  }

  private hydrateFromConfig(cfg: AgentRemoteConfig): void {
    for (const [id, h] of Object.entries(cfg.hosts)) {
      const existing = this.store.getHost(id);
      let privateKeyPem = h.private_key_pem?.trim() || undefined;
      let publicKey = h.public_key?.trim() || undefined;
      if (!privateKeyPem && h.private_key_path?.trim()) {
        try {
          privateKeyPem = fs.readFileSync(h.private_key_path.trim(), "utf8");
        } catch {
          // ignore missing key file on startup
        }
      }
      if (privateKeyPem) {
        try {
          const derived = deriveEd25519PublicKey(privateKeyPem, h.name ?? id);
          privateKeyPem = derived.privateKeyPem;
          publicKey = publicKey || derived.publicKey;
        } catch {
          // keep raw config value if unparseable
        }
      }
      this.store.upsertHost({
        id,
        name: h.name ?? existing?.name ?? id,
        transport: h.transport,
        endpoint:
          h.transport === "tailnet-direct" ? normalizeTailnetEndpoint(h.endpoint) : h.endpoint,
        authMode: h.auth,
        bearerToken: h.bearer_token ?? existing?.bearerToken,
        privateKeyPem: privateKeyPem ?? existing?.privateKeyPem,
        publicKey: publicKey ?? existing?.publicKey,
        sshTarget: h.ssh_target ?? existing?.sshTarget,
        maxSessions: h.max_concurrent_sessions,
      });
    }
    for (const [id, p] of Object.entries(cfg.profiles)) {
      const existing = this.store.getProfile(id);
      this.store.upsertProfile({
        id,
        name: p.name ?? existing?.name ?? id,
        hostId: p.host,
        agent: p.agent,
        remoteBin: p.remote_bin ?? existing?.remoteBin,
        defaultModel: p.default_model ?? existing?.defaultModel,
        defaultEffort: p.default_effort ?? existing?.defaultEffort,
      });
    }
    for (const [name, s] of Object.entries(cfg.subagents)) {
      this.store.upsertBlueprint({
        name,
        description: s.description,
        systemPrompt: s.system_prompt,
        tools: s.tools,
        executionMode: s.execution_mode,
        defaultHostId: s.default_host,
        defaultProfileId: s.default_profile,
        defaultModel: s.default_model,
        defaultEffort: s.default_effort,
      });
    }
  }

  private buildConfiguredPolicyRules(): PolicyRule[] {
    return compileConfiguredPermissionRules(this.config.permissions);
  }

  private bufferStreamEvent(
    threadId: string,
    kind: "text_delta" | "thought_delta",
    text: string,
  ): void {
    if (!text || !this.store.threadExists(threadId)) return;
    // Broadcast immediately so UI streams smoothly without waiting for SQLite flush
    this.broadcast({
      type: "thread_event",
      payload: {
        id: -(++this.transientEventSeq),
        threadId,
        kind,
        payload: { type: kind, text },
        createdAt: new Date().toISOString(),
      },
    });

    const cur = this.streamBuffers.get(threadId);
    if (cur && cur.kind !== kind) {
      this.flushStreamBuffer(threadId);
    }
    const active = this.streamBuffers.get(threadId);
    if (active) {
      active.text += text;
      if (active.text.length >= 4096) {
        this.flushStreamBuffer(threadId);
      }
      return;
    }
    const entry: { kind: "text_delta" | "thought_delta"; text: string; timer?: NodeJS.Timeout } = {
      kind,
      text,
    };
    entry.timer = setTimeout(() => {
      this.flushStreamBuffer(threadId);
    }, 500);
    entry.timer.unref?.();
    this.streamBuffers.set(threadId, entry);
  }

  private flushStreamBuffer(threadId: string): void {
    const entry = this.streamBuffers.get(threadId);
    if (!entry) return;
    this.streamBuffers.delete(threadId);
    if (entry.timer) clearTimeout(entry.timer);
    if (!entry.text || !this.store.threadExists(threadId)) return;
    this.store.appendEvent(threadId, entry.kind, { type: entry.kind, text: entry.text });
  }

  private discardStreamBuffer(threadId: string): void {
    const entry = this.streamBuffers.get(threadId);
    if (!entry) return;
    this.streamBuffers.delete(threadId);
    if (entry.timer) clearTimeout(entry.timer);
  }

  private appendAndBroadcastEventIfExists(
    threadId: string,
    kind: string,
    payload: Record<string, unknown>,
  ): void {
    this.flushStreamBuffer(threadId);
    if (!this.store.threadExists(threadId)) return;
    const ev = this.store.appendEvent(threadId, kind, payload);
    this.broadcast({ type: "thread_event", payload: ev });
  }

  private async requestThreadApproval(
    threadId: string,
    req: ApprovalRequest,
    options?: { subagentName?: string; signal?: () => AbortSignal | undefined },
  ): Promise<ApprovalOutcome> {
    if (options?.signal?.()?.aborted || !this.store.threadExists(threadId)) {
      return { approved: false, reason: "Cancelled by user" };
    }
    const seatBinding = this.hive.getSeatBindingForThread(threadId);
    const enriched: ApprovalRequest = {
      ...req,
      threadId,
      ...(options?.subagentName
        ? {
            subagentName: options.subagentName,
            summary: `[subagent:${options.subagentName}] ${req.summary}`,
          }
        : seatBinding
          ? {
              subagentName: `hive:${seatBinding.seatName}`,
              summary: `[Hive:${seatBinding.roomTitle}/${seatBinding.seatName}] ${req.summary}`,
            }
          : {}),
    };

    const waitingThread = this.store.updateThreadStatus(
      threadId,
      "waiting_approval",
      this.instanceId,
    );
    if (waitingThread) {
      this.broadcast({ type: "thread_updated", payload: waitingThread });
    }
    this.broadcast({ type: "approval_requested", payload: enriched });

    return await new Promise<ApprovalOutcome>((resolve) => {
      this.pendingApprovals.set(enriched.id, {
        threadId,
        request: enriched,
        resolve: (outcome) => {
          const hasOtherPending = Array.from(this.pendingApprovals.values()).some(
            (p) => p.threadId === threadId,
          );
          if (!hasOtherPending) {
            const activeTurn = this.activeTurns.get(threadId);
            const nextStatus = activeTurn && !activeTurn.cancelled ? "running" : "idle";
            const updated = this.store.updateThreadStatus(threadId, nextStatus, this.instanceId);
            if (updated) {
              this.broadcast({ type: "thread_updated", payload: updated });
            }
          }
          resolve(outcome);
        },
      });
    });
  }

  private teardownRuntimesForHost(hostId: string): void {
    for (const [tid, rt] of Array.from(this.runtimes.entries())) {
      if (rt.hostId === hostId) {
        this.teardownRuntime(tid);
      }
    }
  }

  async listen(
    port = 3775,
    host = "127.0.0.1",
  ): Promise<{ url: string; authUrl: string; port: number; authToken: string }> {
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    } catch (err) {
      try {
        server.close();
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    this.boundHost = host;
    this.boundPort = actualPort;

    const wss = new WebSocketServer({ noServer: true });
    wss.on("error", () => {
      // Prevent late socket/server errors from crashing the Hub process
    });
    wss.on("connection", (ws) => {
      this.uiSockets.add(ws);
      ws.on("error", () => {
        this.uiSockets.delete(ws);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
      ws.on("close", () => this.uiSockets.delete(ws));
      try {
        ws.send(JSON.stringify({ type: "state_snapshot", payload: this.getFullState() }));
      } catch {
        this.uiSockets.delete(ws);
      }
    });

    server.on("upgrade", (req, socket, head) => {
      try {
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`);
        if (url.pathname !== "/ws") {
          socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        if (!this.isAllowedHostHeader(req.headers.host)) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        if (!this.isAllowedOriginHeader(req.headers.origin)) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        if (!this.isRequestAuthorized(req, url)) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
        });
      } catch {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
    });

    this.httpServer = server;
    this.wss = wss;
    const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const url = `http://${displayHost}:${actualPort}`;
    return {
      url,
      authUrl: `${url}/?token=${encodeURIComponent(this.authToken)}`,
      port: actualPort,
      authToken: this.authToken,
    };
  }

  private constantTimeTokenEquals(candidate?: string): boolean {
    if (!candidate) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(this.authToken, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private isAllowedHostHeader(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    const raw = hostHeader.trim().toLowerCase();
    if (!raw || raw.includes("/") || raw.includes(" ") || raw.includes("@")) return false;

    const hasExplicitPort = raw.startsWith("[")
      ? raw.includes("]:")
      : raw.includes(":");
    const hostWithoutPort = hasExplicitPort ? raw.slice(0, raw.lastIndexOf(":")) : raw;
    // The port must identify THIS Hub. An Origin such as `http://localhost` means port 80,
    // which is a different origin and must not inherit trust from a local-looking hostname.
    const statedPort = hasExplicitPort ? Number(raw.slice(raw.lastIndexOf(":") + 1)) : 80;
    if (!Number.isInteger(statedPort) || statedPort !== this.boundPort) {
      return false;
    }

    if (
      hostWithoutPort === "127.0.0.1" ||
      hostWithoutPort === "localhost" ||
      hostWithoutPort === "[::1]"
    ) {
      return true;
    }

    const boundLower = this.boundHost.toLowerCase();
    if (boundLower !== "127.0.0.1" && boundLower !== "localhost" && boundLower !== "::1") {
      if (boundLower === "0.0.0.0" || boundLower === "::") {
        // When explicitly bound to all interfaces, allow IP literals (LAN/VPN) and configured hosts
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostWithoutPort) || /^\[[0-9a-f:]+\]$/.test(hostWithoutPort)) {
          return true;
        }
      } else if (hostWithoutPort === boundLower || hostWithoutPort === `[${boundLower}]`) {
        return true;
      }
    }

    const extraHosts = (process.env.AGENT_REMOTE_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return extraHosts.includes(hostWithoutPort);
  }

  private isAllowedOriginHeader(originHeader: string | undefined): boolean {
    if (!originHeader) return true;
    try {
      const parsed = new URL(originHeader);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      return this.isAllowedHostHeader(parsed.host);
    } catch {
      return false;
    }
  }

  /**
   * Cookies ignore port, so two Hubs on one machine would overwrite each other's session.
   * Scoping the name by bound port keeps both logged in independently.
   */
  private sessionCookieName(): string {
    return `ar_session_${this.boundPort || "default"}`;
  }

  private sessionCookieHeader(): string {
    return `${this.sessionCookieName()}=${encodeURIComponent(this.authToken)}; HttpOnly; SameSite=Strict; Path=/`;
  }

  private extractSessionCookie(req: http.IncomingMessage): string | undefined {
    const cookieHeader = req.headers.cookie;
    if (!cookieHeader) return undefined;
    const wanted = this.sessionCookieName();
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      if (k === wanted) {
        return decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    return undefined;
  }

  /** Strict media-type comparison: `text/plain; x=application/json` must not pass as JSON. */
  private static isJsonContentType(raw: string | undefined): boolean {
    const mediaType = (raw ?? "").split(";")[0]?.trim().toLowerCase();
    return mediaType === "application/json";
  }

  private isRequestAuthorized(req: http.IncomingMessage, url: URL): boolean {
    const authHeader = req.headers.authorization?.trim();
    if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
      if (this.constantTimeTokenEquals(authHeader.slice(7).trim())) {
        return true;
      }
    }
    if (this.constantTimeTokenEquals(this.extractSessionCookie(req))) {
      return true;
    }
    const qToken = url.searchParams.get("token")?.trim();
    if (qToken && this.constantTimeTokenEquals(qToken)) {
      return true;
    }
    return false;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.activeHeartbeatTimer) {
      clearInterval(this.activeHeartbeatTimer);
      this.activeHeartbeatTimer = undefined;
    }

    for (const [tid, turn] of this.activeTurns.entries()) {
      turn.cancelled = true;
      if (turn.graceTimer) clearTimeout(turn.graceTimer);
      turn.abortController.abort();
      for (const child of turn.children.values()) {
        try {
          child.forceKill();
        } catch {
          // ignore
        }
      }
      turn.forceFinish?.();
      this.activeTurns.delete(tid);
    }
    for (const rt of this.runtimes.values()) {
      rt.abortController.abort();
      try {
        rt.channel.kill();
      } catch {
        // ignore
      }
      for (const c of rt.localMcpClients) {
        try {
          c.close();
        } catch {
          // ignore
        }
      }
      try {
        await rt.localHttpMcp?.close();
      } catch {
        // ignore
      }
    }
    this.runtimes.clear();

    for (const ws of this.uiSockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this.uiSockets.clear();
    try {
      this.wss?.close();
    } catch {
      // ignore
    }
    this.wss = undefined;

    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = undefined;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 1_500);
        timer.unref?.();
        try {
          server.close(finish);
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
          server.unref?.();
        } catch {
          finish();
        }
      });
    }

    for (const tid of Array.from(this.streamBuffers.keys())) {
      this.flushStreamBuffer(tid);
    }
    for (const client of this.clients.values()) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    try {
      this.store.close();
    } catch {
      // ignore
    }
  }

  getFullState() {
    const hosts = this.store.listHosts().map((h) => {
      const client = this.clients.get(h.id);
      const status = client?.getStatus();
      return {
        ...h,
        bearerToken: h.bearerToken ? "***" : undefined,
        hasBearerToken: Boolean(h.bearerToken),
        privateKeyPem: undefined,
        hasPrivateKey: Boolean(h.privateKeyPem),
        publicKey: h.publicKey,
        connected: h.transport === "local" ? true : (client?.isConnected() ?? false),
        rttMs: status?.rttMs,
        peerUser: status?.node?.peerUser,
        activeSessions: status?.activeSessions ?? 0,
        probe: this.probeCache.get(h.id),
        lastError: this.hostErrors.get(h.id),
      };
    });

    return {
      localEnv: {
        version: this.appVersion,
        defaultWorkspaceRoot: process.cwd(),
        platform: process.platform,
        arch: process.arch,
      },
      hosts,
      profiles: this.store.listProfiles(),
      catalogs: this.store.listCatalogs(),
      quotas: this.store.listQuotas(),
      blueprints: this.store.listBlueprints(),
      threads: this.store.listThreads(),
      pendingApprovals: Array.from(this.pendingApprovals.values()).map((a) => a.request),
      hiveRooms: this.hive.listRoomSummaries(),
    };
  }

  async connectHost(hostId: string): Promise<NodeProbeResult | null> {
    const host = this.store.getHost(hostId);
    if (!host) throw new Error(`Unknown host: ${hostId}`);

    if (host.transport === "local") {
      this.hostErrors.delete(hostId);
      this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
      return null;
    }

    if (host.transport === "tailscale-ssh" || host.transport === "openssh") {
      if (!host.sshTarget?.trim()) {
        const err = new Error(`Host "${host.id}" (${host.transport}) requires an SSH target`);
        this.hostErrors.set(hostId, err.message);
        this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
        throw err;
      }
      this.hostErrors.delete(hostId);
      this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
      return null;
    }

    const normalizedEndpoint = normalizeTailnetEndpoint(host.endpoint);
    if (!normalizedEndpoint) {
      const err = new Error(`Host "${host.id}" requires an endpoint URL (e.g. wss://<host>.ts.net/v1/ws)`);
      this.hostErrors.set(hostId, err.message);
      this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
      throw err;
    }

    let client = this.clients.get(hostId);
    if (client && client.endpoint !== normalizedEndpoint) {
      this.teardownRuntimesForHost(hostId);
      client.close();
      this.clients.delete(hostId);
      client = undefined;
    }

    if (!client) {
      client = new TailnetDirectClient({
        hostId: host.id,
        endpoint: normalizedEndpoint,
        bearerToken: host.authMode === "dev-token" ? host.bearerToken : undefined,
        privateKeyPem: host.authMode === "pubkey" ? host.privateKeyPem : undefined,
      });
      client.on("connected", () => {
        this.hostErrors.delete(hostId);
        this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
      });
      client.on("disconnected", () => {
        this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
      });
      client.on("protocol_mismatch", (info: ProtocolMismatchInfo) => {
        this.hostErrors.set(
          hostId,
          `Remote node v${info.nodeVersion ?? "?"} speaks wire protocol v${info.nodeProtocolVersion ?? "?"}, but this Hub speaks v${info.clientProtocolVersion ?? "?"}. Update the node binary (or the Hub) before relying on this host.`,
        );
        this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
      });
      this.clients.set(hostId, client);
    }

    try {
      if (!client.isConnected()) {
        await client.connect();
      }
      await client.ping();
      const probe = await client.probe();
      this.hostErrors.delete(hostId);
      this.probeCache.set(hostId, probe);
      this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
      return probe;
    } catch (err) {
      // A client that already completed a handshake owns live remote sessions and keeps retrying
      // with backoff. Disposing it here would strand sessions the node still holds for resume,
      // so only clients that never reached hello_ack are discarded.
      if (!client.isConnected() && !client.hasEverConnected()) {
        this.teardownRuntimesForHost(hostId);
        client.close();
        this.clients.delete(hostId);
      }
      this.hostErrors.set(hostId, (err as Error).message);
      this.broadcast({ type: "state_snapshot", payload: this.getFullState() });
      throw err;
    }
  }

  async refreshProfileModels(profileId: string): Promise<CatalogSnapshot> {
    const profile = this.store.getProfile(profileId);
    if (!profile) throw new Error(`Unknown profile: ${profileId}`);
    const host = this.store.getHost(profile.hostId);
    if (!host) throw new Error(`Unknown host: ${profile.hostId}`);

    if (host.transport === "tailnet-direct") {
      await this.connectHost(host.id);
      const client = this.clients.get(host.id)!;

      let models = [] as CatalogSnapshot["models"];
      if (profile.agent === "claude") {
        models = getClaudeFallbackModels();
      } else {
        const raw = await client.discoverCatalogRaw(profile.agent, profile.remoteBin);
        if (profile.agent === "antigravity") {
          models = parseAgyModelsOutput(raw.rawOutput);
        } else if (profile.agent === "kiro") {
          models = parseKiroModelsOutput(raw.rawOutput);
        } else if (profile.agent === "factory-droid") {
          models = parseFactoryCustomModelsJson(raw.rawOutput);
        } else if (raw.rawOutput) {
          models = parseGenericModelLines(raw.rawOutput);
        }
      }

      const snapshot: CatalogSnapshot = {
        hostId: host.id,
        profileId: profile.id,
        agent: profile.agent,
        models,
        fetchedAt: new Date().toISOString(),
      };
      this.store.upsertCatalog(snapshot);
      this.broadcast({ type: "catalog_updated", payload: snapshot });
      return snapshot;
    }

    // SSH hosts do not run agent-remote-node; never fall through to probing the local machine!
    if (host.transport !== "local") {
      if (profile.agent === "claude") {
        const snapshot: CatalogSnapshot = {
          hostId: host.id,
          profileId: profile.id,
          agent: "claude",
          models: getClaudeFallbackModels(),
          fetchedAt: new Date().toISOString(),
        };
        this.store.upsertCatalog(snapshot);
        this.broadcast({ type: "catalog_updated", payload: snapshot });
        return snapshot;
      }
      throw new Error(
        `Model catalog refresh is not supported for ${host.transport} hosts without agent-remote-node; start a session to discover models dynamically or switch the host to tailnet-direct.`,
      );
    }

    // Local host mode: prefer official CLI `models` subcommand for Antigravity to avoid
    // opening an extra remote ACP session just to list available models.
    if (profile.agent === "antigravity") {
      try {
        const bin = profile.remoteBin ?? "agy";
        const { stdout } = await execFileAsync(bin, ["models"], {
          timeout: 20_000,
          windowsHide: true,
        });
        const cliModels = parseAgyModelsOutput(stdout);
        if (cliModels.length > 0) {
          const snapshot: CatalogSnapshot = {
            hostId: host.id,
            profileId: profile.id,
            agent: "antigravity",
            models: cliModels,
            fetchedAt: new Date().toISOString(),
          };
          this.store.upsertCatalog(snapshot);
          this.broadcast({ type: "catalog_updated", payload: snapshot });
          return snapshot;
        }
      } catch {
        // Fall through to ACP session discovery if `agy models` fails
      }
    }

    // Local host mode: spawn agy/opencode directly to inspect live ACP session/new catalog
    const sandbox = new WorkspaceSandbox({ workspaceRoot: process.cwd(), readOnly: true });
    const engine = new LocalToolEngine({ sandbox, policy: new PolicyEngine({ mode: "plan" }) });
    const channel = new LocalProcessChannel({
      sessionId: `probe-${crypto.randomUUID()}`,
      command: profile.remoteBin ?? (profile.agent === "opencode" ? "opencode" : "agy"),
      args: profile.agent === "opencode" ? ["acp"] : ["acp", "--stdio"],
    });
    const acp = new AcpRemoteSession({
      channel,
      toolEngine: engine,
      sessionId: channel.sessionId,
      blockRemoteBuiltins: true,
    });
    try {
      await acp.initialize();
      const sessNew = await acp.startSession();
      const snapshot = acp.extractCatalogSnapshot(
        host.id,
        profile.id,
        profile.agent === "opencode" ? "opencode" : "antigravity",
        sessNew,
      );
      this.store.upsertCatalog(snapshot);
      this.broadcast({ type: "catalog_updated", payload: snapshot });
      return snapshot;
    } finally {
      channel.kill();
    }
  }

  async refreshProfileQuota(profileId: string): Promise<QuotaSnapshot> {
    const profile = this.store.getProfile(profileId);
    if (!profile) throw new Error(`Unknown profile: ${profileId}`);
    const host = this.store.getHost(profile.hostId);
    if (!host) throw new Error(`Unknown host: ${profile.hostId}`);

    // Account-safety invariant: NEVER extract consumer OAuth tokens or call undocumented
    // quota APIs for Antigravity or Claude. Return a safe local snapshot immediately.
    if (profile.agent === "antigravity" || profile.agent === "claude") {
      const catalog = this.store
        .listCatalogs()
        .find((c) => c.hostId === host.id && c.profileId === profile.id);
      const snap: QuotaSnapshot = {
        hostId: host.id,
        profileId: profile.id,
        agent: profile.agent,
        available: false,
        source: "unavailable",
        planTier: catalog?.tierName,
        windows: [],
        note:
          profile.agent === "antigravity"
            ? "Direct Antigravity quota probing is disabled to protect your Google account (no OAuth token reading or undocumented CloudCode API calls). Hub tracks in-session token usage from official `agy acp` events."
            : "Direct Claude OAuth quota probing is disabled to protect your subscription account (no credential/Keychain extraction or undocumented `/api/oauth/usage` calls). Hub tracks in-session token usage and reported cost from official Claude CLI output.",
        fetchedAt: new Date().toISOString(),
      };
      this.store.upsertQuota(snap);
      this.broadcast({ type: "quota_updated", payload: snap });
      return snap;
    }

    // Live Codex quota via active app-server session or lightweight ephemeral RPC probe
    if (profile.agent === "codex") {
      for (const rt of this.runtimes.values()) {
        if (rt.profileId === profile.id && rt.driver.readQuota) {
          try {
            const snap = await rt.driver.readQuota();
            if (snap) {
              this.store.upsertQuota(snap);
              this.broadcast({ type: "quota_updated", payload: snap });
              return snap;
            }
          } catch {
            // Fall through to ephemeral probe
          }
        }
      }

      const probeSessionId = `codex-quota-${crypto.randomBytes(3).toString("hex")}`;
      try {
        const spawned = await this.spawnOnHost(host, {
          sessionId: probeSessionId,
          agent: "codex",
          command: profile.remoteBin ?? "codex",
          args: ["app-server", "-c", 'sandbox_mode="read-only"', "-c", "ephemeral=true"],
          env: {},
          ephemeralFiles: {},
          enableMcpBridge: false,
        });
        try {
          const snap = await probeCodexRateLimitsOverChannel({
            hostId: host.id,
            profileId: profile.id,
            sessionId: probeSessionId,
            channel: spawned.channel,
          });
          this.store.upsertQuota(snap);
          this.broadcast({ type: "quota_updated", payload: snap });
          return snap;
        } finally {
          spawned.channel.kill();
          await spawned.localHttpMcp?.close();
        }
      } catch (err) {
        const snap: QuotaSnapshot = {
          hostId: host.id,
          profileId: profile.id,
          agent: "codex",
          available: false,
          source: "unavailable",
          windows: [],
          note: `Codex account/rateLimits/read probe failed: ${(err as Error).message}`,
          fetchedAt: new Date().toISOString(),
        };
        this.store.upsertQuota(snap);
        this.broadcast({ type: "quota_updated", payload: snap });
        return snap;
      }
    }

    if (host.transport !== "tailnet-direct") {
      const snap: QuotaSnapshot = {
        hostId: host.id,
        profileId: profile.id,
        agent: profile.agent,
        available: false,
        source: "unavailable",
        windows: [],
        note: "Remote quota probing requires Tailnet Direct remote-node.",
        fetchedAt: new Date().toISOString(),
      };
      this.store.upsertQuota(snap);
      this.broadcast({ type: "quota_updated", payload: snap });
      return snap;
    }

    await this.connectHost(host.id);
    const client = this.clients.get(host.id)!;
    const raw = await client.fetchQuota(profile.agent, profile.remoteBin);
    const catalog = this.store
      .listCatalogs()
      .find((c) => c.hostId === host.id && c.profileId === profile.id);

    const snap: QuotaSnapshot = {
      hostId: host.id,
      profileId: profile.id,
      agent: profile.agent,
      available: raw.available,
      source: raw.source,
      planTier: raw.planTier ?? catalog?.tierName,
      windows: raw.windows ?? [],
      note: raw.note,
      fetchedAt: new Date().toISOString(),
    };
    this.store.upsertQuota(snap);
    this.broadcast({ type: "quota_updated", payload: snap });
    return snap;
  }

  async createThread(input: {
    title: string;
    workspaceRoot: string;
    hostId: string;
    profileId: string;
    createWorktree?: boolean;
    branchName?: string;
    model?: string;
    effort?: ThinkingEffort;
    mode?: string;
    quotaSaverMode?: boolean;
    ephemeralRemote?: boolean;
    subagentOverrides?: Record<string, SubagentTaskOverride>;
  }): Promise<ThreadRecord> {
    const absWorkspace = path.resolve(input.workspaceRoot);
    let worktreePath = absWorkspace;
    let branch = "main";

    const wtMgr = new WorktreeManager(absWorkspace);
    if (input.createWorktree && (await wtMgr.isGitRepo())) {
      const targetBranch =
        input.branchName?.trim() || `ar/${crypto.randomBytes(3).toString("hex")}`;
      const wt = await wtMgr.createWorktree(targetBranch);
      worktreePath = wt.path;
      branch = wt.branch;
    }

    const now = new Date().toISOString();
    const thread: ThreadRecord = {
      id: `thr_${crypto.randomBytes(6).toString("hex")}`,
      title: input.title || "Untitled Task",
      workspaceRoot: absWorkspace,
      worktreePath,
      branch,
      hostId: input.hostId,
      profileId: input.profileId,
      model: input.model,
      effort: input.effort,
      mode: input.mode ?? "default",
      quotaSaverMode: Boolean(input.quotaSaverMode),
      remoteSessionId: undefined,
      ephemeralRemote: input.ephemeralRemote ?? this.config.hub.ephemeral_remote ?? false,
      subagentOverrides: input.subagentOverrides ?? {},
      usage: {
        mainInputTokens: 0,
        mainOutputTokens: 0,
        mainCachedInputTokens: 0,
        mainReasoningTokens: 0,
        offloadedInputTokens: 0,
        offloadedOutputTokens: 0,
        exact: false,
      },
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };

    this.store.upsertThread(thread);
    this.broadcast({ type: "thread_created", payload: thread });

    // Incognito is only a real guarantee for CLIs exposing a no-persistence switch; say so in the
    // thread instead of implying every agent leaves no remote trace.
    const profileForThread = this.store.getProfile(thread.profileId);
    if (
      thread.ephemeralRemote &&
      profileForThread &&
      !supportsRemoteIncognito(profileForThread.agent)
    ) {
      this.appendAndBroadcastEventIfExists(thread.id, "system_notice", {
        message:
          `Incognito is partial for ${profileForThread.agent}: the remote session runs in a throwaway ` +
          `workdir, but this CLI exposes no no-persistence flag, so it may still write its own ` +
          `conversation history on the remote host. Full remote incognito is available for ` +
          `${AGENTS_WITH_REMOTE_INCOGNITO.join(", ")}.`,
      });
    }
    return thread;
  }

  async sendPrompt(
    threadId: string,
    input: {
      prompt: string;
      hostId?: string;
      profileId?: string;
      mainModel?: string;
      mainEffort?: ThinkingEffort;
      mode?: string;
      quotaSaverMode?: boolean;
      subagents?: Record<string, SubagentTaskOverride>;
    },
  ): Promise<void> {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    if (input.hostId) thread.hostId = input.hostId;
    if (input.profileId) thread.profileId = input.profileId;
    if ("mainModel" in input) thread.model = input.mainModel || undefined;
    if ("mainEffort" in input) thread.effort = input.mainEffort || undefined;
    if (input.mode) thread.mode = input.mode;
    if (input.quotaSaverMode !== undefined) thread.quotaSaverMode = input.quotaSaverMode;
    if (input.subagents) thread.subagentOverrides = input.subagents;
    thread.status = "running";
    thread.updatedAt = new Date().toISOString();
    this.store.upsertThread(thread);
    // Claim the thread for this Hub instance so another process cannot reset it as stale.
    this.store.updateThreadStatus(threadId, "running", this.instanceId);

    // If a prior turn is somehow still running on this thread, force-stop it cleanly before starting a new turn
    // so two prompts never race on the same ACP process and no stale graceTimer can tear down the new turn.
    if (this.activeTurns.has(threadId)) {
      this.cancelThread(threadId, true);
    }

    const turn: ActiveTurn = {
      turnId: crypto.randomUUID(),
      abortController: new AbortController(),
      cancelled: false,
      children: new Map(),
    };
    this.activeTurns.set(threadId, turn);

    const userEv = this.store.appendEvent(threadId, "user_message", {
      text: input.prompt,
      model: thread.model,
      effort: thread.effort,
      quotaSaverMode: thread.quotaSaverMode,
    });
    this.broadcast({ type: "thread_event", payload: userEv });
    this.broadcast({ type: "thread_updated", payload: thread });

    // Launch turn asynchronously so HTTP returns immediately while UI receives real-time WS events
    void this.runPromptTurn(thread, input.prompt, turn);
  }

  resolveApproval(approvalId: string, outcome: ApprovalOutcome): boolean {
    const item = this.pendingApprovals.get(approvalId);
    if (!item) return false;
    this.pendingApprovals.delete(approvalId);
    item.resolve(outcome);
    this.broadcast({ type: "approval_resolved", payload: { id: approvalId, outcome } });
    return true;
  }

  private rejectPendingApprovalsForThread(threadId: string, reason: string): void {
    for (const [id, item] of this.pendingApprovals.entries()) {
      if (item.threadId === threadId) {
        this.pendingApprovals.delete(id);
        const outcome: ApprovalOutcome = { approved: false, reason };
        item.resolve(outcome);
        this.broadcast({ type: "approval_resolved", payload: { id, outcome } });
      }
    }
  }

  private teardownRuntime(threadId: string): void {
    this.flushStreamBuffer(threadId);
    const rt = this.runtimes.get(threadId);
    if (!rt) return;
    this.runtimes.delete(threadId);
    try {
      rt.abortController.abort();
    } catch {
      // ignore
    }
    try {
      rt.channel.kill();
    } catch {
      // ignore
    }
    for (const c of rt.localMcpClients) {
      try {
        c.close();
      } catch {
        // ignore
      }
    }
    void rt.localHttpMcp?.close().catch(() => {});
  }

  cancelThread(threadId: string, immediateForce = false): void {
    const turn = this.activeTurns.get(threadId);
    const rt = this.runtimes.get(threadId);

    this.rejectPendingApprovalsForThread(threadId, "Cancelled by user");

    if (!turn) {
      try {
        rt?.driver.cancel();
      } catch {
        // ignore
      }
      const existing = this.store.getThread(threadId);
      if (existing && (existing.status === "running" || existing.status === "waiting_approval")) {
        const updated = this.store.updateThreadStatus(threadId, "idle");
        if (updated) {
          this.broadcast({ type: "thread_updated", payload: updated });
        }
      }
      return;
    }

    const alreadyCancelling = turn.cancelled;
    turn.cancelled = true;
    turn.abortController.abort();

    // Immediately stop and kill every active child subagent spawned by this turn
    for (const child of turn.children.values()) {
      try {
        child.cancel();
      } catch {
        // ignore
      }
      try {
        child.forceKill();
      } catch {
        // ignore
      }
    }

    // Ask the main driver to cancel gracefully first
    try {
      rt?.driver.cancel();
    } catch {
      // ignore
    }

    const forceStop = () => {
      if (turn.graceTimer) {
        clearTimeout(turn.graceTimer);
        turn.graceTimer = undefined;
      }
      // Guard against stale grace timers ever tearing down a newer turn's runtime
      if (this.activeTurns.get(threadId) === turn) {
        this.teardownRuntime(threadId);
      }
      turn.forceFinish?.();
    };

    if (alreadyCancelling || immediateForce) {
      // Second click on Cancel (or programmatic preemption) triggers immediate hard stop
      forceStop();
      return;
    }

    if (!turn.graceTimer) {
      // Allow graceful ACP session/cancel enough time (~3.5s) to settle cleanly so the live
      // remote process & conversation stay intact for the next turn; second click forces immediate stop.
      turn.graceTimer = setTimeout(forceStop, 3500);
      turn.graceTimer.unref?.();
    }
  }

  private buildDelegationGuidanceForThread(
    thread: ThreadRecord,
    profile: ProfileRecord,
  ): string | undefined {
    const blueprints = this.store.listBlueprints();
    const catalogsByProfile: Record<string, CatalogSnapshot> = {};
    for (const cat of this.store.listCatalogs()) {
      catalogsByProfile[cat.profileId] = cat;
    }
    const profilesById: Record<string, { hostId: string }> = {};
    for (const p of this.store.listProfiles()) {
      profilesById[p.id] = { hostId: p.hostId };
    }
    const plans = resolveSubagentPlans({
      parentHostId: thread.hostId,
      parentProfileId: profile.id,
      parentAgent: profile.agent,
      parentModel: thread.model ?? profile.defaultModel,
      blueprints,
      overrides: thread.subagentOverrides,
      catalogsByProfile,
      profilesById,
    });
    const federated = plans
      .filter((p) => p.enabled && p.track === "federated")
      .map((p) => {
        const targetHost = this.store.getHost(p.hostId);
        return {
          blueprint: p.blueprint,
          targetLabel: `${p.hostId}/${p.profileId}`,
          model: p.model,
          effort: p.effort,
          isLocalHost: targetHost?.transport === "local",
        };
      });
    const text = buildQuotaSaverGuidance(federated, { quotaSaverMode: thread.quotaSaverMode });
    return text || undefined;
  }

  private async runPromptTurn(
    initialThread: ThreadRecord,
    prompt: string,
    turn: ActiveTurn,
  ): Promise<void> {
    const threadId = initialThread.id;
    try {
      if (turn.cancelled) throw new TurnCancelledError();
      const freshThread = this.store.getThread(threadId) ?? initialThread;
      const rt = await this.ensureRuntime(freshThread, turn);
      if (turn.cancelled) throw new TurnCancelledError();

      rt.abortController = turn.abortController;
      const currentThread = this.store.getThread(threadId) ?? freshThread;
      const effectiveMode = (currentThread.mode as PermissionMode) || "default";
      rt.policy.setMode(effectiveMode);
      rt.engine.sandbox.setAllowOutsideWorkspace(effectiveMode === "full-access");
      rt.turnReceivedExactUsage = false;
      rt.turnEstimatedOutputTokens = 0;

      const prefixParts: string[] = [];
      if (rt.pendingHistoryPrefix) {
        prefixParts.push(rt.pendingHistoryPrefix);
        rt.pendingHistoryPrefix = undefined;
      }
      const latestProfile = this.store.getProfile(currentThread.profileId);
      if (latestProfile) {
        const liveGuidance = this.buildDelegationGuidanceForThread(currentThread, latestProfile);
        if (liveGuidance && liveGuidance !== rt.lastDelegationGuidance) {
          prefixParts.push(liveGuidance);
          rt.lastDelegationGuidance = liveGuidance;
        }
      }
      const effectivePrompt =
        prefixParts.length > 0 ? `${prefixParts.join("\n\n")}\n\n${prompt}` : prompt;

      const resolvedTurn = this.resolveModelAndEffortForProfile(
        currentThread.hostId,
        currentThread.profileId,
        currentThread.model,
        currentThread.effort,
      );
      if (resolvedTurn.warning) {
        this.appendAndBroadcastEventIfExists(threadId, "system_notice", {
          message: resolvedTurn.warning,
        });
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finishOk = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        const finishErr = (err: unknown) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
        turn.forceFinish = () => finishErr(new TurnCancelledError());
        if (turn.cancelled) {
          finishErr(new TurnCancelledError());
          return;
        }
        void rt.driver
          .prompt(effectivePrompt, {
            model: resolvedTurn.model,
            effort: resolvedTurn.effort,
          })
          .then(finishOk, finishErr);
      });

      if (turn.cancelled) {
        throw new TurnCancelledError();
      }

      if (this.closed) return;
      this.flushStreamBuffer(threadId);
      if (!this.store.threadExists(threadId)) return;

      const latest = this.store.getThread(threadId);
      if (latest && !latest.ephemeralRemote) {
        const rsid = rt.driver.getRemoteSessionId?.();
        if (rsid && rsid !== latest.remoteSessionId) {
          this.store.updateThreadRemoteSession(threadId, rsid);
        }
      }

      // Fall back to lightweight token estimate only when backend did not emit exact usage_delta
      if (!rt.turnReceivedExactUsage) {
        this.store.addThreadUsage(threadId, {
          mainInputTokens: Math.ceil(prompt.length / 4),
          mainOutputTokens: rt.turnEstimatedOutputTokens,
        });
      }
      if (this.activeTurns.get(threadId) === turn) {
        const updated = this.store.updateThreadStatus(threadId, "idle");
        this.appendAndBroadcastEventIfExists(threadId, "turn_completed", {
          stopReason: "end_turn",
        });
        if (updated) {
          this.broadcast({ type: "thread_updated", payload: updated });
        }
      }
    } catch (err) {
      if (this.closed) return;
      this.flushStreamBuffer(threadId);
      if (!this.store.threadExists(threadId)) return;
      const isCurrentTurn = this.activeTurns.get(threadId) === turn;
      if (turn.cancelled || err instanceof TurnCancelledError) {
        const updated = isCurrentTurn ? this.store.updateThreadStatus(threadId, "idle") : undefined;
        this.appendAndBroadcastEventIfExists(threadId, "turn_cancelled", {
          reason: "Stopped by user",
        });
        if (updated) {
          this.broadcast({ type: "thread_updated", payload: updated });
        }
      } else {
        const updated = isCurrentTurn ? this.store.updateThreadStatus(threadId, "error") : undefined;
        this.appendAndBroadcastEventIfExists(threadId, "error", {
          message: (err as Error).message,
        });
        if (updated) {
          this.broadcast({ type: "thread_updated", payload: updated });
        }
      }
    } finally {
      if (turn.graceTimer) {
        clearTimeout(turn.graceTimer);
        turn.graceTimer = undefined;
      }
      turn.forceFinish = undefined;
      if (this.activeTurns.get(threadId) === turn) {
        this.activeTurns.delete(threadId);
      }
      this.broadcast({
        type: "tool_activity",
        payload: { threadId, phase: "clear" },
      });
    }
  }

  private async ensureRuntime(thread: ThreadRecord, turn: ActiveTurn): Promise<ActiveRuntime> {
    const existing = this.runtimes.get(thread.id);
    if (existing && existing.profileId === thread.profileId && existing.hostId === thread.hostId) {
      return existing;
    }
    if (existing) {
      this.teardownRuntime(thread.id);
    }

    if (turn.cancelled) throw new TurnCancelledError();

    const host = this.store.getHost(thread.hostId);
    const profile = this.store.getProfile(thread.profileId);
    if (!host || !profile) {
      throw new Error(`Invalid host (${thread.hostId}) or profile (${thread.profileId})`);
    }

    const initialMode =
      (thread.mode as PermissionMode) || this.config.permissions.default_mode || "default";
    const sandbox = new WorkspaceSandbox({
      workspaceRoot: thread.worktreePath,
      allowOutsideWorkspace: initialMode === "full-access",
    });
    const policy = new PolicyEngine({
      mode: initialMode,
      rules: this.buildConfiguredPolicyRules(),
    });

    const getCurrentSignal = () =>
      this.activeTurns.get(thread.id)?.abortController.signal ?? turn.abortController.signal;

    const engine = new LocalToolEngine({
      sandbox,
      policy,
      onToolEvent: (ev) => {
        if (ev.toolName === "dispatch_subagent" || ev.toolName === "call_remote_model") return;
        this.broadcast({
          type: "tool_activity",
          payload: {
            threadId: thread.id,
            phase: ev.phase,
            toolName: ev.toolName,
            summary: ev.summary,
            ok: ev.ok,
          },
        });
      },
      onApprovalNeeded: async (req) =>
        this.requestThreadApproval(thread.id, req, { signal: getCurrentSignal }),
    });

    const threadId = thread.id;
    // Resolve and register Track 2 Federated Subagent tools dynamically (main-host-first by default)
    const resolveLivePlans = () => {
      const latestThread = this.store.getThread(threadId) ?? thread;
      const latestBlueprints = this.store.listBlueprints();
      const catalogsByProfile: Record<string, CatalogSnapshot> = {};
      for (const cat of this.store.listCatalogs()) {
        catalogsByProfile[cat.profileId] = cat;
      }
      const profilesById: Record<string, { hostId: string }> = {};
      for (const p of this.store.listProfiles()) {
        profilesById[p.id] = { hostId: p.hostId };
      }
      return resolveSubagentPlans({
        parentHostId: host.id,
        parentProfileId: profile.id,
        parentAgent: profile.agent,
        parentModel: latestThread.model ?? profile.defaultModel,
        blueprints: latestBlueprints,
        overrides: latestThread.subagentOverrides,
        catalogsByProfile,
        profilesById,
      });
    };
    const plans = resolveLivePlans();

    registerFederatedSubagentTools({
      engine,
      getPlans: resolveLivePlans,
      depth: resolveDepth(thread.depth ?? 0, 0),
      maxDepth: this.config.hub.max_subagent_depth,
      onOffloadedUsage: (inTok, outTok) => {
        if (inTok === 0 && outTok === 0) return;
        const updated = this.store.addThreadUsage(threadId, {
          offloadedInputTokens: inTok,
          offloadedOutputTokens: outTok,
        });
        if (updated) {
          this.broadcast({ type: "thread_updated", payload: updated });
        }
      },
      executor: async (call) =>
        this.executeFederatedSubagent(this.store.getThread(threadId) ?? thread, call),
    });

    if (this.config.hive.enabled) {
      this.hive.registerToolsForThread(thread.id, engine);
    }

    const initialDelegationGuidance = this.buildDelegationGuidanceForThread(thread, profile);

    // Collect prior locally stored conversation history (excluding the just-appended current user_message)
    const storedEvents = this.store.listEvents(thread.id);
    const priorEvents =
      storedEvents.length > 0 && storedEvents[storedEvents.length - 1]?.kind === "user_message"
        ? storedEvents.slice(0, -1)
        : storedEvents;
    const localHistoryContext = formatLocalHistoryContext(priorEvents, {
      maxChars: this.config.compaction.max_chars,
      keepTail: this.config.compaction.keep_tail,
      summaryMaxChars: this.config.compaction.summary_max_chars,
    });

    // Keep Claude's restored history out of `--append-system-prompt` CLI argv; deliver it
    // cleanly over JSON-RPC stdin (`pendingHistoryPrefix`) instead so untrusted model output
    // never enters command-line arguments.
    const supportsSystemPromptAppend =
      profile.agent === "antigravity" ||
      profile.agent === "codex" ||
      profile.agent === "kiro";
    const willAttemptNativeResume = Boolean(thread.remoteSessionId && !thread.ephemeralRemote);
    const historyDeliveredInSystemPrompt =
      supportsSystemPromptAppend && !willAttemptNativeResume && Boolean(localHistoryContext);
    const combinedExtraPrompt =
      [
        initialDelegationGuidance,
        historyDeliveredInSystemPrompt ? localHistoryContext : undefined,
      ]
        .filter(Boolean)
        .join("\n\n") || undefined;

    // Mount configured local stdio MCP servers ([local_mcp.*]) under Policy Gate
    const localMcpConfigs = Object.entries(this.config.local_mcp).map(([name, m]) => ({
      name,
      command: m.command,
      args: m.args,
      env: m.env,
    }));
    // Mount each configured server independently: one broken command must not silently remove
    // every other local MCP tool from the session.
    const mounted =
      localMcpConfigs.length > 0
        ? await mountLocalMcpServersDetailed(engine, localMcpConfigs).catch(() => ({
            clients: [],
            failures: localMcpConfigs.map((c) => ({ name: c.name, error: "mount failed" })),
          }))
        : { clients: [], failures: [] };
    const localMcpClients = mounted.clients;
    for (const failure of mounted.failures) {
      this.appendAndBroadcastEventIfExists(thread.id, "system_notice", {
        message: `Local MCP server "${failure.name}" failed to start and is unavailable for this thread: ${failure.error}`,
      });
    }

    const mcpHandler = new McpJsonRpcHandler(engine);
    const sessionId = `${thread.id}-${crypto.randomBytes(3).toString("hex")}`;

    const built = buildSpawnSpecForAgent({
      sessionId,
      hostId: host.id,
      profileId: profile.id,
      agent: profile.agent,
      remoteBin: profile.remoteBin,
      localWorkspaceRoot: thread.worktreePath,
      localGitBranch: thread.branch,
      model: thread.model ?? profile.defaultModel,
      effort: thread.effort ?? profile.defaultEffort,
      resumeRemoteSessionId: willAttemptNativeResume ? thread.remoteSessionId : undefined,
      ephemeralRemote: thread.ephemeralRemote,
      quotaSaverPrompt: combinedExtraPrompt,
      nativePlans: plans,
    });

    let spawned: { channel: RemoteSessionChannel; localHttpMcp?: LocalHttpMcpServer };
    try {
      spawned = await this.spawnOnHost(host, built.spawn, mcpHandler, () => ({
        sessionId,
        signal: getCurrentSignal(),
        onTerminalOutput: (chunk) => {
          this.broadcast({
            type: "terminal_chunk",
            payload: { threadId, chunk },
          });
        },
      }));
    } catch (err) {
      for (const c of localMcpClients) c.close();
      throw err;
    }
    const channel = spawned.channel;

    if (turn.cancelled) {
      channel.kill();
      for (const c of localMcpClients) c.close();
      await spawned.localHttpMcp?.close();
      throw new TurnCancelledError();
    }

    channel.setMcpHandler((req) =>
      mcpHandler.handleRpc(req, {
        sessionId,
        signal: getCurrentSignal(),
        onTerminalOutput: (chunk) => {
          this.broadcast({
            type: "terminal_chunk",
            payload: { threadId, chunk },
          });
        },
      }),
    );

    let driver: UnifiedDriverSession;
    try {
      driver = await attachDriverSession({
        agent: profile.agent,
        hostId: host.id,
        profileId: profile.id,
        sessionId,
        channel,
        toolEngine: engine,
        model: thread.model ?? profile.defaultModel,
        effort: thread.effort ?? profile.defaultEffort,
        resumeRemoteSessionId: willAttemptNativeResume ? thread.remoteSessionId : undefined,
        ephemeralRemote: thread.ephemeralRemote,
        systemPromptAppend: built.systemPromptAppend,
        developerInstructions: built.developerInstructions,
      });
    } catch (err) {
      channel.kill();
      for (const c of localMcpClients) c.close();
      await spawned.localHttpMcp?.close();
      throw err;
    }

    if (turn.cancelled) {
      channel.kill();
      for (const c of localMcpClients) c.close();
      await spawned.localHttpMcp?.close();
      throw new TurnCancelledError();
    }

    if (!thread.ephemeralRemote) {
      const rsid = driver.getRemoteSessionId?.();
      if (rsid && rsid !== thread.remoteSessionId) {
        const updated = this.store.updateThreadRemoteSession(threadId, rsid);
        if (updated) this.broadcast({ type: "thread_updated", payload: updated });
      }
      driver.onRemoteSessionId?.((rsidUpdate) => {
        if (!rsidUpdate) return;
        const current = this.store.getThread(threadId);
        if (current && !current.ephemeralRemote && rsidUpdate !== current.remoteSessionId) {
          const updated = this.store.updateThreadRemoteSession(threadId, rsidUpdate);
          if (updated) this.broadcast({ type: "thread_updated", payload: updated });
        }
      });
    }

    driver.onQuota?.((snap) => {
      this.store.upsertQuota(snap);
      this.broadcast({ type: "quota_updated", payload: snap });
    });

    // Whenever a fresh remote session starts with prior local turns and history wasn't already
    // delivered via systemPromptAppend/developerInstructions (e.g. OpenCode/Gemini/Droid, or native
    // resume fallback), prepend the restored local transcript once on the first user turn.
    const pendingHistoryPrefix =
      !driver.resumedRemote && !historyDeliveredInSystemPrompt && localHistoryContext
        ? localHistoryContext
        : undefined;

    // Only mark delegation guidance as already delivered when the agent consumed systemPromptAppend /
    // developerInstructions on a fresh session; otherwise runPromptTurn will prepend it once automatically.
    const guidanceDeliveredInSystemPrompt =
      !driver.resumedRemote && Boolean(initialDelegationGuidance) && supportsSystemPromptAppend;

    const rt: ActiveRuntime = {
      threadId,
      sessionId,
      profileId: profile.id,
      hostId: host.id,
      channel,
      driver,
      engine,
      policy,
      abortController: turn.abortController,
      localMcpClients,
      localHttpMcp: spawned.localHttpMcp,
      pendingHistoryPrefix,
      lastDelegationGuidance: guidanceDeliveredInSystemPrompt
        ? initialDelegationGuidance
        : undefined,
      turnReceivedExactUsage: false,
      turnEstimatedOutputTokens: 0,
    };

    channel.on("replay_gap", (info: { droppedFrames?: number }) => {
      const dropped = Number(info?.droppedFrames ?? 0);
      this.appendAndBroadcastEventIfExists(threadId, "system_notice", {
        message: `Reconnected to the remote session, but ${dropped} output frame(s) were lost while disconnected (node replay buffer overflowed). Part of the agent's output above is missing.`,
      });
    });

    driver.onEvent((ev) => {
      if (ev.type === "usage_delta") {
        rt.turnReceivedExactUsage = true;
        const updated = this.store.addThreadUsage(threadId, {
          mainInputTokens: ev.inputTokens ?? 0,
          mainOutputTokens: ev.outputTokens ?? 0,
          mainCachedInputTokens: ev.cachedInputTokens ?? 0,
          mainReasoningTokens: ev.reasoningTokens ?? 0,
          costUsd: ev.costUsd,
          exact: true,
        });
        if (updated) {
          this.broadcast({ type: "thread_updated", payload: updated });
        }
        return;
      }
      if (ev.type === "tool_update") {
        this.flushStreamBuffer(threadId);
        this.broadcast({
          type: "tool_activity",
          payload: {
            threadId,
            phase: ev.status === "completed" || ev.status === "done" ? "end" : "start",
            toolName: ev.toolName ?? "tool",
            summary: ev.summary ?? ev.toolName ?? "tool",
          },
        });
        return;
      }
      if (ev.type === "text_delta" && ev.text) {
        rt.turnEstimatedOutputTokens += Math.ceil(ev.text.length / 4);
        this.bufferStreamEvent(threadId, "text_delta", ev.text);
        return;
      }
      if (ev.type === "thought_delta" && ev.text) {
        this.bufferStreamEvent(threadId, "thought_delta", ev.text);
        return;
      }
      this.appendAndBroadcastEventIfExists(
        threadId,
        ev.type,
        ev as unknown as Record<string, unknown>,
      );
    });

    const initialCatalog = driver.getInitialCatalog?.();
    if (initialCatalog && initialCatalog.models.length > 0) {
      this.store.upsertCatalog(initialCatalog);
      this.broadcast({ type: "catalog_updated", payload: initialCatalog });
    }

    this.runtimes.set(thread.id, rt);
    // Evict runtime if the underlying remote/local CLI process exits unexpectedly so the next turn
    // cleanly respawns and resumes (or restores local history) instead of writing to a dead channel.
    channel.on("exit", () => {
      if (this.runtimes.get(thread.id) === rt) {
        this.runtimes.delete(thread.id);
      }
    });
    return rt;
  }

  private async executeFederatedSubagent(
    parentThread: ThreadRecord,
    call: FederatedSubagentCall,
  ): Promise<FederatedSubagentResult> {
    const turn = this.activeTurns.get(parentThread.id);
    if (turn?.cancelled) {
      return { ok: false, output: "Subagent cancelled by user." };
    }

    const childId = `sub_${crypto.randomBytes(4).toString("hex")}`;
    const host = this.store.getHost(call.hostId);
    const profile = this.store.getProfile(call.profileId);
    if (!host || !profile) {
      return {
        ok: false,
        output: `Federated target not found: host=${call.hostId} profile=${call.profileId}`,
      };
    }

    const sameAsMain = host.id === parentThread.hostId && profile.id === parentThread.profileId;
    const rawChildModel =
      call.model ?? (sameAsMain ? parentThread.model : undefined) ?? profile.defaultModel;
    const resolvedChild = this.resolveModelAndEffortForProfile(
      host.id,
      profile.id,
      rawChildModel,
      call.effort ?? profile.defaultEffort,
    );

    this.appendAndBroadcastEventIfExists(parentThread.id, "subagent_started", {
      childId,
      subagentName: call.subagentName,
      hostId: host.id,
      profileId: profile.id,
      model: resolvedChild.model,
      effort: resolvedChild.effort,
      pureInferenceOnly: call.pureInferenceOnly,
      task: call.task.slice(0, 300),
    });

    const emitStage = (stage: "spawning" | "initializing" | "running") => {
      this.broadcast({
        type: "subagent_status",
        payload: {
          threadId: parentThread.id,
          childId,
          subagentName: call.subagentName,
          stage,
        },
      });
    };
    emitStage("spawning");

    const parentMode = (parentThread.mode as PermissionMode) || "default";
    // Never escalate subagent permissions above the parent thread's mode:
    // read-only subagents clamp down to `plan`, while writable subagents inherit `parentMode`
    // and route any required approvals through the parent thread's approval gate.
    const childPolicyMode: PermissionMode =
      call.readOnly || parentMode === "plan" ? "plan" : parentMode;

    const childSandbox = new WorkspaceSandbox({
      workspaceRoot: parentThread.worktreePath,
      readOnly: call.readOnly || parentMode === "plan",
      allowOutsideWorkspace: parentMode === "full-access",
    });
    const childEngine = new LocalToolEngine({
      sandbox: childSandbox,
      policy: new PolicyEngine({
        mode: childPolicyMode,
        rules: this.buildConfiguredPolicyRules(),
      }),
      onApprovalNeeded: async (req) =>
        this.requestThreadApproval(parentThread.id, req, {
          subagentName: call.subagentName,
          signal: () => turn?.abortController.signal,
        }),
      onToolEvent: (ev) => {
        this.broadcast({
          type: "subagent_tool",
          payload: {
            threadId: parentThread.id,
            childId,
            subagentName: call.subagentName,
            phase: ev.phase,
            toolName: ev.toolName,
            summary: ev.summary,
            ok: ev.ok,
          },
        });
      },
    });
    const childMcp = new McpJsonRpcHandler(childEngine);

    const built = buildSpawnSpecForAgent({
      sessionId: childId,
      hostId: host.id,
      profileId: profile.id,
      agent: profile.agent,
      remoteBin: profile.remoteBin,
      localWorkspaceRoot: parentThread.worktreePath,
      localGitBranch: parentThread.branch,
      model: resolvedChild.model,
      effort: resolvedChild.effort,
      // Federated subagents are disposable one-shot workers: always isolate ephemerally so they never
      // pollute the remote or local agent's conversation history list.
      ephemeralRemote: true,
      pureInferenceOnly: call.pureInferenceOnly,
      nativePlans: [],
    });

    const childCtxFactory = () => ({
      sessionId: childId,
      signal: turn?.abortController.signal,
      onTerminalOutput: (chunk: string) => {
        this.broadcast({
          type: "terminal_chunk",
          payload: { threadId: parentThread.id, chunk },
        });
      },
    });

    let spawned: { channel: RemoteSessionChannel; localHttpMcp?: LocalHttpMcpServer } | undefined;
    let driver: UnifiedDriverSession | undefined;
    let collected = "";
    let exactIn = 0;
    let exactOut = 0;
    let gotExact = false;

    try {
      spawned = await this.spawnOnHost(host, built.spawn, childMcp, childCtxFactory);
      const channel = spawned.channel;
      channel.setMcpHandler((req) => childMcp.handleRpc(req, childCtxFactory()));

      turn?.children.set(childId, {
        childId,
        cancel: () => driver?.cancel(),
        forceKill: () => channel.kill(),
      });

      if (turn?.cancelled) {
        throw new TurnCancelledError();
      }

      emitStage("initializing");
      driver = await attachDriverSession({
        agent: profile.agent,
        hostId: host.id,
        profileId: profile.id,
        sessionId: childId,
        channel,
        toolEngine: childEngine,
        model: resolvedChild.model,
        effort: resolvedChild.effort,
        ephemeralRemote: true,
        systemPromptAppend: built.systemPromptAppend,
        developerInstructions: built.developerInstructions,
      });

      if (turn?.cancelled) {
        throw new TurnCancelledError();
      }

      driver.onEvent((ev) => {
        if (ev.type === "text_delta" && ev.text) {
          collected += ev.text;
          this.broadcast({
            type: "subagent_stream",
            payload: {
              threadId: parentThread.id,
              childId,
              subagentName: call.subagentName,
              stream: "text",
              text: ev.text,
            },
          });
        } else if (ev.type === "thought_delta" && ev.text) {
          this.broadcast({
            type: "subagent_stream",
            payload: {
              threadId: parentThread.id,
              childId,
              subagentName: call.subagentName,
              stream: "thought",
              text: ev.text,
            },
          });
        } else if (ev.type === "tool_update") {
          this.broadcast({
            type: "subagent_tool",
            payload: {
              threadId: parentThread.id,
              childId,
              subagentName: call.subagentName,
              phase: ev.status === "completed" || ev.status === "done" ? "end" : "start",
              toolName: ev.toolName ?? "tool",
              summary: ev.summary ?? ev.toolName ?? "tool",
            },
          });
        } else if (ev.type === "usage_delta") {
          gotExact = true;
          exactIn += ev.inputTokens ?? 0;
          exactOut += ev.outputTokens ?? 0;
        }
      });

      emitStage("running");

      const childPromptParts: string[] = [];
      if (call.systemPrompt?.trim()) {
        childPromptParts.push(`[Subagent Role: ${call.subagentName}]\n${call.systemPrompt.trim()}`);
      }
      if (!call.pureInferenceOnly) {
        const accessLabel =
          childPolicyMode === "plan"
            ? parentMode === "full-access"
              ? "read-only (unrestricted local paths)"
              : "read-only (workspace)"
            : childPolicyMode === "full-access"
              ? "full unrestricted local access (read/write/delete/run_command)"
              : childPolicyMode === "workspace-full"
                ? "workspace full access (read/write/delete/run_command)"
                : "read-write (scoped workspace edits)";
        const extraToolsHint =
          childPolicyMode === "plan"
            ? ""
            : childPolicyMode === "workspace-full" || childPolicyMode === "full-access"
              ? ", `edit_file`, `write_file`, `delete_file`, `run_command`"
              : ", `edit_file`, `write_file`";
        childPromptParts.push(
          [
            `[Workspace Context]`,
            `Local workspace root: ${parentThread.worktreePath}`,
            `Git branch: ${parentThread.branch}`,
            `Access mode: ${accessLabel}`,
            `Use the \`agent_remote_local\` MCP tools (\`read_file\`, \`list_dir\`, \`glob\`, \`grep\`${extraToolsHint}) with paths relative to the workspace root (e.g. "." or "src/index.ts").`,
          ].join("\n"),
        );
      }
      childPromptParts.push(`[Delegated Task]\n${call.task}`);
      const effectiveChildPrompt = childPromptParts.join("\n\n");

      const activeDriver = driver;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (!settled) {
            settled = true;
            try {
              activeDriver.cancel();
            } catch {
              // ignore
            }
            try {
              channel.kill();
            } catch {
              // ignore
            }
            reject(new TurnCancelledError());
          }
        };
        const sig = turn?.abortController.signal;
        if (sig?.aborted) {
          onAbort();
          return;
        }
        sig?.addEventListener("abort", onAbort, { once: true });
        void activeDriver
          .prompt(effectiveChildPrompt, {
            model: resolvedChild.model,
            effort: resolvedChild.effort,
          })
          .then(
            () => {
              sig?.removeEventListener("abort", onAbort);
              if (!settled) {
                settled = true;
                resolve();
              }
            },
            (err) => {
              sig?.removeEventListener("abort", onAbort);
              if (!settled) {
                settled = true;
                reject(err);
              }
            },
          );
      });

      const inTok = gotExact ? exactIn : Math.ceil(call.task.length / 4);
      const outTok = gotExact ? exactOut : Math.ceil(collected.length / 4);
      this.appendAndBroadcastEventIfExists(parentThread.id, "subagent_completed", {
        childId,
        subagentName: call.subagentName,
        hostId: host.id,
        profileId: profile.id,
        model: resolvedChild.model,
        effort: resolvedChild.effort,
        ok: true,
        offloadedTokens: inTok + outTok,
        preview: collected.slice(0, 400),
        text: collected.slice(0, 12_000),
      });
      return {
        ok: true,
        output: collected || "(completed with empty response)",
        inputTokens: inTok,
        outputTokens: outTok,
      };
    } catch (err) {
      const wasCancelled = Boolean(turn?.cancelled) || err instanceof TurnCancelledError;
      const errMsg = wasCancelled ? "Cancelled by user" : (err as Error).message;
      this.appendAndBroadcastEventIfExists(parentThread.id, "subagent_completed", {
        childId,
        subagentName: call.subagentName,
        hostId: host.id,
        profileId: profile.id,
        model: resolvedChild.model,
        effort: resolvedChild.effort,
        ok: false,
        cancelled: wasCancelled,
        error: errMsg,
        offloadedTokens: 0,
        preview: collected.slice(0, 400),
        text: collected.slice(0, 12_000),
      });
      return {
        ok: false,
        output: wasCancelled
          ? `Subagent "${call.subagentName}" cancelled by user.`
          : `Subagent "${call.subagentName}" failed: ${errMsg}`,
      };
    } finally {
      turn?.children.delete(childId);
      try {
        spawned?.channel.kill();
      } catch {
        // ignore
      }
      await spawned?.localHttpMcp?.close().catch(() => {});
    }
  }

  private resolveModelAndEffortForProfile(
    hostId: string,
    profileId: string,
    requestedModel?: string,
    requestedEffort?: ThinkingEffort,
  ): { model?: string; effort?: ThinkingEffort; warning?: string } {
    const catalog = this.store
      .listCatalogs()
      .find((c) => c.hostId === hostId && c.profileId === profileId);
    if (!catalog || catalog.models.length === 0) {
      return { model: requestedModel, effort: requestedEffort };
    }
    const targetEntry = requestedModel
      ? catalog.models.find(
          (m) =>
            m.id === requestedModel ||
            Boolean(m.effortVariantMap && Object.values(m.effortVariantMap).includes(requestedModel)),
        )
      : catalog.models.find((m) => m.isDefault);
    if (!targetEntry) {
      return { model: requestedModel, effort: requestedEffort };
    }
    const resolved = resolveEffortForModel(targetEntry, requestedEffort);
    return {
      model: requestedModel ? targetEntry.id : requestedModel,
      effort: resolved.resolved,
      warning: resolved.downgraded ? resolved.warning : undefined,
    };
  }

  private async spawnOnHost(
    host: HostRecord,
    spec: Parameters<TailnetDirectClient["spawnSession"]>[0],
    mcpHandler?: McpJsonRpcHandler,
    ctxFactory?: () => { sessionId: string; signal?: AbortSignal; onTerminalOutput?: (c: string) => void },
  ): Promise<{ channel: RemoteSessionChannel; localHttpMcp?: LocalHttpMcpServer }> {
    if (host.transport === "local") {
      let localHttpMcp: LocalHttpMcpServer | undefined;
      let mcpUrl: string | undefined;
      let mcpToken: string | undefined;
      if (spec.enableMcpBridge && mcpHandler && ctxFactory) {
        localHttpMcp = new LocalHttpMcpServer(mcpHandler, ctxFactory);
        const started = await localHttpMcp.start();
        mcpUrl = started.url;
        mcpToken = started.token;
      }
      try {
        return {
          channel: new LocalProcessChannel({
            sessionId: spec.sessionId,
            agent: spec.agent,
            command: spec.command,
            args: spec.args,
            env: spec.env,
            ephemeralRemote: spec.ephemeralRemote,
            mcpEndpointUrl: mcpUrl,
            mcpBearerToken: mcpToken,
          }),
          localHttpMcp,
        };
      } catch (err) {
        await localHttpMcp?.close().catch(() => {});
        throw err;
      }
    }

    if (host.transport === "tailscale-ssh" || host.transport === "openssh") {
      if (!host.sshTarget) {
        throw new Error(`Host "${host.id}" (${host.transport}) requires sshTarget`);
      }
      let localHttpMcp: LocalHttpMcpServer | undefined;
      let localMcpPort: number | undefined;
      let mcpToken: string | undefined;
      if (spec.enableMcpBridge && mcpHandler && ctxFactory) {
        localHttpMcp = new LocalHttpMcpServer(mcpHandler, ctxFactory);
        const started = await localHttpMcp.start();
        localMcpPort = started.port;
        mcpToken = started.token;
      }
      let sshChannel: SshSessionChannel | undefined;
      try {
        sshChannel = new SshSessionChannel({
          sshTarget: host.sshTarget,
          transport: host.transport,
          spawnSpec: spec,
          // `ssh_args` is a config-file-only option (same trust level as the config itself);
          // entries with control characters are dropped so they cannot split the argv.
          sshArgs: (this.config.hosts[host.id]?.ssh_args ?? []).filter(
            (a) => typeof a === "string" && a !== "" && !/[\0\r\n]/.test(a),
          ),
          localMcpPort,
          mcpBearerToken: mcpToken,
        });
        await sshChannel.waitForReady();
        return {
          channel: sshChannel,
          localHttpMcp,
        };
      } catch (err) {
        try {
          sshChannel?.kill();
        } catch {
          // ignore
        }
        await localHttpMcp?.close().catch(() => {});
        throw err;
      }
    }

    await this.connectHost(host.id);
    const client = this.clients.get(host.id)!;
    return { channel: await client.spawnSession(spec) };
  }

  private broadcast(msg: { type: string; payload: unknown }): void {
    const raw = JSON.stringify(msg);
    for (const ws of this.uiSockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(raw);
      }
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Defense against DNS rebinding & cross-origin browser CSRF:
    // 1. Validate Host header strictly;
    // 2. Validate Origin header when present (never emit Access-Control-Allow-Origin: *);
    // 3. Require per-startup auth token (Bearer header or HttpOnly SameSite=Strict cookie) for all /api/* routes.
    if (!this.isAllowedHostHeader(req.headers.host)) {
      return sendJson(res, 403, { error: "Forbidden host" });
    }
    if (!this.isAllowedOriginHeader(req.headers.origin)) {
      return sendJson(res, 403, { error: "Forbidden origin" });
    }
    if (req.method === "OPTIONS") {
      res.writeHead(403);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort || 3775}`);
    const pathname = url.pathname;

    // One-click bootstrap URL (`/?token=...`): set HttpOnly SameSite=Strict cookie and redirect to `/`
    // so the secret token does not remain in browser URL history.
    if (req.method === "GET" && pathname === "/" && url.searchParams.has("token")) {
      const qToken = url.searchParams.get("token")?.trim();
      if (!this.constantTimeTokenEquals(qToken)) {
        return sendJson(res, 401, { error: "Invalid hub auth token" });
      }
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": this.sessionCookieHeader(),
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    // Explicit JSON session exchange for browsers opened without `/?token=...`
    if (pathname === "/api/auth/session" && req.method === "POST") {
      if (!AgentRemoteHub.isJsonContentType(req.headers["content-type"])) {
        return sendJson(res, 415, { error: "Content-Type must be application/json" });
      }
      try {
        const body = (await readJsonBody(req)) as { token?: string };
        if (!this.constantTimeTokenEquals(body.token?.trim())) {
          return sendJson(res, 401, { error: "Invalid hub auth token" });
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": this.sessionCookieHeader(),
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        return sendJson(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (pathname.startsWith("/api/")) {
      if (!this.isRequestAuthorized(req, url)) {
        return sendJson(res, 401, { error: "Unauthorized: valid hub token required" });
      }
      // Reject non-JSON mutating requests (defeats text/plain & form-encoded CSRF)
      if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
        const contentLen = Number(req.headers["content-length"] ?? 0);
        const hasBody = contentLen > 0 || Boolean(req.headers["transfer-encoding"]);
        if (hasBody && !AgentRemoteHub.isJsonContentType(req.headers["content-type"])) {
          return sendJson(res, 415, { error: "Content-Type must be application/json" });
        }
      }
    }

    try {
      if (pathname === "/api/state" && req.method === "GET") {
        return sendJson(res, 200, this.getFullState());
      }

      if (pathname === "/api/search" && req.method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const limitRaw = Number(url.searchParams.get("limit") ?? 20);
        const offsetRaw = Number(url.searchParams.get("offset") ?? 0);
        const threadId = url.searchParams.get("threadId")?.trim() || undefined;
        const kind = url.searchParams.get("kind")?.trim() || undefined;
        const results = this.store.searchEvents(q, {
          limit: Number.isFinite(limitRaw) ? limitRaw : 20,
          offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
          threadId,
          kind,
        });
        return sendJson(res, 200, { query: q, results });
      }

      // ---- Hive Rooms API ----
      if (pathname === "/api/hive/rooms" && req.method === "GET") {
        return sendJson(res, 200, { rooms: this.hive.listRoomSummaries() });
      }

      if (pathname === "/api/hive/rooms" && req.method === "POST") {
        const body = (await readJsonBody(req)) as {
          title: string;
          prompt?: string;
          workspaceRoot?: string;
          each?: boolean;
          relayBudget?: number;
          seats: HiveSeatInput[];
          firstSeatIds?: string[];
        };
        try {
          const detail = await this.hive.openRoom({
            title: body.title || "Hive Room",
            prompt: body.prompt ?? "",
            workspaceRoot: body.workspaceRoot || process.cwd(),
            each: body.each,
            relayBudget: body.relayBudget,
            seats: body.seats ?? [],
            firstSeatIds: body.firstSeatIds,
          });
          return sendJson(res, 200, { ok: true, room: detail, state: this.getFullState() });
        } catch (err) {
          return sendJson(res, 400, { error: (err as Error).message });
        }
      }

      if (pathname === "/api/hive/second-look" && req.method === "POST") {
        const body = (await readJsonBody(req)) as {
          sourceThreadId: string;
          reviewerProfileId: string;
          note?: string;
        };
        try {
          const detail = await this.hive.requestSecondLook(body);
          return sendJson(res, 200, { ok: true, room: detail, state: this.getFullState() });
        } catch (err) {
          return sendJson(res, 400, { error: (err as Error).message });
        }
      }

      if (pathname === "/api/hive/frames" && req.method === "POST") {
        const body = (await readJsonBody(req)) as { peerId?: string; frames?: HiveFrame[] };
        const peerId = body.peerId?.trim();
        if (!peerId || !Array.isArray(body.frames)) {
          return sendJson(res, 400, { error: "peerId and frames[] are required" });
        }
        const outbound = this.hive.exchangeFrames(peerId, body.frames);
        return sendJson(res, 200, { ok: true, frames: outbound });
      }

      const hiveRoomMatch = /^\/api\/hive\/rooms\/([^/]+)(\/(say|tasks|answers|pause|seats))?$/.exec(pathname);
      if (hiveRoomMatch) {
        const roomId = decodeURIComponent(hiveRoomMatch[1]!);
        const action = hiveRoomMatch[3];
        try {
          if (req.method === "GET" && !action) {
            const untilRaw = url.searchParams.get("untilClock");
            const untilClock =
              untilRaw !== null && Number.isFinite(Number(untilRaw)) ? Number(untilRaw) : undefined;
            const detail = this.hive.getRoomDetail(roomId, untilClock);
            if (!detail) return sendJson(res, 404, { error: "Hive room not found" });
            return sendJson(res, 200, detail);
          }
          if (req.method === "DELETE" && !action) {
            const ok = this.hive.deleteRoom(roomId);
            if (!ok) return sendJson(res, 404, { error: "Hive room not found" });
            return sendJson(res, 200, { ok: true, state: this.getFullState() });
          }
          if (req.method === "POST" && action === "say") {
            const body = (await readJsonBody(req)) as { text: string; to?: string[] };
            const detail = await this.hive.humanSay(roomId, body);
            return sendJson(res, 200, { ok: true, room: detail });
          }
          if (req.method === "POST" && action === "tasks") {
            const body = (await readJsonBody(req)) as Parameters<HiveRoomManager["humanAddOrAssignTask"]>[1];
            const detail = await this.hive.humanAddOrAssignTask(roomId, body);
            return sendJson(res, 200, { ok: true, room: detail });
          }
          if (req.method === "POST" && action === "answers") {
            const body = (await readJsonBody(req)) as { askId: string; optionId?: string; text?: string };
            const detail = await this.hive.humanAnswerAsk(roomId, body);
            return sendJson(res, 200, { ok: true, room: detail });
          }
          if (req.method === "POST" && action === "pause") {
            const body = (await readJsonBody(req)) as { paused: boolean; relayBudget?: number; reason?: string };
            const detail = this.hive.setRoomPause(roomId, body);
            return sendJson(res, 200, { ok: true, room: detail });
          }
          if (req.method === "POST" && action === "seats") {
            const body = (await readJsonBody(req)) as
              | { action: "invite"; seat: HiveSeatInput }
              | { action: "seatMode"; seatId: string; mode: string }
              | { action: "seatRebind"; seatId: string; patch: SeatRebindPatch }
              | { action: "seatRemove"; seatId: string };
            const detail = await this.hive.updateSeat(roomId, body);
            return sendJson(res, 200, { ok: true, room: detail });
          }
        } catch (err) {
          return sendJson(res, 400, { error: (err as Error).message });
        }
      }

      if (pathname === "/api/auth/keygen" && req.method === "POST") {
        const body = (await readJsonBody(req)) as {
          type?: "ed25519" | "token";
          comment?: string;
          importPrivateKey?: string;
        };
        if (body.type === "token") {
          return sendJson(res, 200, { ok: true, token: generateApiKey() });
        }
        try {
          const kp = body.importPrivateKey?.trim()
            ? deriveEd25519PublicKey(body.importPrivateKey, body.comment)
            : generateEd25519Keypair(body.comment);
          return sendJson(res, 200, { ok: true, ...kp });
        } catch (err) {
          return sendJson(res, 400, { error: (err as Error).message });
        }
      }

      if (pathname === "/api/hosts" && req.method === "POST") {
        const body = (await readJsonBody(req)) as HostRecord;
        const id = body.id?.trim();
        if (!id) {
          return sendJson(res, 400, { error: "Host ID is required" });
        }
        const existing = this.store.getHost(id);
        const transport = body.transport ?? "tailnet-direct";
        const authMode = body.authMode ?? "tailscale-serve";
        const endpoint =
          transport === "tailnet-direct"
            ? normalizeTailnetEndpoint(body.endpoint ?? "")
            : (body.endpoint ?? "").trim();
        let bearerToken: string | undefined;
        if (authMode === "dev-token") {
          const incomingToken = body.bearerToken?.trim();
          bearerToken =
            !incomingToken || incomingToken === "***" ? existing?.bearerToken : incomingToken;
        }
        let privateKeyPem: string | undefined;
        let publicKey: string | undefined;
        if (authMode === "pubkey") {
          const incomingPriv = body.privateKeyPem?.trim();
          if (incomingPriv && incomingPriv !== "***") {
            try {
              const derived = deriveEd25519PublicKey(incomingPriv, body.name?.trim() || id);
              privateKeyPem = derived.privateKeyPem;
              publicKey = derived.publicKey;
            } catch (err) {
              return sendJson(res, 400, { error: `Invalid Ed25519 private key: ${(err as Error).message}` });
            }
          } else if (existing?.privateKeyPem) {
            privateKeyPem = existing.privateKeyPem;
            publicKey = existing.publicKey;
          } else {
            return sendJson(res, 400, {
              error: "Ed25519 private key is required for pubkey auth (generate a keypair or paste an existing private key)",
            });
          }
        }
        const normalizedHost: HostRecord = {
          id,
          name: body.name?.trim() || id,
          transport,
          endpoint,
          authMode,
          bearerToken,
          privateKeyPem,
          publicKey,
          sshTarget: body.sshTarget?.trim() || undefined,
          maxSessions: Number(body.maxSessions) > 0 ? Number(body.maxSessions) : 8,
        };
        // Evict stale runtimes & transport client / cached probe / error when host config changes
        this.teardownRuntimesForHost(id);
        this.clients.get(id)?.close();
        this.clients.delete(id);
        this.probeCache.delete(id);
        this.hostErrors.delete(id);
        this.store.upsertHost(normalizedHost);
        const state = this.getFullState();
        this.broadcast({ type: "state_snapshot", payload: state });
        return sendJson(res, 200, {
          ok: true,
          host: {
            ...normalizedHost,
            bearerToken: normalizedHost.bearerToken ? "***" : undefined,
            privateKeyPem: undefined,
            hasPrivateKey: Boolean(normalizedHost.privateKeyPem),
          },
          state,
        });
      }

      const hostMatch = /^\/api\/hosts\/([^/]+)(\/(connect|probe))?$/.exec(pathname);
      if (hostMatch) {
        const hostId = decodeURIComponent(hostMatch[1]!);
        const action = hostMatch[3];
        if (req.method === "DELETE" && !action) {
          for (const [tid, rt] of this.runtimes.entries()) {
            if (rt.hostId === hostId) {
              rt.abortController.abort();
              rt.channel.kill();
              for (const c of rt.localMcpClients) c.close();
              await rt.localHttpMcp?.close();
              this.runtimes.delete(tid);
            }
          }
          this.clients.get(hostId)?.close();
          this.clients.delete(hostId);
          this.probeCache.delete(hostId);
          this.hostErrors.delete(hostId);
          this.store.deleteHost(hostId);
          const state = this.getFullState();
          this.broadcast({ type: "state_snapshot", payload: state });
          return sendJson(res, 200, { ok: true, state });
        }
        if (req.method === "POST" && (action === "connect" || action === "probe")) {
          const probe = await this.connectHost(hostId);
          return sendJson(res, 200, { ok: true, probe, state: this.getFullState() });
        }
      }

      if (pathname === "/api/profiles" && req.method === "POST") {
        const body = (await readJsonBody(req)) as ProfileRecord;
        const id = body.id?.trim();
        if (!id) {
          return sendJson(res, 400, { error: "Profile ID is required" });
        }
        const normalizedProfile: ProfileRecord = {
          ...body,
          id,
          name: body.name?.trim() || id,
          hostId: body.hostId?.trim(),
          remoteBin: body.remoteBin?.trim() || undefined,
          defaultModel: body.defaultModel?.trim() || undefined,
        };
        this.store.upsertProfile(normalizedProfile);
        const state = this.getFullState();
        this.broadcast({ type: "state_snapshot", payload: state });
        return sendJson(res, 200, { ok: true, profile: normalizedProfile, state });
      }

      const profMatch = /^\/api\/profiles\/([^/]+)(\/(refresh-models|refresh-quota))?$/.exec(pathname);
      if (profMatch) {
        const profileId = decodeURIComponent(profMatch[1]!);
        if (req.method === "DELETE" && !profMatch[2]) {
          this.store.deleteProfile(profileId);
          const state = this.getFullState();
          this.broadcast({ type: "state_snapshot", payload: state });
          return sendJson(res, 200, { ok: true, state });
        }
        if (req.method === "POST" && profMatch[3] === "refresh-models") {
          const snapshot = await this.refreshProfileModels(profileId);
          return sendJson(res, 200, { ok: true, snapshot });
        }
        if (req.method === "POST" && profMatch[3] === "refresh-quota") {
          const snapshot = await this.refreshProfileQuota(profileId);
          return sendJson(res, 200, { ok: true, snapshot });
        }
      }

      if (pathname === "/api/subagents" && req.method === "POST") {
        const bp = (await readJsonBody(req)) as SubagentBlueprint;
        this.store.upsertBlueprint(bp);
        const state = this.getFullState();
        this.broadcast({ type: "state_snapshot", payload: state });
        return sendJson(res, 200, { ok: true, blueprint: bp, state });
      }

      const subDel = /^\/api\/subagents\/([^/]+)$/.exec(pathname);
      if (subDel && req.method === "DELETE") {
        this.store.deleteBlueprint(decodeURIComponent(subDel[1]!));
        const state = this.getFullState();
        this.broadcast({ type: "state_snapshot", payload: state });
        return sendJson(res, 200, { ok: true, state });
      }

      if (pathname === "/api/threads" && req.method === "POST") {
        const body = (await readJsonBody(req)) as Parameters<AgentRemoteHub["createThread"]>[0];
        const thread = await this.createThread(body);
        return sendJson(res, 200, { ok: true, thread });
      }

      const threadMatch = /^\/api\/threads\/([^/]+)(\/(prompt|cancel|diff|commit|events))?$/.exec(
        pathname,
      );
      if (threadMatch) {
        const threadId = decodeURIComponent(threadMatch[1]!);
        const action = threadMatch[3];
        if (req.method === "GET" && (!action || action === "events")) {
          const thread = this.store.getThread(threadId);
          if (!thread) return sendJson(res, 404, { error: "Thread not found" });
          this.flushStreamBuffer(threadId);
          const limitParam = Number(url.searchParams.get("limit") ?? 500);
          const beforeIdRaw = url.searchParams.get("beforeId");
          const beforeId = beforeIdRaw !== null && Number.isFinite(Number(beforeIdRaw))
            ? Number(beforeIdRaw)
            : undefined;
          return sendJson(res, 200, {
            thread,
            events: this.store.listEvents(
              threadId,
              Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 500,
              beforeId,
            ),
          });
        }
        if (req.method === "DELETE" && !action) {
          this.discardStreamBuffer(threadId);
          this.cancelThread(threadId, true);
          const existingRt = this.runtimes.get(threadId);
          if (existingRt) {
            existingRt.engine.spill.deleteSession(existingRt.sessionId);
          }
          this.teardownRuntime(threadId);
          this.store.deleteThread(threadId);
          const state = this.getFullState();
          this.broadcast({ type: "state_snapshot", payload: state });
          return sendJson(res, 200, { ok: true, state });
        }
        if (req.method === "POST" && action === "prompt") {
          const body = (await readJsonBody(req)) as Parameters<AgentRemoteHub["sendPrompt"]>[1];
          await this.sendPrompt(threadId, body);
          return sendJson(res, 202, { ok: true });
        }
        if (req.method === "POST" && action === "cancel") {
          this.cancelThread(threadId);
          return sendJson(res, 200, { ok: true, state: this.getFullState() });
        }
        if (req.method === "GET" && action === "diff") {
          const thread = this.store.getThread(threadId);
          if (!thread) return sendJson(res, 404, { error: "Thread not found" });
          const wtMgr = new WorktreeManager(thread.worktreePath);
          const isGit = await wtMgr.isGitRepo();
          if (!isGit) return sendJson(res, 200, { files: [], diff: "" });
          const files = await wtMgr.getStatus(thread.worktreePath);
          const diff = await wtMgr.getDiff(thread.worktreePath);
          return sendJson(res, 200, { files, diff });
        }
        if (req.method === "POST" && action === "commit") {
          const thread = this.store.getThread(threadId);
          if (!thread) return sendJson(res, 404, { error: "Thread not found" });
          const body = (await readJsonBody(req)) as { message: string };
          const wtMgr = new WorktreeManager(thread.worktreePath);
          const sha = await wtMgr.commitAll(body.message || "agent-remote changes", thread.worktreePath);
          return sendJson(res, 200, { ok: true, sha });
        }
      }

      const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(pathname);
      if (approvalMatch && req.method === "POST") {
        const body = (await readJsonBody(req)) as ApprovalOutcome;
        const ok = this.resolveApproval(decodeURIComponent(approvalMatch[1]!), body);
        return sendJson(res, ok ? 200 : 404, { ok });
      }

      // Serve built static Web UI when available (strictly confined inside webDistDir)
      if (this.webDistDir && fs.existsSync(this.webDistDir)) {
        const rootDir = fs.realpathSync(this.webDistDir);
        const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
        let decodedPath: string;
        try {
          decodedPath = decodeURIComponent(pathname);
        } catch {
          return sendJson(res, 400, { error: "Invalid path encoding" });
        }
        if (decodedPath.includes("\0")) {
          return sendJson(res, 400, { error: "Invalid path" });
        }
        const safeRel = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
        const resolved = path.resolve(rootDir, safeRel);
        if (resolved !== rootDir && !resolved.startsWith(rootPrefix)) {
          return sendJson(res, 403, { error: "Forbidden path" });
        }
        let target = resolved;
        if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
          target = path.resolve(rootDir, "index.html");
        }
        if (fs.existsSync(target)) {
          const realTarget = fs.realpathSync(target);
          if (!realTarget.startsWith(rootPrefix)) {
            return sendJson(res, 403, { error: "Forbidden path" });
          }
          res.writeHead(200, {
            "Content-Type": guessMime(realTarget),
            "X-Content-Type-Options": "nosniff",
          });
          fs.createReadStream(realTarget).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  }
}

function parseGenericModelLines(raw: string) {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((line) => {
      const id = line.split(/\s+/)[0]!;
      return {
        id,
        displayName: id,
        source: "cli-probe" as const,
        capabilities: { supportsThinking: false, supportedEfforts: [] },
      };
    });
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BODY_BYTES = 10 * 1024 * 1024;
    req.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Request body exceeds 10MB limit"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function guessMime(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  if (filePath.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}
