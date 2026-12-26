/**
 * Durable Tasks — wire contract shared by service, /api/tasks routes and the
 * Tasks view. Pure types and constants only: no Node builtins, safe on client.
 *
 * Exactly two action kinds (`queue_prompt`, `create_session`) and four rule
 * kinds (StoaSchedule). No aliases, no legacy recurrence.
 */
import type { StoaSchedule } from "./schedule-rules";

/** The nine agent harnesses a create_session task may launch (never shell). */
export const SESSION_AGENT_IDS = [
  "claude",
  "codex",
  "hermes",
  "kilo",
  "kimi",
  "prime",
  "opencode",
  "freehand",
  "qwen",
] as const;
export type SessionAgentId = (typeof SESSION_AGENT_IDS)[number];

export const TASK_ACTION_KINDS = ["queue_prompt", "create_session"] as const;
export type TaskActionKind = (typeof TASK_ACTION_KINDS)[number];

export type TaskAction =
  | { kind: "queue_prompt"; sessionId: string; prompt: string }
  | {
      kind: "create_session";
      projectId: string;
      agentType: SessionAgentId;
      model: string | null;
      /** Session name; empty string means default naming. */
      name: string;
      prompt: string;
    };

export const TASK_MISSED_POLICIES = ["skip", "catchup_once"] as const;
export type TaskMissedPolicy = (typeof TASK_MISSED_POLICIES)[number];

/** The ONLY active status; also enforced by the partial unique index. */
export const TASK_ACTIVE_STATUSES = ["dispatching"] as const;

export type TaskOccurrenceStatus =
  | "dispatching"
  | "delivered"
  | "failed"
  | "interrupted"
  | "missed"
  | "skipped_overlap"
  | "canceled";

export const TASK_OCCURRENCE_STATUSES: readonly TaskOccurrenceStatus[] = [
  "dispatching",
  "delivered",
  "failed",
  "interrupted",
  "missed",
  "skipped_overlap",
  "canceled",
];

export function isTaskOccurrenceTerminal(
  status: TaskOccurrenceStatus
): boolean {
  return status !== "dispatching";
}

export type TaskFailureCode =
  | "ACTION_HASH_MISMATCH"
  | "INVALID_ACTION"
  | "TARGET_UNAVAILABLE"
  | "EXECUTOR_FAILED"
  | "INTERRUPTED"
  | "RECOVERY_BLOCKED";

export const SCHEDULE_NAME_MAX_CHARS = 256;
export const SCHEDULE_PROMPT_MAX_CHARS = 20_000;
export const TASK_SESSION_NAME_MAX_CHARS = 80;
export const CATCHUP_ONCE_MAX_AGE_MINUTES = 15;

export const SCHEDULE_TICK_MAX_DISPATCHES = 50;
export const SCHEDULE_MAX_CONCURRENT_TARGETS = 4;
export const SCHEDULE_MISSED_PROBE_CAP = 200;
export const TASK_MAX_PER_SESSION = 100;
export const SCHEDULE_LIST_DEFAULT_LIMIT = 50;
export const SCHEDULE_LIST_MAX_LIMIT = 100;

export interface TaskDefinition {
  id: string;
  name: string;
  enabled: boolean;
  version: number;
  action: TaskAction;
  actionHash: string;
  schedule: StoaSchedule;
  timezone: string | null;
  missedPolicy: TaskMissedPolicy;
  /** Next fire instant (UTC ISO), null while paused. */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastOccurrenceId: string | null;
  lastOccurrenceStatus: TaskOccurrenceStatus | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskOccurrence {
  id: string;
  taskId: string;
  version: number;
  kind: TaskActionKind;
  scheduledFor: string;
  status: TaskOccurrenceStatus;
  actor: string;
  sessionId: string | null;
  failureCode: string | null;
  errorSummary: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface TaskListResponse {
  tasks: TaskDefinition[];
  nextOffset: number | null;
}

export interface TaskOccurrenceListResponse {
  occurrences: TaskOccurrence[];
  nextOffset: number | null;
}

export interface TaskWriteBody {
  name?: string;
  enabled?: boolean;
  action: TaskAction;
  schedule: StoaSchedule;
  timezone?: string | null;
  missedPolicy?: TaskMissedPolicy;
  version?: number;
}
