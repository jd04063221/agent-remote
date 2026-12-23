/**
 * Hub 端 Hive 房间运行时管理器：
 *   - 负责多席位房间的创建、持久化（SQLite `hive_rooms` / `hive_room_records`）、崩溃恢复与 TTL 清理；
 *   - 为每个线程注册绑定调用方身份（防伪造席位）的 5 个 MCP 工具：`peers` / `send` / `wait` / `read` / `work`；
 *   - 实现零 Token 任务调度（空闲席位不唤醒，仅 `@mention`、定向派活或回答回调唤醒）、
 *     60 轮无人工介入自动暂停与 20 次提问树防环预算；
 *   - 内嵌 `HiveNode` 发布 `hive` 索引流与 `t/<roomId>/log` / `t/<roomId>/live` 双流，支持跨节点 5 帧同步。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AskTreeBudget,
  DEFAULT_ASK_BUDGET,
  DEFAULT_MAX_SEATS,
  DEFAULT_ROOM_BUDGET,
  extractMentions,
  HiveNode,
  pickSeatName,
  readyTasks,
  RoomLog,
  RoomRelayBudget,
  validateSeatName,
  type HiveFrame,
  type HiveRecord,
  type HiveRecordDraft,
  type MadeFile,
  type RoomState,
  type Seat,
  type SeatRebindPatch,
  type Task,
  type TaskCheck,
  type TaskReport,
} from "@agent-remote/hive";
import type { ThinkingEffort } from "@agent-remote/protocol";
import type { CustomToolHandler, LocalToolEngine, PermissionMode } from "@agent-remote/tool-plane";
import type { HiveRoomMetaRecord, HubStore, ThreadRecord } from "./store.js";

const MAX_REPORT_CHARS = 4_000;
const MAX_MADE_FILES = 12;
const MAX_WAIT_SECONDS = 150;
const MAX_PEER_MESSAGE_BYTES = 16 * 1024;
const VALID_CHECK_STATES = new Set<string>(["passed", "failed", "skipped"]);

export interface HiveSeatInput {
  profileId: string;
  name?: string;
  cwd?: string;
  mode?: PermissionMode | string;
  model?: string;
  effort?: ThinkingEffort;
  createWorktree?: boolean;
  branchName?: string;
}

export interface HiveRoomSummary {
  id: string;
  title: string;
  workspaceRoot: string;
  each: boolean;
  paused: boolean;
  pausedReason?: string;
  relayBudget: number;
  turnsSinceHuman: number;
  seatCount: number;
  taskCount: number;
  doneTaskCount: number;
  pendingAskCount: number;
  maxClock: number;
  finished?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HiveRoomDetail {
  meta: HiveRoomMetaRecord;
  state: RoomState;
  maxClock: number;
  records: HiveRecord[];
  seatsRuntime: Record<
    string,
    {
      threadId?: string;
      status: ThreadRecord["status"] | "detached";
      unreadCount: number;
    }
  >;
}

interface PendingPeerAsk {
  askId: string;
  roomId?: string;
  fromSeat: string;
  fromThreadId: string;
  toSeat: string;
  toThreadId: string;
  text: string;
  parentAskId?: string;
  rootId?: string;
  createdAt: string;
  answer?: string;
  answeredAt?: string;
}

interface SeatCursorState {
  lastReadClock: number;
  offeredTaskIds: Set<string>;
}

interface ManagedRoom {
  meta: HiveRoomMetaRecord;
  log: RoomLog;
  relay: RoomRelayBudget;
  seatCursors: Map<string, SeatCursorState>;
  taskTriedSeats: Map<string, Set<string>>;
  reviewRequestedForTaskCount?: number;
}

export interface HiveManagerConfig {
  enabled: boolean;
  maxSeats: number;
  roomBudget: number;
  askBudget: number;
  roomTtlDays: number;
}

export interface HiveHubCallbacks {
  nodeId: string;
  store: HubStore;
  config?: Partial<HiveManagerConfig>;
  createSeatThread: (input: {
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
  }) => Promise<ThreadRecord>;
  wakeSeatThread: (threadId: string, prompt: string) => Promise<void>;
  cancelSeatThread: (threadId: string) => void;
  broadcast: (msg: { type: string; payload: unknown }) => void;
}

function sanitizeReport(raw: unknown): TaskReport | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("report must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : undefined;
  const changed = Array.isArray(obj.changed)
    ? obj.changed.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : undefined;
  const remaining = Array.isArray(obj.remaining)
    ? obj.remaining.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : undefined;
  let checks: TaskCheck[] | undefined;
  if (Array.isArray(obj.checks)) {
    checks = [];
    for (const item of obj.checks) {
      if (!item || typeof item !== "object") continue;
      const c = item as Record<string, unknown>;
      if (typeof c.name === "string" && typeof c.state === "string" && VALID_CHECK_STATES.has(c.state)) {
        checks.push({ name: c.name, state: c.state as TaskCheck["state"] });
      }
    }
  }
  const out: TaskReport = {
    ...(summary ? { summary } : {}),
    ...(changed?.length ? { changed } : {}),
    ...(checks?.length ? { checks } : {}),
    ...(remaining?.length ? { remaining } : {}),
  };
  if (Object.keys(out).length === 0) return undefined;
  if (JSON.stringify(out).length > MAX_REPORT_CHARS) {
    throw new Error(`report exceeds ${MAX_REPORT_CHARS} characters`);
  }
  return out;
}

function verifyMadeFiles(
  workspaceRoot: string,
  nodeId: string,
  rawPaths: unknown,
): { made: string[]; madeFiles: MadeFile[]; missing: string[] } {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    return { made: [], madeFiles: [], missing: [] };
  }
  const resolvedRoot = fs.existsSync(workspaceRoot)
    ? fs.realpathSync(workspaceRoot)
    : path.resolve(workspaceRoot);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  const made: string[] = [];
  const madeFiles: MadeFile[] = [];
  const missing: string[] = [];

  for (const item of rawPaths.slice(0, MAX_MADE_FILES)) {
    if (typeof item !== "string" || !item.trim()) continue;
    const raw = item.trim();
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(resolvedRoot, raw);
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        missing.push(raw);
        continue;
      }
      const real = fs.realpathSync(candidate);
      const displayPath = real.startsWith(rootPrefix)
        ? path.relative(resolvedRoot, real).replaceAll(path.sep, "/")
        : real;
      made.push(displayPath);
      madeFiles.push({ path: displayPath, size: stat.size, host: nodeId });
    } catch {
      missing.push(raw);
    }
  }
  return { made, madeFiles, missing };
}

function makeRoomId(): string {
  return `rm_${crypto.randomBytes(4).toString("hex")}`;
}

function makeTaskId(existing: ReadonlySet<string>): string {
  for (let i = 0; i < 32; i++) {
    const id = `t${crypto.randomBytes(2).toString("hex")}`;
    if (!existing.has(id)) return id;
  }
  return `t${crypto.randomBytes(4).toString("hex")}`;
}

export class HiveRoomManager {
  readonly nodeId: string;
  readonly node: HiveNode;
  readonly config: HiveManagerConfig;

  private readonly store: HubStore;
  private readonly callbacks: HiveHubCallbacks;
  private readonly rooms = new Map<string, ManagedRoom>();
  private readonly threadToSeat = new Map<string, { roomId: string; seatId: string }>();
  private readonly askBudget: AskTreeBudget;
  private readonly peerAsks = new Map<string, PendingPeerAsk>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(callbacks: HiveHubCallbacks) {
    this.callbacks = callbacks;
    this.store = callbacks.store;
    this.nodeId = callbacks.nodeId;
    this.config = {
      enabled: callbacks.config?.enabled ?? true,
      maxSeats: callbacks.config?.maxSeats ?? DEFAULT_MAX_SEATS,
      roomBudget: callbacks.config?.roomBudget ?? DEFAULT_ROOM_BUDGET,
      askBudget: callbacks.config?.askBudget ?? DEFAULT_ASK_BUDGET,
      roomTtlDays: callbacks.config?.roomTtlDays ?? 30,
    };
    this.askBudget = new AskTreeBudget(this.config.askBudget);
    this.node = new HiveNode(this.nodeId, {
      may: (_peer, feed) =>
        feed.endsWith("/hive") || feed.includes("/t/") || feed.includes("/to/"),
    });
    this.node.feed("hive");
    this.hydrateFromStore();
  }

  private hydrateFromStore(): void {
    try {
      this.store.pruneExpiredHiveRooms(this.config.roomTtlDays * 24 * 3600_000);
    } catch {
      // ignore pruning error during startup
    }
    const metas = this.store.listHiveRoomMetas(false);
    for (const meta of metas) {
      const storedRecords = this.store.listHiveRecords<HiveRecord>(meta.id).map((r) => r.record);
      const log = new RoomLog(this.nodeId, storedRecords);
      const state = log.state();
      if (state.deleted) continue;
      const room: ManagedRoom = {
        meta: {
          ...meta,
          paused: state.paused,
        },
        log,
        relay: new RoomRelayBudget(meta.relayBudget || this.config.roomBudget, meta.turnsSinceHuman),
        seatCursors: new Map(),
        taskTriedSeats: new Map(),
      };
      this.rooms.set(meta.id, room);
      this.indexSeatThreads(room);
      this.publishRoomToNode(room, storedRecords);
    }
  }

  private indexSeatThreads(room: ManagedRoom): void {
    const state = room.log.state();
    for (const seat of state.seats) {
      if (seat.threadId) {
        this.threadToSeat.set(seat.threadId, { roomId: room.meta.id, seatId: seat.id });
      }
      if (!room.seatCursors.has(seat.id)) {
        room.seatCursors.set(seat.id, { lastReadClock: room.log.clock, offeredTaskIds: new Set() });
      }
    }
  }

  private publishRoomToNode(room: ManagedRoom, records: readonly HiveRecord[]): void {
    const logFeed = this.node.feed(`t/${room.meta.id}/log`);
    const liveFeed = this.node.feed(`t/${room.meta.id}/live`, { epoch: logFeed.epoch });
    for (const rec of records) {
      const pos = logFeed.append(rec);
      const entry = logFeed.entries.get(pos);
      if (entry) liveFeed.accept([entry]);
    }
    this.node.feed("hive").append(
      {
        room: room.meta.id,
        title: room.meta.title,
        cwd: room.meta.workspaceRoot,
        sync: 1,
        nodes: [...new Set(room.log.state().seats.map((s) => s.node))],
      },
      { k: `room:${room.meta.id}`, x: `room:${room.meta.id}` },
    );
  }

  private commitRecords(
    room: ManagedRoom,
    records: HiveRecord[],
    metaPatch?: Partial<Pick<HiveRoomMetaRecord, "title" | "paused" | "deleted" | "relayBudget" | "turnsSinceHuman">>,
  ): void {
    const added: HiveRecord[] = [];
    for (const rec of records) {
      if (room.log.know(rec)) added.push(rec);
    }
    if (metaPatch) {
      room.meta = {
        ...room.meta,
        ...metaPatch,
        updatedAt: new Date().toISOString(),
      };
    } else if (added.length > 0) {
      room.meta = {
        ...room.meta,
        updatedAt: new Date().toISOString(),
      };
    }
    this.store.appendHiveRecords(room.meta.id, added, metaPatch);
    if (added.length > 0) {
      this.publishRoomToNode(room, added);
    }
    const state = room.log.state();
    // 清理被 seatRemove 的线程映射
    const liveThreadIds = new Set(state.seats.map((s) => s.threadId).filter(Boolean));
    for (const [tid, ref] of [...this.threadToSeat.entries()]) {
      if (ref.roomId === room.meta.id && !liveThreadIds.has(tid)) {
        this.threadToSeat.delete(tid);
      }
    }
    for (const seat of state.seats) {
      if (seat.threadId) {
        this.threadToSeat.set(seat.threadId, { roomId: room.meta.id, seatId: seat.id });
      }
    }
    this.emitRoomUpdate(room);
  }

  private emitRoomUpdate(room: ManagedRoom): void {
    this.callbacks.broadcast({
      type: "hive_room_updated",
      payload: this.buildRoomSummary(room),
    });
  }

  private buildRoomSummary(room: ManagedRoom): HiveRoomSummary {
    const state = room.log.state();
    const doneTaskCount = state.tasks.filter((t) => t.state === "done").length;
    const pendingAskCount = state.asks.filter((a) => a.answeredBy === undefined).length;
    return {
      id: room.meta.id,
      title: state.title || room.meta.title,
      workspaceRoot: room.meta.workspaceRoot,
      each: state.each,
      paused: state.paused,
      ...(state.pausedReason ? { pausedReason: state.pausedReason } : {}),
      relayBudget: room.relay.getLimit(),
      turnsSinceHuman: room.relay.getTurns(),
      seatCount: state.seats.length,
      taskCount: state.tasks.length,
      doneTaskCount,
      pendingAskCount,
      maxClock: room.log.clock,
      finished: Boolean(state.finished),
      createdAt: room.meta.createdAt,
      updatedAt: room.meta.updatedAt,
    };
  }

  getSeatBindingForThread(threadId: string): { roomId: string; roomTitle: string; seatId: string; seatName: string } | undefined {
    const ref = this.threadToSeat.get(threadId);
    if (!ref) return undefined;
    const room = this.rooms.get(ref.roomId);
    if (!room) return undefined;
    const state = room.log.state();
    const seat = state.seats.find((s) => s.id === ref.seatId);
    if (!seat) return undefined;
    return {
      roomId: room.meta.id,
      roomTitle: state.title || room.meta.title,
      seatId: seat.id,
      seatName: seat.name || seat.label || seat.id,
    };
  }

  listRoomSummaries(): HiveRoomSummary[] {
    return [...this.rooms.values()]
      .filter((r) => !r.meta.deleted && !r.log.state().deleted)
      .sort((a, b) => (a.meta.updatedAt < b.meta.updatedAt ? 1 : -1))
      .map((r) => this.buildRoomSummary(r));
  }

  getRoomDetail(roomId: string, untilClock?: number): HiveRoomDetail | undefined {
    const room = this.rooms.get(roomId);
    if (!room || room.meta.deleted) return undefined;
    const state = room.log.state(untilClock !== undefined ? { untilClock } : undefined);
    const seatsRuntime: HiveRoomDetail["seatsRuntime"] = {};
    for (const seat of state.seats) {
      const thr = seat.threadId ? this.store.getThread(seat.threadId) : undefined;
      const cursor = room.seatCursors.get(seat.id)?.lastReadClock ?? 0;
      const unreadCount = state.messages.filter(
        (m) => m.by !== seat.id && m.at[0] > cursor,
      ).length;
      seatsRuntime[seat.id] = {
        threadId: seat.threadId,
        status: thr?.status ?? "detached",
        unreadCount,
      };
    }
    return {
      meta: { ...room.meta },
      state,
      maxClock: room.log.clock,
      records: room.log.all(),
      seatsRuntime,
    };
  }

  private allOtherRoomNames(excludeRoomId?: string): string[] {
    const names: string[] = [];
    for (const r of this.rooms.values()) {
      if (r.meta.id === excludeRoomId || r.meta.deleted) continue;
      for (const s of r.log.state().seats) {
        if (s.name) names.push(s.name);
      }
    }
    return names;
  }

  private async provisionSeat(
    roomTitle: string,
    workspaceRoot: string,
    seatId: string,
    input: HiveSeatInput,
    takenInRoom: string[],
    takenElsewhere: string[],
  ): Promise<Seat> {
    const profile = this.store.getProfile(input.profileId);
    if (!profile) {
      throw new Error(`Unknown profile for Hive seat: ${input.profileId}`);
    }
    const desiredName = input.name?.trim()
      ? validateSeatName(input.name)
      : pickSeatName(roomTitle, takenInRoom, takenElsewhere);
    takenInRoom.push(desiredName);

    const cwd = input.cwd?.trim() ? path.resolve(input.cwd.trim()) : workspaceRoot;
    const thread = await this.callbacks.createSeatThread({
      title: `[Hive] ${roomTitle} · ${desiredName}`,
      workspaceRoot: cwd,
      hostId: profile.hostId,
      profileId: profile.id,
      createWorktree: input.createWorktree,
      branchName: input.branchName,
      model: input.model ?? profile.defaultModel,
      effort: input.effort ?? profile.defaultEffort,
      mode: input.mode ?? "default",
      quotaSaverMode: false,
    });

    return {
      id: seatId,
      agent: profile.agent,
      node: this.nodeId,
      label: profile.name,
      name: desiredName,
      cwd: thread.worktreePath,
      mode: thread.mode,
      ...(thread.model ? { model: thread.model } : {}),
      ...(thread.effort ? { effort: thread.effort } : {}),
      profileId: profile.id,
      hostId: profile.hostId,
      threadId: thread.id,
    };
  }

  async openRoom(input: {
    title: string;
    prompt: string;
    workspaceRoot: string;
    each?: boolean;
    relayBudget?: number;
    seats: HiveSeatInput[];
    firstSeatIds?: string[];
    creatorThreadId?: string;
    autoWake?: boolean;
  }): Promise<HiveRoomDetail> {
    if (!input.seats || input.seats.length === 0) {
      throw new Error("Hive room requires at least one seat");
    }
    if (input.seats.length > this.config.maxSeats) {
      throw new Error(`Hive room cannot exceed ${this.config.maxSeats} seats`);
    }

    const roomId = makeRoomId();
    const title = input.title.trim() || "Hive Room";
    const workspaceRoot = path.resolve(input.workspaceRoot);
    const each = input.each === true;
    const relayBudget = Math.max(1, Math.min(500, Math.floor(input.relayBudget ?? this.config.roomBudget)));
    const now = new Date().toISOString();

    const meta: HiveRoomMetaRecord = {
      id: roomId,
      title,
      workspaceRoot,
      each,
      paused: false,
      deleted: false,
      relayBudget,
      turnsSinceHuman: 0,
      createdAt: now,
      updatedAt: now,
    };
    const log = new RoomLog(this.nodeId);
    const room: ManagedRoom = {
      meta,
      log,
      relay: new RoomRelayBudget(relayBudget, 0),
      seatCursors: new Map(),
      taskTriedSeats: new Map(),
    };
    this.store.upsertHiveRoomMeta(meta);
    this.rooms.set(roomId, room);

    const records: HiveRecord[] = [];
    const draft = (body: HiveRecordDraft): HiveRecord => {
      const rec = room.log.draft(body);
      room.log.know(rec);
      records.push(rec);
      return rec;
    };

    draft({ by: "human", type: "open", title, cwd: workspaceRoot, each });

    const takenInRoom: string[] = [];
    const takenElsewhere = this.allOtherRoomNames(roomId);
    const createdSeats: Seat[] = [];
    for (let i = 0; i < input.seats.length; i++) {
      const seatId = `s${i + 1}`;
      const seat = await this.provisionSeat(
        title,
        workspaceRoot,
        seatId,
        input.seats[i]!,
        takenInRoom,
        takenElsewhere,
      );
      createdSeats.push(seat);
      draft({ by: "human", type: "seat", seat });
      room.seatCursors.set(seatId, { lastReadClock: 0, offeredTaskIds: new Set() });
    }

    if (input.prompt.trim()) {
      draft({
        by: input.creatorThreadId ? "s1" : "human",
        type: "say",
        text: input.prompt.trim(),
        start: true,
      });
    }

    if (each && input.prompt.trim()) {
      for (const seat of createdSeats) {
        const tid = makeTaskId(new Set(room.log.state().tasks.map((t) => t.id)));
        draft({
          by: "human",
          type: "add",
          task: {
            id: tid,
            title: `${seat.name ?? seat.id} 独立解答`,
            details: input.prompt.trim(),
            for: seat.id,
          },
        });
      }
    }

    this.commitRecords(room, records);
    this.indexSeatThreads(room);

    if (input.autoWake !== false && input.prompt.trim()) {
      const toWake = each
        ? createdSeats.map((s) => s.id)
        : (input.firstSeatIds?.length ? input.firstSeatIds : [createdSeats[0]!.id]);
      for (const sid of toWake) {
        void this.wakeSeat(room, sid, each ? "Each-mode independent task assigned" : "Room opened — please coordinate or split tasks");
      }
    }

    return this.getRoomDetail(roomId)!;
  }

  async humanSay(
    roomId: string,
    input: { text: string; to?: string[] },
  ): Promise<HiveRoomDetail> {
    const room = this.requireRoom(roomId);
    const text = input.text.trim();
    if (!text) throw new Error("Message text is required");

    const state = room.log.state();
    const mentions = extractMentions(text, state.seats);
    const explicitTo = (input.to ?? [])
      .map((ref) => this.resolveSeat(state.seats, ref)?.id)
      .filter((id): id is string => Boolean(id));
    const targets = [...new Set([...explicitTo, ...mentions])];

    room.relay.recordHumanInput();
    const records: HiveRecord[] = [];
    if (state.paused) {
      records.push(room.log.draft({ by: "human", type: "paused", paused: false }));
    }
    records.push(
      room.log.draft({
        by: "human",
        type: "say",
        text,
        ...(targets.length > 0 ? { to: targets } : {}),
      }),
    );
    this.commitRecords(room, records, {
      paused: false,
      turnsSinceHuman: room.relay.getTurns(),
    });

    const wakeIds =
      targets.length > 0
        ? targets
        : state.seats.length > 0
          ? [state.seats[0]!.id]
          : [];
    for (const sid of wakeIds) {
      void this.wakeSeat(room, sid, `Human message: ${text.slice(0, 120)}`);
    }
    return this.getRoomDetail(roomId)!;
  }

  async humanAddOrAssignTask(
    roomId: string,
    input: {
      taskId?: string;
      title?: string;
      details?: string;
      steps?: string[];
      needs?: string[];
      for?: string;
      seat?: string | null;
      state?: Task["state"];
    },
  ): Promise<HiveRoomDetail> {
    const room = this.requireRoom(roomId);
    const state = room.log.state();
    const records: HiveRecord[] = [];

    if (!input.taskId) {
      if (!input.title?.trim()) throw new Error("Task title is required");
      const id = makeTaskId(new Set(state.tasks.map((t) => t.id)));
      const forSeat = input.for ? this.resolveSeat(state.seats, input.for)?.id ?? input.for : undefined;
      records.push(
        room.log.draft({
          by: "human",
          type: "add",
          task: {
            id,
            title: input.title.trim(),
            ...(input.details ? { details: input.details } : {}),
            ...(input.steps?.length ? { steps: input.steps } : {}),
            ...(input.needs?.length ? { needs: input.needs } : {}),
            ...(forSeat ? { for: forSeat } : {}),
          },
        }),
      );
    } else {
      const task = state.tasks.find((t) => t.id === input.taskId);
      if (!task) throw new Error(`Task not found: ${input.taskId}`);
      const nextSeat =
        input.seat === null || input.seat === ""
          ? null
          : input.seat
            ? this.resolveSeat(state.seats, input.seat)?.id ?? input.seat
            : undefined;
      records.push(
        room.log.draft({
          by: "human",
          type: "task",
          taskId: task.id,
          on: task.currentRecordId,
          change: {
            ...(input.state ? { state: input.state } : {}),
            ...(nextSeat !== undefined ? { seat: nextSeat } : {}),
          },
        }),
      );
    }

    room.relay.recordHumanInput();
    this.commitRecords(room, records, { turnsSinceHuman: room.relay.getTurns() });
    this.scheduleRoom(room);
    return this.getRoomDetail(roomId)!;
  }

  async humanAnswerAsk(
    roomId: string,
    input: { askId: string; optionId?: string; text?: string },
  ): Promise<HiveRoomDetail> {
    const room = this.requireRoom(roomId);
    const state = room.log.state();
    const ask = state.asks.find((a) => a.id === input.askId);
    if (!ask) throw new Error(`Ask not found: ${input.askId}`);

    room.relay.recordHumanInput();
    const records: HiveRecord[] = [
      room.log.draft({
        by: "human",
        type: "answer",
        askId: ask.id,
        ...(input.optionId ? { optionId: input.optionId } : {}),
        ...(input.text ? { text: input.text } : {}),
      }),
    ];

    let wakeSeatId = ask.by;
    if (ask.taskId) {
      const task = state.tasks.find((t) => t.id === ask.taskId);
      if (task && task.state === "need") {
        const answerSummary = input.text || ask.options.find((o) => o.id === input.optionId)?.label || input.optionId || "answered";
        records.push(
          room.log.draft({
            by: "human",
            type: "task",
            taskId: task.id,
            on: task.currentRecordId,
            change: {
              state: "doing",
              answer: answerSummary,
            },
          }),
        );
        if (task.seat) wakeSeatId = task.seat;
      }
    }

    this.commitRecords(room, records, { turnsSinceHuman: room.relay.getTurns() });
    if (wakeSeatId && state.seats.some((s) => s.id === wakeSeatId)) {
      void this.wakeSeat(room, wakeSeatId, `Human answered ask "${ask.title}"`);
    }
    return this.getRoomDetail(roomId)!;
  }

  setRoomPause(
    roomId: string,
    input: { paused: boolean; relayBudget?: number; reason?: string },
  ): HiveRoomDetail {
    const room = this.requireRoom(roomId);
    const records: HiveRecord[] = [];
    if (input.relayBudget !== undefined) {
      room.relay.setLimit(input.relayBudget);
    }
    if (!input.paused) {
      room.relay.recordHumanInput();
    }
    records.push(
      room.log.draft({
        by: "human",
        type: "paused",
        paused: input.paused,
        ...(input.paused && input.reason ? { reason: input.reason } : {}),
      }),
    );
    this.commitRecords(room, records, {
      paused: input.paused,
      relayBudget: room.relay.getLimit(),
      turnsSinceHuman: room.relay.getTurns(),
    });

    if (input.paused) {
      for (const seat of room.log.state().seats) {
        if (seat.threadId) this.callbacks.cancelSeatThread(seat.threadId);
      }
    } else {
      this.scheduleRoom(room);
    }
    return this.getRoomDetail(roomId)!;
  }

  async updateSeat(
    roomId: string,
    input:
      | { action: "invite"; seat: HiveSeatInput }
      | { action: "seatMode"; seatId: string; mode: string }
      | { action: "seatRebind"; seatId: string; patch: SeatRebindPatch }
      | { action: "seatRemove"; seatId: string },
  ): Promise<HiveRoomDetail> {
    const room = this.requireRoom(roomId);
    const state = room.log.state();

    if (input.action === "invite") {
      if (state.seats.length >= this.config.maxSeats) {
        throw new Error(`Hive room cannot exceed ${this.config.maxSeats} seats`);
      }
      const maxIdx = state.seats.reduce((acc, s) => {
        const m = /^s(\d+)$/.exec(s.id);
        return m ? Math.max(acc, Number(m[1])) : acc;
      }, state.seats.length);
      const seatId = `s${maxIdx + 1}`;
      const takenInRoom = state.seats.map((s) => s.name).filter((n): n is string => Boolean(n));
      const seat = await this.provisionSeat(
        state.title || room.meta.title,
        room.meta.workspaceRoot,
        seatId,
        input.seat,
        takenInRoom,
        this.allOtherRoomNames(roomId),
      );
      this.commitRecords(room, [room.log.draft({ by: "human", type: "seat", seat })]);
      room.seatCursors.set(seatId, { lastReadClock: 0, offeredTaskIds: new Set() });
      return this.getRoomDetail(roomId)!;
    }

    const target = state.seats.find((s) => s.id === input.seatId);
    if (!target) throw new Error(`Seat not found: ${input.seatId}`);

    if (input.action === "seatMode") {
      if (!input.mode.trim()) throw new Error("mode is required");
      this.commitRecords(room, [
        room.log.draft({ by: "human", type: "seatMode", seatId: target.id, mode: input.mode.trim() }),
      ]);
      if (target.threadId) {
        const thr = this.store.getThread(target.threadId);
        if (thr) {
          thr.mode = input.mode.trim();
          thr.updatedAt = new Date().toISOString();
          this.store.upsertThread(thr);
          this.callbacks.broadcast({ type: "thread_updated", payload: thr });
        }
      }
      return this.getRoomDetail(roomId)!;
    }

    if (input.action === "seatRebind") {
      if (input.patch.name) validateSeatName(input.patch.name);
      this.commitRecords(room, [
        room.log.draft({ by: "human", type: "seatRebind", seatId: target.id, patch: input.patch }),
      ]);
      if (target.threadId && input.patch.mode) {
        const thr = this.store.getThread(target.threadId);
        if (thr) {
          thr.mode = input.patch.mode;
          thr.updatedAt = new Date().toISOString();
          this.store.upsertThread(thr);
          this.callbacks.broadcast({ type: "thread_updated", payload: thr });
        }
      }
      return this.getRoomDetail(roomId)!;
    }

    // seatRemove
    if (target.threadId) {
      this.callbacks.cancelSeatThread(target.threadId);
      this.threadToSeat.delete(target.threadId);
    }
    this.commitRecords(room, [
      room.log.draft({ by: "human", type: "seatRemove", seatId: target.id }),
    ]);
    return this.getRoomDetail(roomId)!;
  }

  async requestSecondLook(input: {
    sourceThreadId: string;
    reviewerProfileId: string;
    note?: string;
  }): Promise<HiveRoomDetail> {
    const sourceThread = this.store.getThread(input.sourceThreadId);
    if (!sourceThread) throw new Error(`Thread not found: ${input.sourceThreadId}`);
    const reviewerProfile = this.store.getProfile(input.reviewerProfileId);
    if (!reviewerProfile) throw new Error(`Reviewer profile not found: ${input.reviewerProfileId}`);

    const events = this.store.listEvents(sourceThread.id, 100);
    let lastAssistantText = "";
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.kind === "text_delta" && typeof ev.payload.text === "string") {
        lastAssistantText = ev.payload.text + lastAssistantText;
      } else if (lastAssistantText) {
        break;
      }
    }
    const excerpt = lastAssistantText.trim().slice(0, 3_000) || "(no assistant reply yet)";
    const prompt = [
      input.note?.trim() || "请对下面这段回复/改动做独立复核（Second Look），指出遗漏、缺陷或更简洁方案。",
      "",
      `来源线程：${sourceThread.title} (${sourceThread.profileId}@${sourceThread.hostId})`,
      "---",
      excerpt,
    ].join("\n");

    return this.openRoom({
      title: `Second Look · ${sourceThread.title.slice(0, 20)}`,
      prompt,
      workspaceRoot: sourceThread.worktreePath,
      each: false,
      seats: [
        { profileId: sourceThread.profileId, model: sourceThread.model, effort: sourceThread.effort, mode: "plan" },
        { profileId: reviewerProfile.id, model: reviewerProfile.defaultModel, effort: reviewerProfile.defaultEffort, mode: "plan" },
      ],
      firstSeatIds: ["s2"],
    });
  }

  deleteRoom(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    for (const seat of room.log.state().seats) {
      if (seat.threadId) {
        this.callbacks.cancelSeatThread(seat.threadId);
        this.threadToSeat.delete(seat.threadId);
      }
    }
    this.commitRecords(room, [room.log.draft({ by: "human", type: "deleted" })], { deleted: true });
    this.rooms.delete(roomId);
    this.callbacks.broadcast({ type: "hive_room_deleted", payload: { id: roomId } });
    return true;
  }

  /** 对端通过 POST /api/hive/frames 与本 Hub 的 `HiveNode` 交换 5 帧。 */
  exchangeFrames(peerId: string, inbound: HiveFrame[]): HiveFrame[] {
    const outbound: HiveFrame[] = [];
    const link = this.node.link(peerId, (f) => outbound.push(f));
    for (const frame of inbound) {
      link.receive(frame);
    }
    return outbound;
  }

  private scheduleRoom(room: ManagedRoom): void {
    const state = room.log.state();
    if (state.paused || state.deleted) return;

    // 1. 若所有任务完成且未写入 finished，请第一个可达席位做一次收尾复核
    if (
      state.tasks.length > 0 &&
      state.tasks.every((t) => t.state === "done") &&
      !state.finished &&
      room.reviewRequestedForTaskCount !== state.tasks.length &&
      state.seats.length > 0
    ) {
      room.reviewRequestedForTaskCount = state.tasks.length;
      const reviewer = state.seats[0]!;
      void this.wakeSeat(room, reviewer.id, "All tasks are done — please review the whole and finish");
      return;
    }

    // 2. 零 Token 派活：给每个 ready 任务找一个尚未拒绝过它的空闲席位
    const ready = readyTasks(state);
    for (const task of ready) {
      const tried = room.taskTriedSeats.get(task.id) ?? new Set<string>();
      room.taskTriedSeats.set(task.id, tried);
      const candidates = task.for
        ? state.seats.filter((s) => s.id === task.for)
        : state.seats.filter((s) => !tried.has(s.id));
      const idle = candidates.find((s) => {
        if (!s.threadId) return false;
        const thr = this.store.getThread(s.threadId);
        return thr?.status === "idle";
      });
      if (!idle) continue;
      tried.add(idle.id);
      const cursor = room.seatCursors.get(idle.id);
      cursor?.offeredTaskIds.add(task.id);
      void this.wakeSeat(room, idle.id, `Task ${task.id} ("${task.title}") is ready for you`);
      break;
    }
  }

  private async wakeSeat(room: ManagedRoom, seatId: string, reason: string): Promise<void> {
    const state = room.log.state();
    if (state.paused || state.deleted) return;
    const seat = state.seats.find((s) => s.id === seatId);
    if (!seat?.threadId) return;

    const gate = room.relay.recordAgentWake();
    if (!gate.allowed) {
      this.commitRecords(
        room,
        [room.log.draft({ by: "human", type: "paused", paused: true, reason: "relay_limit_reached" })],
        { paused: true, turnsSinceHuman: gate.turns },
      );
      return;
    }
    this.store.upsertHiveRoomMeta({
      ...room.meta,
      turnsSinceHuman: gate.turns,
      updatedAt: new Date().toISOString(),
    });
    room.meta.turnsSinceHuman = gate.turns;
    this.emitRoomUpdate(room);

    const prompt = this.buildSeatWakePrompt(room, seat, reason);
    try {
      await this.callbacks.wakeSeatThread(seat.threadId, prompt);
    } catch (err) {
      this.commitRecords(room, [
        room.log.draft({
          by: seat.id,
          type: "trouble",
          seatId: seat.id,
          text: `Failed to wake seat ${seat.name ?? seat.id}: ${(err as Error).message}`,
        }),
      ]);
    }
  }

  private buildSeatWakePrompt(room: ManagedRoom, seat: Seat, reason: string): string {
    const state = room.log.state();
    const cursor = room.seatCursors.get(seat.id) ?? { lastReadClock: 0, offeredTaskIds: new Set<string>() };
    const unread = state.messages.filter((m) => m.by !== seat.id && m.at[0] > cursor.lastReadClock);
    cursor.lastReadClock = room.log.clock;
    room.seatCursors.set(seat.id, cursor);

    const taskLines = state.tasks.map((t) => {
      const owner = t.seat ? ` seat=${t.seat}` : t.for ? ` for=${t.for}` : "";
      const visible =
        !state.each || t.for === seat.id || t.seat === seat.id || state.tasks.every((x) => x.state === "done");
      const detail = visible && t.details ? ` — ${t.details.slice(0, 200)}` : "";
      return `- [${t.id}] (${t.state}${owner}) ${t.title}${detail}`;
    });

    const msgLines = unread.slice(-12).map((m) => `- ${m.by}: ${m.text.slice(0, 400)}`);
    return [
      `[Hive Room ${room.meta.id}: ${state.title || room.meta.title}]`,
      `You are seat ${seat.id} (${seat.name ?? seat.label ?? seat.agent}).`,
      `Wake reason: ${reason}`,
      `Relay budget: ${room.relay.getTurns()}/${room.relay.getLimit()}`,
      `Use MCP tools \`work\`, \`send\`, \`wait\`, \`read\`, \`peers\` to coordinate.`,
      ...(taskLines.length > 0 ? ["", "Tasks:", ...taskLines] : ["", "Tasks: (none yet)"]),
      ...(msgLines.length > 0 ? ["", "Unread messages:", ...msgLines] : []),
    ].join("\n");
  }

  /** 为线程绑定调用方身份受限的 5 个 Hive MCP 工具。 */
  registerToolsForThread(threadId: string, engine: LocalToolEngine): void {
    const tools: CustomToolHandler[] = [
      {
        action: "mcp",
        definition: {
          name: "peers",
          description: "List available agent profiles, active Hive rooms, and seats with live statuses.",
          inputSchema: { type: "object", properties: {} },
        },
        execute: async () => {
          const profiles = this.store.listProfiles().map((p) => ({
            id: p.id,
            name: p.name,
            agent: p.agent,
            hostId: p.hostId,
          }));
          const binding = this.threadToSeat.get(threadId);
          const rooms = this.listRoomSummaries().map((r) => ({
            ...r,
            youAreSeat: binding?.roomId === r.id ? binding.seatId : undefined,
          }));
          return { ok: true, content: JSON.stringify({ nodeId: this.nodeId, profiles, rooms }, null, 2) };
        },
      },
      {
        action: "mcp",
        definition: {
          name: "send",
          description:
            "Send a message, note, ask, or answer inside a Hive room. Caller identity is bound server-side. Notes (expect_reply=false) do not wake anyone; `@seat` wakes only mentioned seats.",
          inputSchema: {
            type: "object",
            properties: {
              room: { type: "string" },
              to: { type: "string", description: "Target seat id/name (or room/<id>/<seat>)" },
              message: { type: "string" },
              reply_to: { type: "string", description: "Ask ID to answer" },
              expect_reply: { type: "boolean", default: true },
            },
          },
        },
        execute: async (args) => {
          try {
            return { ok: true, content: await this.handleSendTool(threadId, args) };
          } catch (err) {
            return { ok: false, content: (err as Error).message };
          }
        },
      },
      {
        action: "mcp",
        definition: {
          name: "wait",
          description: "Wait up to 150 seconds for answers to pending asks or incoming asks in your Hive room.",
          inputSchema: {
            type: "object",
            properties: {
              seconds: { type: "number", default: 60 },
            },
          },
        },
        execute: async (args, ctx) => {
          try {
            return { ok: true, content: await this.handleWaitTool(threadId, args, ctx.signal) };
          } catch (err) {
            return { ok: false, content: (err as Error).message };
          }
        },
      },
      {
        action: "mcp",
        definition: {
          name: "read",
          description: "Read a Hive room chronicle (`room/<id>`) or single task detail (`room/<id>/<taskId>`).",
          inputSchema: {
            type: "object",
            properties: {
              from: { type: "string" },
              count: { type: "number", default: 20 },
            },
            required: ["from"],
          },
        },
        execute: async (args) => {
          try {
            return { ok: true, content: this.handleReadTool(threadId, args) };
          } catch (err) {
            return { ok: false, content: (err as Error).message };
          }
        },
      },
      {
        action: "mcp",
        definition: {
          name: "work",
          description:
            "Manage Hive room tasks: open (`title`+`with`), add, take, step, done (with optional `report` and `made`), drop, ask (+`options`), or finish.",
          inputSchema: {
            type: "object",
            properties: {
              room: { type: "string" },
              title: { type: "string" },
              with: { type: "array", items: { type: "string" } },
              add: { type: "array", items: { type: "object" } },
              take: { type: "string" },
              task: { type: "string" },
              step: { type: "number" },
              done: { type: "string" },
              report: { type: "object" },
              made: { type: "array", items: { type: "string" } },
              drop: { type: "string" },
              ask: { type: "string" },
              options: { type: "array", items: { type: "string" } },
              finish: { type: "string" },
            },
          },
        },
        execute: async (args) => {
          try {
            return { ok: true, content: await this.handleWorkTool(threadId, args) };
          } catch (err) {
            return { ok: false, content: (err as Error).message };
          }
        },
      },
    ];
    for (const t of tools) engine.registerCustomTool(t);
  }

  private resolveCaller(threadId: string, explicitRoom?: string): { room: ManagedRoom; seat: Seat } {
    const binding = this.threadToSeat.get(threadId);
    if (!binding) {
      throw new Error("This thread is not seated in a Hive room yet (call `work` with `title` and `with` first).");
    }
    const roomId = explicitRoom?.replace(/^room\//, "") || binding.roomId;
    if (roomId !== binding.roomId) {
      throw new Error(`Seat identity mismatch: thread belongs to room ${binding.roomId}, not ${roomId}`);
    }
    const room = this.requireRoom(roomId);
    const seat = room.log.state().seats.find((s) => s.id === binding.seatId);
    if (!seat) throw new Error("Your seat has been removed from this Hive room.");
    return { room, seat };
  }

  private async handleSendTool(threadId: string, args: Record<string, unknown>): Promise<string> {
    const replyTo = typeof args.reply_to === "string" && args.reply_to.trim() ? args.reply_to.trim() : undefined;
    const message = typeof args.message === "string" ? args.message : "";
    if (Buffer.byteLength(message, "utf8") > MAX_PEER_MESSAGE_BYTES) {
      throw new Error(`Message exceeds ${MAX_PEER_MESSAGE_BYTES} bytes`);
    }
    const { room, seat } = this.resolveCaller(
      threadId,
      typeof args.room === "string" ? args.room : undefined,
    );

    if (replyTo) {
      const pending = this.peerAsks.get(replyTo);
      if (!pending) throw new Error(`Unknown ask id: ${replyTo}`);
      pending.answer = message;
      pending.answeredAt = new Date().toISOString();
      this.askBudget.settleAsk(replyTo);
      this.commitRecords(room, [
        room.log.draft({
          by: seat.id,
          type: "say",
          text: message,
          to: [pending.fromSeat],
          about: replyTo,
        }),
      ]);
      this.notifyWaiters(pending.fromSeat);
      return JSON.stringify({ ok: true, answered: replyTo });
    }

    if (!message.trim()) throw new Error("send requires `message`");
    const state = room.log.state();
    const expectReply = args.expect_reply !== false;
    const toRaw = typeof args.to === "string" ? args.to.trim() : "";
    const targetFromPath = toRaw.startsWith("room/") ? toRaw.split("/")[2] : toRaw;
    const explicitTarget = targetFromPath ? this.resolveSeat(state.seats, targetFromPath) : undefined;
    const mentions = extractMentions(message, state.seats, seat.id);
    const recipients = [
      ...new Set([...(explicitTarget && explicitTarget.id !== seat.id ? [explicitTarget.id] : []), ...mentions]),
    ];

    this.commitRecords(room, [
      room.log.draft({
        by: seat.id,
        type: "say",
        text: message,
        ...(recipients.length > 0 ? { to: recipients } : {}),
      }),
    ]);

    if (!expectReply || recipients.length === 0) {
      return JSON.stringify({ ok: true, woke: [], note: true });
    }

    const askIds: string[] = [];
    for (const targetId of recipients) {
      const targetSeat = state.seats.find((s) => s.id === targetId);
      if (!targetSeat?.threadId) continue;
      const askId = `a_${crypto.randomBytes(3).toString("hex")}`;
      const open = this.askBudget.openAsk({
        askId,
        fromSeat: seat.id,
        toSeat: targetId,
        crossHost: targetSeat.node !== seat.node,
      });
      if (!open.allowed) {
        throw new Error(open.reason ?? "Ask rejected by budget/cycle guard");
      }
      this.peerAsks.set(askId, {
        askId,
        roomId: room.meta.id,
        fromSeat: seat.id,
        fromThreadId: threadId,
        toSeat: targetId,
        toThreadId: targetSeat.threadId,
        text: message,
        rootId: open.rootId,
        createdAt: new Date().toISOString(),
      });
      askIds.push(askId);
      this.notifyWaiters(targetId);
      void this.wakeSeat(room, targetId, `${seat.name ?? seat.id} asked (${askId})`);
    }
    return JSON.stringify({ ok: true, woke: recipients, askIds });
  }

  private async handleWaitTool(
    threadId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    const { seat } = this.resolveCaller(threadId);
    const seconds = Math.max(1, Math.min(MAX_WAIT_SECONDS, Number(args.seconds ?? 60)));
    const deadline = Date.now() + seconds * 1000;

    const collectReady = () => {
      const incoming = [...this.peerAsks.values()].filter(
        (a) => a.toSeat === seat.id && a.answer === undefined,
      );
      const answered = [...this.peerAsks.values()].filter(
        (a) => a.fromSeat === seat.id && a.answer !== undefined,
      );
      return { incoming, answered };
    };

    while (Date.now() < deadline && !signal?.aborted) {
      const { incoming, answered } = collectReady();
      if (incoming.length > 0 || answered.length > 0) {
        return JSON.stringify({ incoming, answered });
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(500, Math.max(50, deadline - Date.now())));
        timer.unref?.();
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        const set = this.waiters.get(seat.id) ?? new Set<() => void>();
        set.add(wake);
        this.waiters.set(seat.id, set);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
    return JSON.stringify(collectReady());
  }

  private notifyWaiters(seatId: string): void {
    const set = this.waiters.get(seatId);
    if (!set) return;
    this.waiters.delete(seatId);
    for (const fn of set) fn();
  }

  private handleReadTool(threadId: string, args: Record<string, unknown>): string {
    const from = String(args.from ?? "").trim();
    if (!from.startsWith("room/")) throw new Error("`from` must be room/<roomId> or room/<roomId>/<taskId>");
    const parts = from.split("/");
    const roomId = parts[1]!;
    const taskId = parts[2];
    const room = this.requireRoom(roomId);
    const state = room.log.state();
    const binding = this.threadToSeat.get(threadId);
    if (binding?.roomId === roomId) {
      const cur = room.seatCursors.get(binding.seatId);
      if (cur) cur.lastReadClock = room.log.clock;
    }
    if (taskId) {
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      return JSON.stringify({ task, madeFilesVerified: task.madeFiles ?? [] }, null, 2);
    }
    const count = Math.max(1, Math.min(100, Number(args.count ?? 20)));
    return JSON.stringify(
      {
        room: roomId,
        title: state.title,
        paused: state.paused,
        tasks: state.tasks,
        messages: state.messages.slice(-count),
        asks: state.asks,
      },
      null,
      2,
    );
  }

  private async handleWorkTool(threadId: string, args: Record<string, unknown>): Promise<string> {
    if (typeof args.title === "string" && Array.isArray(args.with) && !this.threadToSeat.has(threadId)) {
      const thread = this.store.getThread(threadId);
      if (!thread) throw new Error("Caller thread not found");
      const seats: HiveSeatInput[] = [
        { profileId: thread.profileId, model: thread.model, effort: thread.effort, mode: thread.mode },
        ...args.with.map((w) => ({ profileId: String(w) })),
      ];
      const opened = await this.openRoom({
        title: args.title,
        prompt: `Room opened by ${thread.title}`,
        workspaceRoot: thread.worktreePath,
        seats,
        creatorThreadId: threadId,
        autoWake: false,
      });
      return JSON.stringify({ ok: true, roomId: opened.meta.id, state: opened.state });
    }

    const { room, seat } = this.resolveCaller(
      threadId,
      typeof args.room === "string" ? args.room : undefined,
    );
    const state = room.log.state();
    const records: HiveRecord[] = [];

    if (Array.isArray(args.add)) {
      const existingIds = new Set(state.tasks.map((t) => t.id));
      for (const raw of args.add) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const title = typeof item.title === "string" ? item.title.trim() : "";
        if (!title) continue;
        const id = makeTaskId(existingIds);
        existingIds.add(id);
        records.push(
          room.log.draft({
            by: seat.id,
            type: "add",
            task: {
              id,
              title,
              ...(typeof item.details === "string" ? { details: item.details } : {}),
              ...(Array.isArray(item.steps) ? { steps: item.steps.map(String) } : {}),
              ...(Array.isArray(item.needs) ? { needs: item.needs.map(String) } : {}),
              ...(typeof item.for === "string" ? { for: item.for } : {}),
            },
          }),
        );
      }
    }

    const targetTaskId =
      (typeof args.take === "string" && args.take) ||
      (typeof args.task === "string" && args.task) ||
      (typeof args.drop === "string" && args.drop) ||
      state.tasks.find((t) => t.seat === seat.id && t.state === "doing")?.id;
    const targetTask = targetTaskId ? state.tasks.find((t) => t.id === targetTaskId) : undefined;

    if (typeof args.take === "string") {
      if (!targetTask) throw new Error(`Task not found: ${args.take}`);
      if (targetTask.for && targetTask.for !== seat.id) {
        throw new Error(`Task ${targetTask.id} is reserved for ${targetTask.for}`);
      }
      records.push(
        room.log.draft({
          by: seat.id,
          type: "task",
          taskId: targetTask.id,
          on: targetTask.currentRecordId,
          change: { state: "doing", seat: seat.id, stepIndex: targetTask.stepIndex },
        }),
      );
    } else if (typeof args.drop === "string") {
      if (!targetTask) throw new Error(`Task not found: ${args.drop}`);
      records.push(
        room.log.draft({
          by: seat.id,
          type: "task",
          taskId: targetTask.id,
          on: targetTask.currentRecordId,
          change: { state: "open", seat: null, why: "dropped" },
        }),
      );
    } else if (typeof args.ask === "string" && args.ask.trim()) {
      const askId = `ask_${crypto.randomBytes(3).toString("hex")}`;
      const options = Array.isArray(args.options)
        ? args.options.map((label, i) => ({ id: `opt_${i + 1}`, label: String(label), kind: "choice" }))
        : [];
      records.push(
        room.log.draft({
          by: seat.id,
          type: "ask",
          ask: {
            id: askId,
            kind: "question",
            title: args.ask.trim(),
            options,
            free: true,
            ...(targetTask ? { taskId: targetTask.id } : {}),
          },
        }),
      );
      if (targetTask) {
        records.push(
          room.log.draft({
            by: seat.id,
            type: "task",
            taskId: targetTask.id,
            on: targetTask.currentRecordId,
            change: {
              state: "need",
              question: args.ask.trim(),
              ...(options.length > 0 ? { options: options.map((o) => o.label) } : {}),
            },
          }),
        );
      }
    } else if (typeof args.done === "string") {
      if (!targetTask) throw new Error("No active task to mark done");
      const report = sanitizeReport(args.report);
      const verified = verifyMadeFiles(seat.cwd || room.meta.workspaceRoot, this.nodeId, args.made);
      records.push(
        room.log.draft({
          by: seat.id,
          type: "task",
          taskId: targetTask.id,
          on: targetTask.currentRecordId,
          change: {
            state: "done",
            stepIndex: targetTask.steps.length || Math.max(1, targetTask.stepIndex),
            ...(verified.made.length > 0 ? { made: verified.made } : {}),
            ...(verified.madeFiles.length > 0 ? { madeFiles: verified.madeFiles } : {}),
            ...(report ? { report } : {}),
            note: args.done,
          },
        }),
      );
      if (verified.missing.length > 0) {
        records.push(
          room.log.draft({
            by: seat.id,
            type: "say",
            text: `Note: could not locate reported files on host: ${verified.missing.join(", ")}`,
            about: targetTask.id,
          }),
        );
      }
    } else if (typeof args.step === "number" && targetTask) {
      records.push(
        room.log.draft({
          by: seat.id,
          type: "task",
          taskId: targetTask.id,
          on: targetTask.currentRecordId,
          change: { state: "doing", seat: seat.id, stepIndex: Math.max(0, Math.floor(args.step)) },
        }),
      );
    }

    if (typeof args.finish === "string" && args.finish.trim()) {
      records.push(
        room.log.draft({
          by: seat.id,
          type: "finished",
          summary: args.finish.trim(),
          count: state.tasks.length,
        }),
      );
    }

    if (records.length > 0) {
      this.commitRecords(room, records);
      this.scheduleRoom(room);
    }
    const nextState = room.log.state();
    return JSON.stringify({
      ok: true,
      room: room.meta.id,
      seat: seat.id,
      tasks: nextState.tasks,
      finished: nextState.finished,
    });
  }

  private resolveSeat(seats: readonly Seat[], ref: string): Seat | undefined {
    const clean = ref.trim().toLowerCase();
    return (
      seats.find((s) => s.id.toLowerCase() === clean) ??
      seats.find((s) => s.name && s.name.toLowerCase() === clean) ??
      seats.find((s) => s.label && s.label.toLowerCase() === clean)
    );
  }

  private requireRoom(roomId: string): ManagedRoom {
    const room = this.rooms.get(roomId);
    if (!room || room.meta.deleted) throw new Error(`Hive room not found: ${roomId}`);
    return room;
  }
}
