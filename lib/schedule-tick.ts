/**
 * Durable Tasks dispatch engine over `tasks` / `task_occurrences`.
 *
 * Per due task, ONE transaction materializes the occurrence as `dispatching`
 * and advances `next_run_at` (guarded update; 0 rows changed -> throw to roll
 * back) BEFORE any side effect runs. At most one `dispatching` row per task is
 * enforced by the partial unique index. Settlement is a CAS on
 * `status = 'dispatching'`. Unknown action kinds fail closed (never queue_prompt).
 */
import { randomUUID } from "node:crypto";
import { db } from "./db";
import { createTaskQueries } from "./db/queries/tasks";
import {
  SCHEDULE_MAX_CONCURRENT_TARGETS,
  SCHEDULE_TICK_MAX_DISPATCHES,
  type TaskAction,
} from "./schedule-contract";
import {
  actionFromTaskRecord,
  computeActionHash,
  nextRunAfterInstant,
  scheduleFromTaskRecord,
  type TaskRecord,
} from "./schedule-definition";
import {
  getTaskTargetHandler,
  isTargetAvailable,
  targetUnavailableSummary,
  type ScheduleDispatchDeps,
  type TaskExecuteResult,
} from "./schedule-targets";
import {
  applyOccurrenceOutcome,
  boundedSummary,
  executorErrorSummary,
  type OccurrenceOutcome,
} from "./schedule-progression";
import { validateTaskAction } from "./schedule-validation";
import { broadcastServerEvent } from "./server-events";

export type { ScheduleDispatchDeps } from "./schedule-targets";

const q = createTaskQueries();

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

class PlanAborted extends Error {}

export interface InsertOccurrenceArgs {
  id: string;
  taskId: string;
  version: number;
  scheduledFor: string;
  idempotencyKey: string | null;
  status: string;
  sessionId?: string | null;
  failureCode?: string | null;
  errorSummary?: string | null;
  actor: string;
  nowMs: number;
  started?: boolean;
}

export function insertOccurrence(args: InsertOccurrenceArgs): void {
  const t = iso(args.nowMs);
  q.insertOccurrence(db).run(
    args.id,
    args.taskId,
    args.version,
    args.scheduledFor,
    args.idempotencyKey,
    args.status,
    args.sessionId ?? null,
    args.failureCode ?? null,
    args.errorSummary ? boundedSummary(args.errorSummary) : null,
    args.actor,
    t,
    args.started ? t : null,
    args.status === "dispatching" ? null : t
  );
}

function advanceCadence(
  fresh: TaskRecord,
  dueMs: number,
  occurrenceId: string | null,
  nowMs: number
): void {
  const schedule = scheduleFromTaskRecord(fresh);
  if (!schedule) throw new PlanAborted();
  const next = nextRunAfterInstant(schedule, fresh.timezone, dueMs, nowMs);
  const res = q
    .advanceTaskCursor(db)
    .run(
      next,
      next !== null ? 1 : 0,
      occurrenceId,
      iso(nowMs),
      iso(nowMs),
      fresh.id,
      fresh.nextRunAt as string
    );
  if (res.changes === 0) throw new PlanAborted();
}

type PlanResult =
  | { kind: "planned"; outcome: PlannedExecution }
  | { kind: "duplicate" | "blocked" | "target-gone" }
  | {
      kind: "overlap" | "hash-mismatch" | "invalid-action";
      occurrenceId: string;
    };

export interface PlannedExecution {
  occurrenceId: string;
  action: TaskAction;
  scheduledFor: string;
}

