/**
 * Pure, client-safe form helpers for the Tasks view: form state → the
 * TaskWriteBody the /api/tasks routes accept, per-field validation, and the
 * plain-words labels the list, detail and history render. No React, no Node
 * builtins — schedule math comes from lib/schedule-rules.ts (Intl-only).
 *
 * Exactly two target kinds (`queue_prompt`, `create_session`) and four rule
 * kinds (`once`, `interval`, `daily`, `weekly`). No workflow pickers, no
 * assistant targets, no legacy recurrence, no auto-approve toggle.
 */
import {
  SCHEDULE_NAME_MAX_CHARS,
  SCHEDULE_PROMPT_MAX_CHARS,
  TASK_SESSION_NAME_MAX_CHARS,
  type SessionAgentId,
  type TaskAction,
  type TaskActionKind,
  type TaskDefinition,
  type TaskMissedPolicy,
  type TaskOccurrenceStatus,
  type TaskWriteBody,
} from "./schedule-contract";
import {
  INTERVAL_MAX_MINUTES,
  INTERVAL_MIN_MINUTES,
  isValidTimeZone,
  resolveWallClock,
  type StoaSchedule,
} from "./schedule-rules";
import { validateTaskAction, validateTaskPrompt } from "./schedule-validation";

export type ScheduleKind = StoaSchedule["kind"];

export interface TaskFormState {
  name: string;
  kind: TaskActionKind;
  /** queue_prompt target. */
  sessionId: string;
  /** create_session target. */
  projectId: string;
  agentType: SessionAgentId;
  /** "" keeps the agent's own default model. */
  model: string;
  sessionName: string;
  prompt: string;
  intervalAnchorAt: string | null;
  scheduleKind: ScheduleKind;
  onceDate: string;
  onceTime: string;
  intervalMinutes: string;
  dailyTime: string;
  weeklyDays: number[];
  weeklyTime: string;
  timezone: string;
  missedPolicy: TaskMissedPolicy;
  enabled: boolean;
}

export const WEEKDAY_LABELS: Readonly<Record<number, string>> = {
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
  7: "Sun",
};

export const ACTION_KIND_LABELS: Readonly<Record<TaskActionKind, string>> = {
  queue_prompt: "Queue prompt to a session",
  create_session: "Create a new agent session",
};

export const OCCURRENCE_STATUS_LABELS: Readonly<
  Record<TaskOccurrenceStatus, string>
> = {
  dispatching: "Dispatching",
  delivered: "Queued (delivered to queue)",
  failed: "Failed",
  interrupted: "Interrupted",
  missed: "Missed",
  skipped_overlap: "Skipped (overlap)",
  canceled: "Cancelled",
};

export const OCCURRENCE_STATUS_NOTES: Readonly<
  Record<TaskOccurrenceStatus, string>
> = {
  dispatching: "Claimed by the scheduler; its work may still be running.",
  delivered:
    "For a session prompt, Stoa's queue accepted the prompt — not that the agent finished. For a new session, the session exists and its prompt was queued.",
  failed: "Did not run to delivery. Never retried automatically.",
  interrupted:
    "The server stopped or failed while delivery was possible. Never re-sent blindly.",
  missed: "Skipped while Stoa was stopped, under the missed-run policy.",
  skipped_overlap:
    "Skipped because an earlier run of this task was still active.",
  canceled:
    "Canceled before it started (for example when the task was paused).",
};

export function occurrenceStatusLabel(status: string): string {
  return Object.hasOwn(OCCURRENCE_STATUS_LABELS, status)
    ? OCCURRENCE_STATUS_LABELS[status as TaskOccurrenceStatus]
    : status;
}

export function occurrenceStatusNote(status: string): string {
  return Object.hasOwn(OCCURRENCE_STATUS_NOTES, status)
    ? OCCURRENCE_STATUS_NOTES[status as TaskOccurrenceStatus]
    : "";
}

export const MISSED_POLICY_LABELS: Readonly<Record<TaskMissedPolicy, string>> =
  {
    skip: "Skip missed runs",
    catchup_once: "Catch up once (within 15 minutes)",
  };

export const SCHEDULE_KIND_LABELS: ReadonlyArray<{
  value: ScheduleKind;
  label: string;
}> = [
  { value: "once", label: "Once" },
  { value: "interval", label: "Every N minutes" },
  { value: "daily", label: "Daily at a time" },
  { value: "weekly", label: "Weekly on chosen days" },
];

