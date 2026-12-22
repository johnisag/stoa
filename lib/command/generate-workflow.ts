/**
 * Workflow generation from specifications (V3-06) — the service half behind
 * POST /api/command/generate-workflow.
 *
 * Generation is GENERATION-ONLY (WF-024): import the specification, run the
 * conductor one-shot through the injected `runAsk`, validate the structured
 * reply, return a laid-out draft. No worker spawn, no pipeline/Fleet start, no
 * merge, no auto-approve, no scheduled-task enable ever happens here — a
 * source-lock test pins the module-import ban and a behavioral test pins the
 * zero side-effect calls.
 *
 * Concurrency + cancellation (WF-021/022/023): one active generation per draft,
 * tracked in an in-memory map (no persistence — a retry after failure or
 * cancellation is a new explicit generation with a new id). The client's
 * request signal is forwarded into the conductor's AbortController and into
 * `runAsk`, so Cancel or a client disconnect kills the conductor child through
 * the existing boundary.
 */

import { getAllProjects } from "@/lib/projects";
import { AskCanceledError, runAsk, type AskProvider } from "@/lib/ask";
import { importSpecificationSource } from "@/lib/pipeline/spec-import";
import type {
  GenerateWorkflowRequest,
  GenerateWorkflowResponse,
  GenerationErrorCode,
  ExecutionProfile,
} from "@/lib/pipeline/generation-contract";
import type {
  WorkflowExecutionDefaults,
  WorkflowFieldError,
} from "@/lib/pipeline/run-contract";
import type {
  SpecManifest,
  SpecSourceChoice,
} from "@/lib/pipeline/spec-manifest";
import {
  buildGenerateWorkflowPrompt,
  parseAgentReply,
} from "@/lib/command/plan";
import { validateWorkflowProposal } from "@/lib/command/actions";
import { expandHome } from "@/lib/platform";

/** A role-fleet design is a bigger generation than a one-line answer, so allow
 * more wall-clock than the 60s Ask default. runAsk tree-kills the child on
 * timeout, so a hung/interactive model degrades to a clean failure, never a
 * wedged request. */
export const GENERATION_TIMEOUT_MS = 120_000;

/** Injectable seams so tests run without a real agent CLI, clock or request. */
export interface GenerateWorkflowDeps {
  /** The conductor spawn seam (one-shot Ask). Defaults to the real runAsk. */
  runAsk?: typeof runAsk;
  /** Injectable clock; only audit timing uses it. */
  now?: () => number;
  /** The client request's abort signal (Cancel / disconnect — WF-022). */
  signal?: AbortSignal;
}

export type GenerateWorkflowResult =
  | { ok: true; response: GenerateWorkflowResponse; durationMs: number }
  | {
      ok: false;
      code: GenerationErrorCode;
      message: string;
      /** Bounded per-step reasons behind INVALID_GENERATION_OUTPUT. */
      fields?: WorkflowFieldError[];
      /** The attempt that holds the draft, behind GENERATION_IN_FLIGHT. */
      activeGenerationId?: string;
    };

/** draftId → the one active attempt (WF-022). No persistence: a retry after a
 * failure or cancellation mints a new generationId. */
const activeGenerations = new Map<
  string,
  { generationId: string; controller: AbortController }
>();

/** WF-020: a preview imports and bounds only — it never launches a conductor.
 * The form uses this to show file count, sizes and ignored files before
 * Generate. Throws SpecImportError for a rejected source. */
export async function previewSpecificationSource(input: {
  projectId: string;
  source: SpecSourceChoice;
}): Promise<SpecManifest> {
  return (await importSpecificationSource(input)).manifest;
}

/** WF-010: one shared selection populates both profiles. */
function normalizeDefaults(
  request: GenerateWorkflowRequest
): WorkflowExecutionDefaults {
  const shared: ExecutionProfile = {
    agent: request.conductor.agent,
    model: request.conductor.model,
  };
  return request.sameProfileForAll
    ? {
        agentCount: request.agentCount,
        sameProfileForAll: true,
        conductor: shared,
        worker: { ...shared },
      }
    : {
        agentCount: request.agentCount,
        sameProfileForAll: false,
        conductor: shared,
        worker: { ...request.worker },
      };
}

function manifestWarnings(manifest: SpecManifest): string[] {
  const n = manifest.ignoredCount;
  return n > 0
    ? [
        `Ignored ${n} unsupported file${n === 1 ? "" : "s"}; only .md, .markdown and .txt files are read.`,
      ]
    : [];
}