function planBody(
  row: TaskRecord,
  dueMs: number,
  actor: string,
  nowMs: number
): PlanResult {
  const fresh = (q.getTask(db).get(row.id) as TaskRecord | undefined) ?? null;
  if (
    !fresh ||
    fresh.enabled !== 1 ||
    fresh.version !== row.version ||
    fresh.nextRunAt !== row.nextRunAt ||
    !fresh.nextRunAt
  ) {
    return { kind: "blocked" };
  }
  const scheduledFor = iso(dueMs);
  if (q.getOccurrenceByKey(db).get(fresh.id, scheduledFor)) {
    advanceCadence(fresh, dueMs, fresh.lastOccurrenceId, nowMs);
    return { kind: "duplicate" };
  }

  const action = actionFromTaskRecord(fresh);
  const handler = action ? getTaskTargetHandler(action.kind) : null;
  if (!action || !handler) {
    const occurrenceId = randomUUID();
    insertOccurrence({
      id: occurrenceId,
      taskId: fresh.id,
      version: fresh.version,
      scheduledFor,
      idempotencyKey: scheduledFor,
      status: "failed",
      failureCode: "INVALID_ACTION",
      errorSummary: "stored action is unknown or invalid — dispatch refused",
      actor,
      nowMs,
    });
    advanceCadence(fresh, dueMs, occurrenceId, nowMs);
    q.disableTaskWithError(db).run(
      "invalid action definition — task paused",
      iso(nowMs),
      fresh.id
    );
    return { kind: "invalid-action", occurrenceId };
  }

  if (
    fresh.actionHash !== null &&
    computeActionHash(action) !== fresh.actionHash
  ) {
    const occurrenceId = randomUUID();
    insertOccurrence({
      id: occurrenceId,
      taskId: fresh.id,
      version: fresh.version,
      scheduledFor,
      idempotencyKey: scheduledFor,
      status: "failed",
      sessionId: action.kind === "queue_prompt" ? action.sessionId : null,
      failureCode: "ACTION_HASH_MISMATCH",
      errorSummary: "stored action hash does not match the definition",
      actor,
      nowMs,
    });
    advanceCadence(fresh, dueMs, occurrenceId, nowMs);
    q.setTaskLastError(db).run(
      "action hash mismatch — dispatch blocked",
      iso(nowMs),
      fresh.id
    );
    return { kind: "hash-mismatch", occurrenceId };
  }

  // Target preflight runs only AFTER the hash-mismatch guard (and inside the
  // planning transaction on fresh state) so a tampered target_json pointing at
  // a missing target fails closed with ACTION_HASH_MISMATCH and zero effects
  // rather than silently disabling as target-gone. A genuine unchanged-action
  // missing target still disables with no occurrence row and no cadence write.
  if (!isTargetAvailable(action)) {
    q.disableTaskWithError(db).run(
      boundedSummary(targetUnavailableSummary(action)),
      iso(nowMs),
      fresh.id
    );
    return { kind: "target-gone" };
  }

  const active = q.getActiveOccurrenceForTask(db).get(fresh.id) as
    { id: string } | undefined;
  if (active) {
    const occurrenceId = randomUUID();
    insertOccurrence({
      id: occurrenceId,
      taskId: fresh.id,
      version: fresh.version,
      scheduledFor,
      idempotencyKey: scheduledFor,
      status: "skipped_overlap",
      sessionId: action.kind === "queue_prompt" ? action.sessionId : null,
      errorSummary: `overlap of in-flight occurrence ${active.id}`,
      actor,
      nowMs,
    });
    advanceCadence(fresh, dueMs, occurrenceId, nowMs);
    return { kind: "overlap", occurrenceId };
  }

  const occurrenceId = randomUUID();
  insertOccurrence({
    id: occurrenceId,
    taskId: fresh.id,
    version: fresh.version,
    scheduledFor,
    idempotencyKey: scheduledFor,
    status: "dispatching",
    sessionId: action.kind === "queue_prompt" ? action.sessionId : null,
    actor,
    nowMs,
    started: true,
  });
  advanceCadence(fresh, dueMs, occurrenceId, nowMs);
  return {
    kind: "planned",
    outcome: { occurrenceId, action, scheduledFor },
  };
}

function planOccurrence(
  row: TaskRecord,
  dueMs: number,
  actor: string,
  nowMs: number
): PlanResult {
  try {
    return db.transaction(() => planBody(row, dueMs, actor, nowMs))();
  } catch (err) {
    if (err instanceof PlanAborted) return { kind: "blocked" };
    throw err;
  }
}

/** Run a COMMITTED occurrence's side effect and settle by CAS. */
export async function executePlanned(
  row: TaskRecord,
  plan: PlannedExecution,
  deps: ScheduleDispatchDeps
): Promise<TaskExecuteResult> {
  const handler = getTaskTargetHandler(plan.action.kind);
  const validated = validateTaskAction(plan.action);
  let outcome: OccurrenceOutcome;
  if (!handler || !validated.ok || validated.value.kind !== plan.action.kind) {
    outcome = {
      status: "failed",
      failureCode: "INVALID_ACTION",
      errorSummary: "unknown or invalid action — refused",
      disableTask: true,
    };
  } else {
    try {
      outcome = await handler.execute(validated.value, {
        occurrenceId: plan.occurrenceId,
        deps,
      });
    } catch {
      outcome =
        plan.action.kind === "create_session"
          ? {
              status: "failed",
              failureCode: "RECOVERY_BLOCKED",
              errorSummary: executorErrorSummary("session creation failed"),
              disableTask: true,
            }
          : {
              status: "interrupted",
              failureCode: "EXECUTOR_FAILED",
              errorSummary: executorErrorSummary("executor failed"),
            };
    }
  }
  applyOccurrenceOutcome(
    row.id,
    plan.occurrenceId,
    outcome,
    deps.now?.() ?? Date.now()
  );
  console.log(
    `scheduler: task=${row.id} kind=${plan.action.kind} status=${outcome.status}${outcome.failureCode ? ` code=${outcome.failureCode}` : ""}`
  );
  return outcome as TaskExecuteResult;
}

