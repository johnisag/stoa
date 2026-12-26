/**
 * Pure client-safe validation for Durable Tasks actions and write bodies.
 * Single validator shared by client forms and server service — rejects
 * unknown action kinds (no fallback), unknown fields (`autoApprove`, etc.),
 * `recurrence`, non-allowlisted agents (`shell`), unsafe models.
 */
import {
  SESSION_AGENT_IDS,
  SCHEDULE_NAME_MAX_CHARS,
  SCHEDULE_PROMPT_MAX_CHARS,
  TASK_SESSION_NAME_MAX_CHARS,
  TASK_MISSED_POLICIES,
  type SessionAgentId,
  type TaskAction,
  type TaskMissedPolicy,
} from "./schedule-contract";
import {
  isValidTimeZone,
  validateScheduleRule,
  type StoaSchedule,
} from "./schedule-rules";
import {
  getModelOptions,
  isFreeTextModelAgent,
  isSafeModel,
} from "./model-catalog";

export { SESSION_AGENT_IDS };

export type ValidationResult<T> =
  { ok: true; value: T } | { ok: false; error: string };

function fail<T>(error: string): ValidationResult<T> {
  return { ok: false, error };
}

function asObject(raw: unknown): Record<string, unknown> | null {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function unknownKey(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) return `${label} has unknown field "${key}"`;
  }
  return null;
}

function sanitizeText(value: string, max: number): string {
  let out = "";
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 127)) out += ch;
  }
  return out.trim().slice(0, max);
}

export function isSessionAgentId(raw: unknown): raw is SessionAgentId {
  return (
    typeof raw === "string" &&
    (SESSION_AGENT_IDS as readonly string[]).includes(raw)
  );
}

export function validateTaskPrompt(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") return fail("prompt must be a string");
  const prompt = raw.trim();
  if (!prompt) return fail("prompt is required");
  if (prompt.length > SCHEDULE_PROMPT_MAX_CHARS) {
    return fail(`prompt exceeds ${SCHEDULE_PROMPT_MAX_CHARS} characters`);
  }
  return { ok: true, value: prompt };
}

function validateModel(
  agentType: SessionAgentId,
  raw: unknown
): ValidationResult<string | null> {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") return fail("model must be a string or null");
  const model = raw.trim();
  if (!model) return { ok: true, value: null };
  if (model.length > 200 || !isSafeModel(model)) {
    return fail("model contains characters that are not allowed");
  }
  if (isFreeTextModelAgent(agentType)) return { ok: true, value: model };
  const options = getModelOptions(agentType);
  if (options.length === 0) return { ok: true, value: null };
  return {
    ok: true,
    value: options.some((o) => o.value === model) ? model : null,
  };
}

export function validateTaskAction(raw: unknown): ValidationResult<TaskAction> {
  const obj = asObject(raw);
  if (!obj) return fail("action must be an object");
  if (obj.kind === "queue_prompt") {
    const extra = unknownKey(obj, ["kind", "sessionId", "prompt"], "action");
    if (extra) return fail(extra);
    if (typeof obj.sessionId !== "string" || !obj.sessionId.trim()) {
      return fail("action.sessionId is required");
    }
    const prompt = validateTaskPrompt(obj.prompt);
    if (!prompt.ok) return prompt;
    return {
      ok: true,
      value: {
        kind: "queue_prompt",
        sessionId: obj.sessionId.trim(),
        prompt: prompt.value,
      },
    };
  }
  if (obj.kind === "create_session") {
    const extra = unknownKey(
      obj,
      ["kind", "projectId", "agentType", "model", "name", "prompt"],
      "action"
    );
    if (extra) return fail(extra);
    if (typeof obj.projectId !== "string" || !obj.projectId.trim()) {
      return fail("action.projectId is required");
    }
    let agentType: SessionAgentId = "claude";
    if (obj.agentType !== undefined && obj.agentType !== null) {
      if (!isSessionAgentId(obj.agentType)) {
        return fail(`unsupported agent "${String(obj.agentType)}"`);
      }
      agentType = obj.agentType;
    }
    const model = validateModel(agentType, obj.model);
    if (!model.ok) return model;
    if (obj.name != null && typeof obj.name !== "string") {
      return fail("action.name must be a string");
    }
    const name =
      typeof obj.name === "string"
        ? sanitizeText(obj.name, TASK_SESSION_NAME_MAX_CHARS)
        : "";
    const prompt = validateTaskPrompt(obj.prompt);
    if (!prompt.ok) return prompt;
    return {
      ok: true,
      value: {
        kind: "create_session",
        projectId: obj.projectId.trim(),
        agentType,
        model: model.value,
        name,
        prompt: prompt.value,
      },
    };
  }
  return fail('action.kind must be "queue_prompt" or "create_session"');
}

