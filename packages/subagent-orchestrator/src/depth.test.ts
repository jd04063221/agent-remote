import { describe, expect, it, vi } from "vitest";
import { LocalToolEngine, PolicyEngine, WorkspaceSandbox } from "@agent-remote/tool-plane";
import { DEFAULT_MAX_SUBAGENT_DEPTH, canDelegate, childDepth, resolveDepth } from "./depth.js";
import { registerFederatedSubagentTools } from "./index.js";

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

  it("refuses both dispatch_subagent and call_remote_model when depth limit is reached", async () => {
    const engine = new LocalToolEngine({
      sandbox: new WorkspaceSandbox({ workspaceRoot: process.cwd(), readOnly: true }),
      policy: new PolicyEngine({ mode: "default" }),
    });
    const executor = vi.fn(async () => ({ ok: true, output: "done" }));
    registerFederatedSubagentTools({
      engine,
      depth: 2,
      maxDepth: 2,
      executor,
      plans: [
        {
          blueprint: {
            name: "explorer",
            description: "scan",
            systemPrompt: "",
            tools: ["read_file"],
            executionMode: "federated",
          },
          enabled: true,
          track: "federated",
          hostId: "h1",
          profileId: "p1",
          readOnly: true,
        },
      ],
    });

    const dRes = await engine.executeTool(
      "dispatch_subagent",
      { subagent: "explorer", task: "scan" },
      { sessionId: "s1" },
    );
    const cRes = await engine.executeTool(
      "call_remote_model",
      { subagent: "explorer", prompt: "summarize" },
      { sessionId: "s1" },
    );
    expect(dRes.ok).toBe(false);
    expect(dRes.content).toContain("depth limit reached");
    expect(cRes.ok).toBe(false);
    expect(cRes.content).toContain("depth limit reached");
    expect(executor).not.toHaveBeenCalled();
  });
});
