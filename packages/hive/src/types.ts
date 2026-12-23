/**
 * Hive 群记录（append-only）与折叠结果的数据模型。
 *
 * 设计来源：agent 之间的"群"不是可变状态，而是一串不可变记录；任何人拿到同一批记录，
 * 按同一套规则折叠，得到同一个群（与到达顺序无关）。因此所有记录都带逻辑时钟
 * `at: [clock, node]`，用于在无锁、多副本的前提下给出确定的全序。
 */

/** 逻辑时钟 + 写入节点标识。 */
export type Lamport = readonly [clock: number, node: string];

export interface HiveRecordBase {
  /** 全局唯一记录 id（建议 `<clock>.<node>.<random>`），重复 id 按稳定序列化确定性取舍。 */
  id: string;
  at: Lamport;
  /** 仅用于展示与清理，不参与冲突判定。 */
  time: string;
  /** 写入者：席位 id 或 `human`。 */
  by: string;
}

export interface RoomFileRef {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  width?: number;
  height?: number;
  host: string;
}

export interface MadeFile {
  path: string;
  size: number;
  host: string;
}

export interface SeatInit {
  id: string;
  agent: string;
  node: string;
  label?: string;
  name?: string;
  cwd?: string;
  mode?: string;
  model?: string;
  effort?: string;
  profileId?: string;
  hostId?: string;
  threadId?: string;
}

export interface SeatRebindPatch {
  agent?: string;
  node?: string;
  label?: string;
  name?: string;
  cwd?: string | null;
  mode?: string | null;
  model?: string | null;
  effort?: string | null;
  profileId?: string | null;
  hostId?: string | null;
  threadId?: string | null;
}

export type TaskState = "open" | "doing" | "need" | "done" | "dropped";

export interface TaskInit {
  id: string;
  title: string;
  details?: string;
  steps?: string[];
  needs?: string[];
  /** 指定席位；未指定则由调度器派给空闲成员。 */
  for?: string;
}

export interface TaskCheck {
  name: string;
  state: "passed" | "failed" | "skipped";
}

export interface TaskReport {
  summary?: string;
  changed?: string[];
  checks?: TaskCheck[];
  remaining?: string[];
}

export interface TaskChange {
  state?: TaskState;
  /** 传 null 或空串可清空席位归属（如 drop / 放回任务板）。 */
  seat?: string | null;
  /** 已完成到第几步（0 表示未开始）。 */
  stepIndex?: number;
  steps?: string[];
  made?: string[];
  /** 主机已校验存在的产出文件元数据（字节仍留在 host 本机）。 */
  madeFiles?: MadeFile[];
  report?: TaskReport;
  note?: string;
  question?: string;
  options?: string[];
  answer?: string;
  why?: string;
}

export type AskKind = "permission" | "question";

export interface AskOption {
  id: string;
  label: string;
  kind?: string;
}

export interface AskInit {
  id: string;
  kind: AskKind;
  title: string;
  text?: string;
  options?: AskOption[];
  /** 问题是否也接受人自己输入的回答。 */
  free?: boolean;
  taskId?: string;
}

export type HiveRecord =
  | (HiveRecordBase & { type: "open"; title: string; cwd?: string; each?: boolean })
  | (HiveRecordBase & { type: "seat"; seat: SeatInit })
  | (HiveRecordBase & { type: "seatMode"; seatId: string; mode: string })
  | (HiveRecordBase & { type: "seatRebind"; seatId: string; patch: SeatRebindPatch })
  | (HiveRecordBase & { type: "seatRemove"; seatId: string })
  | (HiveRecordBase & {
      type: "say";
      text: string;
      to?: string[];
      about?: string;
      start?: boolean;
      files?: RoomFileRef[];
    })
  | (HiveRecordBase & { type: "add"; task: TaskInit })
  | (HiveRecordBase & { type: "task"; taskId: string; on?: string; change: TaskChange })
  | (HiveRecordBase & { type: "ask"; ask: AskInit })
  | (HiveRecordBase & { type: "answer"; askId: string; optionId?: string; text?: string })
  | (HiveRecordBase & { type: "paused"; paused: boolean; reason?: string })
  | (HiveRecordBase & { type: "deleted" })
  | (HiveRecordBase & { type: "trouble"; seatId?: string; text: string })
  | (HiveRecordBase & { type: "afresh"; seatId?: string; note?: string })
  | (HiveRecordBase & { type: "finished"; summary?: string; count?: number });

