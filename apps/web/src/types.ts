export type ThinkingEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface HostState {
  id: string;
  name: string;
  transport: "tailnet-direct" | "tailscale-ssh" | "openssh" | "local";
  endpoint: string;
  sshTarget?: string;
  authMode: "tailscale-serve" | "tailscaled-whois" | "pubkey" | "dev-token" | "none";
  hasBearerToken?: boolean;
  hasPrivateKey?: boolean;
  publicKey?: string;
  maxSessions: number;
  connected: boolean;
  rttMs?: number;
  peerUser?: string;
  activeSessions: number;
  lastError?: string;
  probe?: {
    hostname: string;
    os: string;
    arch: string;
    protocolVersion?: number;
    features?: Record<string, number>;
    agents: Array<{
      agent: string;
      binary: string;
      installed: boolean;
      version?: string;
    }>;
  };
}

export interface ProfileState {
  id: string;
  name: string;
  hostId: string;
  agent: string;
  remoteBin?: string;
  defaultModel?: string;
  defaultEffort?: ThinkingEffort;
}

export interface ModelCatalogEntry {
  id: string;
  displayName: string;
  source: string;
  isDefault?: boolean;
  effortVariantMap?: Partial<Record<ThinkingEffort, string>>;
  capabilities: {
    supportsThinking: boolean;
    supportedEfforts: ThinkingEffort[];
    defaultEffort?: ThinkingEffort;
  };
}

export interface ModelConfigOption {
  id: string;
  category: "thought_level" | "mode" | "custom";
  label: string;
  type: "select" | "boolean" | "number" | "string";
  defaultValue?: string;
  options?: Array<{ value: string; label: string; description?: string }>;
}

export interface CatalogSnapshot {
  hostId: string;
  profileId: string;
  agent: string;
  tierName?: string;
  currentModelId?: string;
  models: ModelCatalogEntry[];
  extraConfigOptions?: ModelConfigOption[];
  fetchedAt: string;
}

export interface SubagentBlueprint {
  name: string;
  description: string;
  systemPrompt: string;
  tools: string[];
  executionMode: "auto" | "native" | "federated";
  defaultHostId?: string;
  defaultProfileId?: string;
  defaultModel?: string;
  defaultEffort?: ThinkingEffort;
}

export interface SubagentOverride {
  enabled: boolean;
  executionMode?: "auto" | "native" | "federated";
  hostId?: string;
  profileId?: string;
  model?: string;
  effort?: ThinkingEffort;
}

export interface ThreadState {
  id: string;
  title: string;
  workspaceRoot: string;
  worktreePath: string;
  branch: string;
  hostId: string;
  profileId: string;
  model?: string;
  effort?: ThinkingEffort;
  mode: string;
  quotaSaverMode: boolean;
  remoteSessionId?: string;
  ephemeralRemote?: boolean;
  subagentOverrides: Record<string, SubagentOverride>;
  usage: {
    mainInputTokens: number;
    mainOutputTokens: number;
    mainCachedInputTokens?: number;
    mainReasoningTokens?: number;
    offloadedInputTokens: number;
    offloadedOutputTokens: number;
    totalCostUsd?: number;
    exact?: boolean;
  };
  status: "idle" | "running" | "waiting_approval" | "error";
  createdAt: string;
  updatedAt: string;
}

export interface ThreadEvent {
  id: number;
  threadId: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  threadId?: string;
  subagentName?: string;
  action: string;
  toolName: string;
  target: string;
  summary: string;
  diff?: string;
  command?: string;
}

export interface QuotaWindow {
  label: string;
  usedPercent?: number;
  remainingPercent?: number;
  remainingAmount?: string;
  resetsAt?: string;
}

export interface QuotaSnapshot {
  hostId: string;
  profileId: string;
  agent: string;
  available: boolean;
  source: string;
  planTier?: string;
  windows: QuotaWindow[];
  note?: string;
  fetchedAt: string;
}

export interface SearchResultItem {
  threadId: string;
  eventId: number;
  kind: string;
  snippet: string;
}

export interface HiveRoomSummary {
  id: string;
  title: string;
  workspaceRoot: string;
  each: boolean;
  paused: boolean;
  pausedReason?: string;
  relayBudget: number;
  turnsSinceHuman: number;
  seatCount: number;
  taskCount: number;
  doneTaskCount: number;
  pendingAskCount: number;
  maxClock: number;
  finished?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HiveSeat {
  id: string;
  agent: string;
  node: string;
  label?: string;
  name?: string;
  cwd?: string;
  mode?: string;
  model?: string;
  effort?: ThinkingEffort;
  profileId?: string;
  hostId?: string;
  threadId?: string;
}

export interface HiveTaskCheck {
  name: string;
  state: "passed" | "failed" | "skipped";
}

export interface HiveTaskReport {
  summary?: string;
  changed?: string[];
  checks?: HiveTaskCheck[];
  remaining?: string[];
}

export interface HiveTask {
  id: string;
  title: string;
  details?: string;
  steps: string[];
  needs: string[];
  for?: string;
  state: "open" | "doing" | "need" | "done" | "dropped";
  seat?: string;
  stepIndex: number;
  made: string[];
  madeFiles?: Array<{ path: string; size: number; host: string }>;
  report?: HiveTaskReport;
  note?: string;
  question?: string;
  options?: string[];
  answer?: string;
  why?: string;
  currentRecordId: string;
  others: Array<{ recordId: string; by: string; summary?: string }>;
}

export interface HiveMessage {
  recordId: string;
  by: string;
  at: readonly [number, string];
  time: string;
  text: string;
  to?: string[];
  about?: string;
  start?: boolean;
  seatId?: string;
  kind: "say" | "trouble" | "afresh";
}

export interface HiveAsk {
  id: string;
  kind: "permission" | "question";
  title: string;
  text?: string;
  options: Array<{ id: string; label: string; kind?: string }>;
  free: boolean;
  taskId?: string;
  by?: string;
  answeredBy?: string;
  optionId?: string;
  answerText?: string;
}

export interface HiveRoomDetail {
  meta: {
    id: string;
    title: string;
    workspaceRoot: string;
    each: boolean;
    paused: boolean;
    deleted: boolean;
    relayBudget: number;
    turnsSinceHuman: number;
    createdAt: string;
    updatedAt: string;
  };
  state: {
    title: string;
    cwd?: string;
    each: boolean;
    paused: boolean;
    pausedReason?: string;
    deleted: boolean;
    seats: HiveSeat[];
    tasks: HiveTask[];
    messages: HiveMessage[];
    asks: HiveAsk[];
    finished?: { by: string; summary?: string; count?: number };
    recordCount: number;
    duplicateCount: number;
  };
  maxClock: number;
  seatsRuntime: Record<
    string,
    {
      threadId?: string;
      status: "idle" | "running" | "waiting_approval" | "error" | "detached";
      unreadCount: number;
    }
  >;
}

export interface HubStateSnapshot {
  localEnv?: {
    version?: string;
    defaultWorkspaceRoot: string;
    platform: string;
    arch: string;
  };
  hosts: HostState[];
  profiles: ProfileState[];
  catalogs: CatalogSnapshot[];
  quotas?: QuotaSnapshot[];
  blueprints: SubagentBlueprint[];
  threads: ThreadState[];
  pendingApprovals: ApprovalRequest[];
  hiveRooms?: HiveRoomSummary[];
}
