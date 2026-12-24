/**
 * Scheduled tasks v2 — the definition model (docs/v3 §6.2/§6.3): canonical
 * action serialization + SHA-256 hashing, write-body validation for the
 * additive API, the row→wire mapping and the unified cadence math (v2 rules
 * through lib/schedule-rules.ts, legacy recurrence through the existing
 * fixed-interval helpers in lib/scheduler.ts). Pure with respect to the DB:
 * target-existence checks live in the service layer, so every helper here is
 * unit-testable without a database.
 */
import { createHash } from "crypto";
import type { ScheduleRow, ScheduleRunRow } from "./db/types";
import {
  type ScheduleAction,
  type ScheduleActionKind,
  type ScheduleActor,
  type ScheduleMissedPolicy,
  type ScheduleOccurrence,
  SCHEDULE_ACTION_KINDS,
  SCHEDULE_MISSED_POLICIES,
  SCHEDULE_MISSED_PROBE_CAP,
  SCHEDULE_RULE_JSON_MAX_BYTES,
  SCHEDULE_TARGET_JSON_MAX_BYTES,
} from "./schedule-contract";
import {
  isValidTimeZone,
  nextRunAt as nextRuleRunAt,
  validateScheduleRule,
  type StoaSchedule,
} from "./schedule-rules";
import {
  computeFirstRunAt,
  computeNextRunAfterFire,
  SCHEDULE_NAME_MAX_LENGTH,
} from "./scheduler";
import { elapsedOccurrences, normalizeRecurrence } from "./dispatch/recurrence";
import { ScheduleValidationError } from "./schedule-errors";
import { getTargetHandler } from "./schedule-targets";

/** The additive API shape: every legacy row field (MCP reads those) plus the
 * v2 camel-case fields. `enabled` stays the legacy 0|1 number. */
export type ScheduleWireDefinition = ScheduleRow & {
  action: ScheduleAction;
  schedule: StoaSchedule | null;
  actionHash: string | null;
  timezone: string | null;
  missedPolicy: ScheduleMissedPolicy;
  /** Null while the task is paused. */
  nextRunAt: string | null;
  lastOccurrenceId: string | null;
  lastOccurrenceStatus?: ScheduleOccurrence["status"] | null;
  lastError: string | null;
  actor: ScheduleActor;
  createdAt: string;
  updatedAt: string;
};

/** A validated v2 write body, ready to persist. */
export interface ParsedScheduleDefinition {
  name: string;
  enabled: boolean;
  action: ScheduleAction;
  /** Denormalized send_prompt columns (prompt/session target) so the legacy
   * statements (per-session caps, orphan cleanup) keep working. */
  prompt: string;
  sessionId: string | null;
  targetJson: string;
  schedule: StoaSchedule | null;
  recurrence: string | null;
  timezone: string | null;
  missedPolicy: ScheduleMissedPolicy;
  actionHash: string;
}

/** A validated PATCH merge over an existing row. */
export interface ScheduleUpdateMerge {
  name: string;
  enabled: boolean;
  action: ScheduleAction;
  prompt: string;
  sessionId: string | null;
  targetJson: string;
  actionHash: string;
  schedule: StoaSchedule | null;
  recurrence: string | null;
  timezone: string | null;
  missedPolicy: ScheduleMissedPolicy;
  version: number;
  /** The recomputed next instant, or null when the cadence was untouched. */
  nextRunAt: string | null;
  materialChange: boolean;
}

function fieldError(message: string): never {
  // V3 §9: field/schedule validation is a 422 with the INVALID_SCHEDULE code.
  throw new ScheduleValidationError(message, 422, "INVALID_SCHEDULE");
}

function safeJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The bounded target payload inside the canonical action. Field order here is
 * the hash identity — never reorder without a migration story. */
function targetOf(action: ScheduleAction): Record<string, unknown> {
  switch (action.kind) {
    case "send_prompt":
      return { sessionId: action.sessionId };
    case "assistant_turn":
      return { conversationId: action.conversationId };
    case "create_session":
      return {
        projectId: action.projectId,
        agentType: action.agentType,
        model: action.model,
        name: action.name,
      };
    case "start_workflow":
      return { workflowId: action.workflowId, revision: action.revision };
  }
}

