/**
 * Spill Storage：把超宽的工具结果溢出到私有目录，事件里只留短预览 + 不透明 locator。
 *
 * 对照 dsh-go/pkg/spill：只有 save/read 两个动作，locator 对模型不透明（这里就是绝对路径），
 * 目录 0700、文件以 wx 独占创建并 0600，避免符号链接重定向；调用方在 save 失败时必须
 * 退回内联结果，不能把一次成功的工具调用变成失败。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeBytesHead } from "./prune.js";

export interface SpillSaveInput {
  /** 会话标识，仅用于分目录（内部做 SHA-256 摘要，不落明文）。 */
  sessionId: string;
  /** 提示性文件名（如 run_command、read_file），会被清洗为安全字符。 */
  name?: string;
  text: string;
}

export interface SpillSaveResult {
  /** 不透明定位串；本地后端即绝对路径。 */
  locator: string;
  bytes: number;
  /** 给模型看的一句话取回提示。 */
  hint: string;
}

export interface SpillReadOptions {
  /** 调用方会话标识：提供时强制限制只能读取本会话的 spill 文件。 */
  sessionId?: string;
  /** 起始字符偏移（按 Unicode 码点计），默认 0。 */
  offset?: number;
  /** 本次最多返回的字符数，默认 200000。 */
  limit?: number;
}

export interface SpillStore {
  readonly root: string;
  save(input: SpillSaveInput): SpillSaveResult;
  read(locator: string, options?: SpillReadOptions): string;
  deleteSession(sessionId: string): void;
  pruneStale(maxAgeMs?: number): number;
}

const DEFAULT_READ_LIMIT = 200_000;
const MAX_READ_BYTES = 512 * 1024;
const DEFAULT_SPILL_TTL_MS = 24 * 3600_000;

export function spillSessionDigest(sessionId: string): string {
  return crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

export function defaultSpillRoot(): string {
  const override = process.env.AGENT_REMOTE_SPILL_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".config", "agent-remote", "spill");
}

function safeSegment(value: string | undefined, fallback: string): string {
  const raw = (value ?? "").slice(0, 256);
  let collapsed = "";
  let inUnsafe = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    const safe =
      (c >= 0x30 && c <= 0x39) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      c === 0x2e ||
      c === 0x5f ||
      c === 0x2d;
    if (safe) {
      collapsed += raw[i]!;
      inUnsafe = false;
    } else if (!inUnsafe) {
      collapsed += "-";
      inUnsafe = true;
    }
  }
  let start = 0;
  while (start < collapsed.length && collapsed.charCodeAt(start) === 0x2d) start++;
  let end = collapsed.length;
  while (end > start && collapsed.charCodeAt(end - 1) === 0x2d) end--;
  const cleaned = collapsed.slice(start, end).slice(0, 40);
  return cleaned || fallback;
}

export class LocalSpillStore implements SpillStore {
  readonly root: string;

  constructor(root = defaultSpillRoot()) {
    this.root = path.resolve(root);
  }

  private ensureDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // 非 POSIX 或无权限时忽略：目录仍可写即可继续。
      }
    }
  }

  /** 词法上保证目标仍在本 store 根目录内（真实路径校验在 read 里做）。 */
  private assertInsideRoot(target: string): void {
    const rel = path.relative(this.root, target);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("spill: locator escapes the spill root (" + path.basename(target) + ")");
    }
  }

  save(input: SpillSaveInput): SpillSaveResult {
    const text = input.text ?? "";
    const bytes = Buffer.byteLength(text, "utf8");
    this.ensureDir(this.root);
    const sessionDir = path.join(this.root, "session-" + spillSessionDigest(input.sessionId));
    this.ensureDir(sessionDir);

    const name = safeSegment(input.name, "output");
    const file = path.join(sessionDir, crypto.randomBytes(6).toString("hex") + "-" + name + ".txt");
    this.assertInsideRoot(file);

    const fd = fs.openSync(file, "wx", 0o600);
    try {
      fs.writeFileSync(fd, text, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // 忽略：fd 已按 0600 创建。
      }
    }

    return {
      locator: file,
      bytes,
      hint: `完整输出已溢出（${bytes} 字节）。请调用 read_spill 工具并传入 locator="${file}" 以及 offset/limit 分段读取。`,
    };
  }

  read(locator: string, options?: SpillReadOptions): string {
    if (!locator || !locator.trim()) throw new Error("spill: locator is required");
    const target = path.resolve(locator);
    this.assertInsideRoot(target);

    let realFile: string;
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) throw new Error("spill: refusing to follow a symlinked spill file");
      if (!stat.isFile()) throw new Error("spill: locator is not a regular file");
      realFile = fs.realpathSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error("spill: locator not found");
      throw err;
    }
    const realRoot = fs.realpathSync(this.root);
    const rel = path.relative(realRoot, realFile);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("spill: resolved path escapes the spill root");
    }

    if (options?.sessionId !== undefined) {
      const expectedDir = path.join(realRoot, "session-" + spillSessionDigest(options.sessionId));
      const relSession = path.relative(expectedDir, realFile);
      if (relSession === "" || relSession.startsWith("..") || path.isAbsolute(relSession)) {
        throw new Error("spill: locator belongs to a different session");
      }
    }

    // 先按 UTF-8 读取并按 Unicode 码点切片，保证超过 512KB 的偏移仍可取回且不拆分多字节字符。
    const text = fs.readFileSync(realFile, "utf8");
    const chars = Array.from(text);
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    const rawLimit = Math.floor(options?.limit ?? DEFAULT_READ_LIMIT);
    const limit = Math.max(1, Math.min(DEFAULT_READ_LIMIT, rawLimit));
    const sliced = chars.slice(offset, offset + limit).join("");
    return takeBytesHead(sliced, MAX_READ_BYTES);
  }

  deleteSession(sessionId: string): void {
    if (!sessionId) return;
    const sessionDir = path.join(this.root, "session-" + spillSessionDigest(sessionId));
    try {
      this.assertInsideRoot(sessionDir);
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      // 清理失败不应阻塞线程/会话删除。
    }
  }

  pruneStale(maxAgeMs = DEFAULT_SPILL_TTL_MS): number {
    if (!fs.existsSync(this.root)) return 0;
    const cutoff = Date.now() - Math.max(0, maxAgeMs);
    let removed = 0;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^session-[0-9a-f]{16}$/.test(entry.name)) continue;
      const dir = path.join(this.root, entry.name);
      try {
        const stat = fs.lstatSync(dir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
        if (stat.mtimeMs < cutoff) {
          this.assertInsideRoot(dir);
          fs.rmSync(dir, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // 忽略单个过期目录清理异常。
      }
    }
    return removed;
  }
}
