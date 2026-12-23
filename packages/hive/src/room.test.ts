import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RoomLog, readyTasks, reduceRoom, stableStringify } from "./room.js";
import { nextLamport, type HiveRecord, type RoomState } from "./types.js";

interface Assertion {
  path: string;
  equals: unknown;
}

interface ConformanceCase {
  name: string;
  records: HiveRecord[];
  assert: Assertion[];
  permutations?: number;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.join(here, "fixtures", "room-conformance.json"), "utf8"),
) as { version: number; cases: ConformanceCase[] };

function readPath(state: RoomState, dotted: string): unknown {
  let cur: unknown = state;
  for (const key of dotted.split("/")) {
    if (cur === null || cur === undefined) return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur === undefined ? null : cur;
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

describe("room conformance corpus", () => {
  for (const testCase of fixture.cases) {
    it(testCase.name, () => {
      const state = reduceRoom(testCase.records);
      for (const assertion of testCase.assert) {
        expect(readPath(state, assertion.path), `${testCase.name} @ ${assertion.path}`).toEqual(
          assertion.equals,
        );
      }
    });
  }
});

describe("reduceRoom determinism & helpers", () => {
  it("is invariant to delivery order", () => {
    for (const testCase of fixture.cases) {
      const base = stableStringify(reduceRoom(testCase.records));
      const rand = rng(0xc0ffee + testCase.name.length);
      const rounds = testCase.permutations ?? 6;
      for (let i = 0; i < rounds; i++) {
        const permuted = shuffle(testCase.records, rand);
        expect(stableStringify(reduceRoom(permuted)), `${testCase.name} #${i}`).toBe(base);
      }
    }
  });

  it("is invariant to repeated delivery of every record", () => {
    for (const testCase of fixture.cases) {
      const doubled = [...testCase.records, ...testCase.records];
      const once = reduceRoom(testCase.records);
      const twice = reduceRoom(doubled);
      expect(twice.tasks).toEqual(once.tasks);
      expect(twice.seats).toEqual(once.seats);
      expect(twice.asks).toEqual(once.asks);
      expect(twice.messages.length).toBe(once.messages.length);
    }
  });

  it("folds a task change even when its add record was lost", () => {
    const state = reduceRoom([
      { id: "r1", at: [1, "n"], time: "t", by: "human", type: "open", title: "丢包" },
      {
        id: "r2",
        at: [2, "n"],
        time: "t",
        by: "s1",
        type: "task",
        taskId: "ghost",
        change: { state: "doing", stepIndex: 2 },
      },
    ]);
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0]?.id).toBe("ghost");
    expect(state.tasks[0]?.state).toBe("doing");
    expect(state.tasks[0]?.stepIndex).toBe(2);
  });

  it("keeps an open patch from overriding the first title", () => {
    const state = reduceRoom([
      { id: "r1", at: [1, "n"], time: "t", by: "human", type: "open", title: "第一", cwd: "/a" },
      { id: "r2", at: [2, "n"], time: "t", by: "human", type: "open", title: "第二", cwd: "/b" },
    ]);
    expect(state.title).toBe("第一");
    expect(state.cwd).toBe("/b");
  });

  it("ignores answers for unknown asks", () => {
    const state = reduceRoom([
      { id: "r1", at: [1, "n"], time: "t", by: "human", type: "open", title: "x" },
      { id: "r2", at: [2, "n"], time: "t", by: "human", type: "answer", askId: "nope", optionId: "x" },
    ]);
    expect(state.asks).toEqual([]);
  });

  it("uses caller node id in nextLamport and supports untilClock replay & readyTasks", () => {
    const log = new RoomLog("hub-1");
    const r1 = log.draft({ by: "human", type: "open", title: "Replay" });
    log.know(r1);
    const r2 = log.draft({ by: "human", type: "add", task: { id: "t1", title: "First" } });
    log.know(r2);
    const r3 = log.draft({ by: "human", type: "add", task: { id: "t2", title: "Second", needs: ["t1"] } });
    log.know(r3);
    expect(nextLamport(log.all(), "node-z")).toEqual([4, "node-z"]);
    expect(readyTasks(log.state()).map((t) => t.id)).toEqual(["t1"]);

    const r4 = log.draft({ by: "s1", type: "task", taskId: "t1", on: r2.id, change: { state: "done" } });
    log.know(r4);
    expect(readyTasks(log.state()).map((t) => t.id)).toEqual(["t2"]);
    expect(readyTasks(log.state({ untilClock: 3 })).map((t) => t.id)).toEqual(["t1"]);
  });

  it("deep-clones report arrays so mutating state never mutates source records", () => {
    const rec: HiveRecord = {
      id: "r3",
      at: [3, "n"],
      time: "t",
      by: "s1",
      type: "task",
      taskId: "t1",
      on: "r2",
      change: { state: "done", report: { summary: "ok", checks: [{ name: "test", state: "passed" }] } },
    };
    const state = reduceRoom([
      { id: "r1", at: [1, "n"], time: "t", by: "human", type: "open", title: "x" },
      { id: "r2", at: [2, "n"], time: "t", by: "human", type: "add", task: { id: "t1", title: "y" } },
      rec,
    ]);
    state.tasks[0]!.report!.checks![0]!.state = "failed";
    expect((rec as Extract<HiveRecord, { type: "task" }>).change.report?.checks?.[0]?.state).toBe("passed");
  });
});
