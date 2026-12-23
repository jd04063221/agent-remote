/**
 * Hive 5 帧多跳节点层（TS 移植自 dsh-Go `runtime/agent-host/lib/hive/node.js`）：
 *   ['node', id, seq, links, boot]
 *   ['open', ch, feed, { epoch?, after?, mark?, done? }]
 *   ['data', ch, entries | null, { head?, epoch?, floor? }?]
 *   ['ack', ch, epoch, done]
 *   ['close', ch]
 *
 * 提供 BFS 双向名片路由、崩溃安全 journal 去重、冲突节点退役、
 * 三级流控（信箱 64KiB / 实时动态预算 / 文件低优）与多读者 #ackCopy 安全裁剪。
 */

import { entryByteSize, Feed, newHiveId, type FeedCursor, type FeedEntry, type FeedNotes } from "./feed.js";

export type HiveDataMeta = {
  head?: number;
  epoch?: string;
  floor?: number;
};

export type HiveFrame =
  | readonly ["node", id: string, seq: number, links: string[], boot: string]
  | readonly ["open", ch: number, feed: string, cursor?: FeedCursor]
  | readonly ["data", ch: number, entries: FeedEntry[] | null, meta?: HiveDataMeta]
  | readonly ["ack", ch: number, epoch: string, done: number]
  | readonly ["close", ch: number];

export interface HiveJournalRow {
  feed?: string;
  trim?: string;
  renew?: string;
  from?: string;
  act?: string;
  epoch?: string;
  pos?: number;
  body?: unknown;
  notes?: FeedNotes;
  effect?: unknown;
}

export interface HiveNodeOptions {
  journal?: HiveJournalRow[][];
  may?: (peer: string, feed: string) => boolean;
  onMessage?: (from: string, body: unknown, node: HiveNode) => unknown;
  onNodes?: (cards: ReadonlyMap<string, NodeCard>) => void;
  onRival?: () => void;
  clock?: () => number;
  now?: () => number;
  mint?: () => string;
}

export interface NodeCard {
  seq: number;
  links: string[];
  boot: string;
  lost?: number;
}

interface SubInfo {
  feed: string;
  epoch?: string;
  after: number;
  mark?: string;
  done: number;
  relay: boolean;
  onEntries: (entries: FeedEntry[], info: HiveDataMeta & { reset: boolean; epoch?: string }) => void;
  onGone?: () => void;
  link?: NodeLink;
  ch?: number;
}

export interface NodeLink {
  peer: string;
  lastCh: number;
  reading: Map<number, SubInfo>;
  serving: Map<number, ServingReader>;
  up: boolean;
  turns: number;
  flight: number;
  budget: number;
  quickest: number;
  pumping: boolean;
  post: (frame: HiveFrame) => void;
  receive: (frame: HiveFrame) => void;
  down: () => void;
}

interface ServingReader {
  link: NodeLink;
  ch: number;
  feed: Feed;
  copy?: FeedCopy;
  epoch?: string;
  pos: number;
  done: number;
  first: boolean;
  over: boolean;
  inflight: Array<[pos: number, bytes: number, sentAt: number]>;
  flight: number;
  turn: number;
  rank: 0 | 1 | 2;
  onDone?: (pos: number) => void;
  wake: () => void;
}

interface FeedCopy {
  name: string;
  feed: Feed;
  readers: Set<ServingReader>;
  head?: number;
  sub?: SubInfo & { close: () => void };
}

const CHUNK = 16 * 1024;
const DELAY = 150;
const LEAST = 2 * 1024;
const MOST = 1024 * 1024;
const MESSAGES = 64 * 1024;
const FORGET_MS = 10 * 60_000;

const isMailbox = (name: string) => name.startsWith("to/") && !name.includes("/body/");
const splitFeed = (feed: string): [string, string] => {
  const i = feed.indexOf("/");
  return i === -1 ? [feed, ""] : [feed.slice(0, i), feed.slice(i + 1)];
};

export class HiveNode {
  readonly id: string;
  readonly journal: HiveJournalRow[][];
  readonly boot: string;
  readonly feeds = new Map<string, Feed>();
  readonly copies = new Map<string, FeedCopy>();
  readonly links = new Map<string, NodeLink>();
  readonly cards = new Map<string, NodeCard>();
  readonly subscriptions = new Set<SubInfo>();
  readonly taken = new Map<string, { epoch?: string; after: number; mark?: string; runs: Map<string, number> }>();
  retired = false;

