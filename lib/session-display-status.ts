/**
 * The status the shell shows. A finished turn polls as "waiting" until the next input
 * (lib/status-detector.ts:408-410); only a prompt on screen (hasPrompt) means the agent is
 * blocked on the user. So: waiting without hasPrompt becomes idle. Everything else is unchanged.
 * Returns the same object when nothing changed, and reuses every unchanged entry.
 */
export function toDisplayStatuses<
  T extends {
    status: "idle" | "running" | "waiting" | "error" | "dead";
    hasPrompt?: boolean;
  },
>(statuses: Record<string, T>): Record<string, T> {
  // Copy the map lazily, on the first entry that changes: the frozen empty map
  // and a map with nothing to remap come back as they are.
  let out: Record<string, T> | null = null;
  for (const id of Object.keys(statuses)) {
    const entry = statuses[id];
    if (entry.status === "waiting" && !entry.hasPrompt) {
      if (!out) out = { ...statuses };
      out[id] = { ...entry, status: "idle" };
    }
  }
  return out ?? statuses;
}
