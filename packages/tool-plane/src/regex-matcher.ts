import { Worker } from "node:worker_threads";

/**
 * Runs an untrusted regular expression against lines inside a worker thread so a catastrophic
 * pattern (e.g. `(a+)+$`) can be hard-terminated instead of blocking the Hub's event loop,
 * which would otherwise stall every thread, UI push, and network read in the process.
 */
const MATCHER_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
let re = null;
let fatal = null;
try {
  re = new RegExp(workerData.pattern, workerData.flags || "");
} catch (err) {
  fatal = err && err.message ? String(err.message) : String(err);
}
parentPort.postMessage({ ready: true, fatal });
parentPort.on("message", (msg) => {
  if (fatal || !re) {
    parentPort.postMessage({ id: msg.id, matched: [] });
    return;
  }
  const matched = [];
  const lines = msg.lines;
  const limit = typeof msg.limit === "number" ? msg.limit : lines.length;
  for (let i = 0; i < lines.length && matched.length < limit; i++) {
    re.lastIndex = 0;
    if (re.test(lines[i])) matched.push(i);
  }
  parentPort.postMessage({ id: msg.id, matched });
});
`;

export interface LineMatchOutcome {
  /** Indexes into the submitted lines that matched. */
  matched: number[];
  /** True when the time budget was exhausted, so `matched` is partial. */
  timedOut: boolean;
}

export interface LineMatcher {
  match(lines: string[], limit: number, timeoutMs: number): Promise<LineMatchOutcome>;
  dispose(): void;
}

function createInProcessMatcher(pattern: string, flags: string): LineMatcher {
  let re: RegExp | undefined;
  try {
    re = new RegExp(pattern, flags);
  } catch {
    re = undefined;
  }
  return {
    async match(lines, limit, timeoutMs) {
      const matched: number[] = [];
      if (!re) return { matched, timedOut: false };
      const deadline = Date.now() + timeoutMs;
      for (let i = 0; i < lines.length && matched.length < limit; i++) {
        if ((i & 63) === 0 && Date.now() > deadline) {
          return { matched, timedOut: true };
        }
        re.lastIndex = 0;
        if (re.test(lines[i]!)) matched.push(i);
      }
      return { matched, timedOut: false };
    },
    dispose() {
      // nothing to release
    },
  };
}

/**
 * Creates a matcher backed by a dedicated worker thread, falling back to in-process matching
 * (best-effort budget between lines) only when worker threads are unavailable.
 */
export async function createLineMatcher(pattern: string, flags = ""): Promise<LineMatcher> {
  let worker: Worker;
  try {
    worker = new Worker(MATCHER_WORKER_SOURCE, {
      eval: true,
      workerData: { pattern, flags },
    });
  } catch {
    return createInProcessMatcher(pattern, flags);
  }

  worker.unref();
  const pending = new Map<number, (outcome: { matched: number[] } | undefined) => void>();
  let dead = false;

  const failAllPending = () => {
    for (const [id, resolve] of Array.from(pending.entries())) {
      pending.delete(id);
      resolve(undefined);
    }
  };

  let onReady: ((ok: boolean) => void) | undefined;
  worker.on("message", (msg: { id?: number; matched?: number[]; ready?: boolean }) => {
    if (msg?.ready) {
      onReady?.(true);
      return;
    }
    if (typeof msg?.id === "number") {
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve({ matched: msg.matched ?? [] });
      }
    }
  });
  worker.on("error", () => {
    dead = true;
    onReady?.(false);
    failAllPending();
  });
  worker.on("exit", () => {
    dead = true;
    onReady?.(false);
    failAllPending();
  });

  const started = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      onReady = undefined;
      resolve(ok);
    };
    onReady = finish;
    const timer = setTimeout(() => finish(false), 3_000);
    timer.unref?.();
  });

  if (!started || dead) {
    void worker.terminate().catch(() => {});
    return createInProcessMatcher(pattern, flags);
  }

  let nextId = 1;
  const kill = () => {
    if (dead) return;
    dead = true;
    failAllPending();
    void worker.terminate().catch(() => {});
  };

  return {
    async match(lines, limit, timeoutMs) {
      if (dead) return { matched: [], timedOut: true };
      if (lines.length === 0 || limit <= 0) return { matched: [], timedOut: false };
      const id = nextId++;
      const resultPromise = new Promise<{ matched: number[] } | undefined>((resolve) => {
        pending.set(id, resolve);
      });
      try {
        worker.postMessage({ id, lines, limit });
      } catch {
        pending.delete(id);
        kill();
        return { matched: [], timedOut: true };
      }

      let timer: NodeJS.Timeout | undefined;
      const timeoutPromise = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(1, timeoutMs));
        timer.unref?.();
      });
      const outcome = await Promise.race([resultPromise, timeoutPromise]);
      if (timer) clearTimeout(timer);

      if (!outcome) {
        // Either the budget expired inside a pathological backtrack or the worker died:
        // terminate it so the runaway match cannot keep burning a CPU core.
        kill();
        return { matched: [], timedOut: true };
      }
      return { matched: outcome.matched, timedOut: false };
    },
    dispose() {
      kill();
    },
  };
}