  private readonly may: (peer: string, feed: string) => boolean;
  private readonly onMessage: (from: string, body: unknown, node: HiveNode) => unknown;
  private readonly onNodes: (cards: ReadonlyMap<string, NodeCard>) => void;
  private readonly onRival: () => void;
  private readonly clock: () => number;
  private readonly now: () => number;
  private readonly mint: () => string;
  private writing?: HiveJournalRow[];
  private rival?: string;

  constructor(id: string, options: HiveNodeOptions = {}) {
    this.id = id;
    this.journal = options.journal ?? [];
    this.may = options.may ?? (() => true);
    this.onMessage = options.onMessage ?? (() => undefined);
    this.onNodes = options.onNodes ?? (() => undefined);
    this.onRival = options.onRival ?? (() => undefined);
    this.clock = options.clock ?? Date.now;
    this.now = options.now ?? (() => performance.now());
    this.mint = options.mint ?? newHiveId;
    this.boot = this.mint();
    this.recover();
    this.introduce();
  }

  feed<T = unknown>(name: string, options?: { epoch?: string; maxEntries?: number }): Feed<T> {
    let existing = this.feeds.get(name);
    if (!existing) {
      existing = new Feed({ ...options, epoch: options?.epoch ?? this.mint() });
      this.feeds.set(name, existing);
    }
    return existing as Feed<T>;
  }

  append(name: string, body: unknown, notes?: FeedNotes): number {
    const f = this.feed(name);
    const marked: FeedNotes = { ...notes, b: this.boot };
    this.writeRow({ feed: name, epoch: f.epoch, body, notes: marked });
    return f.append(body, marked);
  }

  private writeRow(row: HiveJournalRow): void {
    if (this.writing) this.writing.push(row);
    else this.journal.push([row]);
  }

  atOnce<T>(run: () => T): T {
    if (this.writing) return run();
    this.writing = [];
    try {
      const res = run();
      if (this.writing.length > 0) this.journal.push(this.writing);
      return res;
    } finally {
      this.writing = undefined;
    }
  }

  private recover(): void {
    const open = new Map<string, [string, number, unknown, FeedNotes]>();
    for (const row of this.journal.flat()) {
      if (row.feed !== undefined) {
        this.feed(row.feed, { epoch: row.epoch }).append(row.body, row.notes);
      } else if (row.trim !== undefined && row.pos !== undefined) {
        this.feeds.get(row.trim)?.trim(row.pos);
      } else if (row.renew !== undefined && row.epoch !== undefined) {
        const f = this.feeds.get(row.renew);
        if (f) f.epoch = row.epoch;
      } else if (row.from !== undefined && row.pos !== undefined && row.notes?.b) {
        this.markTaken(row.from, row.epoch, row.pos, row.notes.b);
        open.set(`${row.from}/${row.notes.b}/${row.pos}`, [row.from, row.pos, row.body, row.notes]);
      } else if (row.act !== undefined && row.pos !== undefined && row.notes?.b) {
        open.delete(`${row.act}/${row.notes.b}/${row.pos}`);
      }
    }
    for (const [from, pos, body, notes] of open.values()) {
      this.act(from, pos, body, notes);
    }
  }

  send(to: string, body: unknown): number {
    return this.append(`to/${to}`, body);
  }

  listen(from: string) {
    return this.subscribe(`${from}/to/${this.id}`, this.taken.get(from), (entries, { epoch }) => {
      for (const [pos, body, notes] of entries) {
        const bootMark = notes?.b ?? "";
        if (pos <= (this.taken.get(from)?.runs.get(bootMark) ?? 0)) continue;
        this.markTaken(from, epoch, pos, bootMark);
        this.writeRow({ from, epoch, pos, body, notes });
        this.act(from, pos, body, notes ?? {});
      }
    });
  }

  private markTaken(from: string, epoch: string | undefined, pos: number, mark: string): void {
    const runs = this.taken.get(from)?.runs ?? new Map<string, number>();
    runs.set(mark, pos);
    this.taken.set(from, { epoch, after: pos, mark, runs });
  }

  private act(from: string, pos: number, body: unknown, notes: FeedNotes): void {
    this.atOnce(() => {
      const effect = this.onMessage(from, body, this);
      this.writeRow({ act: from, pos, notes, effect });
    });
  }

  private introduce(minSeq = 0): void {
    const seq = Math.max(this.clock(), (this.cards.get(this.id)?.seq ?? 0) + 1, minSeq + 1);
    this.learn(this.id, seq, [...this.links.keys()], this.boot);
  }

