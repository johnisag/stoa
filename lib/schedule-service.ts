/**
 * Scheduled tasks v2 — the service layer over the additive definition model:
 * create / update / get / list for v2 bodies. Every legacy body keeps going
 * through lib/scheduler.ts unchanged; the routes dispatch between the two by
 * the presence of the v2 `action`/`schedule` fields. The per-session cap and
 * the internal-target hiding are the same ones the legacy path uses.
 */
import { randomUUID } from "crypto";
import { db, queries, type ScheduleRow } from "./db";
import {
  type ScheduleAction,
  type ScheduleActor,
  SCHEDULE_ACTORS,
  SCHEDULE_LIST_DEFAULT_LIMIT,
  SCHEDULE_LIST_MAX_LIMIT,
} from "./schedule-contract";
import {
  firstRunForDefinition,
  mergeScheduleUpdate,
  parseScheduleWriteBody,
  wireSchedule,
  type ScheduleWireDefinition,
} from "./schedule-definition";
import { getTargetHandler } from "./schedule-targets";
import {
  getSchedule,
  ScheduleValidationError,
  SCHEDULE_MAX_PER_SESSION,
} from "./scheduler";
import { ScheduleConflictError } from "./schedule-errors";
import { broadcastServerEvent } from "./server-events";

function fieldError(message: string): never {
  throw new ScheduleValidationError(message, 422, "INVALID_SCHEDULE");
}

/** 404 for an unknown or inaccessible target (§9). */
function requireAvailableTarget(action: ScheduleAction): void {
  const handler = getTargetHandler(action.kind);
  if (handler && !handler.preflight(action)) {
    throw new ScheduleValidationError(
      handler.unavailableSummary(action),
      404,
      "TARGET_UNAVAILABLE"
    );
  }
}

function capForSession(sessionId: string): void {
  const { n } = queries.countEnabledSchedulesForSession(db).get(sessionId) as {
    n: number;
  };
  if (n >= SCHEDULE_MAX_PER_SESSION) {
    throw new ScheduleValidationError(
      `too many active schedules for this session (max ${SCHEDULE_MAX_PER_SESSION}) — delete some first`,
      422,
      "INVALID_SCHEDULE"
    );
  }
}

function getRow(id: string): ScheduleRow | null {
  return (queries.getSchedule(db).get(id) as ScheduleRow | undefined) ?? null;
}

export interface CreateTaskOptions {
  /** Who created the task. The plain API route keeps "operator" except for the
   * fail-closed MCP marker; "assistant_proposal" is a HISTORICAL actor — kept
   * in the contract for legacy rows, no longer passed by any live caller. */
  actor?: ScheduleActor;
}

/** Create a v2 task. `nowMs` is injectable for tests. */
export function createScheduledTask(
  body: unknown,
  nowMs: number,
  opts: CreateTaskOptions = {}
): ScheduleWireDefinition {
  const actor =
    opts.actor === undefined
      ? "operator"
      : (SCHEDULE_ACTORS as readonly string[]).includes(opts.actor)
        ? opts.actor
        : "operator";
  const parsed = parseScheduleWriteBody(body, nowMs);
  requireAvailableTarget(parsed.action);
  // Agent-proposed tasks start paused whatever the request carried — enabling
  // one later is the separate human confirmation.
  const enabled =
    actor === "assistant_proposal" || actor === "mcp" ? false : parsed.enabled;
  if (enabled && parsed.sessionId) capForSession(parsed.sessionId);
  const nextRunAt = firstRunForDefinition(parsed, nowMs);
  const id = randomUUID();
  queries.createScheduleV2(db).run(
    id,
    parsed.name,
    // The legacy column is NOT NULL; non-prompt targets carry no session.
    parsed.sessionId ?? "",
    parsed.prompt,
    parsed.recurrence,
    nextRunAt,
    enabled ? 1 : 0,
    1,
    parsed.action.kind,
    parsed.targetJson,
    parsed.actionHash,
    parsed.schedule ? JSON.stringify(parsed.schedule) : null,
    parsed.timezone,
    parsed.missedPolicy,
    actor
  );
  broadcastServerEvent({ type: "schedule_changed", scheduleId: id });
  return wireSchedule(getRow(id) as ScheduleRow);
}

