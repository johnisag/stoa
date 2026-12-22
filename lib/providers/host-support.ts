/**
 * Server-only provider delivery gate for Dispatch-family features.
 *
 * Dispatch delivers the issue/task solely through the CLI's launch-prompt flag
 * (lib/dispatch/dispatcher.ts + reviewer.ts) and cannot deliver to a provider
 * whose interactive TUI has no such flag (`supportsInitialPrompt: false`, i.e.
 * FreeHand) — the task would be silently dropped. Reject before a dispatch
 * repo is saved.
 */
import { getProviderDefinition, type ProviderId } from "./registry";

export function dispatchProviderError(agentType: ProviderId): string | null {
  const def = getProviderDefinition(agentType);
  if (def.supportsInitialPrompt === false) {
    return `${def.name} doesn't accept a launch prompt yet, so Dispatch and Auto mode can't deliver tasks to it`;
  }
  return null;
}
