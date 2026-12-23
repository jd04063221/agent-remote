import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function getDefaultDbPath(override?: string): string {
  return override ?? path.join(os.homedir(), ".config", "agent-remote", "hub.sqlite");
}
import type {
  AgentKind,
  CatalogSnapshot,
  QuotaSnapshot,
  SubagentBlueprint,
  SubagentTaskOverride,
  ThinkingEffort,
  TokenUsageBreakdown,
  TransportMode,
} from "@agent-remote/protocol";

export interface HostRecord {
  id: string;
  name: string;
  transport: TransportMode | "local";
  endpoint: string;
  authMode: "tailscale-serve" | "tailscaled-whois" | "pubkey" | "dev-token" | "none";
  bearerToken?: string;
  privateKeyPem?: string;
  publicKey?: string;
  sshTarget?: string;
  maxSessions: number;
}

export interface ProfileRecord {
  id: string;
  name: string;
  hostId: string;
  agent: AgentKind;
  remoteBin?: string;
  defaultModel?: string;
  defaultEffort?: ThinkingEffort;
}

export interface ThreadRecord {
  id: string;
  title: string;
  workspaceRoot: string;
  worktreePath: string;
  branch: string;
  hostId: string;
  profileId: string;
  model?: string;
  effort?: ThinkingEffort;
  mode: string;
  quotaSaverMode: boolean;
  remoteSessionId?: string;
  ephemeralRemote: boolean;
  depth?: number;
  subagentOverrides: Record<string, SubagentTaskOverride>;
  usage: TokenUsageBreakdown;
  status: "idle" | "running" | "waiting_approval" | "error";
  createdAt: string;
  updatedAt: string;
}

export interface SearchEventsOptions {
  limit?: number;
  offset?: number;
  threadId?: string;
  kind?: string;
}

export interface HiveRoomMetaRecord {
  id: string;
  title: string;
  workspaceRoot: string;
  each: boolean;
  paused: boolean;
  deleted: boolean;
  relayBudget: number;
  turnsSinceHuman: number;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadEventRecord {
  id: number;
  threadId: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

const LEGACY_SEED_MODEL = "deepseek/deepseek-4.1-flash";

const DEFAULT_BLUEPRINTS: SubagentBlueprint[] = [
  {
    name: "explorer",
    description: "Fast codebase scan and concise context summary",
    systemPrompt:
      "Locate relevant files, symbols, and call chains quickly. Return a crisp structured summary instead of raw file dumps.",
    tools: ["read_file", "grep", "glob", "list_dir"],
    executionMode: "auto",
  },
  {
    name: "implementer",
    description: "Scoped code edits and unit test writing delegated from main architect",
    systemPrompt:
      "Implement the requested scoped changes cleanly, run local tests, and report a short summary of modified files and test results.",
    tools: ["read_file", "edit_file", "write_file", "run_command", "grep", "glob"],
    executionMode: "auto",
  },
  {
    name: "architect",
    description: "Deep architectural design, security review, and root-cause analysis",
    systemPrompt:
      "Focus on invariants, concurrency safety, edge cases, and minimal clean designs.",
    tools: ["read_file", "grep", "glob", "list_dir"],
    executionMode: "auto",
  },
];

const INDEXED_PAYLOAD_KEYS = ["text", "preview", "message", "output", "summary", "title", "prompt"];

/** 抽出值得检索的文本字段（避免把整份 JSON 塞进索引）。 */
function indexableText(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of INDEXED_PAYLOAD_KEYS) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) parts.push(value.trim());
  }
  return parts.join("\n").slice(0, 64 * 1024);
}

/**
 * CJK 文本没有空格分词，unicode61 会把整段中文当成一个 token。
 * 索引与查询两侧都按“一字一 token”处理，才能支持中文子串检索。
 */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

export function normalizeCjkForIndex(text: string): string {
  let out = "";
  for (const ch of text) out += CJK_CHAR.test(ch) ? ` ${ch} ` : ch;
  return out.replace(/\s+/g, " ").trim();
}

