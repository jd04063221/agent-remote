import http from "node:http";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { TailnetDirectClient, WIRE_PROTOCOL_VERSION } from "./tailnet-client.js";

describe("@agent-remote/transport TailnetDirectClient resilience", () => {
  it("retries reconnects across multi-second server outage, survives missing-payload frames, and deduplicates seq replays", async () => {
    let connections = 0;
    let currentServer: http.Server | undefined;
    let currentWss: WebSocketServer | undefined;

    const startMockNode = async (port = 0): Promise<number> => {
      const server = http.createServer();
      const wss = new WebSocketServer({ server, path: "/v1/ws" });
      wss.on("connection", (ws) => {
        connections++;
        ws.send(
          JSON.stringify({
            ch: 0,
            type: "hello_ack",
            payload: { nodeVersion: "0.1.5-e", hostname: "mock-node", os: "linux", arch: "x64" },
          }),
        );
        ws.on("message", (raw) => {
          const frame = JSON.parse(raw.toString("utf8")) as {
            ch: number;
            id?: string;
            type: string;
            payload?: Record<string, unknown>;
          };
          if (frame.type === "ping") {
            ws.send(JSON.stringify({ ch: 0, id: frame.id, type: "pong" }));
          } else if (frame.type === "spawn_session") {
            ws.send(
              JSON.stringify({
                ch: 0,
                id: frame.id,
                type: "session_ready",
                payload: {
                  sessionId: frame.payload?.sessionId,
                  channel: 1,
                  workdir: "/tmp/mock",
                },
              }),
            );
            setTimeout(() => {
              // Send a malformed frame missing `payload` (must NOT throw TypeError!)
              ws.send(JSON.stringify({ ch: 1, seq: 1, type: "session_stdout" }));
              // Send valid seq 2 and duplicate seq 2
              ws.send(JSON.stringify({ ch: 1, seq: 2, type: "session_stdout", payload: { data: "hello" } }));
              ws.send(JSON.stringify({ ch: 1, seq: 2, type: "session_stdout", payload: { data: "hello" } }));
            }, 25);
          } else if (frame.type === "session_resume") {
            ws.send(
              JSON.stringify({
                ch: 0,
                id: frame.id,
                type: "session_ready",
                payload: {
                  sessionId: frame.payload?.sessionId,
                  channel: 1,
                  workdir: "/tmp/mock",
                  // Node reports that its event ring overflowed while we were disconnected.
                  replayDroppedFrames: 7,
                },
              }),
            );
            // Replay old seq 2 (must be ignored) and new seq 3
            ws.send(JSON.stringify({ ch: 1, seq: 2, type: "session_stdout", payload: { data: "dup" } }));
            ws.send(JSON.stringify({ ch: 1, seq: 3, type: "session_stdout", payload: { data: "-world" } }));
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      currentServer = server;
      currentWss = wss;
      return boundPort;
    };

    const stopMockNode = async () => {
      for (const client of currentWss?.clients ?? []) {
        client.terminate();
      }
      currentWss?.close();
      await new Promise<void>((resolve) => {
        if (!currentServer) return resolve();
        currentServer.close(() => resolve());
      });
      currentServer = undefined;
      currentWss = undefined;
    };

    const port = await startMockNode(0);
    const client = new TailnetDirectClient({
      hostId: "mock",
      endpoint: `ws://127.0.0.1:${port}/v1/ws`,
      autoReconnect: true,
      reconnectBaseDelayMs: 80,
      heartbeatIntervalMs: 0,
    });

    try {
      await client.connect();
      const ch = await client.spawnSession({
        sessionId: "s-reconnect",
        agent: "antigravity",
        command: "cat",
        args: [],
        env: {},
        ephemeralFiles: {},
        enableMcpBridge: false,
      });

      const chunks: string[] = [];
      ch.on("stdout", (d: string) => chunks.push(d));
      const replayGaps: number[] = [];
      ch.on("replay_gap", (info: { droppedFrames?: number }) =>
        replayGaps.push(Number(info?.droppedFrames ?? 0)),
      );

      const waitForText = async (expected: string, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (chunks.join("") === expected) return;
          await new Promise((r) => setTimeout(r, 20));
        }
      };

      await waitForText("hello");
      expect(chunks.join("")).toBe("hello");

      // Take server offline long enough for multiple reconnect retries to fail, then bring it back
      await stopMockNode();
      await new Promise((r) => setTimeout(r, 350));
      expect(client.isConnected()).toBe(false);

      const reconnected = new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("client did not reconnect")), 5_000);
        client.once("connected", () => {
          clearTimeout(t);
          resolve();
        });
      });

      await startMockNode(port);
      await reconnected;
      await waitForText("hello-world");

      expect(client.isConnected()).toBe(true);
      expect(connections).toBeGreaterThanOrEqual(2);
      expect(chunks.join("")).toBe("hello-world");
      // A replay hole must be reported, never silently swallowed.
      expect(replayGaps).toEqual([7]);
    } finally {
      client.close();
      await stopMockNode();
    }
  }, 15_000);
  it("reports a wire protocol mismatch reported by the node handshake", async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server, path: "/v1/ws" });
    wss.on("connection", (ws) => {
      ws.send(
        JSON.stringify({
          ch: 0,
          type: "hello_ack",
          payload: {
            nodeVersion: "9.9.9",
            hostname: "future-node",
            os: "linux",
            arch: "x64",
            protocolVersion: WIRE_PROTOCOL_VERSION + 1,
          },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const client = new TailnetDirectClient({
      hostId: "mismatch",
      endpoint: `ws://127.0.0.1:${port}/v1/ws`,
      autoReconnect: false,
      heartbeatIntervalMs: 0,
    });
    try {
      const seen = new Promise<Record<string, unknown>>((resolve) => {
        client.once("protocol_mismatch", (info: Record<string, unknown>) => resolve(info));
      });
      await client.connect();
      const info = await seen;
      expect(info.nodeProtocolVersion).toBe(WIRE_PROTOCOL_VERSION + 1);
      expect(info.clientProtocolVersion).toBe(WIRE_PROTOCOL_VERSION);
      expect(info.nodeVersion).toBe("9.9.9");
    } finally {
      client.close();
      for (const c of wss.clients) c.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);
});
