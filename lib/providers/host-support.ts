/**
 * Server-only provider host/delivery gates (imports lib/platform).
 *
 * Client components must NOT import this module — they read host capability
 * from GET /api/backend via hooks/useFreehandAvailability instead.
 */
import { isWindows } from "@/lib/platform";
import { getProviderDefinition, type ProviderId } from "./registry";

/** FreeHand has no native-Windows build; it runs on macOS, Linux, and WSL2. */
export function isProviderSupportedOnHost(
  agentType: ProviderId,
  windows: boolean = isWindows
): boolean {
  return !(agentType === "freehand" && windows);
}

/** Actionable rejection message when a provider cannot launch on this host. */
export function providerHostError(
  agentType: ProviderId,
  windows: boolean = isWindows
): string | null {
  if (!isProviderSupportedOnHost(agentType, windows)) {
    return "FreeHand is supported on macOS and Linux/WSL2 only";
  }
  return null;
}

/**
 * Dispatch delivers the issue/task solely through the CLI's launch-prompt flag
 * (lib/dispatch/dispatcher.ts + reviewer.ts) and cannot run on a host where the
 * binary doesn't exist. Reject a provider that would silently drop the task or
 * fail to spawn, before a dispatch repo is saved.
 */
export function dispatchProviderError(
  agentType: ProviderId,
  windows: boolean = isWindows
): string | null {
  const hostError = providerHostError(agentType, windows);
  if (hostError) return hostError;
  const def = getProviderDefinition(agentType);
  if (def.supportsInitialPrompt === false) {
    return `${def.name} doesn't accept a launch prompt yet, so Dispatch and Auto mode can't deliver tasks to it`;
  }
  return null;
}
