/**
 * 长对话压缩（无 LLM 的前缀归纳 + 尾部保留）。
 *
 * 设计来源：dsh-go/pkg/compaction —— 阈值触发、保留最近 N 轮原样、把更早的轮次
 * 压成一条摘要；摘要只取每轮的“结论行”（第一行），所以不依赖模型也能跑。
 * 与上游的差别：上游用 Surface Replace 在读时叠加替换层，这里直接产出压缩后的视图，
 * 由调用方决定是否落盘，源事件保持 append-only、不被修改。
 */

export interface HistoryTurn {
  role: "user" | "assistant" | "subagent";
  label?: string;
  text: string;
}

export interface CompactionOptions {
  /** 触发压缩的字符预算。 */
  maxChars?: number;
  /** 原样保留的最近轮数。 */
  keepTail?: number;
  /** 摘要自身的字符上限。 */
  summaryMaxChars?: number;
}

export interface CompactionResult {
  /** 保留原样的尾部轮次。 */
  turns: HistoryTurn[];
  /** 前缀归纳；未触发压缩时为 undefined。 */
  summary?: string;
  /** 被摘要替代的原文字符数。 */
  omittedChars: number;
  /** 被摘要替代的轮次数。 */
  replacedTurns: number;
}

export const DEFAULT_MAX_CHARS = 24_000;
export const DEFAULT_KEEP_TAIL = 10;
export const DEFAULT_SUMMARY_MAX_CHARS = 2_000;

/** 取结论行：多行文本只取第一行非空内容，按 Unicode 码点截断不拆代理对。 */
export function firstLine(text: string, max = 180): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  const chars = Array.from(line);
  return chars.length > max ? chars.slice(0, Math.max(0, max - 1)).join("") + "…" : line;
}

function roleTag(turn: HistoryTurn): string {
  if (turn.role === "user") return "[user]";
  if (turn.role === "subagent") return `[subagent:${turn.label ?? "worker"}]`;
  return "[assistant]";
}

export function summarizeTurns(turns: readonly HistoryTurn[], maxChars = DEFAULT_SUMMARY_MAX_CHARS): string {
  const lines: string[] = [];
  let used = 0;
  for (const turn of turns) {
    const bullet = `- ${roleTag(turn)} ${firstLine(turn.text)}`;
    if (used + bullet.length > maxChars) {
      lines.push(`- … 另有 ${turns.length - lines.length} 轮未展开`);
      break;
    }
    lines.push(bullet);
    used += bullet.length + 1;
  }
  return lines.join("\n");
}

export function compactHistory(
  turns: readonly HistoryTurn[],
  options: CompactionOptions = {},
): CompactionResult {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const total = turns.reduce((sum, t) => sum + t.text.length, 0);
  if (total <= maxChars || turns.length <= 2) {
    return { turns: [...turns], omittedChars: 0, replacedTurns: 0 };
  }

  const keepTail = Math.max(2, Math.min(options.keepTail ?? DEFAULT_KEEP_TAIL, turns.length));
  const head = turns.slice(0, turns.length - keepTail);
  const tail = turns.slice(turns.length - keepTail);
  const summary = summarizeTurns(head, options.summaryMaxChars ?? DEFAULT_SUMMARY_MAX_CHARS);
  const headChars = head.reduce((sum, t) => sum + t.text.length, 0);

  return {
    turns: [...tail],
    summary,
    omittedChars: Math.max(0, headChars - summary.length),
    replacedTurns: head.length,
  };
}
