/**
 * The scheduler dispatch engine (docs/v3 §7.2, SCH-010…014): at most 50 due
 * dispatches per tick in nextRunAt order, at most 4 concurrent async target
 * calls, and ONE SQLite transaction per dispatch that verifies enabled state,
 * version, action hash, the due instant, overlap and the unique occurrence
 * key, inserts the occurrence + lease and advances the cadence BEFORE any side
 * effect. A duplicate tick or retry with the same occurrence key can never
 * create a second occurrence (SCH-012); once a side effect is possible the
 * recovery rules apply instead of firing again (SCH-013).
 */
import { randomUUID } from "crypto";
import { db, queries, type ScheduleRow, type ScheduleRunRow } from "./db";
import {
  type ScheduleAction,
  SCHEDULE_DISPATCH_LEASE_MS,
  SCHEDULE_MAX_CONCURRENT_TARGETS,
  SCHEDULE_TICK_MAX_DISPATCHES,
} from "./schedule-contract";
import {
  actionFromRow,
  computeActionHash,
  definitionSnapshotJson,
  nextRunAfterInstant,
} from "./schedule-definition";
import {
  handlerForScheduleRow,
  type ScheduleDispatchDeps,
  type ScheduleExecuteResult,
} from "./schedule-targets";
import {
  applyOccurrenceOutcome,
  boundedSummary,
  notifyAttention,
  reconcileLongRunningOccurrences,
} from "./schedule-progression";
import { broadcastServerEvent } from "./server-events";

export type { ScheduleDispatchDeps } from "./schedule-targets";
/** Re-exported for the recovery module (its historical import path). */
export { boundedSummary };

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

interface DispatchLease {
  owner: string;
  expiresAt: string;
}

/** The dispatch-lease owner identity of THIS process (exact persisted
 * ownership for startup recovery). */
export function leaseOwner(): string {
  return `scheduler-${process.pid}`;
}

function newLease(nowMs: number): string {
  const lease: DispatchLease = {
    owner: leaseOwner(),
    expiresAt: iso(nowMs + SCHEDULE_DISPATCH_LEASE_MS),
  };
  return JSON.stringify(lease);
}

export function parseLease(raw: string | null): DispatchLease | null {
  if (!raw) return null;
  try {
    const lease = JSON.parse(raw) as Partial<DispatchLease>;
    return typeof lease.owner === "string" &&
      typeof lease.expiresAt === "string"
      ? { owner: lease.owner, expiresAt: lease.expiresAt }
      : null;
  } catch {
    return null;
  }
}

/** Thrown inside the planning transaction to roll it back when the guarded
 * cadence update wins zero rows (a concurrent writer moved the row). */
class PlanAborted extends Error {}

type PlanResult =
  | {
      kind: "planned";
      plan: {
        occurrenceId: string;
        action: ScheduleAction;
        scheduledFor: string;
      };
    }
  | { kind: "duplicate" | "blocked" }
  // Terminal occurrences written synchronously: the dispatch is blocked, the
  // instant is consumed and the failure is recorded.
  | { kind: "hash-mismatch"; occurrenceId: string }
  | { kind: "overlap"; occurrenceId: string };

/** Insert a terminal occurrence (missed / skipped_overlap / failed) directly. */
function insertTerminalRun(
  row: ScheduleRow,
  action: ScheduleAction,
  scheduledFor: string,
  idempotencyKey: string,
  status: string,
  opts: {
    failureCode?: string | null;
    errorSummary?: string | null;
    actor: string;
    nowMs: number;
  }
): string {
  const id = randomUUID();
  queries
    .insertScheduleRun(db)
    .run(
      id,
      row.id,
      row.version,
      definitionSnapshotJson(row, action),
      scheduledFor,
      idempotencyKey,
      status,
      null,
      action.kind === "send_prompt" ? action.sessionId : null,
      null,
      null,
      row.action_hash,
      opts.failureCode ?? null,
      opts.errorSummary ?? null,
      opts.actor,
      iso(opts.nowMs),
      iso(opts.nowMs),
      iso(opts.nowMs)
    );
  return id;
}

