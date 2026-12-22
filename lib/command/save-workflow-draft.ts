/**
 * Command Stoa — the save_workflow_draft executor (MY-004, WF-061).
 *
 * Creates or revises a SAVED workflow draft from a model-proposed design.
 * Draft-only: it persists a validated visual definition — no worker spawn, no
 * run start (Start remains the separate, confirmed start_workflow action).
 *
 * The same two-step gate the generator uses (WF-025/027/014): the design is
 * validated by validateWorkflowProposal against the RESOLVED project (the
 * server sets the working directory; the agent never supplies a path) with the
 * TRUSTED worker profile applied — the design's role text never selects the
 * executable agent. The execution defaults pass the same trusted
 * parseExecutionDefaultsInput gate the designer's save route uses, so a
 * foreign model or unknown harness is refused, never stored.
 */

import { getProject } from "@/lib/projects";
import { expandHome } from "@/lib/platform";
import {
  createSavedWorkflow,
  getSavedWorkflow,
  parseExecutionDefaultsInput,
  updateSavedWorkflow,
} from "@/lib/saved-workflows";
import type { WorkflowFieldError } from "@/lib/pipeline/run-contract";
import { validateWorkflowProposal } from "./actions";
import type { SaveWorkflowDraftParams } from "./actions";

export type SaveWorkflowDraftResult =
  | {
      ok: true;
      workflowId: string;
      revision: number;
      name: string;
      nodeCount: number;
      /** One line: what this save changed (created / revised / no-op). */
      changeSummary: string;
    }
  | {
      ok: false;
      code:
        | "INVALID_DEFAULTS"
        | "INVALID_DESIGN"
        | "WORKFLOW_NOT_FOUND"
        | "REVISION_CONFLICT";
      message: string;
      /** Bounded per-step reasons behind INVALID_DESIGN. */
      fields?: WorkflowFieldError[];
      /** The current revision behind REVISION_CONFLICT / WORKFLOW_NOT_FOUND. */
      current?: { revision: number; updatedAt: string };
    };

/**
 * Persist the validated draft. A revision (workflowId + expectedRevision) is a
 * compare-and-set save: a stale expectedRevision returns REVISION_CONFLICT
 * naming the current revision, mirroring the designer's PATCH route.
 */
export function executeSaveWorkflowDraft(
  params: SaveWorkflowDraftParams
): SaveWorkflowDraftResult {
  // Trusted execution defaults (catalogs), then the resolved project — both
  // server-side, never from the proposal text.
  const defaults = parseExecutionDefaultsInput(params.executionDefaults);
  if (!defaults) {
    return {
      ok: false,
      code: "INVALID_DEFAULTS",
      message: "the execution defaults name an unknown harness or model",
    };
  }
  const project = getProject(params.projectId);
  if (!project) {
    return {
      ok: false,
      code: "INVALID_DESIGN",
      message: "Unknown project",
    };
  }

  const validated = validateWorkflowProposal(params.design, {
    projectId: project.id,
    projectDir: expandHome(project.working_directory),
    agentCount: defaults.agentCount,
    workerProfile: defaults.worker,
  });
  if (!validated.ok) {
    return {
      ok: false,
      code: "INVALID_DESIGN",
      message: validated.reason,
      fields: validated.fields,
    };
  }

  // The operator confirmed THIS name — stamp it over the design's own title.
  const doc = { ...validated.doc, name: params.name };

  if (params.workflowId !== undefined) {
    const existing = getSavedWorkflow(params.workflowId);
    if (!existing) {
      return {
        ok: false,
        code: "WORKFLOW_NOT_FOUND",
        message: "the workflow to revise no longer exists",
      };
    }
    const result = updateSavedWorkflow(params.workflowId, {
      name: params.name,
      doc,
      revision: params.expectedRevision ?? existing.revision,
      executionDefaults: defaults,
      // Preserve the definition's specification lineage — this revision only
      // replaces the graph, not where it was generated from.
      sourceManifest: existing.sourceManifest,
    });
    if (!result.ok) {
      if (result.error === "revision_conflict") {
        return {
          ok: false,
          code: "REVISION_CONFLICT",
          message:
            "the workflow changed since this draft was proposed; review the current revision",
          current: {
            revision: result.currentRevision,
            updatedAt: result.updatedAt,
          },
        };
      }
      if (result.error === "invalid_workflow") {
        return {
          ok: false,
          code: "INVALID_DESIGN",
          message: "the revised graph is not executable",
          fields: result.errors,
        };
      }
      return {
        ok: false,
        code: "WORKFLOW_NOT_FOUND",
        message: "the workflow to revise no longer exists",
      };
    }
    const workflow = result.workflow;
    return {
      ok: true,
      workflowId: workflow.id,
      revision: workflow.revision,
      name: workflow.name,
      nodeCount: workflow.doc.nodes.length,
      changeSummary: `revised from revision ${existing.revision} to ${workflow.revision}`,
    };
  }

  const workflow = createSavedWorkflow({
    name: params.name,
    doc,
    executionDefaults: defaults,
  });
  return {
    ok: true,
    workflowId: workflow.id,
    revision: workflow.revision,
    name: workflow.name,
    nodeCount: workflow.doc.nodes.length,
    changeSummary: `created with ${workflow.doc.nodes.length} node${workflow.doc.nodes.length === 1 ? "" : "s"}`,
  };
}
