/**
 * Manual Run now and immutable occurrence history for Durable Tasks.
 *
 * Run now (`POST /api/tasks/[id]/run`):
 *  - Creates ONE manual `dispatching` occurrence at the current
 *    version with actor "operator" and an idempotency key (body `idempotencyKey`
 *    or fresh `manual-<uuid>`), committed BEFORE any side effect.
 *  - Works while PAUSED without changing `enabled`, `next_run_at` or `version`.
 *  - Refuses overlap with an active occurrence of the same task (409
 *    OVERLAP_CONFLICT with `activeOccurrenceId`), writing NO row.
 *  - Same `idempotencyKey` retry returns the existing row (`created: false`)
 *    without target preflight or side effects, even if target later died.
 *  - Tampered `target_json` (`actionHash` mismatch) never executes: commits ONE
 *    terminal failed `ACTION_HASH_MISMATCH` occurrence and runs no side effect.
 */
import { randomUUID } from "node:crypto";
import { db } from "./db";
import { createTaskQueries } from "./db/queries/tasks";
import type {
  TaskOccurrence,
  TaskOccurrenceListResponse,
} from "./schedule-contract";
import {
  SCHEDULE_LIST_DEFAULT_LIMIT,
  SCHEDULE_LIST_MAX_LIMIT,
} from "./schedule-contract";
import {
  actionFromTaskRecord,
  computeActionHash,
  wireOccurrence,
  type TaskRecord,
} from "./schedule-definition";
import { enqueuePrompt, listQueue } from "./prompt-queue";
import {
  getTaskTargetHandler,
  isTargetAvailable,
  targetUnavailableSummary,
  type ScheduleDispatchDeps,
} from "./schedule-targets";
import { executePlanned, insertOccurrence } from "./schedule-tick";
import { broadcastServerEvent } from "./server-events";
import {
  ScheduleConflictError,
  ScheduleOverlapError,
  ScheduleValidationError,
} from "./schedule-errors";

const q = createTaskQueries();

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function fieldError(message: string): never {
  throw new ScheduleValidationError(message, 422, "INVALID_SCHEDULE");
}

function realDeps(nowMs?: number): ScheduleDispatchDeps {
  return {
    enqueuePrompt: (sessionId, prompt) => {
      enqueuePrompt(sessionId, prompt);
    },
    isQueued: (sessionId, prompt) => listQueue(sessionId).includes(prompt),
    ...(nowMs !== undefined ? { now: () => nowMs } : {}),
  };
}

function parseIdempotencyKey(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") {
    return `manual-${randomUUID()}`;
  }
  if (typeof raw !== "string") fieldError("idempotencyKey must be a string");
  const key = raw.trim();
  if (key.length < 1 || key.length > 128) {
    fieldError("idempotencyKey must be 1..128 characters");
  }
  return key;
}

export interface RunTaskNowOptions {
  idempotencyKey?: unknown;
  version?: unknown;
  nowMs?: number;
  deps?: Partial<ScheduleDispatchDeps>;
}

function occurrenceResult(
  occurrenceId: string,
  created: boolean
): { occurrence: TaskOccurrence; created: boolean } {
  const finalRow = q.getOccurrence(db).get(occurrenceId) as
    Parameters<typeof wireOccurrence>[0] | undefined;
  const wire = finalRow ? wireOccurrence(finalRow) : null;
  if (!wire) throw new ScheduleValidationError("occurrence not found", 404);
  return { occurrence: wire, created };
}

