import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HiveNode, type HiveFrame } from "@agent-remote/hive";
import { LocalToolEngine, PolicyEngine, WorkspaceSandbox } from "@agent-remote/tool-plane";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRemoteHub } from "./hub.js";

const FAKE_ACP_AGENT = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-hive-sess" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "ACK" } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;

async function waitForIdleThreads(hub: AgentRemoteHub, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hub.store.listThreads().every((t) => t.status !== "running")) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function reqJson<T>(
  baseUrl: string,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

describe("Hub Hive rooms, MCP tools, budgets & 5-frame sync", () => {
  let tmpDir: string;
  let workspaceDir: string;
  let hub: AgentRemoteHub;
  let baseUrl: string;
  let token: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-hive-hub-test-"));
    workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "result.txt"), "ok\n", "utf8");

    const fakeBin = path.join(tmpDir, "fake-acp.cjs");
    fs.writeFileSync(fakeBin, FAKE_ACP_AGENT, { mode: 0o755 });

    const dbPath = path.join(tmpDir, "hub.sqlite");
    const configPath = path.join(tmpDir, "no-config.toml");
    hub = new AgentRemoteHub({ dbPath, configPath });
    const info = await hub.listen(0, "127.0.0.1");
    baseUrl = info.url;
    token = info.authToken;

    hub.store.upsertHost({
      id: "h1",
      name: "Test Host",
      transport: "local",
      endpoint: "",
      authMode: "none",
      maxSessions: 8,
    });
    hub.store.upsertProfile({
      id: "p1",
      name: "Claude Mock",
      hostId: "h1",
      agent: "antigravity",
      remoteBin: fakeBin,
    });
    hub.store.upsertProfile({
      id: "p2",
      name: "Codex Mock",
      hostId: "h1",
      agent: "antigravity",
      remoteBin: fakeBin,
    });
  });

  afterEach(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("opens rooms, updates seat modes, runs MCP tools with verified madeFiles, and replays untilClock", async () => {
    const opened = await hub.hive.openRoom({
      title: "重构鉴权模块",
      prompt: "拆分任务并完成",
      workspaceRoot: workspaceDir,
      relayBudget: 10,
      seats: [
        { profileId: "p1", mode: "default" },
        { profileId: "p2", mode: "plan" },
      ],
      autoWake: false,
    });
    const roomId = opened.meta.id;
    expect(opened.state.seats).toHaveLength(2);
    expect(opened.state.seats[0]?.name).toBeTruthy();
    expect(opened.state.seats[0]?.name).not.toBe(opened.state.seats[1]?.name);
    const s1 = opened.state.seats[0]!;
    const s2 = opened.state.seats[1]!;

    // Update seatMode via REST API and verify underlying ThreadRecord syncs
    const seatRes = await reqJson<{ ok: boolean; room: typeof opened }>(
      baseUrl,
      token,
      "POST",
      `/api/hive/rooms/${roomId}/seats`,
      { action: "seatMode", seatId: s1.id, mode: "accept-edits" },
    );
    expect(seatRes.status).toBe(200);
    expect(seatRes.data.room.state.seats.find((s) => s.id === s1.id)?.mode).toBe("accept-edits");
    expect(hub.store.getThread(s1.threadId!)?.mode).toBe("accept-edits");

    // Mount MCP tools for seat 1 & seat 2
    const engine1 = new LocalToolEngine({
      sandbox: new WorkspaceSandbox({ workspaceRoot: workspaceDir }),
      policy: new PolicyEngine({ mode: "default" }),
    });
    const engine2 = new LocalToolEngine({
      sandbox: new WorkspaceSandbox({ workspaceRoot: workspaceDir }),
      policy: new PolicyEngine({ mode: "default" }),
    });
    hub.hive.registerToolsForThread(s1.threadId!, engine1);
    hub.hive.registerToolsForThread(s2.threadId!, engine2);

    // peers tool
    const peersRes = await engine1.executeTool("peers", {}, { sessionId: "sess-1" });
    expect(peersRes.ok).toBe(true);
    expect(peersRes.content).toContain(roomId);

    // work: add task
    const addRes = await engine1.executeTool(
      "work",
      {
        add: [
          { title: "写迁移", details: "output result.txt", steps: ["读", "写"] },
        ],
      },
      { sessionId: "sess-1" },
    );
    expect(addRes.ok).toBe(true);
    const taskId = (JSON.parse(addRes.content) as { tasks: Array<{ id: string }> }).tasks[0]!.id;
    const clockAfterAdd = hub.hive.getRoomDetail(roomId)!.maxClock;

    // work: take, step, done with verified madeFiles + report
    const takeRes = await engine1.executeTool("work", { take: taskId }, { sessionId: "sess-1" });
    expect(takeRes.ok).toBe(true);
    const stepRes = await engine1.executeTool("work", { task: taskId, step: 1 }, { sessionId: "sess-1" });
    expect(stepRes.ok).toBe(true);
    const doneRes = await engine1.executeTool(
      "work",
      {
        task: taskId,
        done: "完成输出",
        made: ["result.txt", "missing.txt"],
        report: { summary: "all good", checks: [{ name: "unit", state: "passed" }] },
      },
      { sessionId: "sess-1" },
    );
    expect(doneRes.ok).toBe(true);

    // read tool verifies madeFiles on disk and ignores missing file
    const readTask = await engine2.executeTool("read", { from: `room/${roomId}/${taskId}` }, { sessionId: "sess-2" });
    expect(readTask.ok).toBe(true);
    const parsedTask = JSON.parse(readTask.content) as {
      task: { state: string; report: { summary: string } };
      madeFilesVerified: Array<{ path: string; size: number }>;
    };
    expect(parsedTask.task.state).toBe("done");
    expect(parsedTask.task.report.summary).toBe("all good");
    expect(parsedTask.madeFilesVerified).toHaveLength(1);
    expect(parsedTask.madeFilesVerified[0]?.path).toBe("result.txt");

    // Timeline replay at clockAfterAdd shows task still open
    const replay = await reqJson<{ state: { tasks: Array<{ state: string }> } }>(
      baseUrl,
      token,
      "GET",
      `/api/hive/rooms/${roomId}?untilClock=${clockAfterAdd}`,
    );
    expect(replay.status).toBe(200);
    expect(replay.data.state.tasks[0]?.state).toBe("open");

    // Note (expect_reply: false) wakes zero seats
    const noteRes = await engine1.executeTool(
      "send",
      { message: "just a note", expect_reply: false },
      { sessionId: "sess-1" },
    );
    expect(noteRes.ok).toBe(true);
    expect(JSON.parse(noteRes.content).woke).toEqual([]);

    // Ask + answer via API
    const askRes = await engine1.executeTool(
      "work",
      { task: taskId, ask: "合并吗?", options: ["合并", "暂缓"] },
      { sessionId: "sess-1" },
    );
    expect(askRes.ok).toBe(true);
    const askId = hub.hive.getRoomDetail(roomId)!.state.asks[0]!.id;
    const ansRes = await reqJson<{ ok: boolean; room: typeof opened }>(
      baseUrl,
      token,
      "POST",
      `/api/hive/rooms/${roomId}/answers`,
      { askId, optionId: "opt_1" },
    );
    expect(ansRes.status).toBe(200);
    expect(ansRes.data.room.state.asks[0]?.answeredBy).toBe("human");
    expect(ansRes.data.room.state.asks[0]?.optionId).toBe("opt_1");

    // Seat spoofing blocked when specifying another room id
    const spoof = await engine1.executeTool(
      "send",
      { room: "rm_other", message: "evil" },
      { sessionId: "sess-1" },
    );
    expect(spoof.ok).toBe(false);
    expect(spoof.content).toContain("mismatch");

    // Ask cycle detection (s1 -> s2 -> s1)
    const ask1 = await engine1.executeTool(
      "send",
      { to: s2.id, message: "please review" },
      { sessionId: "sess-1" },
    );
    expect(ask1.ok).toBe(true);
    const askBack = await engine2.executeTool(
      "send",
      { to: s1.id, message: "what about this?" },
      { sessionId: "sess-2" },
    );
    expect(askBack.ok).toBe(false);
    expect(askBack.content).toContain("cycle");

    // Invite & remove seat
    const inv = await reqJson<{ ok: boolean; room: typeof opened }>(
      baseUrl,
      token,
      "POST",
      `/api/hive/rooms/${roomId}/seats`,
      { action: "invite", seat: { profileId: "p2", name: "Extra" } },
    );
    expect(inv.status).toBe(200);
    const s3 = inv.data.room.state.seats.find((s) => s.name === "Extra")!;
    expect(s3).toBeTruthy();
    const rem = await reqJson<{ ok: boolean; room: typeof opened }>(
      baseUrl,
      token,
      "POST",
      `/api/hive/rooms/${roomId}/seats`,
      { action: "seatRemove", seatId: s3.id },
    );
    expect(rem.status).toBe(200);
    expect(rem.data.room.state.seats.find((s) => s.id === s3.id)).toBeUndefined();

    // 5-frame sync endpoint responds with Hub node card
    const peer = new HiveNode("peer-1");
    const framesOut: HiveFrame[] = [];
    peer.link("tmp", (f) => framesOut.push(f));
    const syncRes = await reqJson<{ ok: boolean; frames: HiveFrame[] }>(
      baseUrl,
      token,
      "POST",
      "/api/hive/frames",
      { peerId: "peer-1", frames: framesOut },
    );
    expect(syncRes.status).toBe(200);
    expect(syncRes.data.frames.some((f) => f[0] === "node" && f[1] === hub.hive.nodeId)).toBe(true);

    // Delete room
    const del = await reqJson<{ ok: boolean }>(
      baseUrl,
      token,
      "DELETE",
      `/api/hive/rooms/${roomId}`,
    );
    expect(del.status).toBe(200);
    expect(hub.hive.getRoomDetail(roomId)).toBeUndefined();
    await waitForIdleThreads(hub);
  });

  it("auto-pauses when relay budget is exhausted and unpauses on human input", async () => {
    const opened = await hub.hive.openRoom({
      title: "预算测试",
      prompt: "start",
      workspaceRoot: workspaceDir,
      relayBudget: 1,
      seats: [{ profileId: "p1" }, { profileId: "p2" }],
      autoWake: false,
    });
    const roomId = opened.meta.id;
    // First human say wakes s1 (turns: 1/1)
    await hub.hive.humanSay(roomId, { text: "first", to: ["s1"] });
    const afterFirst = hub.hive.getRoomDetail(roomId)!;
    expect(afterFirst.state.paused).toBe(false);
    expect(afterFirst.meta.turnsSinceHuman).toBe(1);

    // Autonomous agent ask triggers wake #2 which hits relayBudget=1 and auto-pauses
    const s1Thread = afterFirst.state.seats[0]!.threadId!;
    const engine1 = new LocalToolEngine({
      sandbox: new WorkspaceSandbox({ workspaceRoot: workspaceDir }),
      policy: new PolicyEngine({ mode: "default" }),
    });
    hub.hive.registerToolsForThread(s1Thread, engine1);
    await engine1.executeTool("send", { to: "s2", message: "ping" }, { sessionId: "s1" });
    await new Promise((r) => setTimeout(r, 20));
    const paused = hub.hive.getRoomDetail(roomId)!;
    expect(paused.state.paused).toBe(true);
    expect(paused.state.pausedReason).toBe("relay_limit_reached");

    // Human resume resets turns and unpauses
    const resumed = await reqJson<{ ok: boolean; room: typeof opened }>(
      baseUrl,
      token,
      "POST",
      `/api/hive/rooms/${roomId}/pause`,
      { paused: false, relayBudget: 5 },
    );
    expect(resumed.status).toBe(200);
    expect(resumed.data.room.state.paused).toBe(false);
    expect(resumed.data.room.meta.relayBudget).toBe(5);
    expect(resumed.data.room.meta.turnsSinceHuman).toBe(0);
    await waitForIdleThreads(hub);
  });

  it("opens a Second Look review room from an existing thread", async () => {
    const thr = await hub.createThread({
      title: "Auth PR",
      workspaceRoot: workspaceDir,
      hostId: "h1",
      profileId: "p1",
    });
    hub.store.appendEvent(thr.id, "text_delta", { text: "Implemented token validation." });

    const res = await reqJson<{ ok: boolean; room: { meta: { id: string; title: string }; state: { seats: Array<{ profileId?: string }>; messages: Array<{ text: string }> } } }>(
      baseUrl,
      token,
      "POST",
      "/api/hive/second-look",
      { sourceThreadId: thr.id, reviewerProfileId: "p2" },
    );
    expect(res.status).toBe(200);
    expect(res.data.room.meta.title).toContain("Second Look");
    expect(res.data.room.state.seats).toHaveLength(2);
    expect(res.data.room.state.messages[0]?.text).toContain("Implemented token validation.");
    await waitForIdleThreads(hub);
  });
});
