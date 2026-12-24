/**
 * Pure, client-safe form helpers for the Tasks view (packet V3-10): form state
 * → the ScheduleWriteBody the routes accept, per-field validation that names
 * the field, and the plain-words labels the list and detail render. No React,
 * no node builtins — the schedule math comes from lib/schedule-rules
 * (Intl-only, safe in the browser).
 *
 * The assistant_turn kind is RETIRED with the My Stoa assistant backend: it
 * stays in the wire union (legacy rows remain readable history) but the form
 * never offers it — parsing/rendering label it retired instead.
 */
import {
  SCHEDULE_MISSED_POLICIES,
  SCHEDULE_NAME_MAX_CHARS,
  SCHEDULE_PROMPT_MAX_CHARS,
  type ScheduleAction,
  type ScheduleActionKind,
  type ScheduleDefinition,
  type ScheduleMissedPolicy,
  type ScheduleRunStatus,
  type ScheduleWriteBody,
} from "./schedule-contract";
import {
  INTERVAL_MAX_MINUTES,
  INTERVAL_MIN_MINUTES,
  isValidTimeZone,
  resolveWallClock,
  validateScheduleRule,
  type StoaSchedule,
} from "./schedule-rules";

export type ScheduleKind = StoaSchedule["kind"];

export interface TaskFormState {
  name: string;
  kind: ScheduleActionKind;
  // send_prompt
  sessionId: string;
  // create_session
  projectId: string;
  agentType: string;
  /** "" keeps the agent's own default model (never sent). */
  model: string;
  sessionName: string;
  // Every kind carries a prompt (the workflow one is the seed prompt).
  prompt: string;
  // start_workflow — pinned revision by default, follow-latest explicit.
  workflowId: string;
  workflowRevisionMode: "pinned" | "follow_latest";
  workflowRevision: number;
  // Schedule. `legacyRecurrence` is set only when editing a legacy row whose
  // cadence the form keeps unchanged (the v2 union has no equivalent).
  legacyRecurrence: string | null;
  intervalAnchorAt: string | null;
  scheduleKind: ScheduleKind;
  onceDate: string;
  onceTime: string;
  intervalMinutes: string;
  dailyTime: string;
  weeklyDays: number[];
  weeklyTime: string;
  timezone: string;
  missedPolicy: ScheduleMissedPolicy;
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

export const ACTION_KIND_LABELS: Readonly<
  Record<Exclude<ScheduleActionKind, "assistant_turn">, string>
> = {
  send_prompt: "Prompt to a session",
  create_session: "New agent session",
  start_workflow: "Start a workflow",
};

export const RUN_STATUS_LABELS: Readonly<Record<ScheduleRunStatus, string>> = {
  scheduled: "Scheduled",
  dispatching: "Dispatching",
  waiting_approval: "Waiting for approval",
  running: "Running",
  delivered: "Delivered",
  completed: "Completed",
  succeeded: "Succeeded",
  failed: "Failed",
  interrupted: "Interrupted",
  missed: "Missed",
  skipped_overlap: "Skipped (overlap)",
  canceled: "Canceled",
};

/** A status this build has no label for (a newer server wrote it) reads as its
 * own word — never a blank cell or a crashed detail. Own properties only: a
 * status such as "constructor" must not resolve to an inherited function. */
export function occurrenceStatusLabel(status: string): string {
  return Object.hasOwn(RUN_STATUS_LABELS, status)
    ? RUN_STATUS_LABELS[status as ScheduleRunStatus]
    : status;
}

/** The quiet one-line meaning next to each status — delivered never reads as
 * finished work and succeeded never reads as "tests passed". */
export const RUN_STATUS_NOTES: Readonly<Record<ScheduleRunStatus, string>> = {
  scheduled: "Persisted, not due yet.",
  dispatching: "The scheduler is handing it to its target.",
  waiting_approval:
    "Needs your decision in the target session or conversation.",
  running: "The target is working on it.",
  delivered:
    "The prompt was accepted — the agent has not necessarily finished.",
  completed: "The one-shot assistant response was saved.",
  succeeded: "The workflow run succeeded — this says nothing about tests.",
  failed: "Launch or execution failed; inspect and Run now if needed.",
  interrupted: "Stoa stopped while it was dispatching or executing this run.",
  missed: "Skipped after downtime under the missed-run policy.",
  skipped_overlap: "A previous run of this task was still active.",
  canceled: "Canceled by an operator.",
};

export const MISSED_POLICY_LABELS: Readonly<
  Record<ScheduleMissedPolicy, string>
> = {
  skip: "Skip missed runs",
  catchup_once: "Catch up once",
};

/** The schedule-union kinds the form offers, in picker order. */
export const SCHEDULE_KIND_LABELS: ReadonlyArray<{
  value: ScheduleKind;
  label: string;
}> = [
  { value: "once", label: "Once" },
  { value: "interval", label: "Every N minutes" },
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
];

export const MISSED_POLICY_NOTES: Readonly<
  Record<ScheduleMissedPolicy, string>
> = {
  skip: "Missed runs are recorded as missed; only the next future run fires.",
  catchup_once:
    "After downtime the latest missed run fires once, if it is less than 15 minutes old.",
};

export const OVERLAP_NOTE =
  "While a previous run is still active, a due run is recorded as skipped (overlap) — it never queues behind the active one.";

export const SERVER_REQUIRED_NOTE =
  "The Stoa server must be running for tasks to fire.";

export const ENABLE_APPROVAL_NOTE =
  "Enabling a task never bypasses action approval — a run still waits for your decision when its target requires it.";

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function emptyTaskForm(): TaskFormState {
  return {
    name: "",
    kind: "send_prompt",
    sessionId: "",
    projectId: "",
    agentType: "claude",
    model: "",
    sessionName: "",
    prompt: "",
    workflowId: "",
    workflowRevisionMode: "pinned",
    workflowRevision: 1,
    legacyRecurrence: null,
    intervalAnchorAt: null,
    scheduleKind: "daily",
    onceDate: "",
    onceTime: "09:00",
    intervalMinutes: "30",
    dailyTime: "09:00",
    weeklyDays: [1],
    weeklyTime: "09:00",
    timezone: browserTimeZone(),
    missedPolicy: SCHEDULE_MISSED_POLICIES[0],
    enabled: false,
  };
}

/** Prefill the edit form from a definition. A legacy row keeps its cadence
 * untouched (recurrence has no v2 editor). */
export function formFromSchedule(def: ScheduleDefinition): TaskFormState {
  const form = emptyTaskForm();
  form.name = def.name;
  form.missedPolicy = def.missedPolicy;
  form.enabled = Boolean(def.enabled);
  form.timezone = def.timezone ?? form.timezone;
  form.legacyRecurrence = def.schedule ? null : (def.recurrence ?? null);
  const action = def.action;
  form.kind = action.kind;
  if (action.kind === "send_prompt") {
    form.sessionId = action.sessionId;
    form.prompt = action.prompt;
  } else if (action.kind === "assistant_turn") {
    // Retired: a legacy row's edit prefill keeps the kind (the detail labels
    // it retired and refuses the edit); the form offers no assistant fields.
  } else if (action.kind === "create_session") {
    form.projectId = action.projectId;
    form.agentType = action.agentType;
    form.model = action.model ?? "";
    form.sessionName = action.name;
    form.prompt = action.prompt;
  } else {
    form.workflowId = action.workflowId;
    if (action.revision === "follow_latest") {
      form.workflowRevisionMode = "follow_latest";
    } else {
      form.workflowRevision = action.revision;
    }
    form.prompt = "";
  }
  const rule = def.schedule;
  if (rule) {
    form.scheduleKind = rule.kind;
    const tz = def.timezone ?? form.timezone;
    if (rule.kind === "once") {
      const local = utcIsoToLocalParts(rule.runAt, tz);
      form.onceDate = local?.date ?? "";
      form.onceTime = local?.time ?? "09:00";
    } else if (rule.kind === "interval") {
      form.intervalMinutes = String(rule.everyMinutes);
      form.intervalAnchorAt = rule.anchorAt;
    } else if (rule.kind === "daily") {
      form.dailyTime = `${pad2(rule.hour)}:${pad2(rule.minute)}`;
    } else {
      form.weeklyDays = [...rule.weekdays];
      form.weeklyTime = `${pad2(rule.hour)}:${pad2(rule.minute)}`;
    }
  } else if (!form.legacyRecurrence) {
    // A legacy one-shot stores neither a rule nor a recurrence.
    const local = def.nextRunAt
      ? utcIsoToLocalParts(def.nextRunAt, form.timezone)
      : null;
    form.scheduleKind = "once";
    form.onceDate = local?.date ?? "";
    form.onceTime = local?.time ?? "09:00";
  }
  return form;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Field → message map; empty means the form is valid. */
export type TaskFormErrors = Record<string, string>;

export function isTaskFormValid(errors: TaskFormErrors): boolean {
  return Object.keys(errors).length === 0;
}

export interface TargetNameLookups {
  sessionName: (id: string) => string | undefined;
  projectName: (id: string) => string | undefined;
  workflowName: (id: string) => string | undefined;
  agentLabel: (id: string) => string | undefined;
}

const FALLBACK_LOOKUPS: TargetNameLookups = {
  sessionName: () => undefined,
  projectName: () => undefined,
  workflowName: () => undefined,
  agentLabel: () => undefined,
};

/** The target in plain words for a list row or the detail header. */
export function describeTarget(
  action: ScheduleAction,
  lookups: TargetNameLookups = FALLBACK_LOOKUPS
): string {
  switch (action.kind) {
    case "send_prompt":
      return `Prompt → ${lookups.sessionName(action.sessionId) ?? action.sessionId}`;
    case "assistant_turn":
      // Retired: readable history, never a live link into the assistant.
      return `Retired assistant task (${action.conversationId})`;
    case "create_session": {
      const agent = lookups.agentLabel(action.agentType) ?? action.agentType;
      const project = lookups.projectName(action.projectId) ?? action.projectId;
      return `New ${agent} session in ${project}`;
    }
    case "start_workflow": {
      const name = lookups.workflowName(action.workflowId) ?? action.workflowId;
      return action.revision === "follow_latest"
        ? `Workflow ${name} (follows latest)`
        : `Workflow ${name} (revision ${action.revision})`;
    }
  }
}

/** The cadence in plain words (the schedule union, or a legacy row's kept
 * recurrence). */
export function describeCadence(
  def: Pick<ScheduleDefinition, "schedule" | "recurrence">,
  timeZone?: string | null
): string {
  const rule = def.schedule;
  if (!rule)
    return def.recurrence ? `Legacy ${def.recurrence} cadence` : "Once";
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

/** Format a UTC ISO instant in `timeZone` (falling back to UTC when null —
 * legacy and interval rows carry no zone). */
export function formatInstant(iso: string, timeZone: string | null): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone ?? "UTC",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
}

/** The next occurrence for a list row: local wall clock in the definition's
 * zone, "Paused", or "No future run". */
export function describeNextRun(def: ScheduleDefinition): string {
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

/** A local wall-clock date+time in `timeZone` → a UTC ISO instant, or null
 * when the local time does not exist (DST spring-forward gap). */
export function localDateTimeToUtcIso(
  date: string,
  time: string,
  timeZone: string
): string | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const hm = parseHm(time);
  if (!dm || !hm) return null;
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

/** A UTC ISO instant → local {date, time} parts in `timeZone` (for the edit
 * form's once fields). Null when the instant or zone is unusable. */
export function utcIsoToLocalParts(
  iso: string,
  timeZone: string
): { date: string; time: string } | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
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

/** Build the v2 schedule rule from the form, or collect field errors. */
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
          errors.onceTime ??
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
  const name = form.name.trim();
  if (!name) errors.name = "Name is required";
  else if (name.length > SCHEDULE_NAME_MAX_CHARS)
    errors.name = `Name must be at most ${SCHEDULE_NAME_MAX_CHARS} characters`;

  const prompt = form.prompt;
  if (prompt.length > SCHEDULE_PROMPT_MAX_CHARS)
    errors.prompt = `Prompt must be at most ${SCHEDULE_PROMPT_MAX_CHARS} characters`;
  switch (form.kind) {
    case "send_prompt":
      if (!form.sessionId) errors.sessionId = "Pick a session";
      if (!prompt.trim()) errors.prompt = "Prompt is required";
      break;
    case "assistant_turn":
      // Retired: the form can no longer build a valid assistant task.
      errors.kind = "Assistant tasks are retired — pick another action";
      break;
    case "create_session":
      if (!form.projectId) errors.projectId = "Pick a project";
      if (!form.agentType) errors.agentType = "Pick an agent";
      if (!prompt.trim()) errors.prompt = "Prompt is required";
      break;
    case "start_workflow":
      if (!form.workflowId) errors.workflowId = "Pick a saved workflow";
      if (
        form.workflowRevisionMode === "pinned" &&
        !Number.isInteger(form.workflowRevision)
      ) {
        errors.workflowRevision = "Revision must be a whole number";
      }
      break;
  }

  if (!isValidTimeZone(form.timezone)) {
    errors.timezone = "Timezone must be a valid IANA zone name";
  } else if (!form.legacyRecurrence) {
    buildRule(form, nowMs, errors);
  }
  return errors;
}

/** The wire body for POST (create) / PATCH (edit), or null when the form is
 * invalid (read `errors`). A legacy row's cadence is omitted so the server
 * keeps it unchanged. */
export function buildWriteBody(
  form: TaskFormState,
  nowMs: number
): { body: ScheduleWriteBody | null; errors: TaskFormErrors } {
  const errors = validateTaskForm(form, nowMs);
  if (!isTaskFormValid(errors)) return { body: null, errors };
  const action: ScheduleAction =
    form.kind === "send_prompt"
      ? { kind: "send_prompt", sessionId: form.sessionId, prompt: form.prompt }
      : form.kind === "assistant_turn"
        ? // Unreachable from the UI (the picker never offers it) and refused
          // 422 by the API — kept only so the exhaustive switch typechecks.
          { kind: "assistant_turn", conversationId: "", prompt: form.prompt }
        : form.kind === "create_session"
          ? {
              kind: "create_session",
              projectId: form.projectId,
              agentType: form.agentType,
              model: form.model || null,
              name: form.sessionName.trim(),
              prompt: form.prompt,
            }
          : {
              kind: "start_workflow",
              workflowId: form.workflowId,
              revision:
                form.workflowRevisionMode === "follow_latest"
                  ? "follow_latest"
                  : form.workflowRevision,
            };
  const body: ScheduleWriteBody = {
    name: form.name.trim(),
    enabled: form.enabled,
    action,
    missedPolicy: form.missedPolicy,
  };
  if (form.legacyRecurrence) {
    // Keep the legacy cadence: send neither schedule nor recurrence.
  } else {
    const rule = buildRule(form, nowMs, errors);
    if (!rule) return { body: null, errors };
    body.schedule = rule;
    body.timezone = form.timezone;
  }
  return { body, errors };
}
