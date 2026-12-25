/**
 * Agent pipelines — start, cancel, and reconcile runs (server-side glue).
 *
 * Validates a spec, persists the pending run row (durable truth, BEFORE any
 * spawn), then kicks off the executor loop in the background, mirroring every
 * state snapshot into SQLite (workflow_runs). Returns the INITIAL run
 * immediately so the caller (API/MCP) can hand back a run id to poll.
 *
 * V3-05: no conductor is required. Workers are owned by the run itself via
 * exact `workflow_worker` launch profiles (defaultExecutorDeps(runId)); an
 * optional legacy conductorSessionId is validated but is neither an execution
 * prerequisite nor an owner. Startup reconciliation marks persisted
 * non-terminal runs `interrupted` before the server accepts new work.
 */

import { randomUUID } from "crypto";
import { db, queries, type Session, type WorkflowRunRow } from "../db";
import { runInBackground } from "../async-operations";
import { validateSpec, initRun, cancelRun } from "./engine";
import {
  runPipeline,
  formatValidationErrors,
  type ExecutorDeps,
} from "./executor";
import { defaultExecutorDeps } from "./default-deps";
import {
  insertWorkflowRun,
  mirrorWorkflowRunSnapshot,
  getWorkflowRunRow,
  getWorkflowRunByIdempotencyKey,
  listWorkflowRunRows,
  workflowRunRowToView,
  stepCountsForRow,
  reconcileInterruptedWorkflowRows,
  isTerminalRunStatus,
  workflowRunSnapshotJson,
} from "./run-store";
import { terminateWorkflowWorker } from "../orchestration";
import type { PipelineSpec, PipelineRun } from "./types";
import {
  type WorkflowRunView,
  type WorkflowRunSummary,
  type WorkflowRunListResponse,
  type WorkflowErrorCode,
  type WorkflowFieldError,
} from "./run-contract";
import { isInteractiveSessionRole } from "../session-role";

export interface StartPipelineInput {
  spec: PipelineSpec;
  /**
   * Legacy MCP/UI field. Still accepted and validated (must be an existing
   * interactive Stoa session) but NOT an execution prerequisite and NOT the
   * run's owner.
   */
  conductorSessionId?: string | null;
  /**
   * Client-supplied idempotency key (WF-051). The same key + same target
   * returns the existing run; the same key + a different target is a 409
   * IDEMPOTENCY_CONFLICT.
   */
  idempotencyKey?: string;
  /** Saved-definition lineage pinned to the run (immutable after insert). */
  definition?: { id: string; revision: number };
  /** Max concurrent workers (the definition's agentCount for shape A). */
  maxParallelism?: number;
  /** Clock (injected for determinism in tests). */
  now?: () => number;
}

export interface StartPipelineResult {
  run: WorkflowRunView;
  /** False on an idempotent replay: the key matched an existing run. */
  created: boolean;
}

/**
 * A client-caused failure (invalid spec / unknown conductor). The API layer
 * maps this to a 400; any other thrown error is a 500. Avoids brittle
 * message-prefix matching at the route.
 */
export class PipelineRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PipelineRequestError";
  }
}

/** A 409-class workflow conflict (idempotency or revision). */
export class WorkflowConflictError extends Error {
  readonly code: WorkflowErrorCode;
  readonly current?: { revision: number; updatedAt: string };

  constructor(
    code: WorkflowErrorCode,
    message: string,
    current?: { revision: number; updatedAt: string }
  ) {
    super(message);
    this.name = "WorkflowConflictError";
    this.code = code;
    this.current = current;
  }
}

/** A 422-class invalid workflow (a saved doc that is not executable). */
export class WorkflowValidationError extends Error {
  readonly code = "INVALID_WORKFLOW";
  readonly errors: WorkflowFieldError[];

  constructor(errors: WorkflowFieldError[]) {
    super(formatValidationErrors(errors));
    this.name = "WorkflowValidationError";
    this.errors = errors;
  }
}

/** Validate a saved BuilderDoc into an executable spec, or throw 422-shaped. */
export function specFromDefinitionDoc(spec: PipelineSpec): PipelineSpec {
  const validation = validateSpec(spec);
  if (!validation.valid) {
    throw new WorkflowValidationError(validation.errors);
  }
  return spec;
}

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

function canonicalSpecJson(spec: PipelineSpec): string {
  return JSON.stringify(spec);
}

