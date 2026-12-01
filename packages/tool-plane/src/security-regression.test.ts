import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PolicyEngine } from "./policy.js";
import { SandboxViolationError, WorkspaceSandbox } from "./sandbox.js";
import { LocalToolEngine } from "./tools.js";

const dirs: string[] = [];
function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

/** Resolves the 8.3 short name of a directory, or undefined when the volume has them disabled. */
function shortNameOf(parent: string, name: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const out = execFileSync("cmd", ["/d", "/s", "/c", "dir", "/x", "/a:d", parent], {
      encoding: "utf8",
      windowsHide: true,
    });
    for (const line of out.split(/\r?\n/)) {
      const marker = line.indexOf("<DIR>");
      if (marker === -1) continue;
      const tokens = line.slice(marker + "<DIR>".length).trim().split(/\s+/).filter(Boolean);
      // `<DIR>  GIT~1  .git` -> short name present; `<DIR>  .git` -> no short name
      if (tokens.length >= 2 && tokens[tokens.length - 1] === name) {
        return tokens[0];
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
describe("WorkspaceSandbox path canonicalization", () => {
  it("blocks .git writes through Windows 8.3 short names, case variants, and nested paths", async () => {
    const ws = tmpDir("ar-sandbox-git-");
    fs.mkdirSync(path.join(ws, ".git", "hooks"), { recursive: true });
    const sandbox = new WorkspaceSandbox({ workspaceRoot: ws });

    for (const rel of [".git/hooks/pre-commit", ".GIT/hooks/pre-commit", ".Git/config"]) {
      expect(() => sandbox.resolvePath(rel, "write")).toThrow(SandboxViolationError);
    }
    // Reads of git metadata stay allowed; only writes are protected.
    expect(() => sandbox.resolvePath(".git/hooks", "read")).not.toThrow();

    const short = shortNameOf(ws, ".git");
    if (short) {
      expect(() => sandbox.resolvePath(`${short}/hooks/pre-commit`, "write")).toThrow(
        SandboxViolationError,
      );
      const engine = new LocalToolEngine({
        sandbox,
        policy: new PolicyEngine({ mode: "workspace-full" }),
      });
      await expect(
        engine.executeTool(
          "write_file",
          { path: `${short}/hooks/pre-commit`, content: "#!/bin/sh\necho hooked\n" },
          { sessionId: "s" },
        ),
      ).rejects.toThrow(SandboxViolationError);
      expect(fs.existsSync(path.join(ws, ".git", "hooks", "pre-commit"))).toBe(false);
    }
  });
});

describe("grep/glob behaviour", () => {
  it("still returns correct matches for ordinary patterns", async () => {
    const ws = tmpDir("ar-grep-ok-");
    fs.writeFileSync(path.join(ws, "a.txt"), "alpha\nbeta\ngamma\n", "utf8");
    fs.writeFileSync(path.join(ws, "b.txt"), "delta\n", "utf8");
    const engine = new LocalToolEngine({
      sandbox: new WorkspaceSandbox({ workspaceRoot: ws }),
      policy: new PolicyEngine({ mode: "auto" }),
    });
    const res = await engine.executeTool(
      "grep",
      { pattern: "^(beta|delta)$", path: "." },
      { sessionId: "ok" },
    );
    expect(res.ok).toBe(true);
    expect(res.content).toContain("a.txt:2: beta");
    expect(res.content).toContain("b.txt:1: delta");

    const globbed = await engine.executeTool("glob", { pattern: "*.txt" }, { sessionId: "ok" });
    expect(globbed.content.split("\n").sort()).toEqual(["a.txt", "b.txt"]);
  });
});
