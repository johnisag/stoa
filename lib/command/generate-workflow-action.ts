/**
 * Command Stoa — the generate_workflow executor (MY-004, WF-060…WF-062).
 *
 * A thin typed shell over the generation-only service (generateWorkflow): it
 * applies the SAME trusted-profile gate the generation route applies
 * (resolveExecutionProfile + the same-for-all harness restriction), calls the
 * service, and returns the draft + lineage — never a run id, never a worker
 * spawn, never a pipeline start. Preview and execute both go through
 * resolveGenerationProfiles so they refuse exactly the same inputs.
 */

import {
  SAME_FOR_ALL_AGENTS,
  resolveExecutionProfile,
} from "@/lib/pipeline/generation-profiles";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import type {
  GenerateWorkflowRequest,
  GenerationErrorCode,
} from "@/lib/pipeline/generation-contract";
import type {
  WorkflowExecutionDefaults,
  WorkflowFieldError,
} from "@/lib/pipeline/run-contract";
import {
  generateWorkflow,
  type GenerateWorkflowDeps,
} from "./generate-workflow";
import type { GenerateWorkflowParams } from "./actions";

/** The trusted-profile half of the generation route's request validation.
 * Shared by the preview route (display) and this executor (trust). */
export function resolveGenerationProfiles(params: GenerateWorkflowParams):
  | {
      ok: true;
      request: GenerateWorkflowRequest;
    }
  | { ok: false; message: string } {
  const conductor = resolveExecutionProfile(params.conductor, "conductor");
  if (!conductor.ok) return { ok: false, message: conductor.error };
  const worker = resolveExecutionProfile(params.worker, "worker");
  if (!worker.ok) return { ok: false, message: worker.error };
  // WF-014: same-for-all offers only harnesses valid for BOTH the generator
  // and an unattended worker launch — anything else is refused, not swapped.
  if (
    params.sameProfileForAll &&
    (!(SAME_FOR_ALL_AGENTS as readonly string[]).includes(
      conductor.profile.agent
    ) ||
      !(SAME_FOR_ALL_AGENTS as readonly string[]).includes(
        worker.profile.agent
      ))
  ) {
    return {
      ok: false,
      message: `same-for-all accepts only: ${SAME_FOR_ALL_AGENTS.join(", ")}`,
    };
  }
  return {
    ok: true,
    request: {
      draftId: params.draftId,
      generationId: params.generationId,
      projectId: params.projectId,
      source: params.source,
      summary: params.summary ?? null,
      agentCount: params.agentCount,
      sameProfileForAll: params.sameProfileForAll,
      conductor: conductor.profile,
      worker: worker.profile,
    },
  };
}

export type ExecuteGenerateWorkflowResult =
  | {
      ok: true;
      draft: BuilderDoc;
      executionDefaults: WorkflowExecutionDefaults;
      manifestDigest: string;
      generationId: string;
      warnings: string[];
      nodeCount: number;
    }
  | {
      ok: false;
      code: GenerationErrorCode;
      message: string;
      fields?: WorkflowFieldError[];
      activeGenerationId?: string;
    };

/**
 * Run one generation attempt through the generation-only service. Throws
 * SpecImportError for a rejected source (the route maps it to its 422).
 */
export async function executeGenerateWorkflow(
  params: GenerateWorkflowParams,
  deps: GenerateWorkflowDeps = {}
): Promise<ExecuteGenerateWorkflowResult> {
  const trusted = resolveGenerationProfiles(params);
  if (!trusted.ok) {
    return { ok: false, code: "INVALID_REQUEST", message: trusted.message };
  }
  const result = await generateWorkflow(trusted.request, deps);
  if (!result.ok) {
    return {
      ok: false,
      code: result.code,
      message: result.message,
      ...(result.fields ? { fields: result.fields } : {}),
      ...(result.activeGenerationId
        ? { activeGenerationId: result.activeGenerationId }
        : {}),
    };
  }
  return {
    ok: true,
    draft: result.response.doc,
    executionDefaults: result.response.executionDefaults,
    manifestDigest: result.response.manifest.digest,
    generationId: result.response.generationId,
    warnings: result.response.warnings,
    nodeCount: result.response.doc.nodes.length,
  };
}
