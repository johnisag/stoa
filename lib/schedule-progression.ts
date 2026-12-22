/**
 * Long-running occurrence progression (docs/v3 §6.4/§7.2): assistant turns and
 * workflow runs stay open past their launch, so the tick reconciles every
 * active occurrence of those kinds against its canonical state — the assistant
 * turn, or the workflow run view. The distinct terminal meanings never
 * collapse: a delivered prompt is not a completed turn, and a workflow is
 * `succeeded` only from its own accepted `succeeded` status.
 */
import { db, queries, type ScheduleRow, type ScheduleRunRow } from "./db";
import { isScheduleRunTerminal } from "./schedule-contract";
import { actionFromRow } from "./schedule-definition";
import {
  isLongRunningKind,
  targetService,
  type ScheduleDispatchDeps,
  type ScheduleExecuteResult,
} from "./schedule-targets";
import { notifyScheduleOccurrence } from "./schedule-notifications";
import { broadcastServerEvent } from "./server-events";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Bounded safe diagnostic: one line, capped — never a prompt body. */
export function boundedSummary(raw: unknown, max = 200): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? "");
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * The §8 attention push (waiting_approval / failed / interrupted / missed —
 * every other status stays quiet). A push failure must never break a dispatch
 * or a tick.
 */
export async function notifyAttention(
  scheduleId: string,
  occurrenceId: string,
  status: string
): Promise<void> {
  try {
    const row = queries.getSchedule(db).get(scheduleId) as
      ScheduleRow | undefined;
    if (!row) return;
    await notifyScheduleOccurrence({
      scheduleId,
      scheduleName: row.name,
      occurrenceId,
      status,
    });
  } catch (err) {
    console.warn(
      `scheduler: schedule=${scheduleId} occurrence=${occurrenceId} push failed:`,
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Persist one executor outcome onto its occurrence: the guarded terminal
 * transition (an already-terminal row — e.g. canceled while we ran — is never
 * rewritten; COALESCE keeps links the executor did not supply), the task-level
 * error/disable mirror, the id-only invalidation, the §8 push, and one bounded
 * log line (ids and status only, never a prompt body).
 */
export async function applyOccurrenceOutcome(
  row: ScheduleRow,
  occurrenceId: string,
  outcome: ScheduleExecuteResult,
  opts: {
    source?: "scheduler" | "progression" | "operator";
    durationMs?: number;
  } = {}
): Promise<ScheduleExecuteResult> {
  const summary = outcome.errorSummary
    ? boundedSummary(outcome.errorSummary)
    : null;
  queries.resolveActiveScheduleRun(db).run(
    outcome.status,
    outcome.failureCode ?? null,
    summary,
    outcome.sessionId ?? null,
    outcome.runId ?? null,
    outcome.turnId ?? null,
    // An occurrence still in flight (launched, awaiting approval) has not
    // ended — the end time belongs to its terminal transition only.
    isScheduleRunTerminal(outcome.status) ? iso(Date.now()) : null,
    occurrenceId
  );
  if (outcome.disableTaskWithError) {
    // A permanently broken target (deleted/drifted/invalid workflow, et al):
    // pause dispatch with the bounded diagnostic.
    queries
      .disableScheduleWithError(db)
      .run(
        boundedSummary(outcome.disableTaskWithError) || "target unavailable",
        row.id
      );
  } else if (outcome.status === "failed" || outcome.status === "interrupted") {
    queries
      .setScheduleLastError(db)
      .run(`${outcome.status}: ${outcome.failureCode ?? "unknown"}`, row.id);
  }
  broadcastServerEvent({
    type: "schedule_changed",
    scheduleId: row.id,
    occurrenceId,
  });
  await notifyAttention(row.id, occurrenceId, outcome.status);
  const prefix =
    opts.source === "progression"
      ? "scheduler-progression"
      : opts.source === "operator"
        ? "scheduler-cancel"
        : "scheduler";
  const duration =
    opts.durationMs !== undefined ? ` durationMs=${opts.durationMs}` : "";
  console.log(
    `${prefix}: schedule=${row.id} occurrence=${occurrenceId} kind=${row.action_kind} status=${outcome.status}${duration}${outcome.failureCode ? ` code=${outcome.failureCode}` : ""}`
  );
  return outcome;
}

/** Map one active long-running occurrence to its canonical state. Returns the
 * new outcome, or null while the canonical work is still in flight (or the
 * occurrence is not a reconcilable long-running one). */
async function canonicalOutcome(
  run: ScheduleRunRow,
  row: ScheduleRow,
  deps: ScheduleDispatchDeps
): Promise<ScheduleExecuteResult | null> {
  if (!isLongRunningKind(row.action_kind)) return null;
  const action = actionFromRow(row);
  if (!action) return null;
  if (action.kind === "assistant_turn") {
    if (!run.turn_id) return null; // still dispatching — startup recovery owns it
    const turn = targetService(deps, "getAssistantTurn")(
      action.conversationId,
      run.turn_id
    );
    if (!turn) return null;
    switch (turn.status) {
      case "completed":
        return { status: "completed", turnId: turn.id };
      case "needs_approval":
        return { status: "waiting_approval", turnId: turn.id };
      case "failed":
        return {
          status: "failed",
          failureCode: "EXECUTOR_FAILED",
          turnId: turn.id,
          errorSummary: "assistant turn failed",
        };
      case "canceled":
        return {
          status: "canceled",
          turnId: turn.id,
          errorSummary: "assistant turn was canceled",
        };
      case "generating":
        return null; // still running
    }
  }
  if (action.kind === "start_workflow") {
    if (!run.run_id) return null;
    const view = targetService(deps, "getWorkflowRunView")(run.run_id);
    if (!view) return null;
    if (view.status === "succeeded") {
      return { status: "succeeded", runId: view.id };
    }
    if (
      view.status === "failed" ||
      view.status === "partial" ||
      view.status === "canceled" ||
      view.status === "interrupted"
    ) {
      return {
        status: "failed",
        failureCode: "EXECUTOR_FAILED",
        runId: view.id,
        errorSummary: `workflow run ${view.id} ${view.status}`,
      };
    }
    return null; // pending / running — still in flight
  }
  return null;
}

/**
 * Reconcile ONE active occurrence against its canonical state. Returns true
 * when the occurrence moved (resolved + task mirror + push + broadcast).
 */
export async function reconcileScheduleOccurrence(
  run: ScheduleRunRow,
  row: ScheduleRow,
  deps: ScheduleDispatchDeps
): Promise<boolean> {
  if (run.status !== "running" && run.status !== "waiting_approval") {
    return false; // dispatching windows are reconciled by lease recovery
  }
  const outcome = await canonicalOutcome(run, row, deps);
  if (!outcome || outcome.status === run.status) return false;
  await applyOccurrenceOutcome(row, run.id, outcome, {
    source: "progression",
  });
  return true;
}

/**
 * Reconcile every active occurrence of a long-running kind. Called by the
 * scheduler tick each pass; startup recovery reconciles through the handlers'
 * own `recover` instead.
 */
export async function reconcileLongRunningOccurrences(
  deps: ScheduleDispatchDeps
): Promise<number> {
  let updated = 0;
  const active = queries.listActiveScheduleRuns(db).all() as ScheduleRunRow[];
  for (const run of active) {
    try {
      const row = queries.getSchedule(db).get(run.schedule_id) as
        ScheduleRow | undefined;
      if (!row) continue;
      if (!isLongRunningKind(row.action_kind)) continue;
      if (await reconcileScheduleOccurrence(run, row, deps)) updated++;
    } catch (err) {
      // One bad occurrence must not abort the pass.
      console.error(`scheduler-progression: occurrence=${run.id} failed:`, err);
    }
  }
  return updated;
}
