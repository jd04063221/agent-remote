/**
 * UTF-8 与码点安全的头尾保留裁剪。
 *
 * 对照 dsh-go/pkg/compaction/pruner.go 的 PruneText：按 Unicode 码点切分（不拆代理对），
 * 保留头部与尾部、中间以省略标记替代，避免"只截尾"导致模型看不到结论。
 * 预算不足以容纳标记 + 首尾时退化为仅保留头部。
 */

export const PRUNE_MARKER = "\n... [内容已省略] ...\n";

export interface PruneOptions {
  /** 头部占用预算的比例，默认 0.5（首尾各半）；取值会被夹在 0.1~0.9。 */
  headRatio?: number;
}

export interface PruneResult {
  text: string;
  wasPruned: boolean;
  /** 被替换掉的原始字节数（不含标记本身）。 */
  omittedBytes: number;
}

/** 取前 maxBytes 字节的 UTF-8 前缀，绝不切开多字节码点。 */
export function takeBytesHead(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let used = 0;
  let out = "";
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    used += size;
    out += ch;
  }
  return out;
}

/** 取后 maxBytes 字节的 UTF-8 后缀，绝不切开多字节码点。 */
export function takeBytesTail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const chars = Array.from(text);
  let used = 0;
  let start = chars.length;
  while (start > 0) {
    const size = Buffer.byteLength(chars[start - 1]!, "utf8");
    if (used + size > maxBytes) break;
    used += size;
    start--;
  }
  return chars.slice(start).join("");
}

/**
 * 头尾保留裁剪。返回文本的 UTF-8 字节数不会超过 maxBytes。
 * 码点安全：中文、emoji（代理对）都不会被切成半个字符。
 */
export function pruneText(text: string, maxBytes: number, options?: PruneOptions): PruneResult {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) {
    return { text, wasPruned: false, omittedBytes: 0 };
  }

  const clampedMax = Math.max(1, Math.floor(maxBytes));
  const markerBytes = Buffer.byteLength(PRUNE_MARKER, "utf8");
  const budget = clampedMax - markerBytes;

  // 预算连标记都放不下：退化为纯头部裁剪，保证结果不超预算。
  if (budget < 64) {
    const headOnly = takeBytesHead(text, clampedMax);
    return {
      text: headOnly,
      wasPruned: true,
      omittedBytes: totalBytes - Buffer.byteLength(headOnly, "utf8"),
    };
  }

  const rawRatio = options?.headRatio ?? 0.5;
  const ratio = Number.isFinite(rawRatio) ? Math.min(0.9, Math.max(0.1, rawRatio)) : 0.5;
  const headBudget = Math.floor(budget * ratio);
  const tailBudget = budget - headBudget;

  const head = takeBytesHead(text, headBudget);
  const tail = takeBytesTail(text, tailBudget);
  const headBytes = Buffer.byteLength(head, "utf8");
  const tailBytes = Buffer.byteLength(tail, "utf8");

  // 首尾已覆盖全文（极端比例）时直接走头部裁剪，避免重复内容。
  if (headBytes + tailBytes >= totalBytes) {
    const headOnly = takeBytesHead(text, clampedMax);
    return {
      text: headOnly,
      wasPruned: true,
      omittedBytes: totalBytes - Buffer.byteLength(headOnly, "utf8"),
    };
  }

  return {
    text: head + PRUNE_MARKER + tail,
    wasPruned: true,
    omittedBytes: totalBytes - headBytes - tailBytes,
  };
}
