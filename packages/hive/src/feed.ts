/**
 * Append-only Feed（单一写入者、可从任意位置续读、支持 key/clear 压缩与 epoch/mark 分叉探测）。
 * 对照 dsh-Go `runtime/agent-host/lib/hive/feed.js`。
 */

import crypto from "node:crypto";

export interface FeedNotes {
  /** 键名：便于后续被 `x: k` 覆盖。 */
  k?: string;
  /** 清除指定键名之前的所有条目。 */
  x?: string;
  /** 写入者本次运行的 boot 标记，用于检测磁盘回滚后的同位置分叉。 */
  b?: string;
  [extra: string]: unknown;
}

export type FeedEntry<T = unknown> = readonly [pos: number, body: T, notes?: FeedNotes];

export interface FeedCursor {
  epoch?: string;
  after?: number;
  mark?: string;
  done?: number;
}

export function newHiveId(): string {
  return crypto.randomBytes(6).toString("base64url");
}

const byteSizeCache = new WeakMap<object, number>();

export function entryByteSize(entry: FeedEntry): number {
  const cached = byteSizeCache.get(entry);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
  byteSizeCache.set(entry, bytes);
  return bytes;
}

export class Feed<T = unknown> {
  epoch: string;
  readonly maxEntries: number;
  head = 0;
  floor = 0;
  floorMark?: string;
  readonly entries = new Map<number, FeedEntry<T>>();
  readonly keys = new Map<string, number[]>();
  readonly readers = new Set<() => void>();
  onLeft?: () => void;

  constructor(options?: { epoch?: string; maxEntries?: number }) {
    this.epoch = options?.epoch ?? newHiveId();
    this.maxEntries = options?.maxEntries ?? Infinity;
  }

  append(body: T, notes?: FeedNotes): number {
    const entry: FeedEntry<T> = notes ? [this.head + 1, body, notes] : [this.head + 1, body];
    this.accept([entry]);
    return entry[0];
  }

  accept(entries: readonly FeedEntry<T>[]): void {
    for (const entry of entries) {
      const [pos, , notes] = entry;
      if (pos <= this.head) continue;
      const clear = notes?.x;
      if (clear !== undefined) {
        const oldList = this.keys.get(clear);
        if (oldList) {
          for (const oldPos of oldList) this.entries.delete(oldPos);
          this.keys.delete(clear);
        }
      }
      const key = notes?.k;
      if (key !== undefined) {
        const bucket = this.keys.get(key);
        if (bucket) bucket.push(pos);
        else this.keys.set(key, [pos]);
      }
      this.entries.set(pos, entry);
      this.head = pos;
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.trim(oldest);
    }
    for (const reader of this.readers) reader();
  }

  trim(pos: number): void {
    this.floorMark = this.markAt(pos) ?? this.floorMark;
    for (const held of this.entries.keys()) {
      if (held > pos) break;
      this.entries.delete(held);
    }
    this.floor = Math.max(this.floor, pos);
  }

  markAt(pos: number): string | undefined {
    for (let p = Math.min(pos, this.head); p > this.floor; p--) {
      const entry = this.entries.get(p);
      if (entry) return entry[2]?.b;
    }
    return this.floorMark;
  }

  agrees(cursor: FeedCursor): boolean {
    if (cursor.epoch !== this.epoch) return false;
    const after = cursor.after ?? 0;
    if (after === 0 || cursor.mark === undefined) return true;
    return after <= this.head && this.markAt(after) === cursor.mark;
  }

  restart(epoch: string, floor = 0): void {
    this.epoch = epoch;
    this.floor = floor;
    this.head = floor;
    this.floorMark = undefined;
    this.entries.clear();
    this.keys.clear();
  }

  after(pos: number, maxBytes = Infinity): FeedEntry<T>[] {
    const out: FeedEntry<T>[] = [];
    let bytes = 0;
    const push = (entry: FeedEntry<T>): boolean => {
      out.push(entry);
      bytes += entryByteSize(entry);
      return bytes < maxBytes;
    };
    if (this.head - pos < this.entries.size) {
      for (let p = pos + 1; p <= this.head; p++) {
        const entry = this.entries.get(p);
        if (entry && !push(entry)) break;
      }
    } else {
      for (const [p, entry] of this.entries) {
        if (p > pos && !push(entry)) break;
      }
    }
    return out;
  }
}
