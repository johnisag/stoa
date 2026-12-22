/**
 * A one-shot designer request routed by the Workflows Build tab. Applying a
 * request still goes through the designer's dirty-canvas confirmations; Start
 * remains a separate step.
 */
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import type { SpecSourceChoice } from "@/lib/pipeline/spec-manifest";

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
