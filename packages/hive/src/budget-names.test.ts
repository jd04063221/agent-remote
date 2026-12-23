import { describe, expect, it } from "vitest";
import { AskTreeBudget, RoomRelayBudget } from "./budget.js";
import { extractMentions, pickSeatName, validateSeatName } from "./names.js";

describe("Hive seat names & @mention extraction", () => {
  it("picks unique bilingual names from matching room theme", () => {
    const zh1 = pickSeatName("重构鉴权", []);
    const zh2 = pickSeatName("重构鉴权", [zh1]);
    expect(zh1).not.toBe(zh2);
    expect(/[\u3400-\u9fff]/.test(zh1)).toBe(true);

    const en1 = pickSeatName("Refactor Auth", []);
    const en2 = pickSeatName("Refactor Auth", [en1]);
    expect(en1).not.toBe(en2);
    expect(/^[A-Za-z]+$/.test(en1)).toBe(true);
  });

  it("validates custom seat names", () => {
    expect(validateSeatName("  Reviewer  ")).toBe("Reviewer");
    expect(() => validateSeatName("bad@name")).toThrow(/@/);
    expect(() => validateSeatName("bad\nname")).toThrow(/control/);
  });

  it("extracts multi-word and CJK mentions without self-waking", () => {
    const seats = [
      { id: "s1", name: "Code", label: "code" },
      { id: "s2", name: "Code Reviewer", label: "rev" },
      { id: "s3", name: "琥珀", label: "amber" },
    ];
    expect(extractMentions("请 @Code Reviewer 和 @琥珀 看看", seats)).toEqual(["s2", "s3"]);
    expect(extractMentions("@s1 @Code 看看", seats, "s1")).toEqual([]);
  });
});

describe("AskTreeBudget & RoomRelayBudget", () => {
  it("prevents ask cycles and enforces cross-host escrow", () => {
    const budget = new AskTreeBudget(10);
    const a = budget.openAsk({ askId: "a1", fromSeat: "s1", toSeat: "s2" });
    expect(a.allowed).toBe(true);
    expect(budget.detectAskCycle("s2", "s1")).toBe(true);
    const cyc = budget.openAsk({ askId: "a2", fromSeat: "s2", toSeat: "s1", parentAskId: "a1" });
    expect(cyc.allowed).toBe(false);
    expect(cyc.reason).toContain("cycle");

    const x = budget.openAsk({ askId: "a3", fromSeat: "s2", toSeat: "s3", parentAskId: "a1", crossHost: true });
    expect(x.allowed).toBe(true);
    expect(x.escrowed).toBe(4);
    budget.settleAsk("a3", 1);
    budget.settleAsk("a1");
    expect(budget.detectAskCycle("s2", "s1")).toBe(false);
  });

  it("pauses after relay budget and resets on human input", () => {
    const relay = new RoomRelayBudget(2);
    expect(relay.recordAgentWake().allowed).toBe(true);
    expect(relay.recordAgentWake().allowed).toBe(true);
    expect(relay.recordAgentWake().allowed).toBe(false);
    relay.recordHumanInput();
    expect(relay.recordAgentWake().allowed).toBe(true);
  });
});
