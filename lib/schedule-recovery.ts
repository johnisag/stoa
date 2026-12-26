/**
 * Conservative startup recovery for Durable Tasks.
 * Runs BEFORE new fires (`startScheduler` awaits the boot promise).
 *
 *  - `queue_prompt` in-flight -> `interrupted` (never blindly re-sent).
 *  - `create_session` in-flight -> `delivered` ONLY if exact occurrence
 *    provenance (`sessions.task_occurrence_id`) proves the session exists;
 *    otherwise `failed` (`RECOVERY_BLOCKED`) + task paused (`enabled = 0`).
 *  - Unknown action kind -> failed closed + paused.
 *  - Downtime `skip` -> one `missed` row + jump to next future instant;
 *    `catchup_once` -> only latest missed instant <= 15 min old runs once,
 *    older ones coalesced into one `missed` row. Never an unbounded backlog.
 */
import { db } from "./db";
import { createTaskQueries } from "./db/queries/tasks";
import {
  CATCHUP_ONCE_MAX_AGE_MINUTES,
  SCHEDULE_MISSED_PROBE_CAP,
} from "./schedule-contract";
import {
  elapsedInstants,
  scheduleFromTaskRecord,
  type TaskRecord,
  type TaskOccurrenceRecord,
} from "./schedule-definition";
import type { ScheduleDispatchDeps } from "./schedule-targets";
import {
  applyOccurrenceOutcome,
  type OccurrenceOutcome,
} from "./schedule-progression";
import { dispatchInstant, recordMissedInstant } from "./schedule-tick";
import { broadcastServerEvent } from "./server-events";

const q = createTaskQueries();

export interface RecoveryResult {
  resolved: number;
  quarantined: number;
  missed: number;
  caughtUp: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function settleInFlight(
  occ: TaskOccurrenceRecord,
  nowMs: number
): { applied: boolean; quarantined: boolean } {
  const task =
    (q.getTask(db).get(occ.taskId) as TaskRecord | undefined) ?? null;
  if (!task) return { applied: false, quarantined: false };

  let outcome: OccurrenceOutcome;
  if (task.actionKind === "queue_prompt") {
    outcome = {
      status: "interrupted",
      failureCode: "INTERRUPTED",
      sessionId: occ.sessionId,
      errorSummary:
        "server restarted during dispatch; prompt queue is transient",
    };
  } else if (task.actionKind === "create_session") {
    const proven = q.getSessionByOccurrenceId(db).get(occ.id) as
      { id: string } | undefined;
    outcome = proven
      ? { status: "delivered", sessionId: proven.id }
      : {
          status: "failed",
          failureCode: "RECOVERY_BLOCKED",
          errorSummary:
            "a session may have been created; no exact occurrence provenance — blocked for inspection",
          disableTask: true,
        };
  } else {
    outcome = {
      status: "failed",
      failureCode: "RECOVERY_BLOCKED",
      errorSummary: "unknown action kind — blocked for inspection",
      disableTask: true,
    };
  }

  const applied = applyOccurrenceOutcome(task.id, occ.id, outcome, nowMs);
  if (!applied) return { applied: false, quarantined: false };
  broadcastServerEvent({
    type: "task_changed",
    taskId: task.id,
    occurrenceId: occ.id,
  });
  console.log(
    `scheduler-recovery: task=${task.id} occurrence=${occ.id} status=${outcome.status}${outcome.failureCode ? ` code=${outcome.failureCode}` : ""}`
  );
  return {
    applied: true,
    quarantined: outcome.failureCode === "RECOVERY_BLOCKED",
  };
}

/** Startup: settle every `dispatching` row left by the previous process. */
function reconcileInFlight(nowMs: number): {
  resolved: number;
  quarantined: number;
} {
  let resolved = 0;
  let quarantined = 0;
  const active = q.listActiveOccurrences(db).all() as TaskOccurrenceRecord[];
  for (const occ of active) {
    const r = settleInFlight(occ, nowMs);
    if (r.applied) {
      if (r.quarantined) quarantined++;
      else resolved++;
    }
  }
  return { resolved, quarantined };
}

async function applyMissedPolicies(
  deps: ScheduleDispatchDeps,
  nowMs: number
): Promise<{ missed: number; caughtUp: number }> {
  let missed = 0;
  let caughtUp = 0;
  const due = q.listDueTasks(db).all(iso(nowMs), 500) as TaskRecord[];
  for (const row of due) {
    if (!row.nextRunAt) continue;
    const dueMs = Date.parse(row.nextRunAt);
    if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;
    const schedule = scheduleFromTaskRecord(row);
    if (!schedule) {
      q.disableTaskWithError(db).run(
        "stored schedule rule is invalid",
        iso(nowMs),
        row.id
      );
      continue;
    }
    const { latestMs, older, truncated } = elapsedInstants(
      schedule,
      row.timezone,
      row.nextRunAt,
      nowMs,
      SCHEDULE_MISSED_PROBE_CAP
    );
    if (latestMs === null) continue;

    if (
      row.missedPolicy === "catchup_once" &&
      !truncated &&
      nowMs - latestMs <= CATCHUP_ONCE_MAX_AGE_MINUTES * 60_000
    ) {
      if (older > 0) {
        if (
          recordMissedInstant(row, dueMs, older, nowMs, { advance: false }) ===
          "recorded"
        ) {
          missed++;
        }
      }
      if (
        (await dispatchInstant(row, latestMs, "recovery", deps, nowMs)) ===
        "dispatched"
      ) {
        caughtUp++;
      }
      continue;
    }

    if (
      recordMissedInstant(row, latestMs, older, nowMs, {
        advance: true,
        truncated,
      }) === "recorded"
    ) {
      missed++;
    }
  }
  return { missed, caughtUp };
}

/** Full startup pass. Awaited by the lifecycle before the first tick. */
export async function recoverSchedulesAtStartup(
  deps: ScheduleDispatchDeps
): Promise<RecoveryResult> {
  const nowMs = deps.now?.() ?? Date.now();
  const { resolved, quarantined } = reconcileInFlight(nowMs);
  const { missed, caughtUp } = await applyMissedPolicies(deps, nowMs);
  if (resolved + quarantined + missed + caughtUp > 0) {
    console.log(
      `scheduler-recovery: resolved=${resolved} quarantined=${quarantined} missed=${missed} caughtUp=${caughtUp}`
    );
  }
  return { resolved, quarantined, missed, caughtUp };
}

export { recoverSchedulesAtStartup as recoverTasksAtStartup };
