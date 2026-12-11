/**
 * Client-safe provider availability + prompt-gating decisions (pure, no I/O).
 * Shared by the New Session and Project dialogs and unit-tested in node.
 */
import { getProviderDefinition, type ProviderId } from "./providers/registry";

/**
 * Host capability for FreeHand (which has no native-Windows build):
 *  - "loading":   GET /api/readiness is still in flight — support is UNKNOWN.
 *  - "available": the Stoa host can launch FreeHand (macOS / Linux / WSL2).
 *  - "windows":   the Stoa host confirmed native Windows — FreeHand cannot run.
 *  - "error":     the readiness probe failed — support unknown; fail closed for
 *                 new picks without clobbering an existing selection.
 */
export type FreehandAvailability =
  "loading" | "available" | "windows" | "error";

/** Hint appended to the FreeHand picker row for the current probe state. */
export function freehandAvailabilityHint(
  availability: FreehandAvailability
): string {
  switch (availability) {
    case "loading":
      return " — checking availability…";
    case "windows":
      return " — unavailable on native Windows (use WSL2)";
    case "error":
      return " — availability check failed";
    default:
      return "";
  }
}

/**
 * Whether a `freehand` selection must fall back to `claude`. ONLY on a confirmed
 * native-Windows host — never while loading or after a transient fetch error,
 * which would otherwise wipe a saved FreeHand default on macOS/Linux.
 */
export function shouldResetFreehandSelection(
  agentType: ProviderId,
  availability: FreehandAvailability
): boolean {
  return agentType === "freehand" && availability === "windows";
}

/**
 * The launch prompt to submit for `agentType`. A provider whose interactive TUI
 * has no launch-prompt flag (`supportsInitialPrompt: false`, i.e. FreeHand) must
 * not submit a hidden prompt the launcher would silently drop. The form keeps
 * the text in state so switching back to a prompt-capable agent restores it.
 */
export function launchPromptForAgent(
  agentType: ProviderId,
  initialPrompt: string
): string | null {
  if (getProviderDefinition(agentType).supportsInitialPrompt === false) {
    return null;
  }
  return initialPrompt.trim() || null;
}
