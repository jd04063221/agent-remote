/**
 * Hive 双层预算与防死锁护栏（对照 dsh-Go `peers.js` 与 `rooms.js`）：
 *   1. `AskTreeBudget`：一次人工请求派生的提问树最多 20 次提问，跨机提问借出剩余预算的一半；
 *      同时检查席位间在途提问环，防止 A 等 B、B 等 A 的死锁。
 *   2. `RoomRelayBudget`：群内没有人工发言时最多连续唤醒 60 轮，超限自动暂停。
 */

export const DEFAULT_ASK_BUDGET = 20;
export const DEFAULT_ROOM_BUDGET = 60;
export const DEFAULT_MAX_SEATS = 16;

interface AskRoot {
  id: string;
  limit: number;
  spent: number;
  lent: number;
}

interface ActiveAsk {
  askId: string;
  rootId: string;
  fromSeat: string;
  toSeat: string;
  escrowed: number;
  settled: boolean;
}

export interface OpenAskResult {
  allowed: boolean;
  reason?: string;
  rootId?: string;
  limit?: number;
  escrowed?: number;
}

export class AskTreeBudget {
  readonly defaultLimit: number;
  private readonly roots = new Map<string, AskRoot>();
  private readonly asks = new Map<string, ActiveAsk>();

  constructor(defaultLimit = DEFAULT_ASK_BUDGET) {
    this.defaultLimit = Math.max(1, Math.floor(defaultLimit));
  }

  /** 检查若允许 `fromSeat -> toSeat` 提问，是否会在在途提问图里形成环。 */
  detectAskCycle(fromSeat: string, toSeat: string): boolean {
    if (fromSeat === toSeat) return true;
    const adj = new Map<string, string[]>();
    for (const a of this.asks.values()) {
      if (a.settled) continue;
      const list = adj.get(a.fromSeat);
      if (list) list.push(a.toSeat);
      else adj.set(a.fromSeat, [a.toSeat]);
    }
    const visited = new Set<string>();
    const stack = [toSeat];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === fromSeat) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of adj.get(cur) ?? []) stack.push(next);
    }
    return false;
  }

  openAsk(input: {
    askId: string;
    fromSeat: string;
    toSeat: string;
    parentAskId?: string;
    crossHost?: boolean;
  }): OpenAskResult {
    if (this.detectAskCycle(input.fromSeat, input.toSeat)) {
      return {
        allowed: false,
        reason: `Ask cycle detected (${input.fromSeat} -> ${input.toSeat} would deadlock with an active ask)`,
      };
    }

    let root: AskRoot;
    if (input.parentAskId && this.asks.has(input.parentAskId)) {
      const parent = this.asks.get(input.parentAskId)!;
      root = this.roots.get(parent.rootId)!;
    } else {
      const rootId = input.askId;
      root = { id: rootId, limit: this.defaultLimit, spent: 0, lent: 0 };
      this.roots.set(rootId, root);
    }

    const remaining = root.limit - root.spent - root.lent;
    if (remaining <= 0) {
      return {
        allowed: false,
        reason: `Ask tree budget exhausted (${root.spent + root.lent}/${root.limit})`,
        rootId: root.id,
        limit: 0,
      };
    }

    const escrowed = input.crossHost ? Math.floor(Math.max(0, remaining - 1) / 2) : 0;
    root.spent += 1;
    root.lent += escrowed;

    this.asks.set(input.askId, {
      askId: input.askId,
      rootId: root.id,
      fromSeat: input.fromSeat,
      toSeat: input.toSeat,
      escrowed,
      settled: false,
    });

    return {
      allowed: true,
      rootId: root.id,
      limit: input.crossHost ? Math.max(1, escrowed) : remaining - 1,
      escrowed,
    };
  }

  settleAsk(askId: string, childSpent = 0): void {
    const ask = this.asks.get(askId);
    if (!ask || ask.settled) return;
    ask.settled = true;
    const root = this.roots.get(ask.rootId);
    if (!root) return;
    if (ask.escrowed > 0) {
      root.lent = Math.max(0, root.lent - ask.escrowed);
      root.spent += Math.max(0, Math.min(ask.escrowed, Math.floor(childSpent)));
    }
  }

  activeForSeat(seatId: string): ActiveAsk[] {
    return [...this.asks.values()].filter((a) => !a.settled && a.toSeat === seatId);
  }
}

export class RoomRelayBudget {
  private limit: number;
  private turnsSinceHuman: number;

  constructor(limit = DEFAULT_ROOM_BUDGET, turnsSinceHuman = 0) {
    this.limit = Math.max(1, Math.floor(limit));
    this.turnsSinceHuman = Math.max(0, Math.floor(turnsSinceHuman));
  }

  getLimit(): number {
    return this.limit;
  }

  getTurns(): number {
    return this.turnsSinceHuman;
  }

  setLimit(nextLimit: number): void {
    if (!Number.isFinite(nextLimit) || nextLimit < 1) {
      throw new Error("Relay budget must be a positive integer");
    }
    this.limit = Math.max(1, Math.min(500, Math.floor(nextLimit)));
  }

  recordHumanInput(): void {
    this.turnsSinceHuman = 0;
  }

  canWake(): boolean {
    return this.turnsSinceHuman < this.limit;
  }

  recordAgentWake(): { allowed: boolean; turns: number; limit: number } {
    if (this.turnsSinceHuman >= this.limit) {
      return { allowed: false, turns: this.turnsSinceHuman, limit: this.limit };
    }
    this.turnsSinceHuman += 1;
    return { allowed: true, turns: this.turnsSinceHuman, limit: this.limit };
  }
}
