import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import {
  AgentKindSchema,
  SubagentExecutionModeSchema,
  ThinkingEffortSchema,
  TransportModeSchema,
} from "@agent-remote/protocol";

const HostEntrySchema = z.object({
  name: z.string().optional(),
  transport: z.union([TransportModeSchema, z.literal("local")]).default("tailnet-direct"),
  endpoint: z.string().default(""),
  auth: z
    .enum(["tailscale-serve", "tailscaled-whois", "pubkey", "dev-token", "none"])
    .default("tailscale-serve"),
  bearer_token: z.string().optional(),
  private_key_pem: z.string().optional(),
  private_key_path: z.string().optional(),
  public_key: z.string().optional(),
  ssh_target: z.string().optional(),
  ssh_args: z.array(z.string()).default([]),
  max_concurrent_sessions: z.number().int().positive().default(8),
});

const ProfileEntrySchema = z.object({
  name: z.string().optional(),
  host: z.string(),
  agent: AgentKindSchema,
  remote_bin: z.string().optional(),
  default_model: z.string().optional(),
  default_effort: ThinkingEffortSchema.optional(),
});

const SubagentEntrySchema = z.object({
  description: z.string().default("Custom subagent"),
  system_prompt: z.string().default(""),
  tools: z.array(z.string()).default(["read_file", "grep", "glob", "list_dir"]),
  execution_mode: SubagentExecutionModeSchema.default("auto"),
  default_host: z.string().optional(),
  default_profile: z.string().optional(),
  default_model: z.string().optional(),
  default_effort: ThinkingEffortSchema.optional(),
});


const LocalMcpEntrySchema = z.object({
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});

export const AgentRemoteConfigSchema = z.object({
  // Unknown keys are ignored, so retired options (`expose_over_tailscale`, `task_presets`)
  // left in an existing config.toml stay harmless instead of failing the load.
  hub: z
    .object({
      bind: z.string().default("127.0.0.1:3775"),
      default_profile: z.string().optional(),
      db_path: z.string().optional(),
      ephemeral_remote: z.boolean().default(false),
      max_subagent_depth: z.number().int().min(-1).max(16).default(2),
    })
    .prefault({}),
  hive: z
    .object({
      enabled: z.boolean().default(true),
      max_seats: z.number().int().min(1).max(32).default(16),
      room_budget: z.number().int().min(1).max(500).default(60),
      ask_budget: z.number().int().min(1).max(100).default(20),
      room_ttl_days: z.number().int().min(1).max(365).default(30),
    })
    .prefault({}),
  compaction: z
    .object({
      max_chars: z.number().int().positive().default(24_000),
      keep_tail: z.number().int().min(2).max(100).default(10),
      summary_max_chars: z.number().int().positive().default(2_000),
    })
    .prefault({}),
  tool_plane: z
    .object({
      spill_ttl_hours: z.number().int().min(1).max(720).default(24),
    })
    .prefault({}),
  hosts: z.record(z.string(), HostEntrySchema).default({}),
  profiles: z.record(z.string(), ProfileEntrySchema).default({}),
  subagents: z.record(z.string(), SubagentEntrySchema).default({}),
  permissions: z
    .object({
      default_mode: z
        .enum(["plan", "default", "accept-edits", "auto", "workspace-full", "full-access"])
        .default("default"),
      allow: z.array(z.string()).default([]),
      ask: z.array(z.string()).default([]),
      deny: z.array(z.string()).default([]),
    })
    .prefault({}),
  local_mcp: z.record(z.string(), LocalMcpEntrySchema).default({}),
});

export type AgentRemoteConfig = z.infer<typeof AgentRemoteConfigSchema>;

export function getDefaultConfigPath(): string {
  return path.join(os.homedir(), ".config", "agent-remote", "config.toml");
}

export function parseConfigToml(raw: string): AgentRemoteConfig {
  const parsed = parseToml(raw);
  return AgentRemoteConfigSchema.parse(parsed);
}

/**
 * Loads global `~/.config/agent-remote/config.toml` and merges optional project-local `.agent-remote.toml`.
 */
export function loadAgentRemoteConfig(options?: {
  globalPath?: string;
  projectDir?: string;
}): AgentRemoteConfig {
  const globalPath = options?.globalPath ?? getDefaultConfigPath();
  let merged: AgentRemoteConfig = AgentRemoteConfigSchema.parse({});

  if (fs.existsSync(globalPath)) {
    const raw = fs.readFileSync(globalPath, "utf8");
    merged = parseConfigToml(raw);
  }

  if (options?.projectDir) {
    const projPath = path.join(options.projectDir, ".agent-remote.toml");
    if (fs.existsSync(projPath)) {
      const proj = parseConfigToml(fs.readFileSync(projPath, "utf8"));
      merged = {
        hub: { ...merged.hub, ...proj.hub },
        hive: { ...merged.hive, ...proj.hive },
        compaction: { ...merged.compaction, ...proj.compaction },
        tool_plane: { ...merged.tool_plane, ...proj.tool_plane },
        hosts: { ...merged.hosts, ...proj.hosts },
        profiles: { ...merged.profiles, ...proj.profiles },
        subagents: { ...merged.subagents, ...proj.subagents },
        permissions: {
          default_mode: proj.permissions.default_mode ?? merged.permissions.default_mode,
          allow: [...merged.permissions.allow, ...proj.permissions.allow],
          ask: [...merged.permissions.ask, ...proj.permissions.ask],
          deny: [...merged.permissions.deny, ...proj.permissions.deny],
        },
        local_mcp: { ...merged.local_mcp, ...proj.local_mcp },
      };
    }
  }

  return merged;
}