export const MISSED_POLICY_NOTES: Readonly<Record<TaskMissedPolicy, string>> = {
  skip: "After Stoa was stopped, write one missed record and jump to the next future time.",
  catchup_once:
    "Run only the latest missed time if it is at most 15 minutes old; record older ones as missed.",
};

export const OVERLAP_NOTE =
  "At most one occurrence of a task is active at a time. Times that come due while one is still active are recorded as skipped (overlap). Run now refuses overlap instead of skipping.";
export const SERVER_REQUIRED_NOTE =
  "Tasks run only while the Stoa server is running and this machine is awake. Stoa never wakes a sleeping or shut-down computer.";
export const AUTO_APPROVE_OFF_NOTE =
  "Auto-approve is always off for task-created sessions: they run in normal interactive permission mode (approval_mode: prompt). Pause never kills a running session or stops an in-flight turn.";

export function browserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimeZone(tz) ? tz : "UTC";
  } catch {
    return "UTC";
  }
}

export function emptyTaskForm(timeZone?: string): TaskFormState {
  const tomorrow = new Date(Date.now() + 24 * 3_600_000);
  const tz =
    timeZone && isValidTimeZone(timeZone) ? timeZone : browserTimeZone();
  const local = utcIsoToLocalParts(tomorrow.toISOString(), tz);
  return {
    name: "",
    kind: "queue_prompt",
    sessionId: "",
    projectId: "",
    agentType: "claude",
    model: "",
    sessionName: "",
    prompt: "",
    intervalAnchorAt: null,
    scheduleKind: "daily",
    onceDate: local?.date ?? "",
    onceTime: local?.time ?? "09:00",
    intervalMinutes: "60",
    dailyTime: "09:00",
    weeklyDays: [1, 2, 3, 4, 5],
    weeklyTime: "09:00",
    timezone: tz,
    missedPolicy: "skip",
    enabled: true,
  };
}

export function formFromTask(def: TaskDefinition): TaskFormState {
  const form = emptyTaskForm(def.timezone ?? undefined);
  form.name = def.name;
  form.enabled = def.enabled;
  form.missedPolicy = def.missedPolicy;
  form.timezone = def.timezone ?? form.timezone;
  form.scheduleKind = def.schedule.kind;
  const rule = def.schedule;
  if (rule.kind === "once") {
    const local = utcIsoToLocalParts(rule.runAt, form.timezone);
    form.onceDate = local?.date ?? "";
    form.onceTime = local?.time ?? "09:00";
  } else if (rule.kind === "interval") {
    form.intervalMinutes = String(rule.everyMinutes);
    form.intervalAnchorAt = rule.anchorAt;
  } else if (rule.kind === "daily") {
    form.dailyTime = `${String(rule.hour).padStart(2, "0")}:${String(rule.minute).padStart(2, "0")}`;
  } else {
    form.weeklyDays = [...rule.weekdays];
    form.weeklyTime = `${String(rule.hour).padStart(2, "0")}:${String(rule.minute).padStart(2, "0")}`;
  }
  if (def.action.kind === "queue_prompt") {
    form.kind = "queue_prompt";
    form.sessionId = def.action.sessionId;
    form.prompt = def.action.prompt;
  } else {
    form.kind = "create_session";
    form.projectId = def.action.projectId;
    form.agentType = def.action.agentType;
    form.model = def.action.model ?? "";
    form.sessionName = def.action.name;
    form.prompt = def.action.prompt;
  }
  return form;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export type TaskFormErrors = Record<string, string>;

export function isTaskFormValid(errors: TaskFormErrors): boolean {
  return Object.keys(errors).length === 0;
}

export interface TargetNameLookups {
  sessionName: (id: string) => string | undefined;
  projectName: (id: string) => string | undefined;
  agentLabel: (id: string) => string | undefined;
}

const FALLBACK_LOOKUPS: TargetNameLookups = {
  sessionName: () => undefined,
  projectName: () => undefined,
  agentLabel: () => undefined,
};

/** The target in plain words for a list row or the detail header. */
export function describeTarget(
  action: TaskAction,
  lookups: TargetNameLookups = FALLBACK_LOOKUPS
): string {
  switch (action.kind) {
    case "queue_prompt":
      return `Prompt → ${lookups.sessionName(action.sessionId) ?? action.sessionId}`;
    case "create_session": {
      const agent = lookups.agentLabel(action.agentType) ?? action.agentType;
      const project = lookups.projectName(action.projectId) ?? action.projectId;
      return `New ${agent} session in ${project}`;
    }
    default:
      return "Unknown target (will not run)";
  }
}

/** The cadence in plain words. */
export function describeCadence(
  def: Pick<TaskDefinition, "schedule">,
  timeZone?: string | null
): string {
  const rule = def.schedule;
  const tz = timeZone ?? null;
  switch (rule.kind) {
    case "once":
      return `Once — ${formatInstant(rule.runAt, tz ?? "UTC")}`;
    case "interval": {
      const mins = rule.everyMinutes;
      return mins % 1440 === 0
        ? `Every ${mins / 1440} day${mins === 1440 ? "" : "s"}`
        : mins % 60 === 0
          ? `Every ${mins / 60} hour${mins === 60 ? "" : "s"}`
          : `Every ${mins} minutes`;
    }
    case "daily":
      return `Daily at ${rule.hour}:${pad2(rule.minute)}`;
    case "weekly":
      return `Weekly ${rule.weekdays
        .map((d) => WEEKDAY_LABELS[d] ?? String(d))
        .join(", ")} at ${rule.hour}:${pad2(rule.minute)}`;
  }
}

/** Format a UTC ISO instant in `timeZone` (falling back to UTC when null). */
export function formatInstant(iso: string, timeZone: string | null): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const safeTz = timeZone && isValidTimeZone(timeZone) ? timeZone : "UTC";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
}

