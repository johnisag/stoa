/**
 * One-shot handoff of a Tasks target into the Tasks view: a schedule/occurrence
 * deep link (`/?action=tasks&schedule=…&run=…`) stores the ids here before
 * opening the view; the view takes and clears them to scroll/highlight the
 * exact occurrence. Client-safe: zero imports.
 */

export interface PendingTasksTarget {
  scheduleId: string | null;
  occurrenceId: string | null;
}

let pending: PendingTasksTarget | null = null;
const listeners = new Set<() => void>();

/** Store the target ids the Tasks view should land on (null = no id given). */
export function setPendingTasksTarget(target: PendingTasksTarget): void {
  pending = target;
  for (const notify of listeners) notify();
}

/** Read and clear the stored target — a later call returns null. */
export function takePendingTasksTarget(): PendingTasksTarget | null {
  const value = pending;
  pending = null;
  return value;
}

/** Consume arrivals while an already-mounted Tasks tab is hidden. */
export function subscribePendingTasksTarget(notify: () => void): () => void {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
