/**
 * Legacy schedule row helpers shared by the schedules API and MCP tools.
 * Live v2 execution belongs to lib/schedule-tick.ts and its guarded queries;
 * this module handles creation, lookup, deletion, and legacy enable/disable.
 *
 * Thin shell over the prepared statements in lib/db/queries/; id/validation +
 * caps live here (the DB layer stays pure SQL), mirroring lib/notes.ts.
 */

import { randomUUID } from "crypto";
import { db, queries, type ScheduleRow, type Session } from "./db";
import { normalizeRecurrence, nextOccurrence } from "./dispatch/recurrence";
import { isInteractiveSessionRole } from "./session-role";
import {
  ScheduleValidationError,
  ScheduleConflictError,
} from "./schedule-errors";

export { ScheduleValidationError, ScheduleConflictError };

/** Max schedule name length — a short label. */
export const SCHEDULE_NAME_MAX_LENGTH = 256;
/** Max prompt length — a task seed, bounded per row. */
export const SCHEDULE_PROMPT_MAX_LENGTH = 20_000;
/** Max rows returned by a list. */
export const SCHEDULE_LIST_LIMIT = 500;
/** Max ENABLED schedules targeting one session — a circuit breaker so a runaway
 * caller can't pile hundreds of due schedules onto a single session's queue. */
export const SCHEDULE_MAX_PER_SESSION = 100;

/** A validation failure (the API route maps this to a 400). See
 * lib/schedule-errors.ts for the class — re-exported here for legacy callers. */

/** Validate + normalize the prompt: a non-empty string within the cap. Pure. */
export function validateSchedulePrompt(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ScheduleValidationError("prompt must be a string");
  }
  const prompt = raw.trim();
  if (!prompt) throw new ScheduleValidationError("prompt is required");
  if (prompt.length > SCHEDULE_PROMPT_MAX_LENGTH) {
    throw new ScheduleValidationError(
      `prompt exceeds ${SCHEDULE_PROMPT_MAX_LENGTH} characters`
    );
  }
  return prompt;
}

/** Validate + normalize the name: a trimmed string within the cap (empty ok). */
export function normalizeScheduleName(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw !== "string") {
    throw new ScheduleValidationError("name must be a string");
  }
  const name = raw.trim();
  if (name.length > SCHEDULE_NAME_MAX_LENGTH) {
    throw new ScheduleValidationError(
      `name exceeds ${SCHEDULE_NAME_MAX_LENGTH} characters`
    );
  }
  return name;
}

/** Normalize an optional `runAt` to an ISO string. Accepts an ISO/parseable date
 * string; rejects an unparseable one. Pure → unit-tested. */
export function normalizeRunAt(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "string") {
    throw new ScheduleValidationError("runAt must be an ISO date string");
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new ScheduleValidationError("runAt is not a valid date");
  }
  return new Date(ms).toISOString();
}

/**
 * The first fire time for a new schedule. Pure → unit-tested.
 *  - An explicit `runAt` is used as-is, EXCEPT a recurring schedule whose runAt is
 *    already in the past first fires at the next future occurrence on that anchor's
 *    grid (so "daily starting <a past 9am>" first fires at the next 9am, not
 *    immediately on create). A one-shot with a past runAt DOES fire ASAP — that's
 *    the intent of "run once at <a time that has passed>".
 *  - With no runAt, a RECURRING schedule first fires one interval from now (so
 *    "daily" doesn't fire instantly on create); a ONE-SHOT fires next tick.
 */
export function computeFirstRunAt(
  recurrence: string | null,
  runAt: string | null,
  nowMs: number
): string {
  if (runAt) {
    if (recurrence && Date.parse(runAt) <= nowMs) {
      return nextOccurrence(recurrence, runAt, nowMs) ?? runAt;
    }
    return runAt;
  }
  const nowIso = new Date(nowMs).toISOString();
  if (recurrence) {
    // nextOccurrence advances from `nowIso` by one interval (> now).
    return nextOccurrence(recurrence, nowIso, nowMs) ?? nowIso;
  }
  return nowIso;
}

