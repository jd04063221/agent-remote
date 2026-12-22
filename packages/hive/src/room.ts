/**
 * 群记录的确定性折叠：`reduceRoom(records)` 是纯函数，输出只取决于记录集合本身，
 * 与到达顺序、重复投递无关。多台主机各自折叠同一批记录，得到同一个群。
 *
 * 冲突规则（与 Hive 一致）：
 *   1. 每条任务改动声明自己在哪条记录之上（`on`）；**只有同 base 的改动才算并发**；
 *   2. 并发改动按“走得更远”取胜：先看是否做完，再看步数，最后看逻辑时钟；
 *   3. 落败的改动不丢弃，作为历史留在该任务上，`applied: false`（审计用）；
 *   4. 回答（answer）幂等：全序最早的那条生效，后到的只记一行痕迹，不报错。
 */

import {
  compareLamport,
  type Ask,
  type HiveRecord,
  type RoomMessage,
  type RoomState,
  type Seat,
  type Task,
  type TaskChange,
  type TaskChangeRecord,
  type TaskState,
  type Lamport,
} from "./types.js";

const MAX_HISTORY = 32;

/** 任务改动“走得有多远”：状态权重 → 步数 → 逻辑时钟 → 记录 id。 */
const STATE_WEIGHT: Record<TaskState, number> = {
  dropped: 0,
  open: 1,
  need: 2,
  doing: 3,
  done: 4,
};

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

export function compareRecords(a: HiveRecord, b: HiveRecord): number {
  const byClock = compareLamport(a.at, b.at);
  if (byClock !== 0) return byClock;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 去重 + 全序排序。同一 id 出现多份时不做“先到先得”（那会依赖到达顺序），
 * 而是选稳定序列化后字典序最小的一份，保证金任何副本收敛到同一结果。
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

function rankOf(change: TaskChange): number[] {
  const state = change.state ? STATE_WEIGHT[change.state] : -1;
  const steps = change.stepIndex ?? (change.state === "done" ? Number.MAX_SAFE_INTEGER : 0);
  return [state, steps];
}

interface ChangeWithMeta {
  change: TaskChange;
  at: Lamport;
  recordId: string;
  by: string;
}

/** >0 表示 a 比 b 走得更远。 */
export function compareTaskChanges(a: ChangeWithMeta, b: ChangeWithMeta): number {
  const ra = rankOf(a.change);
  const rb = rankOf(b.change);
  for (let i = 0; i < ra.length; i++) {
    const va = ra[i] ?? 0;
    const vb = rb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  const byClock = compareLamport(a.at, b.at);
  if (byClock !== 0) return byClock;
  return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0;
}

interface PendingChange extends ChangeWithMeta {
  /** 本次改动基于哪条记录；同 base 才视为并发。 */
  base: string;
}

interface TaskAcc {
  task: Task;
  baseRecordId: string;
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
  };
}

/** 把某个任务的改动按 base 分组：每组只留“走得更远”的一条为 applied。 */
function resolveTask(acc: TaskAcc): void {
  const groups = new Map<string, PendingChange[]>();
  for (const change of acc.changes) {
    const bucket = groups.get(change.base);
    if (bucket) bucket.push(change);
    else groups.set(change.base, [change]);
  }

  const winners = new Set<string>();
  for (const group of groups.values()) {
    let best = group[0]!;
    for (const candidate of group) {
      if (compareTaskChanges(candidate, best) > 0) best = candidate;
    }
    winners.add(best.recordId);
  }

  const task = acc.task;
  task.history = acc.changes.slice(-MAX_HISTORY).map<TaskChangeRecord>((c) => ({
    recordId: c.recordId,
    by: c.by,
    at: c.at,
    change: c.change,
    applied: winners.has(c.recordId),
  }));

  let best: PendingChange | undefined;
  for (const change of acc.changes) {
    if (!winners.has(change.recordId)) continue;
    if (!best || compareTaskChanges(change, best) > 0) best = change;
  }
  if (!best) return;

  const c = best.change;
  if (c.state) task.state = c.state;
  if (c.seat) task.seat = c.seat;
  if (c.stepIndex !== undefined) task.stepIndex = c.stepIndex;
  if (c.made) task.made = [...c.made];
  if (c.report) task.report = { ...c.report };
  task.currentRecordId = best.recordId;
  task.updatedAt = best.at;
}

export function reduceRoom(input: readonly HiveRecord[]): RoomState {
  const { records, duplicateCount } = canonicalizeRecords(input);

  const seats = new Map<string, Seat>();
  const tasks = new Map<string, TaskAcc>();
  const messages: RoomMessage[] = [];
  const asks = new Map<string, Ask>();

  let title = "";
  let cwd: string | undefined;
  let each = false;
  let finished: RoomState["finished"];

  for (const record of records) {
    switch (record.type) {
      case "open": {
        // 首条 open 决定标题；后续 open 是补丁，只覆盖显式给出的字段。
        if (!title) {
          title = record.title;
          cwd = record.cwd;
          each = record.each === true;
        } else {
          if (record.cwd) cwd = record.cwd;
          if (record.each !== undefined) each = record.each;
        }
        break;
      }
      case "seat": {
        seats.set(record.seat.id, { ...record.seat });
        break;
      }
      case "say": {
        messages.push({
          recordId: record.id,
          by: record.by,
          at: record.at,
          text: record.text,
          to: record.to,
          about: record.about,
          kind: "say",
        });
        break;
      }
      case "add": {
        if (!tasks.has(record.task.id)) {
          const task = emptyTask(record.task.id, record.task.title, record.at, record.id);
          task.details = record.task.details;
          task.steps = [...(record.task.steps ?? [])];
          task.needs = [...(record.task.needs ?? [])];
          if (record.task.for) task.for = record.task.for;
          tasks.set(record.task.id, { task, baseRecordId: record.id, changes: [] });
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
            changes: [],
          };
          tasks.set(record.taskId, acc);
        }
        acc.changes.push({
          change: record.change,
          at: record.at,
          recordId: record.id,
          by: record.by,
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
            ignoredAnswers: [],
          });
        }
        break;
      }
      case "answer": {
        const ask = asks.get(record.askId);
        if (!ask) break;
        // 幂等：按全序最早的那条回答生效，后到的只留痕迹，不报错。
        const byClock = ask.answeredAt ? compareLamport(record.at, ask.answeredAt) : -1;
        const winsEarly =
          ask.answeredBy === undefined ||
          byClock < 0 ||
          (byClock === 0 && ask.answeredRecordId !== undefined && record.id < ask.answeredRecordId);
        if (winsEarly) {
          ask.answeredBy = record.by;
          ask.answeredAt = record.at;
          ask.answeredRecordId = record.id;
          ask.optionId = record.optionId;
          ask.answerText = record.text;
        } else {
          ask.ignoredAnswers.push({ recordId: record.id, by: record.by, at: record.at });
        }
        break;
      }
      case "finished": {
        if (!finished || compareLamport(record.at, finished.at) > 0) {
          finished = { by: record.by, at: record.at, summary: record.summary };
        }
        break;
      }
    }
  }

  for (const acc of tasks.values()) resolveTask(acc);

  const seatList = [...seats.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const taskList = [...tasks.values()]
    .map((acc) => acc.task)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  messages.sort((a, b) => {
    const byClock = compareLamport(a.at, b.at);
    if (byClock !== 0) return byClock;
    return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0;
  });
  const askList = [...asks.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return {
    title,
    cwd,
    each,
    seats: seatList,
    tasks: taskList,
    messages,
    asks: askList,
    finished,
    recordCount: records.length,
    duplicateCount,
  };
}