/**
 * Update a v2 task. A stale `version` in the body raises ScheduleConflictError
 * (409). Material changes bump the version and recompute next_run_at (SCH-003);
 * past occurrences never rewrite.
 */
export function updateScheduledTask(
  id: string,
  body: unknown,
  nowMs: number
): ScheduleWireDefinition {
  // getSchedule hides internal (server-owned) targets, same as the legacy read.
  const row = getSchedule(id);
  if (!row) throw new ScheduleValidationError("not found", 404);
  if (row.archived_at) {
    // Archive is the default removal: an archived task is hidden, paused and
    // never dispatched again — editing it back to life is refused.
    throw new ScheduleValidationError("task is archived", 409, "ARCHIVED");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    fieldError("body must be an object");
  }
  const requested = (body as { version?: unknown }).version;
  if (requested !== undefined) {
    if (typeof requested !== "number" || !Number.isInteger(requested)) {
      fieldError("version must be an integer");
    }
    if (requested !== row.version) {
      throw new ScheduleConflictError(
        "stale revision",
        row.version,
        row.updated_at
      );
    }
  }
  const merged = mergeScheduleUpdate(row, body, nowMs);
  if (
    merged.enabled &&
    merged.action.kind === "send_prompt" &&
    merged.action.sessionId !== row.session_id
  ) {
    requireAvailableTarget(merged.action);
    capForSession(merged.action.sessionId);
  }
  queries
    .updateScheduleDefinition(db)
    .run(
      merged.name,
      merged.sessionId ?? "",
      merged.prompt,
      merged.targetJson,
      merged.action.kind,
      merged.recurrence,
      merged.schedule ? JSON.stringify(merged.schedule) : null,
      merged.timezone,
      merged.missedPolicy,
      merged.nextRunAt ?? row.next_run_at,
      merged.actionHash,
      merged.version,
      merged.enabled ? 1 : 0,
      id
    );
  broadcastServerEvent({ type: "schedule_changed", scheduleId: id });
  return wireSchedule(getRow(id) as ScheduleRow);
}

/** One task by id (hidden for internal targets), wire-mapped. Archived tasks
 * stay readable by id — archive hides them from the list, not from history. */
export function getScheduleTask(id: string): ScheduleWireDefinition | null {
  const row = getSchedule(id);
  return row ? wireSchedule(row) : null;
}

export interface ScheduleListPage {
  schedules: ScheduleWireDefinition[];
  /** Offset of the next page, or null when this page is the last one. */
  nextOffset: number | null;
}

/** The bounded task list (enabled first, then soonest next-run), archived
 * tasks excluded, wire-mapped. One extra row detects a following page. */
export function listScheduleTasks(
  rawLimit?: number,
  offset = 0
): ScheduleListPage {
  const limit = Math.max(
    1,
    Math.min(
      Math.floor(rawLimit ?? SCHEDULE_LIST_DEFAULT_LIMIT),
      SCHEDULE_LIST_MAX_LIMIT
    )
  );
  // One extra row detects a following page without a second COUNT query.
  const rows = queries
    .listSchedulesPage(db)
    .all(limit + 1, offset) as ScheduleRow[];
  const hasNext = rows.length > limit;
  const page = (hasNext ? rows.slice(0, limit) : rows)
    // Internal (server-owned) targets stay hidden, same as the legacy read.
    .filter((row) => getSchedule(row.id) !== null);
  return {
    schedules: page.map(wireSchedule),
    nextOffset: hasNext ? offset + limit : null,
  };
}