export interface Seat {
  id: string;
  agent: string;
  node: string;
  label?: string;
  name?: string;
  cwd?: string;
  mode?: string;
  model?: string;
  effort?: string;
  profileId?: string;
  hostId?: string;
  threadId?: string;
}

/** 一次被采纳/被拒绝的任务改动，保留成审计轨迹（Hive 的"多出来的一份也留着"）。 */
export interface TaskChangeRecord {
  recordId: string;
  by: string;
  at: Lamport;
  change: TaskChange;
  /** false 表示与已采纳改动冲突而被保留为历史。 */
  applied: boolean;
}

/** 非胜出分支上也已完成的另一份结果，保留供人对照。 */
export interface TaskOtherFinish {
  recordId: string;
  by: string;
  at: Lamport;
  summary?: string;
  made?: string[];
  report?: TaskReport;
}

export interface Task {
  id: string;
  title: string;
  details?: string;
  steps: string[];
  needs: string[];
  for?: string;
  by?: string;
  state: TaskState;
  seat?: string;
  since?: string;
  stepIndex: number;
  made: string[];
  madeFiles?: MadeFile[];
  report?: TaskReport;
  note?: string;
  question?: string;
  options?: string[];
  answer?: string;
  why?: string;
  /** 当前生效改动来自哪条记录。 */
  currentRecordId: string;
  updatedAt: Lamport;
  history: TaskChangeRecord[];
  others: TaskOtherFinish[];
}

export interface RoomMessage {
  recordId: string;
  by: string;
  at: Lamport;
  time: string;
  text: string;
  to?: string[];
  about?: string;
  start?: boolean;
  seatId?: string;
  files?: RoomFileRef[];
  kind: "say" | "trouble" | "afresh";
}

export interface Ask {
  id: string;
  kind: AskKind;
  title: string;
  text?: string;
  options: AskOption[];
  free: boolean;
  taskId?: string;
  by?: string;
  answeredBy?: string;
  answeredAt?: Lamport;
  answeredRecordId?: string;
  optionId?: string;
  answerText?: string;
  /** 后到的重复回答：幂等忽略，但保留痕迹。 */
  ignoredAnswers: Array<{ recordId: string; by: string; at: Lamport }>;
}

export interface RoomState {
  title: string;
  cwd?: string;
  each: boolean;
  paused: boolean;
  pausedReason?: string;
  deleted: boolean;
  seats: Seat[];
  tasks: Task[];
  messages: RoomMessage[];
  asks: Ask[];
  finished?: { by: string; at: Lamport; summary?: string; count?: number };
  /** 去重并按全序排序后实际参与折叠的记录数。 */
  recordCount: number;
  /** 输入里因 id 重复而被丢弃的记录数。 */
  duplicateCount: number;
}

export function compareLamport(a: Lamport, b: Lamport): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}

/**
 * 计算下一条记录的 Lamport 时钟。
 * 调用方应显式传入自己的 `node` ID，避免多个写入者抢占同一节点名。
 */
export function nextLamport(records: readonly HiveRecord[], node?: string): Lamport {
  let clock = 0;
  let fallbackNode = "";
  for (const r of records) {
    if (r.at[0] > clock) clock = r.at[0];
    if (node === undefined && (!fallbackNode || r.at[1] < fallbackNode)) {
      fallbackNode = r.at[1];
    }
  }
  return [clock + 1, node ?? fallbackNode];
}