  private learn(id: string, seq: number, links: string[], boot: string, from?: NodeLink): void {
    if (this.retired) return;
    const current = this.cards.get(id);
    if (id === this.id && from && boot !== this.boot && seq >= (current?.seq ?? -1)) {
      if (this.rival === boot) {
        this.retire();
        return;
      }
      this.rival = boot;
      this.introduce(seq);
      return;
    }
    if (seq <= (current?.seq ?? -1) || (id === this.id && from)) return;
    this.cards.set(id, { seq, links, boot });
    this.forgetStale();
    for (const link of this.links.values()) {
      if (link !== from) link.post(["node", id, seq, links, boot]);
    }
    this.reroute();
    this.onNodes(this.cards);
  }

  private forgetStale(): void {
    for (const [id, card] of this.cards) {
      if (this.reaches(id)) {
        card.lost = undefined;
      } else {
        card.lost ??= this.now();
        if (this.now() - card.lost > FORGET_MS) this.cards.delete(id);
      }
    }
  }

  private retire(): void {
    this.retired = true;
    for (const link of this.links.values()) link.down();
    this.onRival();
  }

  private nextHop(owner: string): NodeLink | undefined {
    if (this.links.has(owner)) return this.links.get(owner);
    const seen = new Set<string>([owner]);
    for (let ring = [owner]; ring.length > 0; ) {
      const outer: string[] = [];
      for (const id of ring) {
        for (const peer of this.cards.get(id)?.links ?? []) {
          if (seen.has(peer) || !this.cards.get(peer)?.links.includes(id)) continue;
          if (peer === this.id) return this.links.get(id);
          seen.add(peer);
          outer.push(peer);
        }
      }
      ring = outer;
    }
    return undefined;
  }

  reaches(id: string): boolean {
    return id === this.id || this.nextHop(id) !== undefined;
  }

  private reroute(): void {
    for (const sub of this.subscriptions) {
      const next = this.nextHop(splitFeed(sub.feed)[0]);
      if (next === sub.link) continue;
      this.leaveSub(sub);
      if (next) this.openSub(sub, next);
    }
  }

  subscribe(
    feed: string,
    cursor: FeedCursor | undefined,
    onEntries: SubInfo["onEntries"],
    options?: { relay?: boolean; onGone?: () => void },
  ): SubInfo & { close: () => void } {
    const after = cursor?.after ?? 0;
    const sub: SubInfo & { close: () => void } = {
      feed,
      epoch: cursor?.epoch,
      after,
      mark: cursor?.mark,
      done: cursor?.done ?? after,
      relay: options?.relay ?? false,
      onEntries,
      onGone: options?.onGone,
      close: () => {
        this.subscriptions.delete(sub);
        this.leaveSub(sub);
      },
    };
    this.subscriptions.add(sub);
    const next = this.nextHop(splitFeed(feed)[0]);
    if (next) this.openSub(sub, next);
    return sub;
  }

  private openSub(sub: SubInfo, link: NodeLink): void {
    sub.link = link;
    sub.ch = ++link.lastCh;
    link.reading.set(sub.ch, sub);
    const cursor: FeedCursor =
      sub.epoch === undefined ? {} : { epoch: sub.epoch, after: sub.after, mark: sub.mark, done: sub.done };
    link.post(["open", sub.ch, sub.feed, cursor]);
  }

  private leaveSub(sub: SubInfo): void {
    if (!sub.link || sub.ch === undefined) return;
    sub.link.reading.delete(sub.ch);
    sub.link.post(["close", sub.ch]);
    sub.link = undefined;
  }

  link(peer: string, write: (frame: HiveFrame) => void): NodeLink {
    this.links.get(peer)?.down();
    const link: NodeLink = {
      peer,
      lastCh: 0,
      reading: new Map(),
      serving: new Map(),
      up: !this.retired,
      turns: 0,
      flight: 0,
      budget: CHUNK,
      quickest: Infinity,
      pumping: false,
      post: (frame) => {
        if (link.up) write(frame);
      },
      receive: (frame) => {
        if (link.up) this.receive(link, frame);
      },
      down: () => {
        if (!link.up) return;
        link.up = false;
        if (this.links.get(peer) === link) this.links.delete(peer);
        for (const reader of link.serving.values()) this.stopServing(reader);
        this.introduce();
      },
    };
    if (this.retired) return link;
    this.links.set(peer, link);
    for (const [id, card] of this.cards) {
      if (id !== this.id) link.post(["node", id, card.seq, card.links, card.boot]);
    }
    this.introduce();
    return link;
  }

