/**
 * 群记录的确定性折叠：`reduceRoom(records)` 是纯函数，输出只取决于记录集合本身，
 * 与到达顺序、重复投递无关。多台主机各自折叠同一批记录，得到同一个群。
 *
 * 冲突规则（与 dsh-Go Hive 一致）：
 *   1. 任务改动构成因果链（每条改动通过 `on` 声明基于哪条记录）；
 *   2. 同一节点上分叉的并发分支按“走得更远”取胜：状态权重 → 步数 → 链路长度 → 更早的记录；
 *   3. 沿着胜出分支顺序叠加字段（未重复给出的字段得以保留，如 `seat`），
 *      非胜出分支上的 `done` 结果保留在 `task.others` 里，所有改动保留在 `task.history`（`applied: false`）；
 *   4. `seat` 先占先得；`seatMode` / `seatRebind` 按全序生效；`seatRemove` 为永久墓碑；
 *   5. 回答（answer）幂等且允许早于 `ask` 到达：全序最早的那条生效，后到的只记痕迹。
 */

import {
  compareLamport,
  type Ask,
  type HiveRecord,
  type Lamport,
  type RoomMessage,
  type RoomState,
  type Seat,
  type SeatRebindPatch,
  type Task,
  type TaskChange,
  type TaskChangeRecord,
  type TaskOtherFinish,
  type TaskReport,
  type TaskState,
} from "./types.js";

const MAX_HISTORY = 64;

/** 任务状态权重。未知状态一律忽略。 */
const STATE_WEIGHT: Record<TaskState, number> = {
  dropped: 0,
  open: 1,
  need: 2,
  doing: 3,
  done: 4,
};

const VALID_STATES = new Set<string>(Object.keys(STATE_WEIGHT));

function isValidTaskState(state: unknown): state is TaskState {
  return typeof state === "string" && VALID_STATES.has(state);
}

