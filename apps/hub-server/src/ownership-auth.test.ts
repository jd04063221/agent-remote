import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRemoteHub } from "./hub.js";
import { HubStore, type ThreadRecord } from "./store.js";

const NO_CONFIG = path.join(os.tmpdir(), "agent-remote-nonexistent-test-config.toml");
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function seedThread(store: HubStore, id: string, workspace: string): ThreadRecord {
  const now = new Date().toISOString();
  const thread: ThreadRecord = {
    id,
    title: id,
    workspaceRoot: workspace,
    worktreePath: workspace,
    branch: "main",
    hostId: "h",
    profileId: "p",
    mode: "default",
    quotaSaverMode: false,
    ephemeralRemote: false,
    subagentOverrides: {},
    usage: {
      mainInputTokens: 0,
      mainOutputTokens: 0,
      mainCachedInputTokens: 0,
      mainReasoningTokens: 0,
      offloadedInputTokens: 0,
      offloadedOutputTokens: 0,
      exact: false,
    },
    status: "idle",
    createdAt: now,
    updatedAt: now,
  };
  store.upsertThread(thread);
  return thread;
}

describe("multi-process thread ownership in the shared SQLite file", () => {
  it("leaves threads owned by a live Hub alone and only resets orphaned ones", () => {
    const dir = tmpDir("ar-ownership-");
    const dbPath = path.join(dir, "hub.sqlite");
    const storeA = new HubStore(dbPath);
    const storeB = new HubStore(dbPath);
    try {
      const live = seedThread(storeA, "thr_live", dir);
      const orphan = seedThread(storeA, "thr_orphan", dir);
      const legacy = seedThread(storeA, "thr_legacy", dir);

      // Instance A is actively driving `live`; `orphan` was claimed long ago by a crashed instance.
      storeA.updateThreadStatus(live.id, "running", "instance-A");
      storeA.updateThreadStatus(orphan.id, "running", "instance-crashed");
      // `legacy` predates ownership tracking, so it carries no owner at all.
      storeA.updateThreadStatus(legacy.id, "waiting_approval");

      // A second Hub booting must not disturb the thread instance A still heartbeats.
      const resetCount = storeB.resetStaleActiveThreads("instance-B", 60_000);
      expect(storeB.getThread(live.id)?.status).toBe("running");
      expect(storeB.getThread(legacy.id)?.status).toBe("idle");
      expect(resetCount).toBeGreaterThanOrEqual(1);

      // Once instance A stops heartbeating, its thread is recovered like any crash leftover.
      const staleReset = storeB.resetStaleActiveThreads("instance-B", 0);
      expect(storeB.getThread(live.id)?.status).toBe("idle");
      expect(storeB.getThread(orphan.id)?.status).toBe("idle");
      expect(staleReset).toBeGreaterThanOrEqual(1);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it("refreshes the heartbeat only for threads this instance still drives", () => {
    const dir = tmpDir("ar-heartbeat-");
    const store = new HubStore(path.join(dir, "hub.sqlite"));
    try {
      const running = seedThread(store, "thr_running", dir);
      const idle = seedThread(store, "thr_idle", dir);
      store.updateThreadStatus(running.id, "running", "instance-A");

      store.touchActiveThreads("instance-A", [running.id, idle.id]);
      // An idle thread must never be claimed by a heartbeat sweep.
      expect(store.resetStaleActiveThreads("instance-B", 60_000)).toBe(0);
      expect(store.getThread(running.id)?.status).toBe("running");
      expect(store.getThread(idle.id)?.status).toBe("idle");
    } finally {
      store.close();
    }
  });

  it("clears ownership when a turn finishes so the row is never pinned", () => {
    const dir = tmpDir("ar-ownership-clear-");
    const store = new HubStore(path.join(dir, "hub.sqlite"));
    try {
      const t = seedThread(store, "thr_done", dir);
      store.updateThreadStatus(t.id, "running", "instance-A");
      store.updateThreadStatus(t.id, "idle", "instance-A");
      // With the owner cleared, a later crash sweep has nothing to keep alive.
      store.updateThreadStatus(t.id, "running");
      expect(store.resetStaleActiveThreads("instance-B", 60_000)).toBe(1);
      expect(store.getThread(t.id)?.status).toBe("idle");
    } finally {
      store.close();
    }
  });
});

describe("Hub HTTP origin, content-type and cookie scoping", () => {
  it("rejects port-less origins, non-JSON media types, and scopes the session cookie per port", async () => {
    const dir = tmpDir("ar-hubauth-");
    const hub = new AgentRemoteHub({
      dbPath: path.join(dir, "hub.sqlite"),
      configPath: NO_CONFIG,
    });
    const started = await hub.listen(0, "127.0.0.1");
    const token = started.authToken;
    try {
      // `http://localhost` means port 80: a different origin that must not inherit local trust.
      const portless = await fetch(`${started.url}/api/state`, {
        headers: { Origin: "http://localhost", Authorization: `Bearer ${token}` },
      });
      expect(portless.status).toBe(403);

      const wrongPort = await fetch(`${started.url}/api/state`, {
        headers: { Origin: `http://127.0.0.1:${started.port + 1}`, Authorization: `Bearer ${token}` },
      });
      expect(wrongPort.status).toBe(403);

      const sameOrigin = await fetch(`${started.url}/api/state`, {
        headers: { Origin: started.url, Authorization: `Bearer ${token}` },
      });
      expect(sameOrigin.status).toBe(200);

      // A parameter that merely contains "application/json" is not a JSON media type.
      const sneakyCt = await fetch(`${started.url}/api/hosts`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain; x=application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ id: "sneaky", transport: "local", authMode: "none", endpoint: "" }),
      });
      expect(sneakyCt.status).toBe(415);
      expect(hub.store.getHost("sneaky")).toBeUndefined();

      const properCt = await fetch(`${started.url}/api/hosts`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ id: "proper", transport: "local", authMode: "none", endpoint: "" }),
      });
      expect(properCt.status).toBe(200);

      // The bootstrap redirect must set a port-scoped cookie that authenticates on its own.
      const bootstrap = await fetch(`${started.url}/?token=${encodeURIComponent(token)}`, {
        redirect: "manual",
      });
      expect(bootstrap.status).toBe(302);
      const setCookie = bootstrap.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain(`ar_session_${started.port}=`);
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");

      const withCookie = await fetch(`${started.url}/api/state`, {
        headers: { Cookie: `ar_session_${started.port}=${encodeURIComponent(token)}` },
      });
      expect(withCookie.status).toBe(200);

      // A cookie issued by a Hub on another port must not unlock this one.
      const foreignCookie = await fetch(`${started.url}/api/state`, {
        headers: { Cookie: `ar_session_${started.port + 1}=${encodeURIComponent(token)}` },
      });
      expect(foreignCookie.status).toBe(401);
    } finally {
      await hub.close();
    }
  }, 20_000);

  it("warns in-thread when incognito is only partial for the selected agent", async () => {
    const dir = tmpDir("ar-incognito-");
    const hub = new AgentRemoteHub({
      dbPath: path.join(dir, "hub.sqlite"),
      configPath: NO_CONFIG,
    });
    try {
      hub.store.upsertHost({
        id: "local",
        name: "local",
        transport: "local",
        endpoint: "",
        authMode: "none",
        maxSessions: 4,
      });
      hub.store.upsertProfile({ id: "gem", name: "gem", hostId: "local", agent: "gemini" });
      hub.store.upsertProfile({ id: "codex", name: "codex", hostId: "local", agent: "codex" });

      const partial = await hub.createThread({
        title: "partial incognito",
        workspaceRoot: dir,
        hostId: "local",
        profileId: "gem",
        ephemeralRemote: true,
      });
      const notices = hub.store
        .listEvents(partial.id)
        .filter((e) => e.kind === "system_notice")
        .map((e) => String(e.payload.message ?? ""));
      expect(notices.join(" ")).toContain("Incognito is partial for gemini");

      const full = await hub.createThread({
        title: "full incognito",
        workspaceRoot: dir,
        hostId: "local",
        profileId: "codex",
        ephemeralRemote: true,
      });
      expect(hub.store.listEvents(full.id).filter((e) => e.kind === "system_notice")).toHaveLength(0);
    } finally {
      await hub.close();
    }
  }, 20_000);
});