  private receive(link: NodeLink, frame: HiveFrame): void {
    if (frame[0] === "node") {
      this.learn(frame[1], frame[2], frame[3], frame[4], link);
      return;
    }
    if (frame[0] === "open") {
      this.serve(link, frame[1], frame[2], frame[3] ?? {});
      return;
    }
    if (frame[0] === "data") {
      this.take(link, frame[1], frame[2], frame[3] ?? {});
      return;
    }
    const ch = frame[1];
    const reader = link.serving.get(ch);
    if (!reader) return;
    if (frame[0] === "close") {
      link.serving.delete(ch);
      this.stopServing(reader);
      this.pump(link);
      return;
    }
    if (frame[0] === "ack") {
      const [, , epoch, done] = frame;
      if (reader.over || epoch !== reader.epoch) return;
      while (reader.inflight[0] && reader.inflight[0][0] <= done) {
        this.landed(link, reader, reader.inflight.shift()!);
      }
      reader.onDone?.(done);
      this.pump(link);
    }
  }

  private landed(link: NodeLink, reader: ServingReader, [, bytes, sent]: [number, number, number]): void {
    reader.flight -= bytes;
    if (reader.rank === 0) return;
    const full = link.flight > link.budget / 2;
    const took = this.now() - sent;
    link.flight -= bytes;
    link.quickest = Math.min(link.quickest, took);
    if (took > link.quickest + DELAY) link.budget = Math.max(LEAST, link.budget * 0.8);
    else if (full) link.budget = Math.min(MOST, link.budget + bytes);
  }

  private take(link: NodeLink, ch: number, entries: FeedEntry[] | null, first: HiveDataMeta): void {
    const sub = link.reading.get(ch);
    if (!sub) return;
    if (entries === null) {
      link.reading.delete(ch);
      this.subscriptions.delete(sub);
      sub.link = undefined;
      sub.onGone?.();
      return;
    }
    const reset = first.epoch !== undefined;
    if (reset) {
      sub.epoch = first.epoch;
      sub.after = first.floor ?? 0;
      sub.mark = undefined;
      sub.done = 0;
    }
    if (entries.length > 0) {
      const last = entries[entries.length - 1]!;
      sub.after = last[0];
      if (last[2]?.b !== undefined) sub.mark = last[2].b;
    }
    sub.onEntries(entries, { ...first, reset, epoch: sub.epoch });
    if (entries.length > 0 && !sub.relay) this.sendAck(sub, sub.after);
  }

  private sendAck(sub: SubInfo, pos: number): void {
    if (pos <= sub.done || sub.ch === undefined || sub.epoch === undefined) return;
    sub.done = pos;
    sub.link?.post(["ack", sub.ch, sub.epoch, pos]);
  }

  private serve(link: NodeLink, ch: number, name: string, from: FeedCursor): void {
    const [owner, own] = splitFeed(name);
    const mine = owner === this.id;
    const addressed = isMailbox(own);
    if (!this.may(link.peer, name) || (mine && !addressed && !this.feeds.has(own))) {
      link.post(["data", ch, null]);
      return;
    }
    const copy = mine ? undefined : this.getOrCreateCopy(name, from);
    const f = copy?.feed ?? this.feed(own);
    const agrees = f.agrees(from);
    if (mine && !agrees && from.epoch === f.epoch) {
      f.epoch = this.mint();
      this.writeRow({ renew: own, epoch: f.epoch });
    }
    const reader: ServingReader = {
      link,
      ch,
      feed: f,
      copy,
      epoch: from.epoch,
      pos: from.after ?? 0,
      done: 0,
      first: true,
      over: !agrees,
      inflight: [],
      flight: 0,
      turn: 0,
      rank: addressed ? 0 : own.startsWith("b/") ? 2 : 1,
      wake: () => this.pump(link),
    };
    if (addressed) {
      reader.onDone = (pos) => {
        if (copy) {
          reader.done = Math.max(reader.done, pos);
          this.ackCopy(copy);
          return;
        }
        if (pos <= f.floor) return;
        this.writeRow({ trim: own, pos });
        f.trim(pos);
      };
    }
    f.readers.add(reader.wake);
    copy?.readers.add(reader);
    link.serving.set(ch, reader);
    if (addressed && agrees) reader.onDone?.(from.done ?? from.after ?? 0);
    this.pump(link);
  }

