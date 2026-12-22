/**
 * My Stoa → designer handoff helpers (MY-004/WF-060): open a workflow in the
 * Build designer through the one-shot intake. Generation-only — nothing here
 * starts a run; execution stays a separate Start inside the designer.
 */
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import { fetchSavedWorkflow } from "@/data/saved-workflows/queries";
import { setPendingDesignerRequest } from "@/lib/workflow-designer-intake";

/** A saved draft (fresh fetch so the current revision's doc is what opens). */
export function openSavedWorkflowInDesigner(
  workflowId: string,
  changeSummary: string | undefined,
  onOpenWorkflows: () => void
): Promise<void> {
  return fetchSavedWorkflow(workflowId).then((wf) => {
    setPendingDesignerRequest({
      kind: "document",
      doc: wf.doc,
      savedWorkflowId: wf.id,
      changeSummary,
    });
    onOpenWorkflows();
  });
}

/** A freshly generated validated BuilderDoc (never a run). */
export function openGeneratedDocInDesigner(
  doc: BuilderDoc,
  onOpenWorkflows: () => void
): void {
  setPendingDesignerRequest({ kind: "document", doc, savedWorkflowId: null });
  onOpenWorkflows();
}
