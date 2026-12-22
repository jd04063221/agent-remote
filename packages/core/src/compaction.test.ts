import { describe, expect, it } from "vitest";
import { compactHistory, firstLine, summarizeTurns, type HistoryTurn } from "./compaction.js";

const turn = (role: HistoryTurn["role"], text: string, label?: string): HistoryTurn =>
  label === undefined ? { role, text } : { role, text, label };

describe("compaction (prefix summarization + tail retention)", () => {
  it("leaves short histories untouched", () => {
    const turns = [turn("user", "hi"), turn("assistant", "hello")];
    expect(compactHistory(turns, { maxChars: 1000 })).toEqual({
      turns,
      omittedChars: 0,
      replacedTurns: 0,
    });
  });

  it("compacts the prefix and keeps the tail verbatim", () => {
    const turns: HistoryTurn[] = [];
    for (let i = 0; i < 30; i++) {
      turns.push(turn(i % 2 === 0 ? "user" : "assistant", `第 ${i} 轮` + "x".repeat(100)));
    }
    const out = compactHistory(turns, { maxChars: 500, keepTail: 4, summaryMaxChars: 300 });
    expect(out.replacedTurns).toBe(26);
    expect(out.turns).toHaveLength(4);
    expect(out.turns[3]?.text).toContain("第 29 轮");
    expect(out.summary).toBeTruthy();
    expect(out.summary!.length).toBeLessThanOrEqual(400);
    expect(out.omittedChars).toBeGreaterThan(0);
  });

  it("summarizes the conclusion line (first non-empty line) only", () => {
    const turns = [turn("assistant", "\n\n结论：已修复\n细节一\n细节二")];
    const summary = summarizeTurns(turns, 500);
    expect(summary).toContain("结论：已修复");
    expect(summary).not.toContain("细节一");
  });

  it("truncates very long conclusion lines with an ellipsis", () => {
    expect(firstLine("a".repeat(400), 50).endsWith("…")).toBe(true);
    expect(firstLine("\n  \n第二行优先  ", 50)).toBe("第二行优先");
  });

  it("never returns more turns than the input", () => {
    const turns = [turn("user", "a"), turn("assistant", "b")];
    expect(compactHistory(turns, { maxChars: 1, keepTail: 99 }).turns).toHaveLength(2);
  });
});
