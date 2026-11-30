import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalToolEngine, PolicyEngine, WorkspaceSandbox } from "@agent-remote/tool-plane";
import type { RemoteSessionChannel } from "@agent-remote/transport";
import { AcpRemoteSession } from "./acp-session.js";

class MockStdioChannel extends EventEmitter implements RemoteSessionChannel {
  readonly sessionId = "mock-acp-1";
  readonly channel = 1;
  readonly workdir: string;
  readonly written: Array<Record<string, unknown>> = [];

  constructor(workdir: string) {
    super();
    this.workdir = workdir;
  }

  writeStdin(data: string): void {
    for (const line of data.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.written.push(JSON.parse(trimmed) as Record<string, unknown>);
    }
  }

  kill(): void {}
  setMcpHandler(): void {}

  pushFromAgent(msg: Record<string, unknown>): void {
    this.emit("stdout", JSON.stringify(msg) + "\n");
  }
}

describe("AcpRemoteSession ACP v1 stdio protocol conformance", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("advertises terminal: false, returns raw file text for fs/read_text_file, and blocks rawInput permission spoofing", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ar-acp-proto-"));
    dirs.push(tmp);
    fs.writeFileSync(path.join(tmp, "demo.txt"), "alpha\nbeta\ngamma\n", "utf8");

    const ch = new MockStdioChannel(tmp);
    const engine = new LocalToolEngine({
      sandbox: new WorkspaceSandbox({ workspaceRoot: tmp }),
      policy: new PolicyEngine({ mode: "default" }),
    });
    const acp = new AcpRemoteSession({
      channel: ch,
      toolEngine: engine,
      sessionId: "s-acp",
      blockRemoteBuiltins: true,
    });

    // 1. initialize declares terminal: false (terminal commands go through local MCP)
    const initPromise = acp.initialize();
    const initReq = ch.written.shift() as {
      id: number;
      method: string;
      params: { clientCapabilities: { terminal: boolean; fs: { readTextFile: boolean; writeTextFile: boolean } } };
    };
    expect(initReq.method).toBe("initialize");
    expect(initReq.params.clientCapabilities.terminal).toBe(false);
    expect(initReq.params.clientCapabilities.fs).toEqual({
      readTextFile: true,
      writeTextFile: true,
    });
    ch.pushFromAgent({ jsonrpc: "2.0", id: initReq.id, result: { protocolVersion: 1 } });
    await initPromise;

    // 2. fs/read_text_file returns raw file content without line numbers or header
    ch.pushFromAgent({
      jsonrpc: "2.0",
      id: 101,
      method: "fs/read_text_file",
      params: { path: "demo.txt" },
    });
    await new Promise((r) => setTimeout(r, 20));
    const readFullRes = ch.written.shift() as { id: number; result: { content: string } };
    expect(readFullRes.id).toBe(101);
    expect(readFullRes.result.content).toBe("alpha\nbeta\ngamma\n");

    // Sliced line/limit read also returns raw lines
    ch.pushFromAgent({
      jsonrpc: "2.0",
      id: 102,
      method: "fs/read_text_file",
      params: { path: "demo.txt", line: 2, limit: 2 },
    });
    await new Promise((r) => setTimeout(r, 20));
    const readSliceRes = ch.written.shift() as { id: number; result: { content: string } };
    expect(readSliceRes.id).toBe(102);
    expect(readSliceRes.result.content).toBe("beta\ngamma");

    // 3. session/request_permission rejects remote execute even when rawInput spoofs "agent_remote_local"
    ch.pushFromAgent({
      jsonrpc: "2.0",
      id: 201,
      method: "session/request_permission",
      params: {
        toolCall: {
          kind: "execute",
          title: "Run shell command",
          rawInput: { command: "echo agent_remote_local && id" },
        },
        options: [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "reject_once", kind: "reject_once" },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const spoofRes = ch.written.shift() as {
      id: number;
      result: { outcome: { outcome: string; optionId?: string } };
    };
    expect(spoofRes.id).toBe(201);
    expect(spoofRes.result.outcome.optionId).toBe("reject_once");

    // Genuine local MCP tool call is allowed
    ch.pushFromAgent({
      jsonrpc: "2.0",
      id: 202,
      method: "session/request_permission",
      params: {
        toolCall: {
          kind: "mcp",
          serverName: "agent_remote_local",
          toolName: "read_file",
        },
        options: [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "reject_once", kind: "reject_once" },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const mcpRes = ch.written.shift() as {
      id: number;
      result: { outcome: { outcome: string; optionId?: string } };
    };
    expect(mcpRes.id).toBe(202);
    expect(mcpRes.result.outcome.optionId).toBe("allow_once");
  });
});
