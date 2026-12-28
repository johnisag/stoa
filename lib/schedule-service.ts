/**
 * Durable Tasks service layer over `tasks` via `createTaskQueries`.
 * Create, update (PATCH), pause, resume, delete, get, list.
 *
 * Invariants:
 *  - Two target kinds, four schedule rule kinds (IANA zones for daily/weekly).
 *  - Pause stops future timer fires and NEVER kills a session or active run.
 *  - Resume re-arms the next FUTURE instant without replaying backlog.
 *  - Stale `version` -> 409 REVISION_CONFLICT; material edits bump version.
 */
import { randomUUID } from "node:crypto";
import { db } from "./db";
import { createTaskQueries } from "./db/queries/tasks";
import type {
  TaskAction,
  TaskDefinition,
  TaskMissedPolicy,
} from "./schedule-contract";
import { TASK_MAX_PER_SESSION } from "./schedule-contract";
import {
  actionFromTaskRecord,
  computeActionHash,
  firstRunForSchedule,
  scheduleFromTaskRecord,
  wireTask,
  type TaskRecord,
} from "./schedule-definition";
import { parseTaskCreate, parseTaskPatch } from "./schedule-validation";
import {
  isTargetAvailable,
  targetUnavailableSummary,
} from "./schedule-targets";
import {
  ScheduleConflictError,
  ScheduleValidationError,
} from "./schedule-errors";
import { broadcastServerEvent } from "./server-events";

const q = createTaskQueries();

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function fieldError(message: string): never {
  throw new ScheduleValidationError(message, 422, "INVALID_SCHEDULE");
}

function requireRow(id: string): TaskRecord {
  const row = (q.getTask(db).get(id) as TaskRecord | undefined) ?? null;
  if (!row) throw new ScheduleValidationError("task not found", 404);
  return row;
}

function checkVersion(row: TaskRecord, requested: unknown): void {
  if (requested === undefined || requested === null) return;
  if (typeof requested !== "number" || !Number.isInteger(requested)) {
    fieldError("version must be an integer");
  }
  if (requested !== row.version) {
    throw new ScheduleConflictError(
      "stale revision",
      row.version,
      row.updatedAt
    );
  }
}

function requireAvailableTarget(action: TaskAction): void {
  if (!isTargetAvailable(action)) {
    throw new ScheduleValidationError(
      targetUnavailableSummary(action),
      404,
      "TARGET_UNAVAILABLE"
    );
  }
}

function capPromptTasks(sessionId: string): void {
  const { n } = q.countEnabledPromptTasksForSession(db).get(sessionId) as {
    n: number;
  };
  if (n >= TASK_MAX_PER_SESSION) {
    fieldError(
      `too many active tasks for this session (max ${TASK_MAX_PER_SESSION})`
    );
  }
}

function notifyTaskChanged(taskId: string): void {
  broadcastServerEvent({ type: "task_changed", taskId });
}

function requireWire(row: TaskRecord): TaskDefinition {
  const wire = wireTask(row);
  if (!wire) fieldError("stored task definition is invalid");
  return wire;
}

export function createTask(body: unknown, nowMs = Date.now()): TaskDefinition {
  const parsed = parseTaskCreate(body, nowMs);
  if (!parsed.ok) fieldError(parsed.error);
  const fields = parsed.value;
  requireAvailableTarget(fields.action);
  if (fields.enabled && fields.action.kind === "queue_prompt") {
    capPromptTasks(fields.action.sessionId);
  }
  const nextRunAt = firstRunForSchedule(
    fields.schedule,
    fields.timezone,
    nowMs
  );
  const enabled = fields.enabled && nextRunAt !== null;
  const id = randomUUID();
  q.insertTask(db).run(
    id,
    fields.name,
    enabled ? 1 : 0,
    1,
    fields.action.kind,
    JSON.stringify(fields.action),
    computeActionHash(fields.action),
    JSON.stringify(fields.schedule),
    fields.timezone,
    fields.missedPolicy,
    nextRunAt,
    iso(nowMs),
    iso(nowMs)
  );
  notifyTaskChanged(id);
  return requireWire(requireRow(id));
}

