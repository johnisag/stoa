/**
 * Durable Tasks — definition helpers: canonical action hash, strict stored-row
 * reads (NO fallback to queue_prompt on unknown kinds), next-instant and bounded
 * elapsed-instant math over StoaSchedule (lib/schedule-rules.ts), and row→wire
 * mapping. Server-only (node:crypto).
 */
import { createHash } from "node:crypto";
import type {
  TaskAction,
  TaskActionKind,
  TaskDefinition,
  TaskMissedPolicy,
  TaskOccurrence,
  TaskOccurrenceStatus,
} from "./schedule-contract";
import {
  TASK_MISSED_POLICIES,
  TASK_OCCURRENCE_STATUSES,
} from "./schedule-contract";
import {
  isValidTimeZone,
  nextRunAt as nextRuleRunAt,
  type StoaSchedule,
} from "./schedule-rules";
import { validateTaskAction } from "./schedule-validation";

export interface TaskRecord {
  id: string;
  name: string;
  enabled: number;
  version: number;
  actionKind: string;
  targetJson: string;
  actionHash: string | null;
  scheduleJson: string | null;
  timezone: string | null;
  missedPolicy: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastOccurrenceId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  lastOccurrenceStatus?: string | null;
}

export interface TaskOccurrenceRecord {
  id: string;
  taskId: string;
  version: number;
  scheduledFor: string;
  idempotencyKey: string | null;
  status: string;
  sessionId: string | null;
  failureCode: string | null;
  errorSummary: string | null;
  actor: string;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  taskTargetKind?: string | null;
}

export function computeActionHash(action: TaskAction): string {
  const target =
    action.kind === "queue_prompt"
      ? { sessionId: action.sessionId }
      : {
          projectId: action.projectId,
          agentType: action.agentType,
          model: action.model,
          name: action.name,
        };
  return createHash("sha256")
    .update(
      JSON.stringify({ kind: action.kind, target, prompt: action.prompt }),
      "utf8"
    )
    .digest("hex");
}

/** Strictly validate a stored task's action; null = fail closed, never coerce. */
export function actionFromTaskRecord(record: TaskRecord): TaskAction | null {
  if (
    record.actionKind !== "queue_prompt" &&
    record.actionKind !== "create_session"
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(record.targetJson);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const res = validateTaskAction({
      ...(parsed as Record<string, unknown>),
      kind: record.actionKind,
    });
    return res.ok ? res.value : null;
  } catch {
    return null;
  }
}

export function scheduleFromTaskRecord(
  record: TaskRecord
): StoaSchedule | null {
  if (!record.scheduleJson) return null;
  try {
    const raw = JSON.parse(record.scheduleJson) as { kind?: unknown } | null;
    if (
      raw &&
      typeof raw === "object" &&
      (raw.kind === "once" ||
        raw.kind === "interval" ||
        raw.kind === "daily" ||
        raw.kind === "weekly")
    ) {
      return raw as StoaSchedule;
    }
    return null;
  } catch {
    return null;
  }
}

function effectiveTimeZone(timeZone: string | null): string {
  return timeZone && isValidTimeZone(timeZone) ? timeZone : "UTC";
}

export function firstRunForSchedule(
  schedule: StoaSchedule,
  timeZone: string | null,
  nowMs: number
): string | null {
  const ms = nextRuleRunAt(schedule, effectiveTimeZone(timeZone), nowMs);
  return ms !== null ? new Date(ms).toISOString() : null;
}

/** Next grid instant strictly after `max(dueMs, nowMs)`, or null when spent. */
export function nextRunAfterInstant(
  schedule: StoaSchedule,
  timeZone: string | null,
  dueMs: number,
  nowMs: number
): string | null {
  const ms = nextRuleRunAt(
    schedule,
    effectiveTimeZone(timeZone),
    Math.max(dueMs, nowMs)
  );
  return ms !== null ? new Date(ms).toISOString() : null;
}

export function elapsedInstants(
  schedule: StoaSchedule,
  timeZone: string | null,
  nextRunAtIso: string,
  nowMs: number,
  cap: number
): { latestMs: number | null; older: number; truncated: boolean } {
  const dueMs = Date.parse(nextRunAtIso);
  if (!Number.isFinite(dueMs) || dueMs > nowMs) {
    return { latestMs: null, older: 0, truncated: false };
  }
  if (schedule.kind === "once") {
    return { latestMs: dueMs, older: 0, truncated: false };
  }
  if (schedule.kind === "interval") {
    const period = schedule.everyMinutes * 60_000;
    const count = Math.floor((nowMs - dueMs) / period) + 1;
    return {
      latestMs: dueMs + (count - 1) * period,
      older: count - 1,
      truncated: false,
    };
  }
  const tz = effectiveTimeZone(timeZone);
  let t = dueMs;
  let count = 1;
  while (count < cap) {
    const nx = nextRuleRunAt(schedule, tz, t);
    if (nx === null || nx > nowMs) break;
    t = nx;
    count++;
  }
  const truncated = (nextRuleRunAt(schedule, tz, t) ?? Infinity) <= nowMs;
  return { latestMs: t, older: count - 1, truncated };
}

function toStatus(raw: unknown): TaskOccurrenceStatus | null {
  return typeof raw === "string" &&
    (TASK_OCCURRENCE_STATUSES as readonly string[]).includes(raw)
    ? (raw as TaskOccurrenceStatus)
    : null;
}

export function wireTask(record: TaskRecord): TaskDefinition | null {
  const action = actionFromTaskRecord(record);
  const schedule = scheduleFromTaskRecord(record);
  if (!action || !schedule) return null;
  const enabled = record.enabled === 1;
  return {
    id: record.id,
    name: record.name,
    enabled,
    version: record.version,
    action,
    actionHash: record.actionHash ?? computeActionHash(action),
    schedule,
    timezone: record.timezone,
    missedPolicy: (TASK_MISSED_POLICIES as readonly string[]).includes(
      record.missedPolicy
    )
      ? (record.missedPolicy as TaskMissedPolicy)
      : "skip",
    nextRunAt: enabled ? record.nextRunAt : null,
    lastRunAt: record.lastRunAt,
    lastOccurrenceId: record.lastOccurrenceId,
    lastOccurrenceStatus: toStatus(record.lastOccurrenceStatus),
    lastError: record.lastError,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function wireOccurrence(
  record: TaskOccurrenceRecord
): TaskOccurrence | null {
  const status = toStatus(record.status);
  const kind = record.taskTargetKind;
  if (!status || (kind !== "queue_prompt" && kind !== "create_session")) {
    return null;
  }
  return {
    id: record.id,
    taskId: record.taskId,
    version: record.version,
    kind: kind as TaskActionKind,
    scheduledFor: record.scheduledFor,
    status,
    actor: record.actor,
    sessionId: record.sessionId,
    failureCode: record.failureCode,
    errorSummary: record.errorSummary,
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
  };
}
