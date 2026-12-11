// Wire types of the Agents panel (GET /api/agents, POST /api/agents/update): a field-for-field
// copy of lib/agent-updates.ts, so this stream compiles on its own. At integration this whole
// body becomes one re-export of the same five names (contract 5.3), so keep exactly these five.
import type { ProviderId } from "@/lib/providers/registry";

export type AgentId = Exclude<ProviderId, "shell">;

export interface AgentInfo {
  id: AgentId;
  name: string; // registry display name
  cli: string; // binary name, e.g. "prime-agent"
  installed: boolean;
  version: string | null;
  starts: boolean | null; // false = the version command failed; null = not installed or updating
  versionError: string | null;
  canUpdate: boolean; // AGENT_UPDATERS[id] !== null
  liveSessions: string[]; // names of live Stoa sessions running this agent
}

export interface AgentsPayload {
  agents: AgentInfo[];
  running: AgentId | null;
}

export type AgentUpdateStatus =
  "updated" | "unchanged" | "failed" | "broken" | "skipped";

export interface AgentUpdateResult {
  agent: AgentId;
  status: AgentUpdateStatus;
  before: string | null;
  after: string | null;
  liveSessions?: string[]; // present when skipped
  exitCode: number | null;
  error?: string; // one line, for failed and broken
  output: string; // cleaned tail of the updater's output
}
