import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_SUBAGENT_DEPTH, canDelegate, childDepth, resolveDepth } from "./depth.js";

describe("subagent depth accounting", () => {
  it("increments depth per delegation and rejects invalid input", () => {
    expect(childDepth(0)).toBe(1);
    expect(childDepth(2)).toBe(3);
    expect(() => childDepth(-1)).toThrow(/non-negative integer/);
    expect(() => childDepth(1.5)).toThrow(/non-negative integer/);
  });

  it("takes the larger of persisted and runtime depth on resume", () => {
    expect(resolveDepth(3, 1)).toBe(3);
    expect(resolveDepth(1, 3)).toBe(3);
    expect(resolveDepth(2, 2)).toBe(2);
  });

  it("stops delegating at the configured ceiling and honors an unlimited switch", () => {
    expect(DEFAULT_MAX_SUBAGENT_DEPTH).toBe(2);
    expect(canDelegate(0)).toBe(true);
    expect(canDelegate(1)).toBe(true);
    expect(canDelegate(2)).toBe(false);
    expect(canDelegate(9, -1)).toBe(true);
    expect(canDelegate(-1)).toBe(false);
  });
});
