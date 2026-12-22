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
}
