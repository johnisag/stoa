/**
 * Command Stoa — the start_workflow executor (MY-004, WF-050/051/063).
 *
 * The ONLY new action that starts execution, and only through the confirmed
 * startPipeline seam: a SAVED workflow revision whose revision is still
 * current. Mirrors POST /api/pipelines Shape A (definition pin + agentCount
 * parallelism) without a self-fetch. Idempotency by key is startPipeline's own
 * contract: the same key + same target returns the existing run.
 */

import { getSavedWorkflow } from "@/lib/saved-workflows";
import { parseBuilderDoc, docToSpec } from "@/lib/pipeline/builder-model";
import {
  PipelineRequestError,
  WorkflowConflictError,
  WorkflowValidationError,
  specFromDefinitionDoc,
  startPipeline,
} from "@/lib/pipeline/start";
import type { WorkflowFieldError } from "@/lib/pipeline/run-contract";
import type { StartWorkflowParams } from "./actions";

export type StartWorkflowResult =
  | {
      ok: true;
      runId: string;
      /** The pinned definition revision the run is bound to. */
      revision: number;
      /** False on an idempotent replay (the same key already started it). */
      created: boolean;
    }
  | {
      ok: false;
      code:
        | "WORKFLOW_NOT_FOUND"
        | "REVISION_CONFLICT"
        | "INVALID_WORKFLOW"
        | "IDEMPOTENCY_CONFLICT"
        | "START_FAILED";
      message: string;
      /** The current revision behind REVISION_CONFLICT. */
      current?: { revision: number; updatedAt: string };
      /** Bounded per-step reasons behind INVALID_WORKFLOW. */
      errors?: WorkflowFieldError[];
    };

/**
 * Start the pinned revision. The workflow's existence and revision currency
 * are checked here (they need the DB); the run is persisted BEFORE any spawn
 * by startPipeline itself.
 */
export function executeStartWorkflow(
  params: StartWorkflowParams
): StartWorkflowResult {
  const workflow = getSavedWorkflow(params.workflowId);
  if (!workflow) {
    return {
      ok: false,
      code: "WORKFLOW_NOT_FOUND",
      message: "the workflow no longer exists",
    };
  }
  if (workflow.revision !== params.revision) {
    return {
      ok: false,
      code: "REVISION_CONFLICT",
      message:
        "this workflow changed since it was confirmed; start the revision you reviewed",
      current: { revision: workflow.revision, updatedAt: workflow.updatedAt },
    };
  }
  try {
    const parsedDoc = parseBuilderDoc(JSON.stringify(workflow.doc));
    if (!parsedDoc) {
      return {
        ok: false,
        code: "INVALID_WORKFLOW",
        message: "the saved workflow doc is malformed",
      };
    }
    const { run, created } = startPipeline({
      spec: specFromDefinitionDoc(docToSpec(parsedDoc)),
      idempotencyKey: params.idempotencyKey,
      definition: { id: workflow.id, revision: workflow.revision },
      maxParallelism: workflow.executionDefaults.agentCount,
    });
    return { ok: true, runId: run.id, revision: workflow.revision, created };
  } catch (error) {
    if (error instanceof WorkflowConflictError) {
      return {
        ok: false,
        code:
          error.code === "IDEMPOTENCY_CONFLICT" ? error.code : "START_FAILED",
        message: error.message,
        ...(error.current ? { current: error.current } : {}),
      };
    }
    if (error instanceof WorkflowValidationError) {
      return {
        ok: false,
        code: "INVALID_WORKFLOW",
        message: error.message,
        errors: error.errors,
      };
    }
    if (error instanceof PipelineRequestError) {
      return { ok: false, code: "START_FAILED", message: error.message };
    }
    throw error;
  }
}