export type DispatchOutcome =
  | "dispatched"
  | "duplicate"
  | "blocked"
  | "hash-mismatch"
  | "overlap"
  | "invalid-action"
  | "target-gone";

export async function dispatchInstant(
  row: TaskRecord,
  dueMs: number,
  actor: string,
  deps: ScheduleDispatchDeps,
  nowMs: number
): Promise<DispatchOutcome> {
  const result = planOccurrence(row, dueMs, actor, nowMs);
  if (result.kind !== "planned") {
    if (result.kind !== "duplicate" && result.kind !== "blocked") {
      broadcastServerEvent({ type: "task_changed", taskId: row.id });
    }
    return result.kind;
  }
  await executePlanned(row, result.outcome, deps);
  return "dispatched";
}

/** Record one bounded `missed` row for the startup downtime policy. */
export function recordMissedInstant(
  row: TaskRecord,
  dueMs: number,
  olderCount: number,
  nowMs: number,
  opts: { advance?: boolean; truncated?: boolean } = {}
): "recorded" | "duplicate" | "blocked" {
  const { advance = true, truncated = false } = opts;
  const olderLabel = `${olderCount}${truncated ? "+" : ""}`;
  try {
    const result = db.transaction(() => {
      const fresh =
        (q.getTask(db).get(row.id) as TaskRecord | undefined) ?? null;
      if (!fresh || fresh.nextRunAt !== row.nextRunAt)
        return "blocked" as const;
      const scheduledFor = iso(dueMs);
      const existing = q.getOccurrenceByKey(db).get(fresh.id, scheduledFor) as
        { id: string } | undefined;
      if (existing) {
        if (advance)
          advanceCadence(fresh, truncated ? nowMs : dueMs, existing.id, nowMs);
        return "duplicate" as const;
      }
      const occurrenceId = randomUUID();
      const action = actionFromTaskRecord(fresh);
      insertOccurrence({
        id: occurrenceId,
        taskId: fresh.id,
        version: fresh.version,
        scheduledFor,
        idempotencyKey: scheduledFor,
        status: "missed",
        sessionId: action?.kind === "queue_prompt" ? action.sessionId : null,
        errorSummary:
          olderCount > 0
            ? `missed ${olderLabel} older elapsed instant(s) during downtime`
            : "missed elapsed instant during downtime",
        actor: "recovery",
        nowMs,
      });
      if (advance) {
        advanceCadence(fresh, truncated ? nowMs : dueMs, occurrenceId, nowMs);
      }
      return "recorded" as const;
    })();
    if (result === "recorded") {
      broadcastServerEvent({ type: "task_changed", taskId: row.id });
    }
    return result;
  } catch (err) {
    if (err instanceof PlanAborted) return "blocked";
    throw err;
  }
}

export interface SchedulerTickResult {
  dueCount: number;
  dispatched: number;
  duplicates: number;
  blocked: number;
  hashMismatches: number;
  overlaps: number;
  targetGone: number;
  failures: number;
}

/** Bounded tick: <=50 due tasks, <=4 concurrent dispatches, per-row isolation. */
export async function runSchedulerTick(
  deps: ScheduleDispatchDeps
): Promise<SchedulerTickResult> {
  const nowMs = deps.now?.() ?? Date.now();
  const rows = q
    .listDueTasks(db)
    .all(iso(nowMs), SCHEDULE_TICK_MAX_DISPATCHES) as TaskRecord[];
  const stats: SchedulerTickResult = {
    dueCount: rows.length,
    dispatched: 0,
    duplicates: 0,
    blocked: 0,
    hashMismatches: 0,
    overlaps: 0,
    targetGone: 0,
    failures: 0,
  };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < rows.length) {
      const row = rows[next++];
      try {
        if (!row.nextRunAt) continue;
        const outcome = await dispatchInstant(
          row,
          Date.parse(row.nextRunAt),
          "scheduler",
          deps,
          nowMs
        );
        if (outcome === "dispatched") stats.dispatched++;
        else if (outcome === "duplicate") stats.duplicates++;
        else if (outcome === "blocked") stats.blocked++;
        else if (outcome === "hash-mismatch") stats.hashMismatches++;
        else if (outcome === "overlap") stats.overlaps++;
        else if (outcome === "target-gone") stats.targetGone++;
        else stats.failures++;
      } catch (err) {
        stats.failures++;
        console.error(`scheduler: task ${row.id} failed:`, boundedSummary(err));
      }
    }
  };
  const width = Math.min(SCHEDULE_MAX_CONCURRENT_TARGETS, rows.length) || 1;
  await Promise.all(Array.from({ length: width }, () => worker()));
  return stats;
}
