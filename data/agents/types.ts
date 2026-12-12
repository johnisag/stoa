// Wire types of the Agents panel (GET /api/agents, POST /api/agents/update).
// lib/agent-updates.ts is client-safe, so the panel shares the API's own types.
export type {
  AgentId,
  AgentInfo,
  AgentsPayload,
  AgentUpdateStatus,
  AgentUpdateResult,
} from "@/lib/agent-updates";
