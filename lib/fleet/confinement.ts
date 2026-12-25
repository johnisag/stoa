import type { ApprovalMode } from "@/lib/sandbox/types";
import type { FleetAutomationPolicy } from "./types";

// Linked worktrees share writable Git metadata and provider homes hold
// executable configuration, so only explicit consent allows a launch.
export function fleetAgentApprovalMode(
  policy: Pick<FleetAutomationPolicy, "allowUnconfinedAgents">
): ApprovalMode {
  return policy.allowUnconfinedAgents ? "full-bypass" : "prompt";
}

/** Fleet-owned sessions are internal and cannot service interactive prompts. */
export function fleetUnattendedAgentLaunchAllowed(
  policy: Pick<FleetAutomationPolicy, "allowUnconfinedAgents">
): boolean {
  return policy.allowUnconfinedAgents;
}
