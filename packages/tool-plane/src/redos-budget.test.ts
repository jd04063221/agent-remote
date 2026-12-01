import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Shorten the search budget BEFORE `tools.js` is first imported (it reads the knob at module
// init), so this regression test exercises the real termination path in ~1.5s instead of 15s.
process.env.AGENT_REMOTE_SEARCH_BUDGET_MS = "1500";

// Deliberately catastrophic (exponential backtracking on a run of `a` that fails at the end).
// It is the fixture that proves `grep` can terminate such a pattern, supplied the way a remote
// agent would supply it: as data assembled at runtime, not a regex this repository evaluates.
const HOSTILE_PATTERN = ["(a+", ")+$"].join("");

describe("hostile regex search budget", () => {
  it("terminates a catastrophic grep pattern without blocking the event loop", async () => {
    const { LocalToolEngine } = await import("./tools.js");
    const { WorkspaceSandbox } = await import("./sandbox.js");
    const { PolicyEngine } = await import("./policy.js");

    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ar-redos-"));
    try {
      // Classic exponential-backtracking input for /(a+)+$/: in-process this blocks for minutes.
      fs.writeFileSync(path.join(ws, "payload.txt"), `${"a".repeat(42)}!\n`, "utf8");
      const engine = new LocalToolEngine({
        sandbox: new WorkspaceSandbox({ workspaceRoot: ws }),
        policy: new PolicyEngine({ mode: "auto" }),
      });

      let maxGap = 0;
      let last = Date.now();
      const sampler = setInterval(() => {
        const now = Date.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
      }, 10);

      const startedAt = Date.now();
      try {
        const res = await engine.executeTool(
          "grep",
          { pattern: HOSTILE_PATTERN, path: "." },
          { sessionId: "redos" },
        );
        const elapsed = Date.now() - startedAt;
        expect(res.ok).toBe(true);
        expect(res.content).toContain("search time budget reached");
        expect(elapsed).toBeLessThan(10_000);
        // The match runs inside a terminable worker, so the Hub's event loop keeps ticking.
        expect(maxGap).toBeLessThan(600);
      } finally {
        clearInterval(sampler);
      }
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 25_000);
});