/** {kind, target, prompt} with a construction-fixed key order, so a stored
 * action re-serializes to the same hash it was created with. */
export function canonicalActionPayload(
  action: ScheduleAction
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    kind: action.kind,
    target: targetOf(action),
  };
  if ("prompt" in action) payload.prompt = action.prompt;
  return payload;
}

/** SHA-256 over the canonical action (kind, target, prompt). */
export function computeActionHash(action: ScheduleAction): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalActionPayload(action)), "utf8")
    .digest("hex");
}

function validateName(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw !== "string") fieldError("name must be a string");
  const name = (raw as string).trim();
  if (name.length > SCHEDULE_NAME_MAX_LENGTH) {
    fieldError(`name exceeds ${SCHEDULE_NAME_MAX_LENGTH} characters`);
  }
  return name;
}

function parseMissedPolicy(raw: unknown): ScheduleMissedPolicy {
  if (raw == null) return "skip";
  if (
    typeof raw === "string" &&
    (SCHEDULE_MISSED_POLICIES as readonly string[]).includes(raw)
  ) {
    return raw as ScheduleMissedPolicy;
  }
  fieldError('missedPolicy must be "skip" or "catchup_once"');
}

/** Legacy fixed-interval keyword for a v2 body ("once" is the picker's
 * no-repeat sentinel and normalizes to null, exactly as the legacy body does). */
function parseRecurrence(raw: unknown): string | null {
  if (raw == null || raw === "once") return null;
  const value = normalizeRecurrence(raw);
  if (!value) {
    fieldError('recurrence must be one of "hourly", "daily", "weekly"');
  }
  return value;
}

function validateAction(raw: unknown, nowMs: number): ScheduleAction {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fieldError("action must be an object");
  }
  const kind = (raw as Record<string, unknown>).kind;
  if (
    typeof kind !== "string" ||
    !(SCHEDULE_ACTION_KINDS as readonly string[]).includes(kind)
  ) {
    fieldError(
      'action.kind must be one of "send_prompt", "assistant_turn", "create_session", "start_workflow"'
    );
  }
  const handler = getTargetHandler(kind as ScheduleActionKind);
  if (!handler) {
    // The registry is the extension point: V3-10 registers the other kinds.
    fieldError(`action kind "${kind}" is not supported yet`);
  }
  return handler.validate(raw, nowMs);
}

/** Validate + normalize a v2 create body. Throws ScheduleValidationError with
 * an HTTP status (422 field validation; the service adds 404 target checks). */
export function parseScheduleWriteBody(
  body: unknown,
  nowMs: number
): ParsedScheduleDefinition {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    fieldError("body must be an object");
  }
  const b = body as Record<string, unknown>;
  const name = validateName(b.name);
  const enabled = b.enabled === undefined ? true : b.enabled;
  if (typeof enabled !== "boolean") fieldError("enabled must be a boolean");
  const action = validateAction(b.action, nowMs);

  const hasSchedule = b.schedule !== undefined && b.schedule !== null;
  const hasRecurrence = b.recurrence !== undefined && b.recurrence !== null;
  if (hasSchedule && hasRecurrence) {
    fieldError("provide either schedule or recurrence, not both");
  }
  let schedule: StoaSchedule | null = null;
  let recurrence: string | null = null;
  let timezone: string | null = null;
  if (hasSchedule) {
    const res = validateScheduleRule(b.schedule, nowMs);
    if (!res.ok) fieldError(res.error);
    schedule = res.rule;
    if (schedule.kind === "daily" || schedule.kind === "weekly") {
      if (!isValidTimeZone(b.timezone)) {
        fieldError(
          "timezone must be a valid IANA zone name for daily/weekly rules"
        );
      }
      timezone = b.timezone;
    }
  } else if (hasRecurrence) {
    recurrence = parseRecurrence(b.recurrence);
  } else {
    fieldError("a task needs a schedule rule or a legacy recurrence");
  }
  const missedPolicy = parseMissedPolicy(b.missedPolicy);
  return toParsed({
    name,
    enabled,
    action,
    schedule,
    recurrence,
    timezone,
    missedPolicy,
  });
}