const canceled = (): GenerateWorkflowResult => ({
  ok: false,
  code: "GENERATION_CANCELED",
  message: "the generation was canceled",
});

/** Bounded, content-free failure text: spawn/timeout errors never carry
 * specification contents, and the cap keeps any provider surprise bounded. */
function failMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : "";
  return (raw || "the conductor could not be reached").slice(0, 200);
}

async function runGeneration(
  request: GenerateWorkflowRequest,
  deps: GenerateWorkflowDeps,
  controller: AbortController,
  startedAt: number
): Promise<GenerateWorkflowResult> {
  const { manifest, contents } = await importSpecificationSource({
    projectId: request.projectId,
    source: request.source,
  });
  // The import already resolved this project (an unknown id throws there), so
  // this re-read only fetches the display fields; a miss is a rare race.
  // expandHome matches the import's sandbox resolution of the same column.
  const project = getAllProjects().find((p) => p.id === request.projectId);
  const projectDir = project?.working_directory
    ? expandHome(project.working_directory)
    : "";
  if (!projectDir) {
    return {
      ok: false,
      code: "GENERATION_FAILED",
      message: "the project directory could not be resolved",
    };
  }

  const executionDefaults = normalizeDefaults(request);
  const prompt = buildGenerateWorkflowPrompt({
    agentCount: request.agentCount,
    manifest,
    contents,
    summary: request.summary,
  });

  let reply: string;
  try {
    reply = await (deps.runAsk ?? runAsk)(
      request.conductor.agent as AskProvider,
      prompt,
      {
        model: request.conductor.model ?? undefined,
        timeoutMs: GENERATION_TIMEOUT_MS,
        signal: controller.signal,
      }
    );
  } catch (error) {
    if (controller.signal.aborted || error instanceof AskCanceledError) {
      return canceled();
    }
    console.error("[generate-workflow] conductor failed:", error);
    return {
      ok: false,
      code: "GENERATION_FAILED",
      message: failMessage(error),
    };
  }

  const parsed = parseAgentReply(reply);
  if (parsed.kind !== "workflow") {
    return {
      ok: false,
      code: "INVALID_GENERATION_OUTPUT",
      message: "the conductor reply was not a workflow design",
      fields: [
        {
          stepId: null,
          message:
            'the conductor did not return a {"kind":"workflow"} JSON object',
        },
      ],
    };
  }

  const validated = validateWorkflowProposal(parsed.data, {
    projectId: request.projectId,
    projectDir,
    agentCount: request.agentCount,
    workerProfile: executionDefaults.worker,
  });
  if (!validated.ok) {
    return {
      ok: false,
      code: "INVALID_GENERATION_OUTPUT",
      message: validated.reason,
      fields: validated.fields,
    };
  }

  return {
    ok: true,
    durationMs: Math.max(0, (deps.now ?? Date.now)() - startedAt),
    response: {
      doc: validated.doc,
      executionDefaults,
      manifest,
      generationId: request.generationId,
      warnings: manifestWarnings(manifest),
    },
  };
}

/**
 * Run one generation attempt (WF-020…WF-027). Rejects NOTHING at the service
 * layer — every outcome is a typed result (or a thrown SpecImportError for a
 * rejected source, which the route maps to its 422). The per-draft in-flight
 * entry is always removed, on every path.
 */
export async function generateWorkflow(
  request: GenerateWorkflowRequest,
  deps: GenerateWorkflowDeps = {}
): Promise<GenerateWorkflowResult> {
  const inFlight = activeGenerations.get(request.draftId);
  if (inFlight) {
    return {
      ok: false,
      code: "GENERATION_IN_FLIGHT",
      message: `draft ${request.draftId} already has an active generation`,
      activeGenerationId: inFlight.generationId,
    };
  }
  if (deps.signal?.aborted) return canceled();

  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  deps.signal?.addEventListener("abort", forwardAbort, { once: true });
  activeGenerations.set(request.draftId, {
    generationId: request.generationId,
    controller,
  });
  const startedAt = (deps.now ?? Date.now)();
  try {
    return await runGeneration(request, deps, controller, startedAt);
  } finally {
    deps.signal?.removeEventListener("abort", forwardAbort);
    activeGenerations.delete(request.draftId);
  }
}
