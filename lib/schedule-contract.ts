/**
 * Scheduled tasks v2 — the wire contract shared by the scheduler service, its
 * routes (API/MCP) and the Tasks view. Pure types and tiny helpers only: no
 * node builtins, so client hooks can import it.
 *
 * `assistant_turn` stays in the kind union (and `assistant_proposal` in the
 * actors) for historical rows/occurrences, but the kind is RETIRED with the
 * My Stoa assistant backend: the schedule-targets handler refuses to validate
 * or dispatch it (legacy definitions remain readable, never runnable).
 */
import type { StoaSchedule } from "./schedule-rules";

export const SCHEDULE_ACTION_KINDS = [
  "send_prompt",
  "assistant_turn",
  "create_session",
  "start_workflow",
] as const;
export type ScheduleActionKind = (typeof SCHEDULE_ACTION_KINDS)[number];

/**
 * What a task dispatches. Each kind has its own validator and executor — no
 * arbitrary Command action is schedulable. Every id is resolved server-side.
 * The assistant_turn member is legacy: parseable for history, never
 * dispatchable (the schedule-targets registry owns the retired refusal).
 */
export type ScheduleAction =
  | { kind: "send_prompt"; sessionId: string; prompt: string }
  | {
      kind: "assistant_turn";
      conversationId: string;
      prompt: string;
    }
  | {
      kind: "create_session";
      projectId: string;
      agentType: string;
      /** Null keeps the agent's own default model. */
      model: string | null;
      /** Session name; empty for the agent's default naming. */
      name: string;
      prompt: string;
    }
  | {
      kind: "start_workflow";
      workflowId: string;
      /** The pinned definition revision, or the explicit follow-latest policy. */
      revision: number | "follow_latest";
    };

export const SCHEDULE_MISSED_POLICIES = ["skip", "catchup_once"] as const;
export type ScheduleMissedPolicy = (typeof SCHEDULE_MISSED_POLICIES)[number];

/** Who created or last changed a definition. `scheduler` and `recovery` only
 * appear on occurrences. */
export const SCHEDULE_ACTORS = [
  "operator",
  "assistant_proposal",
  "mcp",
] as const;
export type ScheduleActor = (typeof SCHEDULE_ACTORS)[number];

export const SCHEDULE_RUN_STATUSES = [
  "scheduled",
  "dispatching",
  "waiting_approval",
  "running",
  "delivered",
  "completed",
  "succeeded",
  "failed",
  "interrupted",
  "missed",
  "skipped_overlap",
  "canceled",
] as const;
export type ScheduleRunStatus = (typeof SCHEDULE_RUN_STATUSES)[number];

/** An occurrence in one of these states blocks the next one (skip overlap). */
export const SCHEDULE_ACTIVE_RUN_STATUSES: readonly ScheduleRunStatus[] = [
  "dispatching",
  "waiting_approval",
  "running",
];

/** An occurrence that will never change state on its own. */
export const SCHEDULE_TERMINAL_RUN_STATUSES: readonly ScheduleRunStatus[] = [
  "delivered",
  "completed",
  "succeeded",
  "failed",
  "interrupted",
  "missed",
  "skipped_overlap",
  "canceled",
];

export function isScheduleRunTerminal(status: ScheduleRunStatus): boolean {
  return SCHEDULE_TERMINAL_RUN_STATUSES.includes(status);
}

export const SCHEDULE_NAME_MAX_CHARS = 256;
export const SCHEDULE_PROMPT_MAX_CHARS = 20_000;
export const SCHEDULE_TARGET_JSON_MAX_BYTES = 8 * 1024;
export const SCHEDULE_RULE_JSON_MAX_BYTES = 2 * 1024;
/** A catch-up dispatches only an instant no older than this at recovery. */
export const CATCHUP_ONCE_MAX_AGE_MINUTES = 15;

