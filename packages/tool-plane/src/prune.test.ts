import { describe, expect, it } from "vitest";
import { PRUNE_MARKER, pruneText, takeBytesHead, takeBytesTail } from "./prune.js";

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

describe("pruneText (head/tail retention)", () => {
  it("returns text unchanged when it fits the budget", () => {
    const text = "hello world";
    const out = pruneText(text, 1024);
    expect(out).toEqual({ text, wasPruned: false, omittedBytes: 0 });
  });

  it("keeps both head and tail for oversized ASCII output", () => {
    const text = "HEAD" + "x".repeat(5000) + "TAIL";
    const out = pruneText(text, 512);
    expect(out.wasPruned).toBe(true);
    expect(out.text.startsWith("HEAD")).toBe(true);
    expect(out.text.endsWith("TAIL")).toBe(true);
    expect(out.text).toContain(PRUNE_MARKER);
    expect(bytes(out.text)).toBeLessThanOrEqual(512);
    expect(out.omittedBytes).toBeGreaterThan(0);
  });

  it("never splits multi-byte CJK code points", () => {
    const text = "开头".repeat(200) + "结尾";
    // 预算故意取不整除的奇数，制造切断风险
    const out = pruneText(text, 301);
    expect(out.wasPruned).toBe(true);
    expect(out.text).not.toContain("\uFFFD");
    expect(out.text.startsWith("开头")).toBe(true);
    expect(out.text.endsWith("结尾")).toBe(true);
    expect(bytes(out.text)).toBeLessThanOrEqual(301);
  });

  it("never splits surrogate pairs (emoji)", () => {
    const text = "🚀".repeat(400) + "🏁";
    const out = pruneText(text, 201);
    expect(out.text).not.toContain("\uFFFD");
    expect([...out.text].every((ch) => ch !== "\uFFFD")).toBe(true);
    // 首尾都应是完整 emoji，而不是半个代理对
    expect(out.text.startsWith("🚀")).toBe(true);
    expect(out.text.endsWith("🏁")).toBe(true);
    expect(bytes(out.text)).toBeLessThanOrEqual(201);
  });

  it("falls back to head-only when the budget cannot even fit the marker", () => {
    const text = "词".repeat(1000);
    const out = pruneText(text, 10);
    expect(out.wasPruned).toBe(true);
    expect(bytes(out.text)).toBeLessThanOrEqual(10);
    expect(out.text).not.toContain(PRUNE_MARKER);
  });

  it("honors headRatio clamps", () => {
    const text = "a".repeat(10_000) + "z".repeat(10);
    const wide = pruneText(text, 400, { headRatio: 5 });
    const narrow = pruneText(text, 400, { headRatio: -1 });
    // 比例只改变头尾切分点，不改变总长度
    expect(wide.text.indexOf(PRUNE_MARKER)).toBeGreaterThan(narrow.text.indexOf(PRUNE_MARKER));
    expect(wide.text.endsWith("z")).toBe(true);
    expect(narrow.text.endsWith("z")).toBe(true);
  });
});

describe("takeBytesHead / takeBytesTail", () => {
  it("cuts on code point boundaries", () => {
    expect(takeBytesHead("中文字", 4)).toBe("中");
    expect(takeBytesHead("中文字", 3)).toBe("中");
    expect(takeBytesHead("中文字", 2)).toBe("");
    expect(takeBytesTail("中文字", 4)).toBe("字");
    expect(takeBytesTail("中文字", 6)).toBe("文字");
    expect(takeBytesTail("中文字", 2)).toBe("");
  });

  it("returns the whole string when it already fits", () => {
    expect(takeBytesHead("abc", 10)).toBe("abc");
    expect(takeBytesTail("abc", 10)).toBe("abc");
  });
});