function toParsed(base: {
  name: string;
  enabled: boolean;
  action: ScheduleAction;
  schedule: StoaSchedule | null;
  recurrence: string | null;
  timezone: string | null;
  missedPolicy: ScheduleMissedPolicy;
}): ParsedScheduleDefinition {
  const action = base.action;
  const prompt = action.kind === "send_prompt" ? action.prompt : "";
  const sessionId = action.kind === "send_prompt" ? action.sessionId : null;
  const targetJson = JSON.stringify(targetJsonForStorage(action));
  if (Buffer.byteLength(targetJson, "utf8") > SCHEDULE_TARGET_JSON_MAX_BYTES) {
    fieldError(
      "target JSON exceeds the 8 KiB UTF-8 bound; shorten the prompt or fields"
    );
  }
  const ruleJson = base.schedule ? JSON.stringify(base.schedule) : null;
  if (
    ruleJson !== null &&
    Buffer.byteLength(ruleJson, "utf8") > SCHEDULE_RULE_JSON_MAX_BYTES
  ) {
    fieldError("schedule rule JSON exceeds the 2 KiB UTF-8 bound");
  }
  return {
    ...base,
    prompt,
    sessionId,
    targetJson,
    actionHash: computeActionHash(action),
  };
}

/** The persisted target payload. The hash identity stays `targetOf` + the
 * top-level prompt (never reorder without a migration story); the prompt of a
 * NON-legacy kind has no denormalized column, so it rides in target_json for
 * the round trip (send_prompt keeps its columns). */
function targetJsonForStorage(action: ScheduleAction): Record<string, unknown> {
  const target = targetOf(action);
  if (action.kind === "assistant_turn" || action.kind === "create_session") {
    return { ...target, prompt: action.prompt };
  }
  return target;
}

/** The first fire time for a freshly created/rewritten cadence. */
export function firstRunForDefinition(
  parsed: Pick<
    ParsedScheduleDefinition,
    "schedule" | "recurrence" | "timezone"
  >,
  nowMs: number
): string {
  if (parsed.schedule) {
    const tz = parsed.timezone ?? "UTC";
    const ms = nextRuleRunAt(parsed.schedule, tz, nowMs);
    // A validated `once` rule is strictly future, so null is unreachable here;
    // the fallback keeps a corrupt edge from minting a past ISO string.
    return ms !== null
      ? new Date(ms).toISOString()
      : parsed.schedule.kind === "once"
        ? parsed.schedule.runAt
        : new Date(nowMs).toISOString();
  }
  // Legacy fixed interval: one interval from now (no runAt in the v2 body).
  return computeFirstRunAt(parsed.recurrence, null, nowMs);
}

function parseStoredRule(row: ScheduleRow): StoaSchedule | null {
  return safeJson(row.schedule_json) as StoaSchedule | null;
}

/** Parse the row's stored action. Legacy/migrated rows have no target_json and
 * read as send_prompt from their columns. Returns null only for a future-kind
 * row whose stored target is corrupt (never produced by this packet). */
export function actionFromRow(row: ScheduleRow): ScheduleAction | null {
  if (row.action_kind !== "send_prompt") {
    const target = safeJson(row.target_json);
    return target
      ? ({ kind: row.action_kind, ...target } as ScheduleAction)
      : null;
  }
  const target = safeJson(row.target_json);
  return {
    kind: "send_prompt",
    sessionId:
      target && typeof target.sessionId === "string"
        ? target.sessionId
        : row.session_id,
    prompt: row.prompt,
  };
}

/** The action THIS occurrence ran (the task may have been edited since). */
export function actionFromRun(
  run: ScheduleRunRow,
  row: ScheduleRow
): ScheduleAction | null {
  const snapshot = safeJson(run.definition_snapshot);
  return (snapshot?.action as ScheduleAction | undefined) ?? actionFromRow(row);
}

/** The next UTC instant AFTER the due instant, unified over both cadence
 * families: v2 rules use the wall-clock/anchor math, legacy (and v2-recurrence)
 * rows keep the byte-for-byte fixed-interval helpers. Both one-jump past `now`
 * (SCH-031): a stale due instant — a task resumed long after it was paused, a
 * host that slept — advances to the next FUTURE instant instead of walking the
 * elapsed backlog one real dispatch per tick. */