/** The next occurrence for a list row: local wall clock in the task's zone. */
export function describeNextRun(
  def: Pick<TaskDefinition, "enabled" | "nextRunAt" | "timezone">
): string {
  if (!def.enabled) return "Paused";
  if (!def.nextRunAt) return "No future run";
  return formatInstant(def.nextRunAt, def.timezone);
}

function parseHm(raw: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }
  return { hour, minute };
}

/** Local date + time in `timeZone` → UTC ISO instant, or null on a DST gap. */
export function localDateTimeToUtcIso(
  date: string,
  time: string,
  timeZone: string
): string | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const hm = parseHm(time);
  if (!dm || !hm || !isValidTimeZone(timeZone)) return null;
  const { utcMs } = resolveWallClock(
    timeZone,
    Number(dm[1]),
    Number(dm[2]),
    Number(dm[3]),
    hm.hour,
    hm.minute
  );
  return utcMs === null ? null : new Date(utcMs).toISOString();
}

/** A UTC ISO instant → local {date, time} parts in `timeZone`. */
export function utcIsoToLocalParts(
  iso: string,
  timeZone: string
): { date: string; time: string } | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || !isValidTimeZone(timeZone)) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const get = (type: string) =>
      parts.find((p) => p.type === type)?.value ?? "";
    return {
      date: `${get("year")}-${get("month")}-${get("day")}`,
      time: `${get("hour")}:${get("minute")}`,
    };
  } catch {
    return null;
  }
}

function buildRule(
  form: TaskFormState,
  nowMs: number,
  errors: TaskFormErrors
): StoaSchedule | null {
  switch (form.scheduleKind) {
    case "once": {
      if (!form.onceDate) errors.onceDate = "Pick a date";
      const runAt = form.onceDate
        ? localDateTimeToUtcIso(form.onceDate, form.onceTime, form.timezone)
        : null;
      if (form.onceDate && runAt === null) {
        errors.onceTime =
          "That local time does not exist in this timezone (DST gap)";
        return null;
      }
      if (runAt !== null && Date.parse(runAt) <= nowMs) {
        errors.onceDate = "Pick a future date and time";
        return null;
      }
      return runAt === null ? null : { kind: "once", runAt };
    }
    case "interval": {
      const minutes = Number(form.intervalMinutes);
      if (
        !form.intervalMinutes.trim() ||
        !Number.isInteger(minutes) ||
        minutes < INTERVAL_MIN_MINUTES ||
        minutes > INTERVAL_MAX_MINUTES
      ) {
        errors.intervalMinutes = `Minutes must be a whole number from ${INTERVAL_MIN_MINUTES} to ${INTERVAL_MAX_MINUTES}`;
        return null;
      }
      const anchorAt = form.intervalAnchorAt ?? new Date(nowMs).toISOString();
      return { kind: "interval", everyMinutes: minutes, anchorAt };
    }
    case "daily": {
      const hm = parseHm(form.dailyTime);
      if (!hm) {
        errors.dailyTime = "Time must be HH:mm (00:00–23:59)";
        return null;
      }
      return { kind: "daily", hour: hm.hour, minute: hm.minute };
    }
    case "weekly": {
      const days = Array.from(new Set(form.weeklyDays)).sort((a, b) => a - b);
      if (days.length === 0) errors.weeklyDays = "Pick at least one weekday";
      const hm = parseHm(form.weeklyTime);
      if (!hm) errors.weeklyTime = "Time must be HH:mm (00:00–23:59)";
      if (days.length === 0 || !hm) return null;
      return {
        kind: "weekly",
        weekdays: days,
        hour: hm.hour,
        minute: hm.minute,
      };
    }
  }
}