/** Advance the cadence past the due instant (v2 rule or legacy math), guarded
 * on the exact next_run_at we planned from; a spent rule disables the row. */
function advanceCadence(
  row: ScheduleRow,
  dueMs: number,
  occurrenceId: string | null,
  nowMs: number
): void {
  const next = nextRunAfterInstant(row, dueMs, nowMs);
  const res =
    next !== null
      ? queries
          .advanceScheduleGuarded(db)
          .run(iso(nowMs), next, occurrenceId, row.id, row.next_run_at)
      : queries
          .markScheduleFiredOnceGuarded(db)
          .run(iso(nowMs), occurrenceId, row.id, row.next_run_at);
  if (res.changes === 0) throw new PlanAborted();
}

/** THE pre-side-effect transaction body (SCH-011): verify, insert occurrence +
 * lease, advance cadence. Only a "planned" result may touch a target. */
function planBody(
  row: ScheduleRow,
  dueMs: number,
  actor: string,
  nowMs: number
): PlanResult {
  const fresh =
    (queries.getSchedule(db).get(row.id) as ScheduleRow | undefined) ?? null;
  if (
    !fresh ||
    fresh.enabled !== 1 ||
    fresh.version !== row.version ||
    fresh.next_run_at !== row.next_run_at
  ) {
    return { kind: "blocked" };
  }
  const action = actionFromRow(fresh);
  if (!action) return { kind: "blocked" };
  const scheduledFor = iso(dueMs);
  const idempotencyKey = scheduledFor;

  // Unique (schedule, occurrence key): a duplicate tick or retry never creates
  // a second occurrence. Consume the instant so the row cannot churn; an
  // in-flight occurrence keeps its own lease.
  const existing = queries
    .getScheduleRunByKey(db)
    .get(fresh.id, idempotencyKey) as ScheduleRunRow | undefined;
  if (existing) {
    advanceCadence(fresh, dueMs, existing.id, nowMs);
    return { kind: "duplicate" };
  }

  // Action-hash re-check before any side effect (v2 rows; migrated legacy rows
  // carry no hash and keep their legacy semantics).
  if (
    fresh.action_hash !== null &&
    computeActionHash(action) !== fresh.action_hash
  ) {
    const occurrenceId = insertTerminalRun(
      fresh,
      action,
      scheduledFor,
      idempotencyKey,
      "failed",
      {
        failureCode: "ACTION_HASH_MISMATCH",
        errorSummary: "stored action hash does not match the definition",
        actor,
        nowMs,
      }
    );
    advanceCadence(fresh, dueMs, occurrenceId, nowMs);
    queries
      .setScheduleLastError(db)
      .run("action hash mismatch — dispatch blocked", fresh.id);
    return { kind: "hash-mismatch", occurrenceId };
  }

  // Overlap (SCH-020): a previous occurrence still dispatching / waiting /
  // running. Persist the skip, link it, advance.
  const active = queries.listActiveScheduleRunsForSchedule(db).get(fresh.id) as
    ScheduleRunRow | undefined;
  if (active) {
    const occurrenceId = insertTerminalRun(
      fresh,
      action,
      scheduledFor,
      idempotencyKey,
      "skipped_overlap",
      {
        errorSummary: `overlap of in-flight occurrence ${active.id}`,
        actor,
        nowMs,
      }
    );
    advanceCadence(fresh, dueMs, occurrenceId, nowMs);
    return { kind: "overlap", occurrenceId };
  }

  const occurrenceId = randomUUID();
  queries
    .insertScheduleRun(db)
    .run(
      occurrenceId,
      fresh.id,
      fresh.version,
      definitionSnapshotJson(fresh, action),
      scheduledFor,
      idempotencyKey,
      "dispatching",
      newLease(nowMs),
      action.kind === "send_prompt" ? action.sessionId : null,
      null,
      null,
      fresh.action_hash,
      null,
      null,
      actor,
      iso(nowMs),
      iso(nowMs),
      null
    );
  advanceCadence(fresh, dueMs, occurrenceId, nowMs);
  return { kind: "planned", plan: { occurrenceId, action, scheduledFor } };
}

