import {
  WORKFLOW_ERROR_CODES,
  type WorkflowErrorCode,
  type WorkflowFieldError,
} from "@/lib/pipeline/run-contract";

/**
 * A structured failure from the workflow APIs (422/409/404 …): the machine
 * error code, any per-step field errors, and — for a revision conflict — the
 * server's current row, so the UI can react per code instead of string-matching
 * messages.
 */
export class WorkflowApiError extends Error {
  readonly code: WorkflowErrorCode | null;
  readonly errors: WorkflowFieldError[];
  readonly current: { revision: number; updatedAt: string } | null;

  constructor(
    message: string,
    opts: {
      code?: WorkflowErrorCode | null;
      errors?: WorkflowFieldError[];
      current?: { revision: number; updatedAt: string } | null;
    } = {}
  ) {
    super(message);
    this.name = "WorkflowApiError";
    this.code = opts.code ?? null;
    this.errors = opts.errors ?? [];
    this.current = opts.current ?? null;
  }
}

/** Parse a non-2xx workflow response into a WorkflowApiError (fallback message when the body isn't the error shape). */
export async function workflowApiError(
  res: Response,
  fallback: string
): Promise<WorkflowApiError> {
  const data: unknown = await res.json().catch(() => ({}));
  const o = (data && typeof data === "object" ? data : {}) as Record<
    string,
    unknown
  >;
  const errors = Array.isArray(o.errors)
    ? o.errors
        .filter(
          (e): e is Record<string, unknown> => !!e && typeof e === "object"
        )
        .map((e) => ({
          stepId: typeof e.stepId === "string" ? e.stepId : null,
          message: typeof e.message === "string" ? e.message : "",
        }))
        .filter((e) => e.message)
    : [];
  const code =
    typeof o.code === "string" &&
    (WORKFLOW_ERROR_CODES as readonly string[]).includes(o.code)
      ? (o.code as WorkflowErrorCode)
      : null;
  const current =
    o.current && typeof o.current === "object"
      ? (() => {
          const c = o.current as Record<string, unknown>;
          return typeof c.revision === "number" &&
            typeof c.updatedAt === "string"
            ? { revision: c.revision, updatedAt: c.updatedAt }
            : null;
        })()
      : null;
  const message = typeof o.error === "string" && o.error ? o.error : fallback;
  return new WorkflowApiError(message, { code, errors, current });
}