export async function runTaskNow(
  id: string,
  opts: RunTaskNowOptions = {}
): Promise<{ occurrence: TaskOccurrence; created: boolean }> {
  const nowMs = opts.nowMs ?? Date.now();
  const row = (q.getTask(db).get(id) as TaskRecord | undefined) ?? null;
  if (!row) throw new ScheduleValidationError("task not found", 404);

  if (opts.version !== undefined && opts.version !== null) {
    if (typeof opts.version !== "number" || !Number.isInteger(opts.version)) {
      fieldError("version must be an integer");
    }
    if (opts.version !== row.version) {
      throw new ScheduleConflictError(
        "stale revision",
        row.version,
        row.updatedAt
      );
    }
  }

  const key = parseIdempotencyKey(opts.idempotencyKey);

  // Replay of a committed manual run never re-preflights target availability or
  // executes effects: the target session/project may have died or been deleted
  // since the original run. Version conflict rules above still apply; brand-new
  // runs (no matching key) preflight target availability inside the transaction
  // AFTER the hash-mismatch guard.
  const replay = q.getOccurrenceByKey(db).get(row.id, key) as
    { id: string } | undefined;
  if (replay) return occurrenceResult(replay.id, false);

  const action = actionFromTaskRecord(row);
  if (!action || !getTaskTargetHandler(action.kind)) {
    fieldError("task action is unknown or invalid");
  }

  const planned = db.transaction(() => {
    const fresh = (q.getTask(db).get(id) as TaskRecord | undefined) ?? null;
    if (!fresh) throw new ScheduleValidationError("task not found", 404);

    const existing = q.getOccurrenceByKey(db).get(fresh.id, key) as
      { id: string } | undefined;
    if (existing) return { created: false as const, occurrenceId: existing.id };

    const active = q.getActiveOccurrenceForTask(db).get(fresh.id) as
      { id: string } | undefined;
    if (active) {
      throw new ScheduleOverlapError(
        "an occurrence of this task is already active",
        active.id
      );
    }

    const maxRow = q.getMaxScheduledForForTask(db).get(fresh.id) as {
      maxScheduledFor: string | null;
    };
    let scheduledMs = nowMs;
    if (maxRow?.maxScheduledFor) {
      const maxMs = Date.parse(maxRow.maxScheduledFor);
      if (Number.isFinite(maxMs) && maxMs >= scheduledMs)
        scheduledMs = maxMs + 1;
    }
    const scheduledFor = iso(scheduledMs);

    // Fail closed on tampered stored target just like timer dispatch: record ONE
    // terminal failed occurrence, never run the handler or touch cadence/enabled.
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
        idempotencyKey: key,
        status: "failed",
        sessionId: action.kind === "queue_prompt" ? action.sessionId : null,
        failureCode: "ACTION_HASH_MISMATCH",
        errorSummary: "stored action hash does not match the definition",
        actor: "operator",
        nowMs,
      });
      q.touchTaskLastRun(db).run(
        occurrenceId,
        iso(nowMs),
        iso(nowMs),
        fresh.id
      );
      q.setTaskLastError(db).run(
        "action hash mismatch — dispatch blocked",
        iso(nowMs),
        fresh.id
      );
      return {
        created: true as const,
        occurrenceId,
        scheduledFor,
        dispatch: false as const,
      };
    }

    // New runs preflight target availability only AFTER the hash-mismatch guard
    // so a tampered sessionId/projectId to a missing target still records one
    // failed ACTION_HASH_MISMATCH row with zero effects rather than 404ing early.
    if (!isTargetAvailable(action)) {
      throw new ScheduleValidationError(
        targetUnavailableSummary(action),
        404,
        "TARGET_UNAVAILABLE"
      );
    }

    const occurrenceId = randomUUID();
    insertOccurrence({
      id: occurrenceId,
      taskId: fresh.id,
      version: fresh.version,
      scheduledFor,
      idempotencyKey: key,
      status: "dispatching",
      sessionId: action.kind === "queue_prompt" ? action.sessionId : null,
      actor: "operator",
      nowMs,
      started: true,
    });
    q.touchTaskLastRun(db).run(occurrenceId, iso(nowMs), iso(nowMs), fresh.id);
    return {
      created: true as const,
      occurrenceId,
      scheduledFor,
      dispatch: true as const,
    };
  })();

  if (planned.created) {
    if (planned.dispatch) {
      await executePlanned(
        row,
        {
          occurrenceId: planned.occurrenceId,
          action,
          scheduledFor: planned.scheduledFor,
        },
        { ...realDeps(opts.nowMs), ...opts.deps }
      );
    } else {
      broadcastServerEvent({
        type: "task_changed",
        taskId: id,
        occurrenceId: planned.occurrenceId,
      });
    }
  }

  return occurrenceResult(planned.occurrenceId, planned.created);
}

export function listTaskOccurrences(
  id: string,
  rawLimit?: number,
  offset = 0
): TaskOccurrenceListResponse {
  if (!q.getTask(db).get(id)) {
    throw new ScheduleValidationError("task not found", 404);
  }
  const limit = Math.max(
    1,
    Math.min(
      Math.floor(rawLimit ?? SCHEDULE_LIST_DEFAULT_LIMIT),
      SCHEDULE_LIST_MAX_LIMIT
    )
  );
  const safeOffset = Math.max(0, Math.floor(offset));
  const rows = q
    .listOccurrencesPage(db)
    .all(id, limit + 1, safeOffset) as Parameters<typeof wireOccurrence>[0][];
  const hasNext = rows.length > limit;
  return {
    occurrences: (hasNext ? rows.slice(0, limit) : rows)
      .map(wireOccurrence)
      .filter((o): o is TaskOccurrence => o !== null),
    nextOffset: hasNext ? safeOffset + limit : null,
  };
}