export function nextRunAfterInstant(
  row: ScheduleRow,
  dueMs: number,
  nowMs: number
): string | null {
  const rule = parseStoredRule(row);
  if (rule) {
    const tz =
      row.timezone && isValidTimeZone(row.timezone) ? row.timezone : "UTC";
    const ms = nextRuleRunAt(rule, tz, Math.max(dueMs, nowMs));
    return ms !== null ? new Date(ms).toISOString() : null;
  }
  return computeNextRunAfterFire(
    row.recurrence,
    new Date(dueMs).toISOString(),
    nowMs
  );
}

export interface ElapsedInstants {
  /** The latest unfired instant at or before `nowMs`, or null when none. */
  latestMs: number | null;
  /** How many older instants coalesce into one bounded event. */
  older: number;
  /** True when the probe cap stopped the count short (daily/weekly). */
  truncated: boolean;
}

/** Enumerate the elapsed-but-unfired instants of a row for recovery, bounded:
 * interval/legacy families are pure arithmetic; wall-clock daily/weekly probe
 * forward up to `cap` instants and report truncation instead of looping. */
export function elapsedInstants(
  row: ScheduleRow,
  nowMs: number,
  cap = SCHEDULE_MISSED_PROBE_CAP
): ElapsedInstants {
  const dueMs = Date.parse(row.next_run_at);
  if (Number.isNaN(dueMs) || dueMs > nowMs) {
    return { latestMs: null, older: 0, truncated: false };
  }
  const rule = parseStoredRule(row);
  if (rule) {
    if (rule.kind === "once") {
      return { latestMs: dueMs, older: 0, truncated: false };
    }
    if (rule.kind === "interval") {
      const period = rule.everyMinutes * 60_000;
      const count = Math.floor((nowMs - dueMs) / period) + 1;
      return {
        latestMs: dueMs + (count - 1) * period,
        older: count - 1,
        truncated: false,
      };
    }
    const tz =
      row.timezone && isValidTimeZone(row.timezone) ? row.timezone : "UTC";
    let t = dueMs;
    let count = 1;
    while (count < cap) {
      const nx = nextRuleRunAt(rule, tz, t);
      if (nx === null || nx > nowMs) break;
      t = nx;
      count++;
    }
    const truncated =
      t <= nowMs && (nextRuleRunAt(rule, tz, t) ?? Infinity) <= nowMs;
    return { latestMs: t, older: count - 1, truncated };
  }
  const legacy = elapsedOccurrences(row.recurrence, row.next_run_at, nowMs);
  return legacy.count > 0
    ? { latestMs: legacy.latestMs, older: legacy.count - 1, truncated: false }
    : { latestMs: null, older: 0, truncated: false };
}