/**
 * The next_run_at after a fire, or null when the schedule should stop (a one-shot,
 * or a recurrence whose next occurrence can't be computed). Anchored to the row's
 * CURRENT next_run_at (not `nowMs`) so the cadence doesn't drift by tick latency.
 * Pure → unit-tested.
 */
export function computeNextRunAfterFire(
  recurrence: string | null,
  currentNextRunAt: string,
  nowMs: number
): string | null {
  if (!normalizeRecurrence(recurrence)) return null; // one-shot → stop
  return nextOccurrence(recurrence, currentNextRunAt, nowMs);
}

function getTargetSession(sessionId: string): Session | null {
  return (queries.getSession(db).get(sessionId) as Session | undefined) ?? null;
}

function getInteractiveSession(sessionId: string): Session | null {
  const session = getTargetSession(sessionId);
  return session && isInteractiveSessionRole(session) ? session : null;
}

function getScheduleRow(id: string): ScheduleRow | null {
  return (queries.getSchedule(db).get(id) as ScheduleRow | undefined) ?? null;
}

function hasInternalScheduleTarget(row: ScheduleRow): boolean {
  const session = getTargetSession(row.session_id);
  return session !== null && !isInteractiveSessionRole(session);
}

/** Create a schedule. Validates, requires the target session to exist, computes
 * the first fire time, and stores the row. */
export function createSchedule(input: {
  name?: unknown;
  sessionId: unknown;
  prompt: unknown;
  recurrence?: unknown;
  runAt?: unknown;
  nowMs?: number;
}): ScheduleRow {
  const name = normalizeScheduleName(input.name);
  if (typeof input.sessionId !== "string" || !input.sessionId.trim()) {
    throw new ScheduleValidationError("sessionId is required");
  }
  const sessionId = input.sessionId.trim();
  const prompt = validateSchedulePrompt(input.prompt);
  const recurrence = normalizeRecurrence(input.recurrence);
  const runAt = normalizeRunAt(input.runAt);
  if (!getInteractiveSession(sessionId)) {
    throw new ScheduleValidationError(`no session with id "${sessionId}"`);
  }
  const { n } = queries.countEnabledSchedulesForSession(db).get(sessionId) as {
    n: number;
  };
  if (n >= SCHEDULE_MAX_PER_SESSION) {
    throw new ScheduleValidationError(
      `too many active schedules for this session (max ${SCHEDULE_MAX_PER_SESSION}) — delete some first`
    );
  }
  const nowMs = input.nowMs ?? Date.now();
  const nextRunAt = computeFirstRunAt(recurrence, runAt, nowMs);
  const id = randomUUID();
  queries
    .createSchedule(db)
    .run(id, name, sessionId, prompt, recurrence, nextRunAt, 1);
  return queries.getSchedule(db).get(id) as ScheduleRow;
}

/** Read one schedule by id, or null. */
export function getSchedule(id: string): ScheduleRow | null {
  const row = getScheduleRow(id);
  return row && !hasInternalScheduleTarget(row) ? row : null;
}

/** Enable/disable a schedule. Returns the updated row, or null when it's gone. */
export function setScheduleEnabled(
  id: string,
  enabled: boolean
): ScheduleRow | null {
  const row = getScheduleRow(id);
  if (!row) return null;
  if (hasInternalScheduleTarget(row)) {
    if (row.enabled === 1) queries.setScheduleEnabled(db).run(0, id);
    return null;
  }
  queries.setScheduleEnabled(db).run(enabled ? 1 : 0, id);
  return getSchedule(id);
}

/** Delete a schedule. Returns true when a row was removed. */
export function deleteSchedule(id: string): boolean {
  if (!getSchedule(id)) return false;
  return queries.deleteSchedule(db).run(id).changes > 0;
}

/** Delete every schedule targeting a session — orphan cleanup when the session
 * is hard-deleted. schedules has no FK on session_id (the tick disables an
 * orphan as an app-level fallback), so a hard delete must remove them here;
 * otherwise a deleted session leaves dead rows that only ever get disabled.
 * Returns the number of rows removed. */
export function deleteSchedulesForSession(sessionId: string): number {
  return queries.deleteSchedulesForSession(db).run(sessionId).changes;
}