function sameRunTarget(
  row: WorkflowRunRow,
  input: StartPipelineInput
): boolean {
  if (input.definition) {
    return (
      row.definition_id === input.definition.id &&
      row.definition_revision === input.definition.revision
    );
  }
  // Raw spec (legacy/MCP shape): the target is the canonical spec itself.
  try {
    return row.spec_json === canonicalSpecJson(input.spec);
  } catch {
    return false;
  }
}

function resolveIdempotentRun(
  input: StartPipelineInput
): StartPipelineResult | null {
  if (!input.idempotencyKey) return null;
  const existing = getWorkflowRunByIdempotencyKey(input.idempotencyKey);
  if (!existing) return null;
  if (!sameRunTarget(existing, input)) {
    throw new WorkflowConflictError(
      "IDEMPOTENCY_CONFLICT",
      "This idempotency key was already used for a different workflow target.",
      {
        revision: existing.definition_revision ?? 0,
        updatedAt: existing.updated_at,
      }
    );
  }
  return { run: workflowRunRowToView(existing), created: false };
}

/**
 * Validate + launch a workflow run. Throws PipelineRequestError (400) on an
 * invalid spec or unknown conductor, WorkflowConflictError (409) on an
 * idempotency conflict. The pending row is persisted BEFORE any spawn; the
 * executor then mirrors every snapshot into the store in the background.
 */
export function startPipeline(input: StartPipelineInput): StartPipelineResult {
  // Order per WF-050…056: validateSpec → conductor check → idempotency →
  // durable insert. A replay only short-circuits AFTER the request is valid.
  const validation = validateSpec(input.spec);
  if (!validation.valid) {
    throw new PipelineRequestError(formatValidationErrors(validation.errors));
  }

  // Legacy field: validated when supplied, never required, never the owner.
  if (input.conductorSessionId) {
    const conductor = queries.getSession(db).get(input.conductorSessionId) as
      Session | undefined;
    if (!conductor || !isInteractiveSessionRole(conductor)) {
      throw new PipelineRequestError(
        `Unknown conductor session: ${input.conductorSessionId}. The conductor must be an existing interactive Stoa session.`
      );
    }
  }

  const idempotent = resolveIdempotentRun(input);
  if (idempotent) return idempotent;

  const now = input.now ?? Date.now;
  const nowMs = now();
  const runId = randomUUID();
  const initial = initRun(input.spec, { id: runId, now: nowMs });
  const nowIso = toIso(nowMs);

  // Durable truth BEFORE any side effect (invariant 1/2): insert the pending
  // row first; a crash after this point reconciles to `interrupted`, never to
  // a duplicate run. The UNIQUE idempotency_key is the compare-and-set backstop
  // for a concurrent Start with the same key.
  try {
    insertWorkflowRun({
      id: runId,
      definition_id: input.definition?.id ?? null,
      definition_revision: input.definition?.revision ?? null,
      name: input.spec.name,
      spec_json: canonicalSpecJson(input.spec),
      state_json: workflowRunSnapshotJson(initial),
      status: initial.status,
      idempotency_key: input.idempotencyKey ?? null,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    });
  } catch (err) {
    // Lost an insert race on the same key: re-resolve idempotently (or surface
    // the conflict if the winner used a different target).
    if (
      input.idempotencyKey &&
      err instanceof Error &&
      /UNIQUE constraint failed/.test(err.message)
    ) {
      const raced = resolveIdempotentRun(input);
      if (raced) return raced;
    }
    throw err;
  }

  const deps = defaultExecutorDeps(runId);
  const { controller, done } = runExecutor(input.spec, runId, deps, input);
  activeRuns.set(runId, { controller, done });
  void done.finally(() => activeRuns.delete(runId));
  runInBackground(async () => {
    await done;
  }, `pipeline-run-${runId}`);

  return {
    run: {
      ...initial,
      definitionId: input.definition?.id ?? null,
      definitionRevision: input.definition?.revision ?? null,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
      endedAtIso: null,
    },
    created: true,
  };
}

/**
 * Launch the executor loop for a persisted run with a cancel signal whose
 * every snapshot is mirrored to SQLite (workflow_runs). The returned promise
 * never rejects: the executor already drives unexpected faults to a terminal
 * `failed` snapshot before rethrowing.
 */
function runExecutor(
  spec: PipelineSpec,
  runId: string,
  deps: ExecutorDeps,
  input: StartPipelineInput
): { controller: AbortController; done: Promise<void> } {
  const controller = new AbortController();
  const promise = runPipeline(
    spec,
    {
      ...deps,
      onUpdate: (r: PipelineRun) => {
        mirrorWorkflowRunSnapshot(r, {
          status: r.status,
          nowIso: toIso((input.now ?? Date.now)()),
        });
      },
    },
    {
      runId,
      preValidated: true,
      maxParallelism: input.maxParallelism,
      signal: controller.signal,
    }
  ).then(
    () => {},
    () => {}
  );
  return { controller, done: promise };
}