/** SCH-010: the due batch bound and the concurrent async target-call bound. */
export const SCHEDULE_TICK_MAX_DISPATCHES = 50;
export const SCHEDULE_MAX_CONCURRENT_TARGETS = 4;
/** A dispatch lease expires after this long without a completion. */
export const SCHEDULE_DISPATCH_LEASE_MS = 120_000;
/** Upper bound on elapsed instants enumerated per schedule at recovery — the
 * event records the count, never an unbounded backlog replay. */
export const SCHEDULE_MISSED_PROBE_CAP = 200;

/** Bounded failure codes stored on an occurrence (never a prompt body). */
export const SCHEDULE_FAILURE_CODES = [
  "ACTION_HASH_MISMATCH",
  "TARGET_UNAVAILABLE",
  "EXECUTOR_FAILED",
  "INTERRUPTED",
  "RECOVERY_BLOCKED",
] as const;
export type ScheduleFailureCode = (typeof SCHEDULE_FAILURE_CODES)[number];

export const SCHEDULE_LIST_DEFAULT_LIMIT = 50;
export const SCHEDULE_LIST_MAX_LIMIT = 100;
export const SCHEDULE_RUN_LIST_DEFAULT_LIMIT = 50;
export const SCHEDULE_RUN_LIST_MAX_LIMIT = 100;

/** A task definition as the API returns it. */
export interface ScheduleDefinition {
  id: string;
  name: string;
  enabled: boolean;
  /** Incremented by every prompt, target, profile, schedule or timezone change. */
  version: number;
  action: ScheduleAction;
  /** SHA-256 of the canonical action; re-checked before every dispatch. */
  actionHash: string;
  /** The v2 rule, or null for a legacy row that still uses `recurrence`. */
  schedule: StoaSchedule | null;
  /** Legacy hourly/daily/weekly recurrence, kept on its existing UTC math. */
  recurrence: string | null;
  /** IANA zone for wall-clock rules; null for legacy and pure-UTC rules. */
  timezone: string | null;
  missedPolicy: ScheduleMissedPolicy;
  /** Null while the task is paused or has no future occurrence. */
  nextRunAt: string | null;
  lastOccurrenceId: string | null;
  /** Latest persisted outcome, additive for older API clients. */
  lastOccurrenceStatus?: ScheduleRunStatus | null;
  /** Bounded safe diagnostic; never a prompt body. */
  lastError: string | null;
  actor: ScheduleActor;
  createdAt: string;
  updatedAt: string;
}

/** One occurrence of the immutable ledger. */
export interface ScheduleOccurrence {
  id: string;
  scheduleId: string;
  scheduleVersion: number;
  scheduledFor: string;
  status: ScheduleRunStatus;
  sessionId: string | null;
  runId: string | null;
  turnId: string | null;
  failureCode: string | null;
  errorSummary: string | null;
  /** operator (Run now), scheduler, or recovery. */
  actor: string;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface ScheduleListResponse {
  schedules: ScheduleDefinition[];
  nextOffset: number | null;
}

export interface ScheduleRunListResponse {
  runs: ScheduleOccurrence[];
  nextOffset: number | null;
}

/** POST /api/schedules and PATCH /api/schedules/[id] (PATCH also sends
 * `version`). A v2 task carries exactly one of `schedule` or legacy
 * `recurrence`; `timezone` is required by daily/weekly rules. */
export interface ScheduleWriteBody {
  name: string;
  enabled: boolean;
  action: ScheduleAction;
  schedule?: StoaSchedule | null;
  recurrence?: string | null;
  timezone?: string | null;
  missedPolicy?: ScheduleMissedPolicy;
  /** PATCH optimistic-concurrency revision; a stale one is a 409. */
  version?: number;
}

export const SCHEDULE_ERROR_CODES = [
  "INVALID_SCHEDULE",
  "REVISION_CONFLICT",
  "OVERLAP_CONFLICT",
  "TARGET_UNAVAILABLE",
  "ACTION_HASH_MISMATCH",
  "ARCHIVED",
  "CANCEL_CONFLICT",
] as const;
export type ScheduleErrorCode = (typeof SCHEDULE_ERROR_CODES)[number];
