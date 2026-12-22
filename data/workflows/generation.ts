import { useMutation, useQuery } from "@tanstack/react-query";
import type {
  GenerateWorkflowRequest,
  GenerateWorkflowResponse,
} from "@/lib/pipeline/generation-contract";
import type {
  SpecManifest,
  SpecSourceChoice,
} from "@/lib/pipeline/spec-manifest";
import type { WorkflowFieldError } from "@/lib/pipeline/run-contract";

/**
 * Client data access for "generate from specifications" (V3-06 designer half).
 * The wire shapes live in lib/pipeline/generation-contract.ts — this module is
 * only fetch + error shaping. Generation is generation-only: neither call here
 * starts a run, spawns a worker, or touches a session.
 */

/** A structured failure from the generate/manifest endpoints: the bounded
 * error code (generation or spec-import), the file a source error is about,
 * per-node field errors behind INVALID_GENERATION_OUTPUT, and the attempt that
 * holds an in-flight generation behind GENERATION_IN_FLIGHT. */
export class GenerationApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly path: string | null;
  readonly fields: WorkflowFieldError[];
  readonly activeGenerationId: string | null;

  constructor(
    message: string,
    opts: {
      status?: number;
      code?: string | null;
      path?: string | null;
      fields?: WorkflowFieldError[];
      activeGenerationId?: string | null;
    } = {}
  ) {
    super(message);
    this.name = "GenerationApiError";
    this.status = opts.status ?? 0;
    this.code = opts.code ?? null;
    this.path = opts.path ?? null;
    this.fields = opts.fields ?? [];
    this.activeGenerationId = opts.activeGenerationId ?? null;
  }
}

async function parseGenerationError(
  res: Response,
  fallback: string
): Promise<GenerationApiError> {
  const data: unknown = await res.json().catch(() => ({}));
  const o = (data && typeof data === "object" ? data : {}) as Record<
    string,
    unknown
  >;
  const fields = Array.isArray(o.fields)
    ? o.fields
        .filter(
          (e): e is Record<string, unknown> => !!e && typeof e === "object"
        )
        .map((e) => ({
          stepId: typeof e.stepId === "string" ? e.stepId : null,
          message: typeof e.message === "string" ? e.message : "",
        }))
        .filter((e) => e.message)
    : [];
  return new GenerationApiError(
    typeof o.error === "string" && o.error ? o.error : fallback,
    {
      status: res.status,
      code: typeof o.code === "string" ? o.code : null,
      path: typeof o.path === "string" ? o.path : null,
      fields,
      activeGenerationId:
        typeof o.activeGenerationId === "string" ? o.activeGenerationId : null,
    }
  );
}

/**
 * POST /api/command/generate-workflow. Pass an AbortSignal to make Cancel stop
 * the fetch (the route threads it through to the conductor). No auto-retry: a
 * retry after failure/cancel is a NEW explicit attempt with a new generationId.
 */
export async function generateWorkflow(
  input: GenerateWorkflowRequest,
  signal?: AbortSignal
): Promise<GenerateWorkflowResponse> {
  const res = await fetch("/api/command/generate-workflow", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  if (!res.ok) {
    throw await parseGenerationError(res, "Failed to generate the workflow");
  }
  return (await res.json()) as GenerateWorkflowResponse;
}

/** React-query wrapper for callers that just want the mutation (no state
 * machine); the designer's useWorkflowGeneration drives its own fetch so a
 * Cancel can abort the exact request. */
export function useGenerateWorkflow() {
  return useMutation({
    retry: 0,
    mutationFn: (input: GenerateWorkflowRequest) => generateWorkflow(input),
  });
}

export interface WorkflowManifestResult {
  manifest: SpecManifest | null;
  /** { message, code, path } for a rejected source — never file contents. */
  error: { message: string; code: string | null; path: string | null } | null;
}

async function fetchManifest(
  projectId: string,
  source: SpecSourceChoice
): Promise<WorkflowManifestResult> {
  const res = await fetch("/api/command/generate-workflow/manifest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, source }),
  });
  if (!res.ok) {
    const err = await parseGenerationError(res, "Failed to check the source");
    return {
      manifest: null,
      error: { message: err.message, code: err.code, path: err.path },
    };
  }
  const data = (await res.json()) as { manifest?: SpecManifest };
  return { manifest: data.manifest ?? null, error: null };
}

/**
 * The specification manifest preview for a chosen project + source (file
 * count, sizes, ignored count, digest). Inspection only — selecting files or
 * loading this preview launches nothing (WF-020); Generate is the sole
 * conductor launch.
 */
export function useWorkflowManifest(
  projectId: string | null,
  source: SpecSourceChoice | null
) {
  return useQuery({
    queryKey: [
      "workflow-manifest",
      projectId,
      source?.kind,
      source?.path ?? null,
    ],
    queryFn: () =>
      fetchManifest(projectId as string, source as SpecSourceChoice),
    enabled: !!projectId && !!source,
    // A source on disk can change; refetch when the form re-opens the choice.
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}