function planOccurrence(
  row: ScheduleRow,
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

/**
 * Execute one PLANNED occurrence and resolve it in the ledger. Shared by the
 * tick's dispatchInstant and by a manual Run now — the occurrence row (with
 * its lease) is already committed; only the target call and its resolution
 * happen here.
 */
export async function executePlanned(
  row: ScheduleRow,
  plan: { occurrenceId: string; action: ScheduleAction; scheduledFor: string },
  actor: string,
  deps: ScheduleDispatchDeps
): Promise<ScheduleExecuteResult> {
  const handler = handlerForScheduleRow(row);
  const startedAt = Date.now();
  let outcome: ScheduleExecuteResult;
  try {
    outcome = await handler.execute(plan.action, {
      occurrenceId: plan.occurrenceId,
      scheduledFor: plan.scheduledFor,
      deps,
    });
  } catch (err) {
    // A throw here may mean the side effect already happened — recovery rules,
    // never a blind re-fire (SCH-013 / SCH-033).
    outcome = {
      status: "interrupted",
      failureCode: "EXECUTOR_FAILED",
      errorSummary: boundedSummary(err) || "executor failed",
    };
  }
  const durationMs = Date.now() - startedAt;
  return applyOccurrenceOutcome(row, plan.occurrenceId, outcome, {
    durationMs,
  });
}

/** One dispatch attempt for one due instant: plan, execute, resolve. Shared by
 * the tick and by recovery's catch-up dispatch. */
export type DispatchOutcome =
  | "dispatched"
  | "duplicate"
  | "blocked"
  | "hash-mismatch"
  | "overlap"
  | "target-gone";

export async function dispatchInstant(
  row: ScheduleRow,
  dueMs: number,
  actor: string,
  deps: ScheduleDispatchDeps,
  nowMs: number
): Promise<DispatchOutcome> {
  const handler = handlerForScheduleRow(row);
  const probeAction = actionFromRow(row);
  if (!probeAction) return "blocked";

  // Target availability BEFORE the transaction — the legacy missing-session
  // disable (a deleted session never returns), now with a bounded diagnostic.
  if (!handler.preflight(probeAction, deps)) {
    queries
      .disableScheduleWithError(db)
      .run(
        boundedSummary(handler.unavailableSummary(probeAction)) ||
          "target unavailable",
        row.id
      );
    broadcastServerEvent({ type: "schedule_changed", scheduleId: row.id });
    console.log(
      `scheduler: schedule=${row.id} kind=${handler.kind} status=disabled code=TARGET_UNAVAILABLE`
    );
    return "target-gone";
  }

  const result = planOccurrence(row, dueMs, actor, nowMs);
  if (result.kind !== "planned") {
    if (result.kind === "overlap" || result.kind === "hash-mismatch") {
      broadcastServerEvent({ type: "schedule_changed", scheduleId: row.id });
      console.log(
        result.kind === "overlap"
          ? `scheduler: schedule=${row.id} kind=${handler.kind} status=skipped_overlap code=OVERLAP_CONFLICT`
          : `scheduler: schedule=${row.id} kind=${handler.kind} status=failed code=ACTION_HASH_MISMATCH`
      );
      if (result.kind === "hash-mismatch") {
        // A failed occurrence is one of the §8 attention statuses.
        await notifyAttention(row.id, result.occurrenceId, "failed");
      }
    }
    return result.kind;
  }

  await executePlanned(row, result.plan, actor, deps);
  return "dispatched";
}

/** Record one elapsed-but-unfired instant as `missed` (the skip policy and the
 * catch-up overflow), link it and — unless `advance` is false (the coalesced
 * overflow record beside a catch-up dispatch) — advance past it. `truncated`
 * anchors the advance at `nowMs` instead of the (cap-limited) instant, so a
 * cap-hit outage still lands in the future and can never replay a backlog.
 * Idempotent on the key. */
export function recordMissedInstant(
  row: ScheduleRow,
  dueMs: number,
  olderCount: number,
  actor: string,
  nowMs: number,
  opts: { advance?: boolean; truncated?: boolean } = {}
): "recorded" | "duplicate" | "blocked" {
  const { advance = true, truncated = false } = opts;
  const advanceFromMs = truncated ? nowMs : dueMs;
  const olderLabel = `${olderCount}${truncated ? "+" : ""}`;
  let recordedId: string | null = null;
  try {
    const result = db.transaction(() => {
      const fresh =
        (queries.getSchedule(db).get(row.id) as ScheduleRow | undefined) ??
        null;
      if (!fresh || fresh.next_run_at !== row.next_run_at)
        return "blocked" as const;
      const action = actionFromRow(fresh);
      if (!action) return "blocked" as const;
      const scheduledFor = iso(dueMs);
      const existing = queries
        .getScheduleRunByKey(db)
        .get(fresh.id, scheduledFor) as ScheduleRunRow | undefined;
      if (existing) {
        if (advance) advanceCadence(fresh, advanceFromMs, existing.id, nowMs);
        return "duplicate" as const;
      }
      const occurrenceId = insertTerminalRun(
        fresh,
        action,
        scheduledFor,
        scheduledFor,
        "missed",
        {
          errorSummary:
            olderCount > 0
              ? `missed ${olderLabel} older elapsed instant(s) during downtime`
              : "missed: elapsed instant outside the selected policy",
          actor,
          nowMs,
        }
      );
      if (advance) advanceCadence(fresh, advanceFromMs, occurrenceId, nowMs);
      recordedId = occurrenceId;
      return "recorded" as const;
    })();
    if (result === "recorded") {
      broadcastServerEvent({ type: "schedule_changed", scheduleId: row.id });
      console.log(
        `scheduler-recovery: schedule=${row.id} status=missed${olderCount > 0 ? ` olderCoalesced=${olderLabel}` : ""}`
      );
    }
    return result;
  } catch (err) {
    if (err instanceof PlanAborted) return "blocked";
    throw err;
  } finally {
    // A missed occurrence is one of the §8 attention statuses (fire-and-forget:
    // the recovery pass must not await the push).
    if (recordedId !== null) {
      void notifyAttention(row.id, recordedId, "missed");
    }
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

/** The scheduler tick (SCH-010): ≤50 due rows in nextRunAt order, ≤4
 * concurrent target calls. Each row plans its own transaction; a bad row must
 * not abort the rest. After the due batch, the active occurrences of
 * long-running kinds are reconciled against their canonical state. */
export async function runSchedulerTick(
  deps: ScheduleDispatchDeps
): Promise<SchedulerTickResult> {
  const nowMs = deps.now?.() ?? Date.now();
  const rows = queries
    .listDueSchedules(db)
    .all(iso(nowMs), SCHEDULE_TICK_MAX_DISPATCHES) as ScheduleRow[];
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
        const outcome = await dispatchInstant(
          row,
          Date.parse(row.next_run_at),
          "scheduler",
          deps,
          nowMs
        );
        if (outcome === "dispatched") stats.dispatched++;
        else if (outcome === "duplicate") stats.duplicates++;
        else if (outcome === "blocked") stats.blocked++;
        else if (outcome === "hash-mismatch") stats.hashMismatches++;
        else if (outcome === "overlap") stats.overlaps++;
        else stats.targetGone++;
      } catch (err) {
        stats.failures++;
        console.error(`scheduler: schedule ${row.id} failed:`, err);
      }
    }
  };
  const width = Math.min(SCHEDULE_MAX_CONCURRENT_TARGETS, rows.length) || 1;
  await Promise.all(Array.from({ length: width }, () => worker()));
  // Assistant turns and workflow runs settle out of band: walk the active
  // occurrences of those kinds and mirror their canonical state.
  try {
    await reconcileLongRunningOccurrences(deps);
  } catch (err) {
    console.error("scheduler: occurrence progression failed:", err);
  }
  return stats;
}