  private getOrCreateCopy(name: string, from: FeedCursor): FeedCopy {
    const relay = isMailbox(splitFeed(name)[1]);
    const held = this.copies.get(name);
    if (held) {
      const f = held.feed;
      const need = f.agrees(from) ? (from.after ?? 0) : 0;
      if (need >= f.floor) return held;
      const sub = held.sub!;
      const activeLink = sub.link;
      f.restart(f.epoch, need);
      f.floorMark = need ? from.mark : undefined;
      this.leaveSub(sub);
      sub.after = need;
      sub.mark = f.floorMark;
      sub.done = relay ? Math.min(sub.done, need, from.done ?? need) : need;
      if (activeLink) this.openSub(sub, activeLink);
      return held;
    }
    const f = new Feed({ epoch: from.epoch ?? "" });
    f.restart(f.epoch, from.after ?? 0);
    f.floorMark = from.mark;
    const copy: FeedCopy = { name, feed: f, readers: new Set() };
    this.copies.set(name, copy);
    copy.sub = this.subscribe(
      name,
      from,
      (entries, { reset, epoch, floor, head }) => {
        if (head !== undefined) copy.head = head;
        if (reset) {
          f.restart(epoch ?? f.epoch, floor ?? 0);
          for (const reader of copy.readers) {
            reader.done = 0;
            reader.over = true;
          }
        }
        f.accept(entries);
      },
      {
        relay,
        onGone: () => {
          for (const reader of [...copy.readers]) {
            reader.link.serving.delete(reader.ch);
            reader.link.post(["data", reader.ch, null]);
            this.stopServing(reader);
          }
        },
      },
    );
    return copy;
  }

  private ackCopy(copy: FeedCopy): void {
    if (!copy.sub) return;
    let through = copy.feed.head;
    for (const reader of copy.readers) {
      if (reader.over) return;
      through = Math.min(through, reader.done);
    }
    this.sendAck(copy.sub, through);
    if (through > copy.feed.floor) copy.feed.trim(through);
  }

  private stopServing(reader: ServingReader): void {
    reader.feed.readers.delete(reader.wake);
    if (reader.feed.readers.size === 0) reader.feed.onLeft?.();
    if (reader.rank && reader.flight) {
      reader.link.flight -= reader.flight;
      if (reader.link.up) this.pump(reader.link);
    }
    const copy = reader.copy;
    if (!copy) return;
    for (const held of copy.readers) {
      if (held.link === reader.link && held.ch === reader.ch) copy.readers.delete(held);
    }
    if (copy.readers.size > 0) {
      if (copy.sub?.relay) this.ackCopy(copy);
      return;
    }
    copy.sub?.close();
    this.copies.delete(copy.name);
  }

  private pump(link: NodeLink): void {
    if (link.pumping) return;
    link.pumping = true;
    queueMicrotask(() => {
      link.pumping = false;
      for (const rank of [0, 1, 2] as const) {
        for (let more = true; more; ) {
          const waiting = [...link.serving.values()]
            .filter((r) => r.rank === rank)
            .sort((a, b) => a.turn - b.turn || a.ch - b.ch);
          more = false;
          for (const reader of waiting) {
            if (this.step(link, reader)) {
              more = true;
              reader.turn = ++link.turns;
            }
          }
        }
      }
    });
  }

  private step(link: NodeLink, reader: ServingReader): boolean {
    const { feed: f, copy, first } = reader;
    if (!link.up || (copy && copy.head === undefined)) return false;
    const over = reader.over || reader.epoch !== f.epoch || reader.pos < f.floor;
    if (!over && !first && reader.pos >= f.head) return false;
    if (over) {
      if (reader.rank) link.flight -= reader.flight;
      reader.epoch = f.epoch;
      reader.pos = f.floor;
      reader.done = f.floor;
      reader.over = false;
      reader.flight = 0;
      reader.inflight = [];
    }
    const room = reader.rank === 0 ? MESSAGES - reader.flight : link.budget - reader.flight;
    const entries = room > 0 ? f.after(reader.pos, Math.min(CHUNK, room)) : [];
    if (entries.length > 0) {
      const bytes = entries.reduce((sum, entry) => sum + entryByteSize(entry), 0);
      reader.pos = entries[entries.length - 1]![0];
      reader.flight += bytes;
      if (reader.rank) link.flight += bytes;
      reader.inflight.push([reader.pos, bytes, this.now()]);
    } else if (!over && !first) {
      if (room > 0) reader.pos = f.head;
      return false;
    }
    reader.first = false;
    const meta: HiveDataMeta | undefined =
      over || first
        ? {
            head: Math.max(f.head, copy?.head ?? 0),
            ...(over ? { epoch: f.epoch, floor: f.floor } : {}),
          }
        : undefined;
    link.post(meta ? ["data", reader.ch, entries, meta] : ["data", reader.ch, entries]);
    return true;
  }
}
