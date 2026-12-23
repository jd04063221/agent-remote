import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HubStore, toFtsQuery } from "./store.js";

describe("hub session search (FTS5)", () => {
  let dir: string;
  let dbPath: string;
  let store: HubStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-search-test-"));
    dbPath = path.join(dir, "hub.sqlite");
    store = new HubStore(dbPath);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finds events by English and Chinese terms", () => {
    store.appendEvent("thr_a", "user_message", { text: "请重构鉴权中间件" });
    store.appendEvent("thr_a", "text_delta", { text: "refactored the auth middleware" });
    store.appendEvent("thr_b", "user_message", { text: "unrelated work" });

    const cn = store.searchEvents("鉴权");
    expect(cn).toHaveLength(1);
    expect(cn[0]?.threadId).toBe("thr_a");
    expect(cn[0]?.kind).toBe("user_message");
    // CJK 按“一字一 token”索引，摘要里字符之间带空格
    expect(cn[0]?.snippet.replace(/\s+/g, "")).toContain("鉴权");

    const en = store.searchEvents("refactored");
    expect(en).toHaveLength(1);
    expect(en[0]?.eventId).toBeGreaterThan(0);
  });

  it("skips events without indexable text", () => {
    store.appendEvent("thr_a", "approval", { toolName: "write_file" });
    expect(store.searchEvents("write_file")).toHaveLength(0);
    expect(store.searchEvents("anything")).toHaveLength(0);
  });

  it("treats FTS syntax characters as literals", () => {
    store.appendEvent("thr_a", "user_message", { text: "fix a AND b OR c" });
    expect(() => store.searchEvents("AND OR (")).not.toThrow();
    expect(store.searchEvents("(zzz")).toHaveLength(0);
    expect(store.searchEvents("a")).toHaveLength(1);
  });

  it("drops index rows when a thread is deleted", () => {
    store.appendEvent("thr_a", "user_message", { text: "delete me" });
    expect(store.searchEvents("delete")).toHaveLength(1);
    store.deleteThread("thr_a");
    expect(store.searchEvents("delete")).toHaveLength(0);
  });

  it("backfills the index when an existing database is reopened", () => {
    store.appendEvent("thr_a", "user_message", { text: "历史记录需要可检索" });
    store.close();
    const reopened = new HubStore(dbPath);
    try {
      expect(reopened.searchEvents("可检索")).toHaveLength(1);
    } finally {
      reopened.close();
    }
    store = reopened;
  });

  it("normalizes free text into a quoted FTS query", () => {
    expect(toFtsQuery('  foo "bar"  ')).toBe('"foo" """bar"""');
    expect(toFtsQuery("   ")).toBe("");
    expect(toFtsQuery("重构auth")).toBe('"重 构 auth"');
  });

  it("matches mixed CJK and ASCII terms and supports filtering and pagination", () => {
    store.appendEvent("thr_a", "user_message", { text: "请重构auth模块" });
    store.appendEvent("thr_a", "text_delta", { text: "已完成auth中间件重构" });
    store.appendEvent("thr_b", "user_message", { text: "重构auth测试" });

    expect(store.searchEvents("重构auth").length).toBeGreaterThanOrEqual(2);
    expect(store.searchEvents("重构auth", { threadId: "thr_b" })).toHaveLength(1);
    expect(store.searchEvents("auth", { threadId: "thr_a", kind: "text_delta" })).toHaveLength(1);
    const page1 = store.searchEvents("auth", { limit: 1, offset: 0 });
    const page2 = store.searchEvents("auth", { limit: 1, offset: 1 });
    expect(page1).toHaveLength(1);
    expect(page2).toHaveLength(1);
    expect(page1[0]?.eventId).not.toBe(page2[0]?.eventId);
  });
});