/** The row → additive wire mapping. nextRunAt reads null while paused (§5). */
export function wireSchedule(row: ScheduleRow): ScheduleWireDefinition {
  const paused = row.enabled !== 1;
  return {
    ...row,
    action: actionFromRow(row) ?? {
      kind: "send_prompt",
      sessionId: row.session_id,
      prompt: row.prompt,
    },
    schedule: parseStoredRule(row),
    actionHash: row.action_hash,
    timezone: row.timezone,
    missedPolicy: parseMissedPolicy(row.missed_policy),
    nextRunAt: paused ? null : row.next_run_at,
    lastOccurrenceId: row.last_occurrence_id,
    lastOccurrenceStatus: (row.last_occurrence_status ?? null) as
      ScheduleOccurrence["status"] | null,
    lastError: row.last_error,
    actor: parseActor(row.actor),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Tolerant actor read: the column is operator|assistant_proposal|mcp. */
function parseActor(raw: string): ScheduleActor {
  return raw === "assistant_proposal" || raw === "mcp"
    ? (raw as ScheduleActor)
    : "operator";
}

/** One occurrence row → the camelCase wire shape (ScheduleOccurrence). */
export function wireScheduleRun(row: ScheduleRunRow): ScheduleOccurrence {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    scheduleVersion: row.schedule_version,
    scheduledFor: row.scheduled_for,
    status: row.status as ScheduleOccurrence["status"],
    sessionId: row.session_id,
    runId: row.run_id,
    turnId: row.turn_id,
    failureCode: row.failure_code,
    errorSummary: row.error_summary,
    actor: row.actor,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

/** The immutable per-occurrence definition snapshot (bounded by the prompt
 * cap). Occurrences never rewrite when the definition changes (SCH-003). */
export function definitionSnapshotJson(
  row: ScheduleRow,
  action: ScheduleAction
): string {
  return JSON.stringify({
    version: row.version,
    action,
    schedule: parseStoredRule(row),
    recurrence: row.recurrence,
    timezone: row.timezone,
    missedPolicy: row.missed_policy,
  });
}

/**
 * Merge a PATCH body over an existing row. Absent fields keep the row's value;
 * material changes (action hash / schedule / recurrence / timezone) bump the
 * version and recompute next_run_at (SCH-003); name, enabled and missedPolicy
 * never bump it. Throws 422 for invalid fields.
 */
export function mergeScheduleUpdate(
  row: ScheduleRow,
  body: unknown,
  nowMs: number
): ScheduleUpdateMerge {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    fieldError("body must be an object");
  }
  const b = body as Record<string, unknown>;
  const currentAction = actionFromRow(row);
  const storedSchedule = parseStoredRule(row);

  const action =
    b.action !== undefined
      ? validateAction(b.action, nowMs)
      : (currentAction ??
        ({
          kind: "send_prompt",
          sessionId: row.session_id,
          prompt: row.prompt,
        } as ScheduleAction));

  // The cadence pair is replaced together: whichever key is present wins, the
  // other falls back to the stored value — then exactly-one must still hold.
  const scheduleIn = Object.hasOwn(b, "schedule");
  const recurrenceIn = Object.hasOwn(b, "recurrence");
  let schedule = scheduleIn
    ? b.schedule === null
      ? null
      : ((): StoaSchedule => {
          const res = validateScheduleRule(b.schedule, nowMs);
          if (!res.ok) fieldError(res.error);
          return res.rule;
        })()
    : storedSchedule;
  let recurrence = recurrenceIn
    ? parseRecurrence(b.recurrence)
    : row.recurrence;
  if (schedule && recurrence) {
    fieldError("provide either schedule or recurrence, not both");
  }
  if (!schedule && !recurrence && (scheduleIn || recurrenceIn)) {
    fieldError("a task needs a schedule rule or a legacy recurrence");
  }

  // Wall-clock rules need a zone; pure-UTC rules and legacy recurrence store null.
  let timezone: string | null = null;
  if (schedule && (schedule.kind === "daily" || schedule.kind === "weekly")) {
    const rawTz = Object.hasOwn(b, "timezone") ? b.timezone : row.timezone;
    if (!isValidTimeZone(rawTz)) {
      fieldError(
        "timezone must be a valid IANA zone name for daily/weekly rules"
      );
    }
    timezone = rawTz;
  }

  const enabled = b.enabled === undefined ? row.enabled === 1 : b.enabled;
  if (typeof enabled !== "boolean") fieldError("enabled must be a boolean");
  const name = b.name === undefined ? row.name : validateName(b.name);
  const missedPolicy =
    b.missedPolicy === undefined
      ? parseMissedPolicy(row.missed_policy)
      : parseMissedPolicy(b.missedPolicy);

  const parsed = toParsed({
    name,
    enabled,
    action,
    schedule,
    recurrence,
    timezone,
    missedPolicy,
  });

  const actionHashChanged = parsed.actionHash !== row.action_hash;
  const scheduleChanged =
    (schedule ? JSON.stringify(schedule) : null) !== row.schedule_json;
  const recurrenceChanged = recurrence !== row.recurrence;
  const timezoneChanged = timezone !== row.timezone;
  const materialChange =
    actionHashChanged ||
    scheduleChanged ||
    recurrenceChanged ||
    timezoneChanged;

  let nextRunAt: string | null = null;
  if (scheduleChanged || recurrenceChanged) {
    nextRunAt = firstRunForDefinition(parsed, nowMs);
  } else if (timezoneChanged && schedule) {
    const ms = nextRuleRunAt(schedule, timezone ?? "UTC", nowMs);
    nextRunAt = ms !== null ? new Date(ms).toISOString() : null;
  }

  return {
    ...parsed,
    version: materialChange ? row.version + 1 : row.version,
    nextRunAt,
    materialChange,
  };
}
