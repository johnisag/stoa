/**
 * Durable workflow run store — SQLite truth for pipeline runs (migration 88).
 *
 * Runs are SQLite-backed: every read here goes to the workflow_runs table.
 * Live cancellation controllers are held in `activeRuns` in start.ts. One row
 * per run: spec_json is the immutable executable input, state_json the latest
 * bounded executor snapshot, and the status column settles terminal exactly
 * once (see mirrorWorkflowRunSnapshot). Timestamps are UTC ISO text, matching
 * the DB convention.
 */

import { db, queries, type WorkflowRunRow } from "../db";
import type { PipelineRun, RunStatus } from "./types";
import { countWorkflowSteps, type WorkflowRunView } from "./run-contract";

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "partial",
  "canceled",
  "interrupted",
]);

export function isTerminalRunStatus(status: string): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

/**
 * Map a persisted row to the API view. The snapshot (state_json) carries the
 * steps; the row's status/ended_at columns are the SETTLED truth and win over
 * the snapshot (an interrupted row keeps its pre-restart running snapshot but
 * reports `interrupted`).
 */
export function workflowRunRowToView(row: WorkflowRunRow): WorkflowRunView {
  let snapshot: PipelineRun | null = null;
  try {
    const parsed = JSON.parse(row.state_json) as PipelineRun;
    if (parsed && typeof parsed === "object") snapshot = parsed;
  } catch {
    // A corrupt snapshot must not crash a read; the row columns stay truthful.
  }
  const spec = parseSpecJson(row.spec_json);
  const createdAt = Date.parse(row.created_at);
  const endedAt = row.ended_at ? Date.parse(row.ended_at) : null;
  return {
    id: row.id,
    spec,
    steps: snapshot?.steps ?? {},
    status: row.status as RunStatus,
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
    endedAt: snapshot?.endedAt ?? endedAt,
    definitionId: row.definition_id,
    definitionRevision: row.definition_revision,
    createdAtIso: row.created_at,
    updatedAtIso: row.updated_at,
    endedAtIso: row.ended_at,
  };
}

function parseSpecJson(raw: string): PipelineRun["spec"] {
  try {
    const parsed = JSON.parse(raw) as PipelineRun["spec"];
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // A corrupt row must not crash a read; the spec is immutable input, so an
    // unparseable one can only come from external tampering.
  }
  return { name: "", workingDirectory: "", steps: [] };
}

/** The initial pending run row, before any spawn (durable truth first). */
export interface WorkflowRunInsert {
  id: string;
  definition_id: string | null;
  definition_revision: number | null;
  name: string;
  spec_json: string;
  state_json: string;
  status: string;
  idempotency_key: string | null;
  createdAtIso: string;
  updatedAtIso: string;
}

/** Insert the initial pending run row (the durable truth, before any spawn). */
export function insertWorkflowRun(row: WorkflowRunInsert): void {
  queries
    .insertWorkflowRun(db)
    .run(
      row.id,
      row.definition_id,
      row.definition_revision,
      row.name,
      row.spec_json,
      row.state_json,
      row.status,
      row.idempotency_key,
      row.createdAtIso,
      row.updatedAtIso
    );
}

export function workflowRunSnapshotJson(run: PipelineRun): string {
  return JSON.stringify({
    id: run.id,
    steps: run.steps,
    status: run.status,
    createdAt: run.createdAt,
    endedAt: run.endedAt,
  });
}

/**
 * Mirror one executor snapshot in a single statement: state_json + status +
 * updated_at, with ended_at written only on the first terminal status. The
 * status CASE keeps a settled terminal row's status frozen — the executor
 * settles once anyway, this is the durable backstop.
 */
export function mirrorWorkflowRunSnapshot(
  run: PipelineRun,
  opts: { status: string; nowIso: string }
): void {
  queries
    .mirrorWorkflowRunSnapshot(db)
    .run(
      workflowRunSnapshotJson(run),
      opts.status,
      opts.nowIso,
      isTerminalRunStatus(opts.status) ? opts.nowIso : null,
      run.id
    );
}

export function getWorkflowRunRow(id: string): WorkflowRunRow | undefined {
  return queries.getWorkflowRun(db).get(id) as WorkflowRunRow | undefined;
}

export function getWorkflowRunByIdempotencyKey(
  key: string
): WorkflowRunRow | undefined {
  return queries.getWorkflowRunByIdempotencyKey(db).get(key) as
    WorkflowRunRow | undefined;
}

export interface WorkflowRunListPage {
  rows: WorkflowRunRow[];
  /** Offset of the next page, or null when this page is the last one. */
  nextOffset: number | null;
}

/** Bounded page of runs, newest first. Rows carry no spec_json. */
export function listWorkflowRunRows(
  limit: number,
  offset: number
): WorkflowRunListPage {
  // One extra row detects a following page without a second COUNT query.
  const rows = queries
    .listWorkflowRunsPage(db)
    .all(limit + 1, offset) as WorkflowRunRow[];
  const hasNext = rows.length > limit;
  const page = hasNext ? rows.slice(0, limit) : rows;
  return {
    rows: page,
    nextOffset: hasNext ? offset + limit : null,
  };
}

/**
 * Startup reconciliation (WF-055): turn every non-terminal persisted row into
 * `interrupted` (one statement, ended_at stamped on first terminal) and return
 * the reconciled run ids + their snapshot session ids, so the caller can stop
 * the already-launched workers in the background.
 */
export function reconcileInterruptedWorkflowRows(
  nowIso: string
): { runId: string; sessionIds: string[] }[] {
  const stale = queries.listNonTerminalWorkflowRuns(db).all() as Pick<
    WorkflowRunRow,
    "id" | "state_json"
  >[];
  if (stale.length === 0) return [];
  queries.reconcileInterruptedWorkflowRuns(db).run(nowIso, nowIso);
  return stale.map((row) => {
    let sessionIds: string[] = [];
    try {
      const snapshot = JSON.parse(row.state_json) as PipelineRun;
      if (snapshot && typeof snapshot === "object" && snapshot.steps) {
        sessionIds = Object.values(snapshot.steps)
          .filter((s) => s && typeof s.sessionId === "string")
          .map((s) => s.sessionId as string);
      }
    } catch {
      // A corrupt snapshot still reconciles; there are just no workers to stop.
    }
    return { runId: row.id, sessionIds };
  });
}

/** Step counts for a list summary, derived from the row's snapshot. */
export function stepCountsForRow(row: WorkflowRunRow) {
  try {
    const snapshot = JSON.parse(row.state_json) as PipelineRun;
    if (snapshot && typeof snapshot === "object" && snapshot.steps) {
      return countWorkflowSteps(snapshot.steps);
    }
  } catch {
    // Fall through to the empty counts below.
  }
  return countWorkflowSteps({});
}
