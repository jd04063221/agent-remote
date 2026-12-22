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
  /** 起始字符偏移（按 Unicode 码点计），默认 0。 */
  offset?: number;
  /** 本次最多返回的字符数，默认 200000。 */
  limit?: number;
}

export interface SpillStore {
  readonly root: string;
  save(input: SpillSaveInput): SpillSaveResult;
  read(locator: string, options?: SpillReadOptions): string;
}

const DEFAULT_READ_LIMIT = 200_000;
const MAX_READ_BYTES = 512 * 1024;

export function defaultSpillRoot(): string {
  const override = process.env.AGENT_REMOTE_SPILL_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".config", "agent-remote", "spill");
}

function safeSegment(value: string | undefined, fallback: string): string {
  const cleaned = (value ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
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
    const sessionDigest = crypto.createHash("sha256").update(input.sessionId).digest("hex").slice(0, 16);
    const sessionDir = path.join(this.root, "session-" + sessionDigest);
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
      hint: "完整输出已溢出到 " + path.basename(file) + "（" + bytes + " 字节）。用 read_spill 按 offset/limit 分段读取，或直接用 read_file 读取该 locator。",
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

    const raw = fs.readFileSync(realFile);
    const text = raw.subarray(0, MAX_READ_BYTES).toString("utf8");
    const chars = Array.from(text);
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_READ_LIMIT));
    return chars.slice(offset, offset + limit).join("");
  }
}
