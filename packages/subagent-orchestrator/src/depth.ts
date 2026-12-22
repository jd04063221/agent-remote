/**
 * 委派深度核算。
 *
 * 设计来源：dsh-go/pkg/subagent/depth.go —— 顶层深度为 0，每派生一层 +1；
 * 恢复会话时**运行期深度只能加深、不能降低**（取两者较大值），否则一个恢复出来的
 * 子代理会被当成顶层，从而获得超出预期的委派预算（审批绕过类漏洞的同一家族）。
 */

export const DEFAULT_MAX_SUBAGENT_DEPTH = 2;

export function childDepth(parentDepth: number): number {
  if (!Number.isInteger(parentDepth) || parentDepth < 0) {
    throw new Error("subagent: depth must be a non-negative integer");
  }
  return parentDepth + 1;
}

/** 恢复时合并“持久化头里的深度”与“运行期深度”，取较大者。 */
export function resolveDepth(headerDepth: number, runtimeDepth: number): number {
  if (!Number.isInteger(headerDepth) || headerDepth < 0 || !Number.isInteger(runtimeDepth) || runtimeDepth < 0) {
    throw new Error("subagent: depth must be a non-negative integer");
  }
  return Math.max(headerDepth, runtimeDepth);
}

/** maxDepth < 0 表示不限制。 */
export function canDelegate(depth: number, maxDepth = DEFAULT_MAX_SUBAGENT_DEPTH): boolean {
  if (!Number.isInteger(depth) || depth < 0) return false;
  if (maxDepth < 0) return true;
  return depth < maxDepth;
}