/** 把自由文本转成安全的 FTS5 查询：每个词加引号，内部引号翻倍；CJK 与 ASCII 混合词按索引侧同一规则展开。 */
export function toFtsQuery(query: string): string {
  const terms = query
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 12);
  return terms
    .map((term) => {
      const body = normalizeCjkForIndex(term);
      return `"${body.replaceAll('"', '""')}"`;
    })
    .filter((token) => token !== '""')
    .join(" ");
}

export class HubStore {
  private readonly db: DatabaseSync;
  private ftsEnabled = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Windows / restricted FS
      }
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch {
        // Windows / restricted FS
      }
    }
    this.migrate();
    this.backfillSearchIndex();
    this.seedDefaults();
  }

  private closed = false;

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hosts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        transport TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        auth_mode TEXT NOT NULL,
        bearer_token TEXT,
        private_key_pem TEXT,
        public_key TEXT,
        ssh_target TEXT,
        max_sessions INTEGER NOT NULL DEFAULT 8
      );

      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        remote_bin TEXT,
        default_model TEXT,
        default_effort TEXT
      );

      CREATE TABLE IF NOT EXISTS model_catalogs (
        cache_key TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quota_snapshots (
        cache_key TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subagent_blueprints (
        name TEXT PRIMARY KEY,
        blueprint_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch TEXT NOT NULL,
        host_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        mode TEXT NOT NULL DEFAULT 'default',
        quota_saver_mode INTEGER NOT NULL DEFAULT 0,
        remote_session_id TEXT,
        ephemeral_remote INTEGER NOT NULL DEFAULT 0,
        subagent_overrides_json TEXT NOT NULL DEFAULT '{}',
        usage_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_thread_events_tid ON thread_events(thread_id, id);
    `);

    // 会话全文检索：独立 FTS5 内容表，由 appendEvent / deleteThread 同步维护（不依赖触发器，行为可测）。
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS thread_events_fts USING fts5(
          thread_id UNINDEXED,
          event_id UNINDEXED,
          kind UNINDEXED,
          body,
          tokenize = 'unicode61'
        );
      `);
      this.ftsEnabled = true;
    } catch {
      // 极简 SQLite 构建可能没有 FTS5：退化为无全文检索，其余功能不受影响。
      this.ftsEnabled = false;
    }

    // Hive 房间元数据与 append-only 记录表
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hive_rooms (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        each_mode INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        relay_budget INTEGER NOT NULL DEFAULT 60,
        turns_since_human INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hive_room_records (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        record_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(room_id, record_id)
      );
      CREATE INDEX IF NOT EXISTS idx_hive_room_records_rid ON hive_room_records(room_id, seq);
    `);

    // Forward-compatible column migrations for existing ~/.config/agent-remote/hub.sqlite files
    const hostCols = this.db.prepare("PRAGMA table_info(hosts)").all() as Array<{ name: string }>;
    const hostColSet = new Set(hostCols.map((c) => c.name));
    if (!hostColSet.has("private_key_pem")) {
      this.db.exec("ALTER TABLE hosts ADD COLUMN private_key_pem TEXT");
    }
    if (!hostColSet.has("public_key")) {
      this.db.exec("ALTER TABLE hosts ADD COLUMN public_key TEXT");
    }

    const cols = this.db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>;
    const colSet = new Set(cols.map((c) => c.name));
    if (!colSet.has("remote_session_id")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN remote_session_id TEXT");
    }
    if (!colSet.has("ephemeral_remote")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN ephemeral_remote INTEGER NOT NULL DEFAULT 0");
    }
    // Records which Hub process currently drives a running thread so a second Hub sharing this
    // SQLite file (e.g. desktop app + `ar hub`) never resets another live process's threads.
    if (!colSet.has("active_instance_id")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN active_instance_id TEXT");
    }
    if (!colSet.has("active_heartbeat_at")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN active_heartbeat_at TEXT");
    }
    if (!colSet.has("depth")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN depth INTEGER NOT NULL DEFAULT 0");
    }
  }

  private seedDefaults(): void {
    const count = this.db
      .prepare("SELECT COUNT(*) as c FROM subagent_blueprints")
      .get() as { c: number };
    if (count.c === 0) {
      for (const bp of DEFAULT_BLUEPRINTS) {
        this.upsertBlueprint(bp);
      }
      return;
    }

    // Migrate legacy v0.1.0-v0.1.2 seeded blueprints that hardcoded `deepseek/deepseek-4.1-flash`
    // without binding a target profile, so they inherit the main host's agent instead of failing.
    for (const bp of this.listBlueprints()) {
      if (
        (bp.name === "explorer" || bp.name === "implementer") &&
        !bp.defaultProfileId &&
        bp.defaultModel === LEGACY_SEED_MODEL
      ) {
        const cleaned: SubagentBlueprint = {
          ...bp,
          defaultModel: undefined,
          defaultEffort: undefined,
          executionMode: bp.name === "explorer" && bp.executionMode === "federated" ? "auto" : bp.executionMode,
        };
        this.upsertBlueprint(cleaned);
      }
    }
  }

  // ---- Hosts ----
  listHosts(): HostRecord[] {
    const rows = this.db.prepare("SELECT * FROM hosts ORDER BY name ASC").all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      transport: String(r.transport) as HostRecord["transport"],
      endpoint: String(r.endpoint),
      authMode: String(r.auth_mode) as HostRecord["authMode"],
      bearerToken: r.bearer_token ? String(r.bearer_token) : undefined,
      privateKeyPem: r.private_key_pem ? String(r.private_key_pem) : undefined,
      publicKey: r.public_key ? String(r.public_key) : undefined,
      sshTarget: r.ssh_target ? String(r.ssh_target) : undefined,
      maxSessions: Number(r.max_sessions),
    }));
  }

  getHost(id: string): HostRecord | undefined {
    return this.listHosts().find((h) => h.id === id);
  }

  upsertHost(host: HostRecord): void {
    this.db
      .prepare(
        `INSERT INTO hosts (id, name, transport, endpoint, auth_mode, bearer_token, private_key_pem, public_key, ssh_target, max_sessions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, transport=excluded.transport, endpoint=excluded.endpoint,
           auth_mode=excluded.auth_mode, bearer_token=excluded.bearer_token,
           private_key_pem=excluded.private_key_pem, public_key=excluded.public_key,
           ssh_target=excluded.ssh_target, max_sessions=excluded.max_sessions`,
      )
      .run(
        host.id,
        host.name,
        host.transport,
        host.endpoint,
        host.authMode,
        host.bearerToken ?? null,
        host.privateKeyPem ?? null,
        host.publicKey ?? null,
        host.sshTarget ?? null,
        host.maxSessions,
      );
  }

  deleteHost(id: string): void {
    this.db.prepare("DELETE FROM model_catalogs WHERE host_id = ?").run(id);
    this.db.prepare("DELETE FROM quota_snapshots WHERE host_id = ?").run(id);
    this.db.prepare("DELETE FROM profiles WHERE host_id = ?").run(id);
    this.db.prepare("DELETE FROM hosts WHERE id = ?").run(id);
  }

  // ---- Profiles ----
  listProfiles(): ProfileRecord[] {
    const rows = this.db.prepare("SELECT * FROM profiles ORDER BY name ASC").all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      hostId: String(r.host_id),
      agent: String(r.agent) as AgentKind,
      remoteBin: r.remote_bin ? String(r.remote_bin) : undefined,
      defaultModel: r.default_model ? String(r.default_model) : undefined,
      defaultEffort: r.default_effort ? (String(r.default_effort) as ThinkingEffort) : undefined,
    }));
  }

  getProfile(id: string): ProfileRecord | undefined {
    return this.listProfiles().find((p) => p.id === id);
  }

  upsertProfile(profile: ProfileRecord): void {
    this.db
      .prepare(
        `INSERT INTO profiles (id, name, host_id, agent, remote_bin, default_model, default_effort)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, host_id=excluded.host_id, agent=excluded.agent,
           remote_bin=excluded.remote_bin, default_model=excluded.default_model,
           default_effort=excluded.default_effort`,
      )
      .run(
        profile.id,
        profile.name,
        profile.hostId,
        profile.agent,
        profile.remoteBin ?? null,
        profile.defaultModel ?? null,
        profile.defaultEffort ?? null,
      );
  }

  deleteProfile(id: string): void {
    this.db.prepare("DELETE FROM model_catalogs WHERE profile_id = ?").run(id);
    this.db.prepare("DELETE FROM quota_snapshots WHERE profile_id = ?").run(id);
    this.db.prepare("DELETE FROM profiles WHERE id = ?").run(id);
  }

  // ---- Model Catalog Cache ----
  listCatalogs(): CatalogSnapshot[] {
    const rows = this.db.prepare("SELECT snapshot_json FROM model_catalogs").all() as Array<{
      snapshot_json: string;
    }>;
    return rows.map((r) => JSON.parse(r.snapshot_json) as CatalogSnapshot);
  }

  upsertCatalog(snapshot: CatalogSnapshot): void {
    const key = `${snapshot.hostId}::${snapshot.profileId}`;
    this.db
      .prepare(
        `INSERT INTO model_catalogs (cache_key, host_id, profile_id, snapshot_json, fetched_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           snapshot_json=excluded.snapshot_json, fetched_at=excluded.fetched_at`,
      )
      .run(key, snapshot.hostId, snapshot.profileId, JSON.stringify(snapshot), snapshot.fetchedAt);
  }

  // ---- Remote Quota Cache ----
  listQuotas(): QuotaSnapshot[] {
    const rows = this.db.prepare("SELECT snapshot_json FROM quota_snapshots").all() as Array<{
      snapshot_json: string;
    }>;
    return rows.map((r) => JSON.parse(r.snapshot_json) as QuotaSnapshot);
  }

  upsertQuota(snapshot: QuotaSnapshot): void {
    const key = `${snapshot.hostId}::${snapshot.profileId}`;
    this.db
      .prepare(
        `INSERT INTO quota_snapshots (cache_key, host_id, profile_id, snapshot_json, fetched_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           snapshot_json=excluded.snapshot_json, fetched_at=excluded.fetched_at`,
      )
      .run(key, snapshot.hostId, snapshot.profileId, JSON.stringify(snapshot), snapshot.fetchedAt);
  }

  // ---- Subagent Blueprints ----
  listBlueprints(): SubagentBlueprint[] {
    const rows = this.db
      .prepare("SELECT blueprint_json FROM subagent_blueprints ORDER BY name ASC")
      .all() as Array<{ blueprint_json: string }>;
    return rows.map((r) => JSON.parse(r.blueprint_json) as SubagentBlueprint);
  }

  upsertBlueprint(bp: SubagentBlueprint): void {
    this.db
      .prepare(
        `INSERT INTO subagent_blueprints (name, blueprint_json) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET blueprint_json=excluded.blueprint_json`,
      )
      .run(bp.name, JSON.stringify(bp));
  }

  deleteBlueprint(name: string): void {
    this.db.prepare("DELETE FROM subagent_blueprints WHERE name = ?").run(name);
  }

  // ---- Threads & Events ----
  listThreads(): ThreadRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM threads ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToThread);
  }

  getThread(id: string): ThreadRecord | undefined {
    const row = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToThread(row) : undefined;
  }

  upsertThread(thread: ThreadRecord): void {
    const depth =
      typeof thread.depth === "number" && Number.isInteger(thread.depth) && thread.depth >= 0
        ? thread.depth
        : 0;
    this.db
      .prepare(
        `INSERT INTO threads (
           id, title, workspace_root, worktree_path, branch, host_id, profile_id,
           model, effort, mode, quota_saver_mode, remote_session_id, ephemeral_remote,
           depth, subagent_overrides_json, usage_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title=excluded.title, host_id=excluded.host_id, profile_id=excluded.profile_id,
           model=excluded.model, effort=excluded.effort, mode=excluded.mode,
           quota_saver_mode=excluded.quota_saver_mode,
           remote_session_id=excluded.remote_session_id,
           ephemeral_remote=excluded.ephemeral_remote,
           depth=excluded.depth,
           subagent_overrides_json=excluded.subagent_overrides_json,
           usage_json=excluded.usage_json, status=excluded.status, updated_at=excluded.updated_at`,
      )
      .run(
        thread.id,
        thread.title,
        thread.workspaceRoot,
        thread.worktreePath,
        thread.branch,
        thread.hostId,
        thread.profileId,
        thread.model ?? null,
        thread.effort ?? null,
        thread.mode,
        thread.quotaSaverMode ? 1 : 0,
        thread.remoteSessionId ?? null,
        thread.ephemeralRemote ? 1 : 0,
        depth,
        JSON.stringify(thread.subagentOverrides),
        JSON.stringify(thread.usage),
        thread.status,
        thread.createdAt,
        thread.updatedAt,
      );
  }

  threadExists(id: string): boolean {
    const row = this.db.prepare("SELECT 1 as ok FROM threads WHERE id = ?").get(id) as
      | { ok: number }
      | undefined;
    return Boolean(row);
  }

  /**
   * Clears `running` / `waiting_approval` threads left behind by a crashed Hub.
   *
   * Threads whose owning instance is still heartbeating are left untouched, so starting a second
   * Hub on the same database cannot knock out turns that another live process is driving.
   */
  resetStaleActiveThreads(ownInstanceId?: string, staleAfterMs = 90_000): number {
    const now = Date.now();
    const rows = this.db
      .prepare(
        "SELECT id, active_instance_id, active_heartbeat_at FROM threads WHERE status IN ('running', 'waiting_approval')",
      )
      .all() as Array<Record<string, unknown>>;

    const stmt = this.db.prepare(
      "UPDATE threads SET status = 'idle', active_instance_id = NULL, active_heartbeat_at = NULL, updated_at = ? WHERE id = ?",
    );
    const nowIso = new Date(now).toISOString();
    let changed = 0;
    for (const row of rows) {
      const owner = row.active_instance_id ? String(row.active_instance_id) : undefined;
      const beatRaw = row.active_heartbeat_at ? String(row.active_heartbeat_at) : undefined;
      const beatMs = beatRaw ? Date.parse(beatRaw) : NaN;
      const ownedByLiveOtherInstance =
        Boolean(owner) &&
        owner !== ownInstanceId &&
        Number.isFinite(beatMs) &&
        now - beatMs < staleAfterMs;
      if (ownedByLiveOtherInstance) continue;
      stmt.run(nowIso, String(row.id));
      changed++;
    }
    return changed;
  }

  updateThreadStatus(
    id: string,
    status: ThreadRecord["status"],
    instanceId?: string,
  ): ThreadRecord | undefined {
    const now = new Date().toISOString();
    const isActive = status === "running" || status === "waiting_approval";
    const res = this.db
      .prepare(
        "UPDATE threads SET status = ?, active_instance_id = ?, active_heartbeat_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        status,
        isActive ? (instanceId ?? null) : null,
        isActive ? now : null,
        now,
        id,
      );
    if (Number(res.changes ?? 0) === 0) return undefined;
    return this.getThread(id);
  }

  /** Refreshes the liveness heartbeat for threads this Hub instance is actively driving. */
  touchActiveThreads(instanceId: string, threadIds: string[]): void {
    if (threadIds.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE threads SET active_instance_id = ?, active_heartbeat_at = ? WHERE id = ? AND status IN ('running', 'waiting_approval')",
    );
    for (const id of threadIds) {
      stmt.run(instanceId, now, id);
    }
  }

  updateThreadRemoteSession(id: string, remoteSessionId: string): ThreadRecord | undefined {
    const now = new Date().toISOString();
    const res = this.db
      .prepare("UPDATE threads SET remote_session_id = ?, updated_at = ? WHERE id = ?")
      .run(remoteSessionId, now, id);
    if (Number(res.changes ?? 0) === 0) return undefined;
    return this.getThread(id);
  }

  addThreadUsage(
    id: string,
    delta: {
      mainInputTokens?: number;
      mainOutputTokens?: number;
      mainCachedInputTokens?: number;
      mainReasoningTokens?: number;
      offloadedInputTokens?: number;
      offloadedOutputTokens?: number;
      costUsd?: number;
      exact?: boolean;
    },
  ): ThreadRecord | undefined {
    const current = this.getThread(id);
    if (!current) return undefined;
    const nextUsage: TokenUsageBreakdown = {
      mainInputTokens: current.usage.mainInputTokens + (delta.mainInputTokens ?? 0),
      mainOutputTokens: current.usage.mainOutputTokens + (delta.mainOutputTokens ?? 0),
      mainCachedInputTokens:
        current.usage.mainCachedInputTokens + (delta.mainCachedInputTokens ?? 0),
      mainReasoningTokens: current.usage.mainReasoningTokens + (delta.mainReasoningTokens ?? 0),
      offloadedInputTokens: current.usage.offloadedInputTokens + (delta.offloadedInputTokens ?? 0),
      offloadedOutputTokens:
        current.usage.offloadedOutputTokens + (delta.offloadedOutputTokens ?? 0),
      ...(current.usage.totalCostUsd !== undefined || delta.costUsd !== undefined
        ? {
            totalCostUsd: Number(
              ((current.usage.totalCostUsd ?? 0) + (delta.costUsd ?? 0)).toFixed(6),
            ),
          }
        : {}),
      exact: Boolean(current.usage.exact || delta.exact),
    };
    const now = new Date().toISOString();
    const res = this.db
      .prepare("UPDATE threads SET usage_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextUsage), now, id);
    if (Number(res.changes ?? 0) === 0) return undefined;
    return this.getThread(id);
  }

  deleteThread(id: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.ftsEnabled) {
        this.db.prepare("DELETE FROM thread_events_fts WHERE thread_id = ?").run(id);
      }
      this.db.prepare("DELETE FROM thread_events WHERE thread_id = ?").run(id);
      this.db.prepare("DELETE FROM threads WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      console.error(`[agent-remote] Failed to delete thread "${id}" atomically:`, err);
      throw err;
    }
  }

  appendEvent(threadId: string, kind: string, payload: Record<string, unknown>): ThreadEventRecord {
    const createdAt = new Date().toISOString();
    const res = this.db
      .prepare(
        "INSERT INTO thread_events (thread_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(threadId, kind, JSON.stringify(payload), createdAt);
    const eventId = Number(res.lastInsertRowid);
    this.indexEvent(eventId, threadId, kind, payload);
    return {
      id: eventId,
      threadId,
      kind,
      payload,
      createdAt,
    };
  }

  /** 把事件的可检索文本写进 FTS 索引；无文本内容的事件不索引。 */
  private indexEvent(
    eventId: number,
    threadId: string,
    kind: string,
    payload: Record<string, unknown>,
  ): void {
    if (!this.ftsEnabled) return;
    const body = normalizeCjkForIndex(indexableText(payload));
    if (!body) return;
    try {
      this.db
        .prepare("INSERT INTO thread_events_fts (thread_id, event_id, kind, body) VALUES (?, ?, ?, ?)")
        .run(threadId, String(eventId), kind, body);
    } catch {
      // 索引写入失败不应影响事件落盘
    }
  }

  /** 启动时补齐历史事件的索引（只补尚未入索引的 id）。 */
  private backfillSearchIndex(): void {
    if (!this.ftsEnabled) return;
    try {
      const max = this.db
        .prepare("SELECT COALESCE(MAX(CAST(event_id AS INTEGER)), 0) AS m FROM thread_events_fts")
        .get() as { m: number };
      const rows = this.db
        .prepare("SELECT id, thread_id, kind, payload_json FROM thread_events WHERE id > ? ORDER BY id")
        .all(max.m) as Array<{ id: number; thread_id: string; kind: string; payload_json: string }>;
      for (const row of rows) {
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        this.indexEvent(Number(row.id), row.thread_id, row.kind, payload);
      }
    } catch {
      // 索引不可用时不阻塞启动
    }
  }

  /**
   * 全文检索事件正文。查询里的每个词都会被当作字面量（引号包裹），
   * 因此用户输入的分号、星号等 FTS 语法字符不会造成解析错误。
   */
  searchEvents(
    query: string,
    limitOrOptions: number | SearchEventsOptions = 20,
  ): Array<{ threadId: string; eventId: number; kind: string; snippet: string }> {
    if (!this.ftsEnabled) return [];
    const match = toFtsQuery(query);
    if (!match) return [];
    const opts: SearchEventsOptions =
      typeof limitOrOptions === "number" ? { limit: limitOrOptions } : limitOrOptions;
    const clamped = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const threadId = opts.threadId?.trim() || null;
    const kind = opts.kind?.trim() || null;
    try {
      const rows = this.db
        .prepare(
          `SELECT thread_id AS threadId,
                  CAST(event_id AS INTEGER) AS eventId,
                  kind,
                  snippet(thread_events_fts, 3, '【', '】', '…', 16) AS snippet
           FROM thread_events_fts
           WHERE thread_events_fts MATCH ?
             AND (? IS NULL OR thread_id = ?)
             AND (? IS NULL OR kind = ?)
           ORDER BY rank
           LIMIT ? OFFSET ?`,
        )
        .all(match, threadId, threadId, kind, kind, clamped, offset) as Array<{
        threadId: string;
        eventId: number;
        kind: string;
        snippet: string;
      }>;
      return rows;
    } catch (err) {
      console.error("[agent-remote] FTS5 search failed:", err);
      return [];
    }
  }

  // ---- Hive Rooms & Append-Only Records ----
  listHiveRoomMetas(includeDeleted = false): HiveRoomMetaRecord[] {
    const sql = includeDeleted
      ? "SELECT * FROM hive_rooms ORDER BY updated_at DESC"
      : "SELECT * FROM hive_rooms WHERE deleted = 0 ORDER BY updated_at DESC";
    const rows = this.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map(rowToHiveRoomMeta);
  }

  getHiveRoomMeta(id: string): HiveRoomMetaRecord | undefined {
    const row = this.db.prepare("SELECT * FROM hive_rooms WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToHiveRoomMeta(row) : undefined;
  }

  upsertHiveRoomMeta(meta: HiveRoomMetaRecord): void {
    this.db
      .prepare(
        `INSERT INTO hive_rooms (
           id, title, workspace_root, each_mode, paused, deleted,
           relay_budget, turns_since_human, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title=excluded.title, workspace_root=excluded.workspace_root,
           each_mode=excluded.each_mode, paused=excluded.paused,
           deleted=excluded.deleted, relay_budget=excluded.relay_budget,
           turns_since_human=excluded.turns_since_human, updated_at=excluded.updated_at`,
      )
      .run(
        meta.id,
        meta.title,
        meta.workspaceRoot,
        meta.each ? 1 : 0,
        meta.paused ? 1 : 0,
        meta.deleted ? 1 : 0,
        meta.relayBudget,
        meta.turnsSinceHuman,
        meta.createdAt,
        meta.updatedAt,
      );
  }

  appendHiveRecords(
    roomId: string,
    records: ReadonlyArray<{ id: string }>,
    metaPatch?: Partial<Pick<HiveRoomMetaRecord, "title" | "paused" | "deleted" | "relayBudget" | "turnsSinceHuman">>,
  ): number {
    if (records.length === 0 && !metaPatch) return 0;
    const now = new Date().toISOString();
    let inserted = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insertStmt = this.db.prepare(
        `INSERT OR IGNORE INTO hive_room_records (room_id, record_id, record_json, created_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const rec of records) {
        const res = insertStmt.run(roomId, rec.id, JSON.stringify(rec), now);
        inserted += Number(res.changes ?? 0);
      }
      if (metaPatch) {
        const current = this.db
          .prepare("SELECT * FROM hive_rooms WHERE id = ?")
          .get(roomId) as Record<string, unknown> | undefined;
        if (current) {
          this.db
            .prepare(
              `UPDATE hive_rooms SET
                 title = ?, paused = ?, deleted = ?, relay_budget = ?, turns_since_human = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(
              metaPatch.title ?? String(current.title),
              (metaPatch.paused ?? (Number(current.paused) === 1)) ? 1 : 0,
              (metaPatch.deleted ?? (Number(current.deleted) === 1)) ? 1 : 0,
              metaPatch.relayBudget ?? Number(current.relay_budget),
              metaPatch.turnsSinceHuman ?? Number(current.turns_since_human),
              now,
              roomId,
            );
        }
      } else if (inserted > 0) {
        this.db.prepare("UPDATE hive_rooms SET updated_at = ? WHERE id = ?").run(now, roomId);
      }
      this.db.exec("COMMIT");
      return inserted;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  listHiveRecords<T = Record<string, unknown>>(
    roomId: string,
    afterSeq = 0,
  ): Array<{ seq: number; record: T }> {
    const rows = this.db
      .prepare(
        "SELECT seq, record_json FROM hive_room_records WHERE room_id = ? AND seq > ? ORDER BY seq ASC",
      )
      .all(roomId, Math.max(0, Math.floor(afterSeq))) as Array<{ seq: number; record_json: string }>;
    return rows.map((r) => ({
      seq: Number(r.seq),
      record: JSON.parse(String(r.record_json)) as T,
    }));
  }

  pruneExpiredHiveRooms(maxAgeMs: number): string[] {
    const cutoffIso = new Date(Date.now() - Math.max(0, maxAgeMs)).toISOString();
    const expired = this.db
      .prepare("SELECT id FROM hive_rooms WHERE updated_at < ?")
      .all(cutoffIso) as Array<{ id: string }>;
    if (expired.length === 0) return [];
    const ids = expired.map((r) => String(r.id));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const delRecords = this.db.prepare("DELETE FROM hive_room_records WHERE room_id = ?");
      const delRoom = this.db.prepare("DELETE FROM hive_rooms WHERE id = ?");
      for (const id of ids) {
        delRecords.run(id);
        delRoom.run(id);
      }
      this.db.exec("COMMIT");
      return ids;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  listEvents(threadId: string, limit = 500, beforeId?: number): ThreadEventRecord[] {
    const clampedLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    // Always fetch the LATEST `limit` events (or latest before `beforeId`), then return in ascending
    // chronological order so long threads show recent messages and restore recent history.
    const rows = (
      beforeId !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM thread_events
                 WHERE thread_id = ? AND id < ?
                 ORDER BY id DESC
                 LIMIT ?
               ) ORDER BY id ASC`,
            )
            .all(threadId, beforeId, clampedLimit)
        : this.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM thread_events
                 WHERE thread_id = ?
                 ORDER BY id DESC
                 LIMIT ?
               ) ORDER BY id ASC`,
            )
            .all(threadId, clampedLimit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      threadId: String(r.thread_id),
      kind: String(r.kind),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
  }
}

function rowToThread(r: Record<string, unknown>): ThreadRecord {
  const usageParsed = JSON.parse(String(r.usage_json || "{}")) as Partial<TokenUsageBreakdown>;
  return {
    id: String(r.id),
    title: String(r.title),
    workspaceRoot: String(r.workspace_root),
    worktreePath: String(r.worktree_path),
    branch: String(r.branch),
    hostId: String(r.host_id),
    profileId: String(r.profile_id),
    model: r.model ? String(r.model) : undefined,
    effort: r.effort ? (String(r.effort) as ThinkingEffort) : undefined,
    mode: String(r.mode || "default"),
    quotaSaverMode: Number(r.quota_saver_mode) === 1,
    remoteSessionId: r.remote_session_id ? String(r.remote_session_id) : undefined,
    ephemeralRemote: Number(r.ephemeral_remote ?? 0) === 1,
    depth: Number(r.depth ?? 0),
    subagentOverrides: JSON.parse(String(r.subagent_overrides_json || "{}")) as Record<
      string,
      SubagentTaskOverride
    >,
    usage: {
      mainInputTokens: usageParsed.mainInputTokens ?? 0,
      mainOutputTokens: usageParsed.mainOutputTokens ?? 0,
      mainCachedInputTokens: usageParsed.mainCachedInputTokens ?? 0,
      mainReasoningTokens: usageParsed.mainReasoningTokens ?? 0,
      offloadedInputTokens: usageParsed.offloadedInputTokens ?? 0,
      offloadedOutputTokens: usageParsed.offloadedOutputTokens ?? 0,
      ...(usageParsed.totalCostUsd !== undefined ? { totalCostUsd: usageParsed.totalCostUsd } : {}),
      exact: Boolean(usageParsed.exact),
    },
    status: String(r.status) as ThreadRecord["status"],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function rowToHiveRoomMeta(r: Record<string, unknown>): HiveRoomMetaRecord {
  return {
    id: String(r.id),
    title: String(r.title),
    workspaceRoot: String(r.workspace_root),
    each: Number(r.each_mode ?? 0) === 1,
    paused: Number(r.paused ?? 0) === 1,
    deleted: Number(r.deleted ?? 0) === 1,
    relayBudget: Number(r.relay_budget ?? 60),
    turnsSinceHuman: Number(r.turns_since_human ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}