/**
 * Parses compact permission rule syntax such as `command(git status*)`, `write(.git/**)`, `read(**)`,
 * or shorthand `read:.env` / `command:sudo *`.
 */
export function parsePermissionRuleExpr(
  expr: string,
  decision: "allow" | "ask" | "deny",
): { action: "read" | "search" | "write" | "delete" | "command" | "mcp" | "*"; pattern: string; decision: "allow" | "ask" | "deny" } | null {
  const trimmed = expr.trim();
  const paren = /^(read|search|write|delete|command|mcp|\*)\((.+)\)$/.exec(trimmed);
  if (paren) {
    return {
      action: paren[1] as "read" | "search" | "write" | "delete" | "command" | "mcp" | "*",
      pattern: paren[2]!.trim(),
      decision,
    };
  }
  const colon = /^(read|search|write|delete|command|mcp|\*):(.+)$/.exec(trimmed);
  if (colon) {
    return {
      action: colon[1] as "read" | "search" | "write" | "delete" | "command" | "mcp" | "*",
      pattern: colon[2]!.trim(),
      decision,
    };
  }
  return null;
}

/**
 * Compiles configured permission rules into PolicyRule[] with fail-closed behavior for malformed deny rules.
 */
export function compileConfiguredPermissionRules(
  permissions: AgentRemoteConfig["permissions"],
): Array<{
  action: "read" | "search" | "write" | "delete" | "command" | "mcp" | "*";
  pattern: string;
  decision: "allow" | "ask" | "deny";
  reason?: string;
}> {
  const rules: Array<{
    action: "read" | "search" | "write" | "delete" | "command" | "mcp" | "*";
    pattern: string;
    decision: "allow" | "ask" | "deny";
    reason?: string;
  }> = [];

  for (const expr of permissions.deny) {
    const parsed = parsePermissionRuleExpr(expr, "deny");
    if (parsed) {
      rules.push(parsed);
    } else {
      console.error(`[agent-remote] Invalid deny permission rule "${expr}" — failing closed.`);
      rules.push({
        action: "*",
        pattern: "*",
        decision: "deny",
        reason: `Invalid deny permission rule "${expr}" (failed closed)`,
      });
    }
  }
  for (const expr of permissions.ask) {
    const parsed = parsePermissionRuleExpr(expr, "ask");
    if (parsed) rules.push(parsed);
    else console.warn(`[agent-remote] Ignoring malformed ask permission rule "${expr}".`);
  }
  for (const expr of permissions.allow) {
    const parsed = parsePermissionRuleExpr(expr, "allow");
    if (parsed) rules.push(parsed);
    else console.warn(`[agent-remote] Ignoring malformed allow permission rule "${expr}".`);
  }
  return rules;
}

export const STARTER_CONFIG_TOML = `[hub]
bind = "127.0.0.1:3775"
default_profile = "us-agy"
ephemeral_remote = false

[hosts.us-vps]
name = "US Tailnet VPS"
transport = "tailnet-direct"
endpoint = "wss://us-vps.your-tailnet.ts.net/v1/ws"
auth = "tailscale-serve"
max_concurrent_sessions = 8
# Extra flags passed to the ssh client for transport = "tailscale-ssh" / "openssh" hosts:
# ssh_args = ["-i", "~/.ssh/id_ed25519", "-p", "2222"]

[profiles.us-agy]
name = "Antigravity @ US"
host = "us-vps"
agent = "antigravity"
remote_bin = "agy"
default_effort = "high"

[profiles.us-opencode]
name = "OpenCode DeepSeek Pool @ US"
host = "us-vps"
agent = "opencode"
remote_bin = "opencode"
default_model = "deepseek/deepseek-4.1-flash"

[subagents.explorer]
description = "Fast codebase scan offloaded to DeepSeek to save closed-source quota"
system_prompt = "Locate relevant files and symbols quickly; return concise summaries."
tools = ["read_file", "grep", "glob", "list_dir"]
execution_mode = "federated"
default_profile = "us-opencode"
default_model = "deepseek/deepseek-4.1-flash"
default_effort = "low"

[permissions]
default_mode = "default"
allow = ["read(**)", "search(**)", "command(git status*)", "command(git diff*)"]
deny = ["write(.git/**)", "command(rm -rf /*)", "command(sudo *)"]
`;
