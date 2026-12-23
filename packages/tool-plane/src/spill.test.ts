import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSpillStore } from "./spill.js";

const isPosix = process.platform !== "win32";

describe("LocalSpillStore", () => {
  let root: string;
  let store: LocalSpillStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-spill-test-"));
    store = new LocalSpillStore(path.join(root, "spill"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("saves oversized text inside the root and reads it back verbatim", () => {
    const text = "头" + "x".repeat(10_000) + "尾";
    const saved = store.save({ sessionId: "sess-1", name: "run_command", text });

    expect(saved.bytes).toBe(Buffer.byteLength(text, "utf8"));
    expect(saved.locator.startsWith(path.join(root, "spill"))).toBe(true);
    expect(fs.existsSync(saved.locator)).toBe(true);
    expect(saved.hint).toContain("read_spill");
    expect(saved.hint).not.toContain("read_file");
    expect(store.read(saved.locator, { sessionId: "sess-1" })).toBe(text);
  });

  it("blocks cross-session spill reads when sessionId is provided", () => {
    const saved = store.save({ sessionId: "sess-1", name: "secret", text: "top-secret" });
    expect(() => store.read(saved.locator, { sessionId: "sess-2" })).toThrow(/different session/);
    expect(store.read(saved.locator, { sessionId: "sess-1" })).toBe("top-secret");
  });

  it("reads offsets beyond 512KB without splitting multi-byte UTF-8 characters", () => {
    const prefix = "中".repeat(200_000); // 600KB UTF-8
    const tail = "尾部结论🚀DONE";
    const saved = store.save({ sessionId: "sess-big", name: "huge", text: prefix + tail });
    expect(store.read(saved.locator, { sessionId: "sess-big", offset: 200_000, limit: 20 })).toBe(tail);
  });

  it("deletes session spill directory and prunes stale directories", () => {
    const a = store.save({ sessionId: "sess-a", name: "a", text: "aaa" });
    const b = store.save({ sessionId: "sess-b", name: "b", text: "bbb" });
    store.deleteSession("sess-a");
    expect(fs.existsSync(a.locator)).toBe(false);
    expect(fs.existsSync(b.locator)).toBe(true);

    const oldTime = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(path.dirname(b.locator), oldTime, oldTime);
    const removed = store.pruneStale(24 * 3600_000);
    expect(removed).toBe(1);
    expect(fs.existsSync(b.locator)).toBe(false);
  });

  it("groups files per session digest and never reuses a name", () => {
    const a = store.save({ sessionId: "sess-1", name: "read_file", text: "a" });
    const b = store.save({ sessionId: "sess-1", name: "read_file", text: "b" });
    const c = store.save({ sessionId: "sess-2", name: "read_file", text: "c" });

    expect(path.dirname(a.locator)).toBe(path.dirname(b.locator));
    expect(path.dirname(c.locator)).not.toBe(path.dirname(a.locator));
    expect(a.locator).not.toBe(b.locator);
    expect(path.basename(path.dirname(a.locator))).toMatch(/^session-[0-9a-f]{16}$/);
  });

  it("slices by code point instead of UTF-16 unit", () => {
    const saved = store.save({ sessionId: "s", name: "t", text: "一二三四五" });
    expect(store.read(saved.locator, { offset: 1, limit: 2 })).toBe("二三");
    expect(store.read(saved.locator, { offset: 4, limit: 10 })).toBe("五");
  });

  it("rejects locators that escape the spill root", () => {
    expect(() => store.read(path.join(root, "..", "etc", "passwd"))).toThrow(/escapes the spill root/);
    expect(() => store.read("")).toThrow(/locator is required/);
  });

  it("reports a missing locator instead of throwing ENOENT", () => {
    const missing = path.join(root, "spill", "session-0000000000000000", "deadbeef-none.txt");
    expect(() => store.read(missing)).toThrow(/not found/);
  });

  it.skipIf(!isPosix)("creates private directories and files on POSIX", () => {
    const saved = store.save({ sessionId: "s", name: "t", text: "secret" });
    expect(fs.statSync(saved.locator).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(saved.locator)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(store.root).mode & 0o777).toBe(0o700);
  });

  it("refuses to follow a symlinked spill file", () => {
    const saved = store.save({ sessionId: "s", name: "t", text: "real" });
    const link = saved.locator + ".link";
    try {
      fs.symlinkSync(saved.locator, link);
    } catch {
      return; // Windows 无权限时跳过
    }
    expect(() => store.read(link)).toThrow(/symlink|escapes/);
  });

  it("sanitizes long dash-only names in linear time and falls back cleanly", () => {
    const saved = store.save({ sessionId: "s1", name: "-".repeat(50_000), text: "x".repeat(5_000) });
    expect(path.basename(saved.locator)).toMatch(/-output\.txt$/);
    expect(store.read(saved.locator, { sessionId: "s1" }).length).toBe(5_000);

    const mixed = store.save({ sessionId: "s1", name: "  foo/bar:baz!  ", text: "ok" });
    expect(path.basename(mixed.locator)).toMatch(/-foo-bar-baz\.txt$/);
  });
});