/** Validate the whole form; returns field-keyed messages (empty = valid). */
export function validateTaskForm(
  form: TaskFormState,
  nowMs: number
): TaskFormErrors {
  const errors: TaskFormErrors = {};
  if (form.name.trim().length > SCHEDULE_NAME_MAX_CHARS) {
    errors.name = `Name must be at most ${SCHEDULE_NAME_MAX_CHARS} characters`;
  }
  if (form.sessionName.length > TASK_SESSION_NAME_MAX_CHARS) {
    errors.sessionName = `Session name must be at most ${TASK_SESSION_NAME_MAX_CHARS} characters`;
  }
  if (form.prompt.length > SCHEDULE_PROMPT_MAX_CHARS) {
    errors.prompt = `Prompt must be at most ${SCHEDULE_PROMPT_MAX_CHARS} characters`;
  }
  if (form.kind === "queue_prompt" && !form.sessionId.trim()) {
    errors.sessionId = "Pick a session";
  }
  if (form.kind === "create_session" && !form.projectId.trim()) {
    errors.projectId = "Pick a project";
  }
  const promptCheck = validateTaskPrompt(form.prompt);
  if (!promptCheck.ok) errors.prompt = promptCheck.error;

  if (!isValidTimeZone(form.timezone)) {
    errors.timezone = "Timezone must be a valid IANA zone name";
  } else {
    const rule = buildRule(form, nowMs, errors);
    const candidateAction =
      form.kind === "queue_prompt"
        ? {
            kind: "queue_prompt",
            sessionId: form.sessionId,
            prompt: form.prompt,
          }
        : {
            kind: "create_session",
            projectId: form.projectId,
            agentType: form.agentType,
            model: form.model || null,
            name: form.sessionName,
            prompt: form.prompt,
          };
    const checked = validateTaskAction(candidateAction);
    if (!checked.ok) {
      const msg = checked.error;
      if (msg.includes("prompt")) errors.prompt ??= msg;
      else if (msg.includes("sessionId")) errors.sessionId ??= msg;
      else if (msg.includes("projectId")) errors.projectId ??= msg;
      else if (msg.includes("model")) errors.model ??= msg;
      else if (msg.includes("agent")) errors.agentType ??= msg;
      else errors.action ??= msg;
    }
    if (rule && (rule.kind === "daily" || rule.kind === "weekly")) {
      if (!isValidTimeZone(form.timezone)) {
        errors.timezone = "Timezone must be a valid IANA zone name";
      }
    }
  }
  return errors;
}

/** The wire body for POST (create) / PATCH (edit), or null when invalid. */
export function buildTaskWriteBody(
  form: TaskFormState,
  nowMs: number
): { body: TaskWriteBody | null; errors: TaskFormErrors } {
  const errors = validateTaskForm(form, nowMs);
  if (!isTaskFormValid(errors)) return { body: null, errors };
  const rule = buildRule(form, nowMs, errors);
  if (!rule) return { body: null, errors };
  const action: TaskAction =
    form.kind === "queue_prompt"
      ? {
          kind: "queue_prompt",
          sessionId: form.sessionId.trim(),
          prompt: form.prompt,
        }
      : {
          kind: "create_session",
          projectId: form.projectId.trim(),
          agentType: form.agentType,
          model: form.model.trim() || null,
          name: form.sessionName.trim(),
          prompt: form.prompt,
        };
  return {
    body: {
      name: form.name.trim(),
      enabled: form.enabled,
      action,
      schedule: rule,
      timezone: form.timezone,
      missedPolicy: form.missedPolicy,
    },
    errors: {},
  };
}