export interface TaskFields {
  name: string;
  enabled: boolean;
  action: TaskAction;
  schedule: StoaSchedule;
  timezone: string | null;
  missedPolicy: TaskMissedPolicy;
}

function parseFields(
  obj: Record<string, unknown>,
  base: TaskFields | null,
  nowMs: number
): ValidationResult<
  TaskFields & { scheduleChanged: boolean; actionChanged: boolean }
> {
  if (Object.hasOwn(obj, "recurrence")) {
    return fail("legacy recurrence is not supported; use schedule");
  }
  const extra = unknownKey(
    obj,
    [
      "name",
      "enabled",
      "action",
      "schedule",
      "timezone",
      "missedPolicy",
      "version",
    ],
    "body"
  );
  if (extra) return fail(extra);

  let name = base?.name ?? "";
  if (obj.name !== undefined || !base) {
    if (obj.name != null && typeof obj.name !== "string") {
      return fail("name must be a string");
    }
    name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (name.length > SCHEDULE_NAME_MAX_CHARS) {
      return fail(`name exceeds ${SCHEDULE_NAME_MAX_CHARS} characters`);
    }
  }
  const enabled =
    obj.enabled === undefined ? (base?.enabled ?? true) : obj.enabled;
  if (typeof enabled !== "boolean") return fail("enabled must be a boolean");

  const actionRes =
    obj.action !== undefined || !base
      ? validateTaskAction(obj.action)
      : ({ ok: true, value: base.action } as const);
  if (!actionRes.ok) return actionRes;

  let rule: StoaSchedule;
  if (obj.schedule !== undefined || !base) {
    const res = validateScheduleRule(obj.schedule, nowMs);
    if (!res.ok) return fail(res.error);
    rule = res.rule;
  } else {
    rule = base.schedule;
  }
  const tzRaw = obj.timezone !== undefined ? obj.timezone : base?.timezone;
  let timezone: string | null = null;
  if (rule.kind === "daily" || rule.kind === "weekly") {
    if (!isValidTimeZone(tzRaw)) {
      return fail(
        "timezone must be a valid IANA zone name for daily/weekly rules"
      );
    }
    timezone = tzRaw;
  } else if (tzRaw != null && tzRaw !== "") {
    if (!isValidTimeZone(tzRaw))
      return fail("timezone must be a valid IANA zone name");
    timezone = tzRaw;
  }

  let missedPolicy: TaskMissedPolicy = base?.missedPolicy ?? "skip";
  if (obj.missedPolicy !== undefined) {
    if (
      typeof obj.missedPolicy !== "string" ||
      !(TASK_MISSED_POLICIES as readonly string[]).includes(obj.missedPolicy)
    ) {
      return fail('missedPolicy must be "skip" or "catchup_once"');
    }
    missedPolicy = obj.missedPolicy as TaskMissedPolicy;
  }

  return {
    ok: true,
    value: {
      name,
      enabled,
      action: actionRes.value,
      schedule: rule,
      timezone,
      missedPolicy,
      scheduleChanged:
        !base ||
        JSON.stringify(rule) !== JSON.stringify(base.schedule) ||
        timezone !== base.timezone,
      actionChanged:
        !base ||
        JSON.stringify(actionRes.value) !== JSON.stringify(base.action),
    },
  };
}

export function parseTaskCreate(
  body: unknown,
  nowMs: number
): ValidationResult<TaskFields> {
  const obj = asObject(body);
  if (!obj) return fail("body must be an object");
  return parseFields(obj, null, nowMs);
}

export function parseTaskPatch(
  current: TaskFields,
  body: unknown,
  nowMs: number
): ValidationResult<
  TaskFields & { scheduleChanged: boolean; actionChanged: boolean }
> {
  const obj = asObject(body);
  if (!obj) return fail("body must be an object");
  return parseFields(obj, current, nowMs);
}
