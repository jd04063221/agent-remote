import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { normalizeAcpCwd } from "./index.js";

describe("ACP Server cwd normalization", () => {
  it("converts file:// URIs to filesystem paths cleanly", () => {
    const samplePath = path.resolve(
      process.platform === "win32" ? "C:\\tmp\\my-project" : "/tmp/my-project",
    );
    expect(normalizeAcpCwd(pathToFileURL(samplePath).href)).toBe(samplePath);
  });

  it("resolves normal paths and falls back when empty", () => {
    expect(normalizeAcpCwd("", "/tmp/fallback")).toBe("/tmp/fallback");
    expect(normalizeAcpCwd("/tmp/demo")).toBe(path.resolve("/tmp/demo"));
  });
});