/** 稳定序列化（键递归排序），用于对重复 id 的两份记录做确定性取舍。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const body = entries.map(([k, v]) => JSON.stringify(k) + ":" + stableStringify(v)).join(",");
  return "{" + body + "}";
}

/** 全序比较：先按 Lamport `[clock, node]` 比较，再按记录 ID 打破同节点同时钟平局。 */
export function compareRecords(a: Pick<HiveRecord, "at" | "id">, b: Pick<HiveRecord, "at" | "id">): number {
  const byClock = compareLamport(a.at, b.at);
  if (byClock !== 0) return byClock;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 去重 + 全序排序。同一 id 出现多份时不做“先到先得”，
 * 而是选稳定序列化后字典序最小的一份，保证任何副本收敛到同一结果。
 */
export function canonicalizeRecords(records: readonly HiveRecord[]): {
  records: HiveRecord[];
  duplicateCount: number;
} {
  const byId = new Map<string, { record: HiveRecord; key: string }>();
  let duplicateCount = 0;
  for (const record of records) {
    const key = stableStringify(record);
    const existing = byId.get(record.id);
    if (!existing) {
      byId.set(record.id, { record, key });
      continue;
    }
    duplicateCount++;
    if (key < existing.key) byId.set(record.id, { record, key });
  }
  const unique = [...byId.values()].map((v) => v.record);
  unique.sort(compareRecords);
  return { records: unique, duplicateCount };
}

function cloneReport(report: TaskReport): TaskReport {
  return {
    ...(report.summary !== undefined ? { summary: report.summary } : {}),
    ...(report.changed !== undefined ? { changed: [...report.changed] } : {}),
    ...(report.checks !== undefined
      ? { checks: report.checks.map((ck) => ({ name: ck.name, state: ck.state })) }
      : {}),
    ...(report.remaining !== undefined ? { remaining: [...report.remaining] } : {}),
  };
}

function stateRank(state: unknown): number {
  return isValidTaskState(state) ? STATE_WEIGHT[state] : -1;
}

interface ChangeWithMeta {
  change: TaskChange;
  at: Lamport;
  recordId: string;
  by: string;
  time: string;
}

/** >0 表示 a 比 b 走得更远（状态权重 → 步数 → 更早的记录胜出）。 */
export function compareTaskChanges(a: ChangeWithMeta, b: ChangeWithMeta): number {
  const sa = stateRank(a.change.state);
  const sb = stateRank(b.change.state);
  if (sa !== sb) return sa - sb;
  const stepA = typeof a.change.stepIndex === "number" ? a.change.stepIndex : 0;
  const stepB = typeof b.change.stepIndex === "number" ? b.change.stepIndex : 0;
  if (stepA !== stepB) return stepA - stepB;
  // 平局时全序更早者胜出（与 dsh-Go before(a, b) 一致）。
  const byOrder = compareRecords({ at: a.at, id: a.recordId }, { at: b.at, id: b.recordId });
  return -byOrder;
}

interface PendingChange extends ChangeWithMeta {
  /** 本次改动基于哪条记录。 */
  base: string;
}

interface TaskAcc {
  task: Task;
  baseRecordId: string;
  hasExplicitAdd: boolean;
  changes: PendingChange[];
}

function emptyTask(id: string, title: string, at: Lamport, recordId: string): Task {
  return {
    id,
    title,
    steps: [],
    needs: [],
    state: "open",
    stepIndex: 0,
    made: [],
    currentRecordId: recordId,
    updatedAt: at,
    history: [],
    others: [],
  };
}

interface FollowResult {
  path: PendingChange[];
  bestState: number;
  bestStep: number;
  finishes: PendingChange[];
}

/** 沿因果链 DFS 折叠：只走从 baseRecordId 可达的无环路径，防止环/孤立节点劫持任务状态。 */
function resolveTask(acc: TaskAcc): void {
  const childrenByBase = new Map<string, PendingChange[]>();
  const allChangesById = new Map<string, PendingChange>();
  for (const ch of acc.changes) {
    allChangesById.set(ch.recordId, ch);
    const bucket = childrenByBase.get(ch.base);
    if (bucket) bucket.push(ch);
    else childrenByBase.set(ch.base, [ch]);
  }
  for (const bucket of childrenByBase.values()) {
    bucket.sort((a, b) => compareRecords({ at: a.at, id: a.recordId }, { at: b.at, id: b.recordId }));
  }

  const visiting = new Set<string>();
  const follow = (nodeId: string, current: PendingChange | undefined): FollowResult => {
    visiting.add(nodeId);
    const nextNodes = (childrenByBase.get(nodeId) ?? []).filter((n) => !visiting.has(n.recordId));
    const subResults = nextNodes.map((next) => ({ next, res: follow(next.recordId, next) }));
    visiting.delete(nodeId);

    subResults.sort((a, b) => {
      if (b.res.bestState !== a.res.bestState) return b.res.bestState - a.res.bestState;
      if (b.res.bestStep !== a.res.bestStep) return b.res.bestStep - a.res.bestStep;
      if (b.res.path.length !== a.res.path.length) return b.res.path.length - a.res.path.length;
      return compareRecords(
        { at: a.next.at, id: a.next.recordId },
        { at: b.next.at, id: b.next.recordId },
      );
    });

    const bestSub = subResults[0];
    const finishes = subResults.flatMap((s) => s.res.finishes);
    const selfState = current ? stateRank(current.change.state) : -1;
    const selfStep = current && typeof current.change.stepIndex === "number" ? current.change.stepIndex : 0;
    if (current && current.change.state === "done") finishes.push(current);

    return {
      path: current ? [current, ...(bestSub?.res.path ?? [])] : [...(bestSub?.res.path ?? [])],
      bestState: Math.max(selfState, bestSub?.res.bestState ?? -1),
      bestStep: Math.max(selfStep, bestSub?.res.bestStep ?? 0),
      finishes,
    };
  };

  // 若缺失 add 记录，首个合成的 task 记录自身作为起点参与折叠。
  const rootChange = acc.hasExplicitAdd ? undefined : allChangesById.get(acc.baseRecordId);
  const { path, finishes } = follow(acc.baseRecordId, rootChange);
  const winnerIds = new Set(path.map((p) => p.recordId));

  const task = acc.task;
  task.history = acc.changes.slice(-MAX_HISTORY).map<TaskChangeRecord>((c) => ({
    recordId: c.recordId,
    by: c.by,
    at: c.at,
    change: {
      ...c.change,
      ...(c.change.report ? { report: cloneReport(c.change.report) } : {}),
      ...(c.change.made ? { made: [...c.change.made] } : {}),
      ...(c.change.madeFiles ? { madeFiles: c.change.madeFiles.map((f) => ({ ...f })) } : {}),
    },
    applied: winnerIds.has(c.recordId),
  }));

  for (const step of path) {
    const c = step.change;
    if (c.state === "doing" && c.seat !== undefined && c.seat !== null && c.seat !== "") {
      task.since = step.time;
    }
    if (isValidTaskState(c.state)) task.state = c.state;
    if (c.seat === null || c.seat === "") task.seat = undefined;
    else if (typeof c.seat === "string") task.seat = c.seat;
    if (typeof c.stepIndex === "number") task.stepIndex = c.stepIndex;
    if (Array.isArray(c.steps)) task.steps = [...c.steps];
    if (Array.isArray(c.made)) task.made = [...c.made];
    if (Array.isArray(c.madeFiles)) task.madeFiles = c.madeFiles.map((f) => ({ ...f }));
    if (c.report) task.report = cloneReport(c.report);
    if (c.note !== undefined) task.note = c.note;
    if (c.question !== undefined) task.question = c.question;
    if (Array.isArray(c.options)) task.options = [...c.options];
    if (c.answer !== undefined) task.answer = c.answer;
    if (c.why !== undefined) task.why = c.why;
    task.currentRecordId = step.recordId;
    task.updatedAt = step.at;
  }

  task.others = finishes
    .filter((f) => !winnerIds.has(f.recordId))
    .sort((a, b) => compareRecords({ at: a.at, id: a.recordId }, { at: b.at, id: b.recordId }))
    .map<TaskOtherFinish>((f) => ({
      recordId: f.recordId,
      by: f.by,
      at: f.at,
      ...(f.change.report?.summary ? { summary: f.change.report.summary } : {}),
      ...(f.change.made ? { made: [...f.change.made] } : {}),
      ...(f.change.report ? { report: cloneReport(f.change.report) } : {}),
    }));
}

const SEAT_OPTIONAL_FIELDS: ReadonlyArray<keyof Seat & keyof SeatRebindPatch> = [
  "cwd",
  "mode",
  "model",
  "effort",
  "profileId",
  "hostId",
  "threadId",
];

function applySeatRebind(seat: Seat, patch: SeatRebindPatch): void {
  if (typeof patch.agent === "string" && patch.agent) seat.agent = patch.agent;
  if (typeof patch.node === "string" && patch.node) seat.node = patch.node;
  if (typeof patch.label === "string" && patch.label) seat.label = patch.label;
  if (typeof patch.name === "string") seat.name = patch.name;
  for (const field of SEAT_OPTIONAL_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(patch, field) || patch[field] === undefined) continue;
    const value = patch[field];
    if (value === null || value === "") {
      delete seat[field];
    } else if (typeof value === "string") {
      seat[field] = value;
    }
  }
}

