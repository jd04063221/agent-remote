import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildAcpPermissionRequestParams,
  mapAcpPermissionResponse,
  normalizeAcpCwd,
} from "./index.js";

describe("ACP Server cwd normalization & permission forwarding", () => {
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

  it("builds standard ACP session/request_permission payloads and maps client outcomes", () => {
    const params = buildAcpPermissionRequestParams("acp_sess_1", {
      id: "req_1",
      sessionId: "acp_sess_1",
      action: "write",
      toolName: "edit_file",
      target: "src/app.ts",
      summary: "Edit src/app.ts",
      diff: "--- a/src/app.ts\n+++ b/src/app.ts",
      signature: "write:src/app.ts",
    });
    expect(params.sessionId).toBe("acp_sess_1");
    expect((params.toolCall as { kind: string; title: string }).kind).toBe("edit");
    expect((params.toolCall as { kind: string; title: string }).title).toBe("Edit src/app.ts");
    expect((params.options as Array<{ optionId: string }>).map((o) => o.optionId)).toEqual([
      "allow_once",
      "allow_always",
      "reject_once",
    ]);

    expect(
      mapAcpPermissionResponse({ outcome: { outcome: "selected", optionId: "allow_once" } }),
    ).toEqual({ approved: true, scope: "once" });
    expect(
      mapAcpPermissionResponse({ outcome: { outcome: "selected", optionId: "allow_always" } }),
    ).toEqual({ approved: true, scope: "session" });
    expect(
      mapAcpPermissionResponse({ outcome: { outcome: "selected", optionId: "reject_once" } }),
    ).toMatchObject({ approved: false });
    expect(mapAcpPermissionResponse({ outcome: { outcome: "cancelled" } })).toMatchObject({
      approved: false,
    });
  });
});
