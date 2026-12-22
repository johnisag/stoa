/**
 * Startup recovery (docs/v3 §7.4, SCH-030…034) — runs BEFORE any new dispatch:
 *
 * 1. Reconcile in-flight occurrences (dispatching / waiting_approval / running)
 *    against exact persisted lease ownership, expire stale leases and resolve
 *    per target kind. send_prompt's queue is transient, so an interrupted
 *    dispatch becomes `interrupted` — never silent delivery, never a blind
 *    duplicate. A side effect that may have happened with no recoverable
 *    identity blocks further occurrences and requests inspection (V3-10 kinds).
 *
 * 2. Apply the missed policy to elapsed-but-unfired instants. `skip` keeps the
 *    one-jump behavior: one `missed` record plus a bounded count of older
 *    instants, then the next FUTURE instant — no backlog replay.
 *    `catchup_once` dispatches only the latest missed instant and only within
 *    15 minutes; older ones coalesce into one record. No automatic retry.
 */
import { db, queries, type ScheduleRow, type ScheduleRunRow } from "./db";
import {
  CATCHUP_ONCE_MAX_AGE_MINUTES,
  isScheduleRunTerminal,
} from "./schedule-contract";
import { SCHEDULE_LIST_LIMIT } from "./scheduler";
import { actionFromRow, elapsedInstants } from "./schedule-definition";
import {
  handlerForScheduleRow,
  type ScheduleDispatchDeps,
  type ScheduleExecuteResult,
} from "./schedule-targets";
import {
  boundedSummary,
  dispatchInstant,
  leaseOwner,
  parseLease,
  recordMissedInstant,
} from "./schedule-tick";
import { notifyAttention } from "./schedule-progression";