export interface ReduceRoomOptions {
  /** 仅折叠逻辑时钟 <= untilClock 的记录（时间条回放）。 */
  untilClock?: number;
}

export function reduceRoom(input: readonly HiveRecord[], options?: ReduceRoomOptions): RoomState {
  const { records: allCanonical, duplicateCount } = canonicalizeRecords(input);
  const records =
    options?.untilClock !== undefined
      ? allCanonical.filter((r) => r.at[0] <= options.untilClock!)
      : allCanonical;

  const removedSeats = new Set<string>();
  for (const record of records) {
    if (record.type === "seatRemove" && record.seatId) {
      removedSeats.add(record.seatId);
    }
  }

  const seats = new Map<string, Seat>();
  const tasks = new Map<string, TaskAcc>();
  const messages: RoomMessage[] = [];
  const asks = new Map<string, Ask>();
  const pendingAnswers: Array<Extract<HiveRecord, { type: "answer" }>> = [];

  let hasOpen = false;
  let title = "";
  let cwd: string | undefined;
  let each = false;
  let paused = false;
  let pausedReason: string | undefined;
  let deleted = false;
  let finished: RoomState["finished"];

  for (const record of records) {
    switch (record.type) {
      case "open": {
        if (!hasOpen) {
          hasOpen = true;
          title = record.title;
          cwd = record.cwd || undefined;
          each = record.each === true;
        } else {
          if (record.cwd !== undefined) cwd = record.cwd || undefined;
          if (record.each !== undefined) each = record.each;
        }
        break;
      }
      case "seat": {
        const id = record.seat.id;
        // 先占先得，且尊重 seatRemove 墓碑。
        if (id && !removedSeats.has(id) && !seats.has(id)) {
          seats.set(id, { ...record.seat });
        }
        break;
      }
      case "seatMode": {
        const seat = seats.get(record.seatId);
        if (seat && record.mode) seat.mode = record.mode;
        break;
      }
      case "seatRebind": {
        const seat = seats.get(record.seatId);
        if (seat) applySeatRebind(seat, record.patch);
        break;
      }
      case "seatRemove": {
        seats.delete(record.seatId);
        break;
      }
      case "say": {
        messages.push({
          recordId: record.id,
          by: record.by,
          at: record.at,
          time: record.time,
          text: record.text,
          ...(record.to ? { to: [...record.to] } : {}),
          ...(record.about ? { about: record.about } : {}),
          ...(record.start ? { start: true } : {}),
          ...(record.files ? { files: record.files.map((f) => ({ ...f })) } : {}),
          kind: "say",
        });
        break;
      }
      case "trouble": {
        messages.push({
          recordId: record.id,
          by: record.by,
          at: record.at,
          time: record.time,
          text: record.text,
          ...(record.seatId ? { seatId: record.seatId } : {}),
          kind: "trouble",
        });
        break;
      }
      case "afresh": {
        messages.push({
          recordId: record.id,
          by: record.by,
          at: record.at,
          time: record.time,
          text: record.note ?? "Session restarted afresh",
          ...(record.seatId ? { seatId: record.seatId } : {}),
          kind: "afresh",
        });
        break;
      }
      case "add": {
        if (!tasks.has(record.task.id)) {
          const task = emptyTask(record.task.id, record.task.title, record.at, record.id);
          task.details = record.task.details;
          task.steps = [...(record.task.steps ?? [])];
          task.needs = [...(record.task.needs ?? [])];
          task.by = record.by;
          if (record.task.for) task.for = record.task.for;
          tasks.set(record.task.id, {
            task,
            baseRecordId: record.id,
            hasExplicitAdd: true,
            changes: [],
          });
        }
        break;
      }
      case "task": {
        let acc = tasks.get(record.taskId);
        if (!acc) {
          // 缺失 add（丢包/顺序错乱）时也要折叠出结果：以 taskId 作为标题兜底。
          acc = {
            task: emptyTask(record.taskId, record.taskId, record.at, record.id),
            baseRecordId: record.id,
            hasExplicitAdd: false,
            changes: [],
          };
          tasks.set(record.taskId, acc);
        }
        acc.changes.push({
          change: record.change,
          at: record.at,
          recordId: record.id,
          by: record.by,
          time: record.time,
          base: record.on ?? acc.baseRecordId,
        });
        break;
      }
      case "ask": {
        if (!asks.has(record.ask.id)) {
          asks.set(record.ask.id, {
            id: record.ask.id,
            kind: record.ask.kind,
            title: record.ask.title,
            text: record.ask.text,
            options: [...(record.ask.options ?? [])],
            free: record.ask.free === true,
            ...(record.ask.taskId ? { taskId: record.ask.taskId } : {}),
            by: record.by,
            ignoredAnswers: [],
          });
        }
        break;
      }
      case "answer": {
        // 先暂存，等全部 ask 收齐后再绑定，防止时钟偏斜导致早到的 answer 被静默丢弃。
        pendingAnswers.push(record);
        break;
      }
      case "paused": {
        paused = record.paused;
        pausedReason = record.paused ? record.reason : undefined;
        break;
      }
      case "deleted": {
        deleted = true;
        break;
      }
      case "finished": {
        if (!finished || compareLamport(record.at, finished.at) > 0) {
          finished = {
            by: record.by,
            at: record.at,
            ...(record.summary !== undefined ? { summary: record.summary } : {}),
            ...(record.count !== undefined ? { count: record.count } : {}),
          };
        }
        break;
      }
    }
  }

  for (const ans of pendingAnswers) {
    const ask = asks.get(ans.askId);
    if (!ask) continue;
    const byOrder =
      ask.answeredAt !== undefined && ask.answeredRecordId !== undefined
        ? compareRecords(
            { at: ans.at, id: ans.id },
            { at: ask.answeredAt, id: ask.answeredRecordId },
          )
        : -1;
    if (ask.answeredBy === undefined || byOrder < 0) {
      if (ask.answeredRecordId !== undefined && ask.answeredBy !== undefined && ask.answeredAt) {
        ask.ignoredAnswers.push({
          recordId: ask.answeredRecordId,
          by: ask.answeredBy,
          at: ask.answeredAt,
        });
      }
      ask.answeredBy = ans.by;
      ask.answeredAt = ans.at;
      ask.answeredRecordId = ans.id;
      ask.optionId = ans.optionId;
      ask.answerText = ans.text;
    } else {
      ask.ignoredAnswers.push({ recordId: ans.id, by: ans.by, at: ans.at });
    }
  }

  for (const acc of tasks.values()) resolveTask(acc);

  const seatList = [...seats.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const taskList = [...tasks.values()]
    .map((acc) => acc.task)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  messages.sort((a, b) =>
    compareRecords({ at: a.at, id: a.recordId }, { at: b.at, id: b.recordId }),
  );
  const askList = [...asks.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return {
    title,
    cwd,
    each,
    paused,
    ...(pausedReason !== undefined ? { pausedReason } : {}),
    deleted,
    seats: seatList,
    tasks: taskList,
    messages,
    asks: askList,
    finished,
    recordCount: records.length,
    duplicateCount,
  };
}

/** 所有依赖都已完成、当前处于 open 的可认领任务。 */
export function readyTasks(state: RoomState): Task[] {
  const byId = new Map(state.tasks.map((t) => [t.id, t]));
  return state.tasks.filter(
    (task) => task.state === "open" && task.needs.every((dep) => byId.get(dep)?.state === "done"),
  );
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type HiveRecordDraft = DistributiveOmit<HiveRecord, "id" | "at" | "time">;

/** 有状态的房间记录容器（封装 Lamport 递增与确定性折叠）。 */
export class RoomLog {
  readonly node: string;
  readonly records = new Map<string, HiveRecord>();
  clock = 0;
  private cachedState?: RoomState;

  constructor(node: string, initial: readonly HiveRecord[] = []) {
    this.node = node;
    for (const r of initial) this.know(r);
  }

  draft(body: HiveRecordDraft): HiveRecord {
    const at: Lamport = [this.clock + 1, this.node];
    const rand = Math.random().toString(36).slice(2, 8);
    return {
      ...body,
      id: `${at[0]}.${at[1]}.${rand}`,
      at,
      time: new Date().toISOString(),
    } as HiveRecord;
  }

  know(record: HiveRecord): boolean {
    if (this.records.has(record.id)) return false;
    this.records.set(record.id, record);
    if (record.at[0] > this.clock) this.clock = record.at[0];
    this.cachedState = undefined;
    return true;
  }

  all(): HiveRecord[] {
    return [...this.records.values()].sort(compareRecords);
  }

  state(options?: ReduceRoomOptions): RoomState {
    if (options?.untilClock !== undefined) {
      return reduceRoom([...this.records.values()], options);
    }
    if (!this.cachedState) {
      this.cachedState = reduceRoom([...this.records.values()]);
    }
    return this.cachedState;
  }

  ready(): Task[] {
    return readyTasks(this.state());
  }
}
