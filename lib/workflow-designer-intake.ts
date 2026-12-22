/**
 * My Stoa → workflow designer handoff (WF-060/WF-061): a one-shot, in-memory
 * request slot. Another surface (My Stoa, a palette command) drops a request
 * here; the Workflows Build tab consumes it on mount or — via the subscription
 * — while it is already open. Pure data + a listener set: no React, no I/O,
 * nothing here launches or sends anything. Applying a request still goes
 * through the designer's own dirty-canvas confirmations, and Start remains a
 * separate step.
 */
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import type { SpecSourceChoice } from "@/lib/pipeline/spec-manifest";

/** What the designer should do with the request. */
export type PendingDesignerRequest =
  /** Open a blank designer (one empty agent node, selected for editing). */
  | { kind: "blank" }
  /** Prefill the "From specifications" form for a project and a chosen source. */
  | { kind: "specs"; projectId: string; source: SpecSourceChoice }
  /**
   * Load a BuilderDoc: as a fresh unsaved draft (`savedWorkflowId: null`) or as
   * a proposed new revision of that saved workflow, with an optional change
   * summary to show the operator.
   */
  | {
      kind: "document";
      doc: BuilderDoc;
      savedWorkflowId: string | null;
      changeSummary?: string;
    };

let pending: PendingDesignerRequest | null = null;
const listeners = new Set<() => void>();

/** Drop a request for the designer. Replaces any unconsumed request. */
export function setPendingDesignerRequest(
  request: PendingDesignerRequest
): void {
  pending = request;
  for (const notify of listeners) notify();
}

/** One-shot read: returns the pending request (or null) and clears the slot. */
export function takePendingDesignerRequest(): PendingDesignerRequest | null {
  const request = pending;
  pending = null;
  return request;
}

/**
 * Subscribe to request arrivals, so a designer that is already open consumes a
 * request set after it mounted. Returns an unsubscribe function.
 */
export function subscribePendingDesignerRequest(
  notify: () => void
): () => void {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

/** Drop any unconsumed request (test isolation). */
export function clearPendingDesignerRequest(): void {
  pending = null;
}
