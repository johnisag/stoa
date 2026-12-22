/**
 * Client-safe provider prompt-gating decisions (pure, no I/O).
 * Shared by the New Session and Project dialogs and unit-tested in node.
 */
import { getProviderDefinition, type ProviderId } from "./providers/registry";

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
