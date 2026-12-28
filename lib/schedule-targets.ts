/**
 * Target handlers for Durable Tasks: EXACTLY `queue_prompt` and `create_session`.
 *
 * Unknown kinds return null from `getTaskTargetHandler` and callers fail closed
 * — never fall back to `queue_prompt`.
 *
 * Executors run ONLY after the occurrence transaction commits.
 *  - `queue_prompt`: delivered into the idle-boundary prompt queue -> `delivered`
 *    (queue acceptance, NOT agent success). Ambiguous throw -> `interrupted`.
 *  - `create_session`: delegates to canonical `createTaskSession` from
 *    lib/session-service.ts (which hard-wires `auto_approve = 0`,
 *    `approval_mode = 'prompt'`, `task_occurrence_id` provenance and enqueues
 *    the initial prompt once by `occurrenceId` key).
 *
 * Conservative recovery (never re-fires effects):
 *  - `queue_prompt` -> `interrupted` (`INTERRUPTED`).
 *  - `create_session` -> `delivered` with the session id ONLY when exact
 *    provenance (`sessions.task_occurrence_id = occurrence.id`) exists;
 *    otherwise `failed` (`RECOVERY_BLOCKED`) + task paused.
 */
import { db } from "./db";
import { createTaskQueries } from "./db/queries/tasks";
import type {
  TaskAction,
  TaskFailureCode,
  TaskOccurrenceStatus,
} from "./schedule-contract";
import { executorErrorSummary } from "./schedule-progression";
import { createTaskSession, SessionCreateError } from "./session-service";

const q = createTaskQueries();

export interface ScheduleDispatchDeps {
  enqueuePrompt: (sessionId: string, prompt: string) => void | Promise<void>;
  isQueued: (sessionId: string, prompt: string) => boolean;
  now?: () => number;
  /** Optional test override; defaults to canonical session-service export. */
  createTaskSession?: typeof createTaskSession;
}

export interface TaskExecuteContext {
  occurrenceId: string;
  deps: ScheduleDispatchDeps;
}

export interface TaskExecuteResult {
  status: TaskOccurrenceStatus;
  sessionId?: string | null;
  failureCode?: TaskFailureCode | null;
  errorSummary?: string | null;
  disableTask?: boolean;
}

export interface TaskTargetHandler {
  kind: "queue_prompt" | "create_session";
  execute(
    action: TaskAction,
    ctx: TaskExecuteContext
  ): Promise<TaskExecuteResult>;
}

export function getTaskTargetHandler(kind: string): TaskTargetHandler | null {
  if (kind === "queue_prompt") return queuePromptHandler;
  if (kind === "create_session") return createSessionHandler;
  return null;
}

export function isTargetAvailable(action: TaskAction): boolean {
  if (action.kind === "queue_prompt") {
    const s = q.getSessionRow(db).get(action.sessionId) as
      { status?: string } | undefined;
    return !!s && s.status !== "dead";
  }
  if (action.kind === "create_session") {
    return !!q.getProjectRow(db).get(action.projectId);
  }
  return false;
}

export function targetUnavailableSummary(action: TaskAction): string {
  return action.kind === "queue_prompt"
    ? `target session ${action.sessionId} missing`
    : `target project ${action.projectId} missing`;
}

const AMBIGUOUS_CREATE_SUMMARY =
  "a session may have been created; no exact occurrence provenance — blocked for inspection";

function ambiguousCreateBlocked(): TaskExecuteResult {
  return {
    status: "failed",
    failureCode: "RECOVERY_BLOCKED",
    errorSummary: executorErrorSummary(AMBIGUOUS_CREATE_SUMMARY),
    disableTask: true,
  };
}

const queuePromptHandler: TaskTargetHandler = {
  kind: "queue_prompt",
  async execute(action, ctx) {
    if (action.kind !== "queue_prompt") {
      return {
        status: "failed",
        failureCode: "INVALID_ACTION",
        errorSummary: "action kind mismatch — dispatch refused",
      };
    }
    if (!isTargetAvailable(action)) {
      return {
        status: "failed",
        failureCode: "TARGET_UNAVAILABLE",
        errorSummary: targetUnavailableSummary(action),
      };
    }
    try {
      await ctx.deps.enqueuePrompt(action.sessionId, action.prompt);
    } catch {
      return {
        status: "interrupted",
        failureCode: "EXECUTOR_FAILED",
        errorSummary: executorErrorSummary("prompt enqueue failed"),
      };
    }
    return { status: "delivered", sessionId: action.sessionId };
  },
};

const createSessionHandler: TaskTargetHandler = {
  kind: "create_session",
  async execute(action, ctx) {
    if (action.kind !== "create_session") {
      return {
        status: "failed",
        failureCode: "INVALID_ACTION",
        errorSummary: "action kind mismatch — dispatch refused",
      };
    }
    if (!isTargetAvailable(action)) {
      return {
        status: "failed",
        failureCode: "TARGET_UNAVAILABLE",
        errorSummary: targetUnavailableSummary(action),
      };
    }
    const launch = ctx.deps.createTaskSession ?? createTaskSession;
    try {
      const session = await launch({
        projectId: action.projectId,
        agentType: action.agentType,
        model: action.model,
        prompt: action.prompt,
        occurrenceId: ctx.occurrenceId,
      });
      return { status: "delivered", sessionId: session.id };
    } catch (err) {
      // Exact provenance proves creation even if a later step threw.
      const proven = q.getSessionByOccurrenceId(db).get(ctx.occurrenceId) as
        { id: string } | undefined;
      if (proven) return { status: "delivered", sessionId: proven.id };
      // Validation errors from createTaskSession happen before insert.
      if (err instanceof SessionCreateError) {
        return {
          status: "failed",
          failureCode: "EXECUTOR_FAILED",
          errorSummary: executorErrorSummary("session creation refused"),
        };
      }
      return ambiguousCreateBlocked();
    }
  },
};