export interface RecoveryResult {
  /** In-flight occurrences resolved by their kind's recovery. */
  resolved: number;
  /** Tasks blocked for inspection (ambiguous side effect, no identity). */
  quarantined: number;
  /** Missed records written (skip policy + catch-up overflow). */
  missed: number;
  /** catchup_once dispatches that actually ran. */
  caughtUp: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

type InFlightResolution = "resolved" | "quarantined";

/** Resolve one active occurrence through its target's canonical recovery rules. */
function resolveInFlightRun(
  run: ScheduleRunRow,
  nowMs: number,
  deps: ScheduleDispatchDeps
): InFlightResolution {
  const row =
    (queries.getSchedule(db).get(run.schedule_id) as ScheduleRow | undefined) ??
    null;
  const action = row ? actionFromRow(row) : null;
  const handler = row && action ? handlerForScheduleRow(row) : null;
  const lease = parseLease(run.dispatch_lease_json);
  const leaseOwned =
    lease !== null &&
    lease.owner === leaseOwner() &&
    Date.parse(lease.expiresAt) > nowMs;
  let outcome: ScheduleExecuteResult | null =
    handler && action ? handler.recover(run, action, leaseOwned, deps) : null;
  if (!outcome) {
    outcome = {
      status: "failed",
      failureCode: "RECOVERY_BLOCKED",
      errorSummary: "no recoverable identity for the launch",
    };
  }
  queries.resolveActiveScheduleRun(db).run(
    outcome.status,
    outcome.failureCode ?? null,
    outcome.errorSummary ? boundedSummary(outcome.errorSummary) : null,
    outcome.sessionId ?? null,
    outcome.runId ?? null,
    outcome.turnId ?? null,
    // Only a terminal transition ends the occurrence (a turn that came
    // back `waiting_approval` is still open).
    isScheduleRunTerminal(outcome.status) ? iso(nowMs) : null,
    run.id
  );
  let resolution: InFlightResolution = "resolved";
  if (
    outcome.status === "failed" &&
    outcome.failureCode === "RECOVERY_BLOCKED"
  ) {
    // SCH-033: a side effect may have happened with no exact identity —
    // block further occurrences of this task and request inspection.
    queries
      .disableScheduleWithError(db)
      .run("recovery ambiguous — blocked for inspection", row!.id);
    resolution = "quarantined";
  } else if (outcome.status === "interrupted" && row) {
    queries
      .setScheduleLastError(db)
      .run("interrupted: dispatch did not settle", row.id);
  }
  console.log(
    `scheduler-recovery: schedule=${run.schedule_id} occurrence=${run.id} status=${outcome.status}${outcome.failureCode ? ` code=${outcome.failureCode}` : ""}`
  );
  // interrupted / failed are §8 attention statuses; resolved work is quiet.
  if (outcome.status === "interrupted" || outcome.status === "failed") {
    void notifyAttention(run.schedule_id, run.id, outcome.status);
  }
  return resolution;
}

/** Expire a wedged dispatch during uptime, before the next due dispatch. The
 * target's own recovery handler decides whether exact state is recoverable or
 * the task must be quarantined; this pass never blindly retries the launch. */
export function expireStaleDispatchLeases(
  nowMs: number,
  deps: ScheduleDispatchDeps
): number {
  let expired = 0;
  const active = queries.listActiveScheduleRuns(db).all() as ScheduleRunRow[];
  for (const run of active) {
    if (run.status !== "dispatching") continue;
    const lease = parseLease(run.dispatch_lease_json);
    if (lease && Date.parse(lease.expiresAt) > nowMs) continue;
    resolveInFlightRun(run, nowMs, deps);
    expired++;
  }
  return expired;
}

/** Reconcile every in-flight occurrence left by the previous process. */
function reconcileInFlight(
  nowMs: number,
  deps: ScheduleDispatchDeps
): {
  resolved: number;
  quarantined: number;
} {
  let resolved = 0;
  let quarantined = 0;
  const active = queries.listActiveScheduleRuns(db).all() as ScheduleRunRow[];
  for (const run of active) {
    if (resolveInFlightRun(run, nowMs, deps) === "quarantined") quarantined++;
    else resolved++;
  }
  return { resolved, quarantined };
}

/** Apply the missed policy to every enabled task whose next instant has passed. */
async function applyMissedPolicies(
  deps: ScheduleDispatchDeps,
  nowMs: number
): Promise<{ missed: number; caughtUp: number }> {
  let missed = 0;
  let caughtUp = 0;
  // Bounded to the same list cap as every other schedule surface; anything
  // beyond simply waits for the next tick.
  const elapsed = queries
    .listDueSchedules(db)
    .all(iso(nowMs), SCHEDULE_LIST_LIMIT) as ScheduleRow[];
  for (const row of elapsed) {
    const dueMs = Date.parse(row.next_run_at);
    if (Number.isNaN(dueMs) || dueMs > nowMs) continue;
    const { latestMs, older, truncated } = elapsedInstants(row, nowMs);
    if (latestMs === null) continue;

    if (
      row.missed_policy === "catchup_once" &&
      nowMs - latestMs <= CATCHUP_ONCE_MAX_AGE_MINUTES * 60_000
    ) {
      // Coalesce the OLDER instants into one record first (no advance — the
      // dispatch below owns the cadence jump), then dispatch the latest.
      if (older > 0) {
        if (
          recordMissedInstant(row, dueMs, older, "recovery", nowMs, {
            advance: false,
            truncated,
          }) === "recorded"
        ) {
          missed++;
        }
      }
      const outcome = await dispatchInstant(
        row,
        latestMs,
        "recovery",
        deps,
        nowMs
      );
      if (outcome === "dispatched") caughtUp++;
      continue;
    }

    // skip policy (and catch-up outside the window): one missed record for the
    // latest elapsed instant + the bounded coalesced count, then the next
    // future instant. A spent one-shot is disabled by the advance itself.
    const outcome = recordMissedInstant(
      row,
      latestMs,
      older,
      "recovery",
      nowMs,
      {
        advance: true,
        truncated,
      }
    );
    if (outcome === "recorded") missed++;
  }
  return { missed, caughtUp };
}

/** The full startup pass. Awaited by the lifecycle before the first tick. */
export async function recoverSchedulesAtStartup(
  deps: ScheduleDispatchDeps
): Promise<RecoveryResult> {
  const nowMs = deps.now?.() ?? Date.now();
  const { resolved, quarantined } = reconcileInFlight(nowMs, deps);
  const { missed, caughtUp } = await applyMissedPolicies(deps, nowMs);
  if (resolved + quarantined + missed > 0) {
    console.log(
      `scheduler-recovery: resolved=${resolved} quarantined=${quarantined} missed=${missed} caughtUp=${caughtUp}`
    );
  }
  return { resolved, quarantined, missed, caughtUp };
}