/** Live executors by run id: the cancel seam and their settle promises. Kept on
 * globalThis because server.ts (scheduled runs) and the route bundles (cancel)
 * each hold their own copy of this module. */
const runsGlobal = globalThis as typeof globalThis & {
  __stoaActiveWorkflowRuns?: Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >;
};
const activeRuns = (runsGlobal.__stoaActiveWorkflowRuns ??= new Map());

/** Bounded wait for an aborting executor to settle its terminal snapshot. */
const CANCEL_SETTLE_WAIT_MS = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cancel a workflow run (WF-056). Idempotent and safe to repeat: aborts an
 * active executor, waits (bounded) for it to settle `canceled`, and returns
 * the current view. Canceling a terminal run is a no-op that returns the run.
 * A non-terminal row with no live executor (e.g. an orphaned run from an
 * earlier process) is settled `canceled` directly — cancel never lies.
 */
export async function cancelWorkflowRun(
  id: string,
  opts: { settleWaitMs?: number } = {}
): Promise<WorkflowRunView | null> {
  const current = getWorkflowRunRow(id);
  if (!current) return null;
  if (isTerminalRunStatus(current.status)) {
    return workflowRunRowToView(current);
  }

  const live = activeRuns.get(id);
  if (live) {
    live.controller.abort();
    await Promise.race([
      live.done,
      sleep(opts.settleWaitMs ?? CANCEL_SETTLE_WAIT_MS),
    ]);
  } else {
    // No live executor: settle the row directly from its stored snapshot.
    try {
      const snapshot = JSON.parse(current.state_json) as PipelineRun;
      if (snapshot && typeof snapshot === "object" && snapshot.steps) {
        const canceled = cancelRun(
          { ...snapshot, id },
          Date.now(),
          "canceled by operator"
        );
        mirrorWorkflowRunSnapshot(canceled, {
          status: canceled.status,
          nowIso: toIso(Date.now()),
        });
      }
    } catch {
      // A corrupt snapshot leaves the row for startup reconciliation; report
      // the current state rather than throwing a cancel fault.
    }
  }
  const settled = getWorkflowRunRow(id);
  return settled
    ? workflowRunRowToView(settled)
    : workflowRunRowToView(current);
}

/** Read one run (SQLite is the truth). */
export function getWorkflowRunView(id: string): WorkflowRunView | null {
  const row = getWorkflowRunRow(id);
  return row ? workflowRunRowToView(row) : null;
}

/** Bounded page of run summaries, newest first (no snapshots in list rows). */
export function listWorkflowRunSummaries(
  limit: number,
  offset: number
): WorkflowRunListResponse {
  const { rows, nextOffset } = listWorkflowRunRows(limit, offset);
  const runs: WorkflowRunSummary[] = rows.map((row) => {
    const view = workflowRunRowToView(row);
    return {
      id: row.id,
      definitionId: row.definition_id,
      definitionRevision: row.definition_revision,
      name: row.name,
      status: view.status as WorkflowRunSummary["status"],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      endedAt: row.ended_at,
      steps: stepCountsForRow(row),
    };
  });
  return { runs, nextOffset };
}

/**
 * Startup reconciliation (WF-055, invariant 3): every non-terminal persisted
 * run becomes `interrupted` BEFORE the HTTP server listens (Start is disabled
 * until this returns). All unfinished workflow workers are then stopped in
 * the background via exact run-id ownership (worktrees kept — the work product
 * stays inspectable). Never resumes, never replays, no second executor.
 */
export async function reconcileWorkflowRunsAtStartup(): Promise<void> {
  const nowIso = toIso(Date.now());
  let count = 0;
  let workers: { id: string; run_id: string }[] = [];
  try {
    count = reconcileInterruptedWorkflowRows(nowIso);
    workers = queries.listUnfinishedWorkflowWorkers(db).all() as {
      id: string;
      run_id: string;
    }[];
  } catch (err) {
    console.error("workflow: startup reconciliation failed:", err);
    return;
  }
  if (count > 0) {
    console.log(
      `workflow: marked ${count} non-terminal run(s) interrupted at startup`
    );
  }
  for (const { id, run_id } of workers) {
    runInBackground(async () => {
      await terminateWorkflowWorker(id, {
        runId: run_id,
        cleanupWorktree: false,
        finalStatus: "failed",
      });
    }, `workflow-reap-${run_id}-${id}`);
  }
}