export function updateTask(
  id: string,
  body: unknown,
  nowMs = Date.now()
): TaskDefinition {
  const row = requireRow(id);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    fieldError("body must be an object");
  }
  checkVersion(row, (body as { version?: unknown }).version);
  const currentAction = actionFromTaskRecord(row);
  const currentSchedule = scheduleFromTaskRecord(row);
  if (!currentAction || !currentSchedule) {
    fieldError("stored task definition is invalid");
  }
  const merged = parseTaskPatch(
    {
      name: row.name,
      enabled: row.enabled === 1,
      action: currentAction,
      schedule: currentSchedule,
      timezone: row.timezone,
      missedPolicy: row.missedPolicy as TaskMissedPolicy,
    },
    body,
    nowMs
  );
  if (!merged.ok) fieldError(merged.error);
  const next = merged.value;

  if (next.enabled && (row.enabled !== 1 || next.actionChanged)) {
    requireAvailableTarget(next.action);
  }
  if (
    next.enabled &&
    next.action.kind === "queue_prompt" &&
    (row.enabled !== 1 ||
      currentAction.kind !== "queue_prompt" ||
      next.action.sessionId !== currentAction.sessionId)
  ) {
    capPromptTasks(next.action.sessionId);
  }

  let nextRunAt = row.nextRunAt;
  if (next.scheduleChanged || (next.enabled && row.enabled !== 1)) {
    nextRunAt = firstRunForSchedule(next.schedule, next.timezone, nowMs);
  }
  const enabled = next.enabled && nextRunAt !== null;

  q.updateTaskDefinition(db).run(
    next.name,
    enabled ? 1 : 0,
    next.action.kind,
    JSON.stringify(next.action),
    computeActionHash(next.action),
    JSON.stringify(next.schedule),
    next.timezone,
    next.missedPolicy,
    nextRunAt,
    next.actionChanged || next.scheduleChanged ? row.version + 1 : row.version,
    iso(nowMs),
    id
  );
  notifyTaskChanged(id);
  return requireWire(requireRow(id));
}

export function pauseTask(
  id: string,
  nowMs = Date.now(),
  version?: number
): TaskDefinition {
  const row = requireRow(id);
  checkVersion(row, version);
  q.pauseTask(db).run(iso(nowMs), id);
  notifyTaskChanged(id);
  return requireWire(requireRow(id));
}

export function resumeTask(
  id: string,
  nowMs = Date.now(),
  version?: number
): TaskDefinition {
  const row = requireRow(id);
  checkVersion(row, version);
  const rule = scheduleFromTaskRecord(row);
  const action = actionFromTaskRecord(row);
  if (!rule || !action) fieldError("stored task definition is invalid");
  requireAvailableTarget(action);
  if (row.enabled !== 1 && action.kind === "queue_prompt") {
    capPromptTasks(action.sessionId);
  }
  const nextRunAt = firstRunForSchedule(rule, row.timezone, nowMs);
  q.resumeTask(db).run(nextRunAt !== null ? 1 : 0, nextRunAt, iso(nowMs), id);
  notifyTaskChanged(id);
  return requireWire(requireRow(id));
}

/** Permanently removes task AND its occurrence history. */
export function deleteTask(id: string): boolean {
  return db.transaction(() => {
    q.deleteOccurrencesForTask(db).run(id);
    const changes = q.deleteTask(db).run(id).changes;
    if (changes > 0) notifyTaskChanged(id);
    return changes > 0;
  })();
}

export function getTask(id: string): TaskDefinition | null {
  const row = (q.getTask(db).get(id) as TaskRecord | undefined) ?? null;
  return row ? wireTask(row) : null;
}

export function listTasks(
  rawLimit?: number,
  offset = 0
): { tasks: TaskDefinition[]; nextOffset: number | null } {
  const limit = Math.max(1, Math.min(Math.floor(rawLimit ?? 50), 100));
  const safeOffset = Math.max(0, Math.floor(offset));
  const rows = q.listTasksPage(db).all(limit + 1, safeOffset) as TaskRecord[];
  const hasNext = rows.length > limit;
  return {
    tasks: (hasNext ? rows.slice(0, limit) : rows)
      .map(wireTask)
      .filter((t): t is TaskDefinition => t !== null),
    nextOffset: hasNext ? safeOffset + limit : null,
  };
}

/**
 * Orphan cleanup for a hard-deleted session: deletes its `queue_prompt` tasks and
 * their occurrences. Exported through the lib/scheduler.ts facade and covered by
 * tests, but NOT wired into session deletion today — a deleted session's prompt
 * tasks survive until the next scheduler tick disables them as target-missing.
 */
export function deleteTasksForSession(sessionId: string): number {
  return db.transaction(() => {
    const rows = q.listPromptTaskIdsForSession(db).all(sessionId) as Array<{
      id: string;
    }>;
    for (const r of rows) q.deleteOccurrencesForTask(db).run(r.id);
    return q.deletePromptTasksForSession(db).run(sessionId).changes;
  })();
}

export { isTargetAvailable, targetUnavailableSummary };
