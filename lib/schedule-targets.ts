/**
 * The scheduled-task target registry (docs/v3 §6.2): each action kind has its
 * own validator, pre-dispatch availability check, executor and startup
 * recovery resolver. V3-09 registered send_prompt (the legacy DB-before-queue
 * ordering, the injected enqueue, the queued-prompt coalescing as the final
 * guard and the missing-session disable); V3-10 adds assistant_turn /
 * create_session / start_workflow, each through its canonical service — no
 * loopback HTTP, no arbitrary Command action. Occurrence semantics per kind:
 * send_prompt ends `delivered` (queue-accepted ≠ success), assistant_turn ends
 * `completed`/`waiting_approval`, create_session ends `delivered` (the session
 * exists — the work has not run), start_workflow ends `succeeded` only from
 * the run's own accepted `succeeded` status.
 */
import { db, queries, type AssistantConversationRow } from "./db";
import type { ScheduleRow, ScheduleRunRow, Session } from "./db/types";
import {
  type ScheduleAction,
  type ScheduleActionKind,
  type ScheduleFailureCode,
  type ScheduleRunStatus,
  SCHEDULE_PROMPT_MAX_CHARS,
} from "./schedule-contract";
import { ScheduleValidationError } from "./schedule-errors";
import { isInteractiveSessionRole } from "./session-role";
import {
  cancelActiveTurn,
  findTurnByIdempotencyKey,
  getAssistantTurn,
  sendAssistantMessage,
} from "@/lib/assistant/service";
import { AssistantError } from "@/lib/assistant/errors";
import type { AssistantTurn } from "@/lib/assistant/contract";
import {
  executeCreateSession,
  type CreatedSession,
  type ResolvedProject,
} from "@/lib/command/create-session";
import {
  validateCreateSessionParams,
  type CreateSessionParams,
} from "@/lib/command/actions";
import { getProject } from "@/lib/projects";
import { getWorkflowRunByIdempotencyKey } from "@/lib/pipeline/run-store";
import {
  cancelWorkflowRun,
  getWorkflowRunView,
  specFromDefinitionDoc,
  startPipeline,
} from "@/lib/pipeline/start";
import {
  docToSpec,
  parseBuilderDoc,
  type SavedWorkflow,
} from "@/lib/pipeline/builder-model";
import { getSavedWorkflow } from "@/lib/saved-workflows";

/** The injected side effects + clock (fake in tests). The `services` fields
 * swap a canonical target service for a fake; absent means the real one. */
export interface ScheduleDispatchDeps {
  /** The legacy prompt enqueue; may be async for concurrency bounding. */
  enqueuePrompt: (sessionId: string, prompt: string) => void | Promise<void>;
  /** True when the identical prompt is still pending in the target queue. */
  isQueued: (sessionId: string, prompt: string) => boolean;
  /** Clock; defaults to Date.now. */
  now?: () => number;
  /** Canonical target services (assistant / workflow / session). */
  services?: Partial<ScheduleTargetServices>;
}

/** The canonical services the V3-10 targets dispatch through. */
export interface ScheduleTargetServices {
  sendAssistantTurn: typeof sendAssistantMessage;
  cancelAssistantTurn: typeof cancelActiveTurn;
  getAssistantTurn: typeof getAssistantTurn;
  findAssistantTurn: typeof findTurnByIdempotencyKey;
  createSession: typeof executeCreateSession;
  getSavedWorkflow: typeof getSavedWorkflow;
  startWorkflowRun: typeof startPipeline;
  cancelWorkflowRun: typeof cancelWorkflowRun;
  getWorkflowRunView: typeof getWorkflowRunView;
  findWorkflowRunByKey: typeof getWorkflowRunByIdempotencyKey;
}

const DEFAULT_SERVICES: ScheduleTargetServices = {
  sendAssistantTurn: sendAssistantMessage,
  cancelAssistantTurn: cancelActiveTurn,
  getAssistantTurn: getAssistantTurn,
  findAssistantTurn: findTurnByIdempotencyKey,
  createSession: executeCreateSession,
  getSavedWorkflow: getSavedWorkflow,
  startWorkflowRun: startPipeline,
  cancelWorkflowRun: cancelWorkflowRun,
  getWorkflowRunView: getWorkflowRunView,
  findWorkflowRunByKey: getWorkflowRunByIdempotencyKey,
};

/** The injected service for `name`, or the real one. */
export function targetService<K extends keyof ScheduleTargetServices>(
  deps: ScheduleDispatchDeps | undefined,
  name: K
): ScheduleTargetServices[K] {
  return (deps?.services?.[name] ??
    DEFAULT_SERVICES[name]) as ScheduleTargetServices[K];
}

/** The outcome of one target call, persisted onto the occurrence. */
export interface ScheduleExecuteResult {
  status: ScheduleRunStatus;
  sessionId?: string | null;
  runId?: string | null;
  turnId?: string | null;
  failureCode?: ScheduleFailureCode | null;
  errorSummary?: string | null;
  /** Set when the target is permanently broken (deleted/drifted/invalid): the
   * caller pauses the task with this bounded diagnostic instead of burning a
   * failed occurrence on every tick. */
  disableTaskWithError?: string;
}

export interface ScheduleExecuteContext {
  occurrenceId: string;
  scheduledFor: string;
  deps: ScheduleDispatchDeps;
}

export interface ScheduleTargetHandler {
  kind: ScheduleActionKind;
  /** Structural validation (422). Target EXISTENCE is preflight's job. */
  validate(raw: unknown, nowMs: number): ScheduleAction;
  /** Cheap target-availability check BEFORE the dispatch transaction — a gone
   * target disables the task instead of burning an occurrence. */
  preflight(action: ScheduleAction, deps?: ScheduleDispatchDeps): boolean;
  /** Bounded safe diagnostic for a failed preflight. */
  unavailableSummary(action: ScheduleAction): string;
  /** The side effect. Runs ONLY after the occurrence transaction committed. */
  execute(
    action: ScheduleAction,
    ctx: ScheduleExecuteContext
  ): Promise<ScheduleExecuteResult>;
  /** Startup reconciliation of an in-flight occurrence (SCH-030). */
  recover(
    occurrence: ScheduleRunRow,
    action: ScheduleAction,
    /** True when the persisted lease belongs to THIS process and is unexpired. */
    leaseOwned: boolean,
    deps?: ScheduleDispatchDeps
  ): ScheduleExecuteResult;
}

function fieldError(message: string): never {
  throw new ScheduleValidationError(message, 422, "INVALID_SCHEDULE");
}

/** The v2 prompt cap mirrors the legacy validateSchedulePrompt semantics but
 * reports a 422 (v2 field validation) instead of the legacy 400. */
function validateV2Prompt(raw: unknown): string {
  if (typeof raw !== "string") fieldError("action.prompt must be a string");
  const prompt = raw.trim();
  if (!prompt) fieldError("action.prompt is required");
  if (prompt.length > SCHEDULE_PROMPT_MAX_CHARS) {
    fieldError(`action.prompt exceeds ${SCHEDULE_PROMPT_MAX_CHARS} characters`);
  }
  return prompt;
}

function asObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fieldError("action must be an object");
  }
  return raw as Record<string, unknown>;
}

function requireId(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    fieldError(`action.${field} is required`);
  }
  return raw.trim();
}

const COALESCED_SUMMARY = "identical prompt still queued — coalesced";

const sendPromptHandler: ScheduleTargetHandler = {
  kind: "send_prompt",
  validate(raw) {
    const obj = asObject(raw);
    if (obj.kind !== "send_prompt") {
      fieldError('action.kind must be "send_prompt"');
    }
    return {
      kind: "send_prompt",
      sessionId: requireId(obj.sessionId, "sessionId"),
      prompt: validateV2Prompt(obj.prompt),
    };
  },

  preflight(action) {
    const session =
      (queries
        .getSession(db)
        .get((action as { sessionId: string }).sessionId) as
        Session | undefined) ?? null;
    return session !== null && isInteractiveSessionRole(session);
  },

  unavailableSummary(action) {
    // Session ids are safe diagnostics; the prompt never enters a log line.
    return `target session ${(action as { sessionId: string }).sessionId} missing or non-interactive`;
  },

  async execute(action, ctx) {
    const target = action as { sessionId: string; prompt: string };
    // Final coalescing guard (unchanged legacy semantics): a recurring prompt
    // whose target hasn't drained the last fire is never piled up.
    if (ctx.deps.isQueued(target.sessionId, target.prompt)) {
      return {
        status: "skipped_overlap",
        sessionId: target.sessionId,
        errorSummary: COALESCED_SUMMARY,
      };
    }
    await ctx.deps.enqueuePrompt(target.sessionId, target.prompt);
    // Delivered = durably accepted by the target queue — NOT task success.
    return { status: "delivered", sessionId: target.sessionId };
  },

  recover(occurrence, _action, _leaseOwned) {
    // The prompt queue is in-memory and dies with the process: after a crash
    // the enqueue may or may not have happened and no identity survives.
    // Interrupted — never silent delivery, never a blind duplicate (SCH-033).
    return {
      status: "interrupted",
      sessionId: occurrence.session_id,
      failureCode: "INTERRUPTED",
      errorSummary:
        "server restarted during dispatch; prompt queue is transient",
    };
  },
};

// ── assistant_turn ────────────────────────────────────────────────────────────

/** Map a turn's durable status to its occurrence outcome (§6.4). `generating`
 * after a restart means the provider call is gone — interrupted, not a silent
 * completion and never a blind re-send (MY-017 / SCH-033). */
export function assistantTurnOutcome(
  turn: AssistantTurn
): ScheduleExecuteResult {
  switch (turn.status) {
    case "completed":
      return { status: "completed", turnId: turn.id };
    case "needs_approval":
      return { status: "waiting_approval", turnId: turn.id };
    case "failed":
      return {
        status: "failed",
        failureCode: "EXECUTOR_FAILED",
        turnId: turn.id,
        errorSummary: "assistant turn failed",
      };
    case "canceled":
      return {
        status: "canceled",
        turnId: turn.id,
        errorSummary: "assistant turn was canceled",
      };
    case "generating":
      return {
        status: "interrupted",
        failureCode: "INTERRUPTED",
        turnId: turn.id,
        errorSummary: "server restarted while the assistant turn was running",
      };
  }
}

function conversationRow(
  conversationId: string
): AssistantConversationRow | null {
  return (
    (queries.getConversation(db).get(conversationId) as
      AssistantConversationRow | undefined) ?? null
  );
}

const assistantTurnHandler: ScheduleTargetHandler = {
  kind: "assistant_turn",
  validate(raw) {
    const obj = asObject(raw);
    if (obj.kind !== "assistant_turn") {
      fieldError('action.kind must be "assistant_turn"');
    }
    return {
      kind: "assistant_turn",
      conversationId: requireId(obj.conversationId, "conversationId"),
      prompt: validateV2Prompt(obj.prompt),
    };
  },

  preflight(action) {
    const row = conversationRow(
      (action as { conversationId: string }).conversationId
    );
    return row !== null && !row.archived_at;
  },

  unavailableSummary(action) {
    return `target conversation ${(action as { conversationId: string }).conversationId} missing or archived`;
  },

  async execute(action, ctx) {
    const target = action as { conversationId: string; prompt: string };
    // Preflight passed moments ago; a concurrent archive/delete races here.
    const row = conversationRow(target.conversationId);
    if (!row || row.archived_at) {
      return {
        status: "failed",
        failureCode: "TARGET_UNAVAILABLE",
        errorSummary: `target conversation ${target.conversationId} missing or archived`,
      };
    }
    try {
      // The occurrence id is the send's idempotency key (MY-014): a retry of
      // this dispatch reattaches to the same turn instead of a second send.
      const { turn, completion } = await targetService(
        ctx.deps,
        "sendAssistantTurn"
      )({
        conversationId: target.conversationId,
        text: target.prompt,
        revision: row.revision,
        idempotencyKey: ctx.occurrenceId,
      });
      // Background turn: the occurrence stays `running` and the progression
      // pass settles it from the turn's durable state.
      completion.catch(() => {});
      return { status: "running", turnId: turn.id };
    } catch (err) {
      if (err instanceof AssistantError) {
        // The conversation's one-active-turn rule (MY-011 / SCH-020): skip.
        if (err.code === "TURN_ACTIVE") {
          return {
            status: "skipped_overlap",
            turnId: err.activeTurnId,
            errorSummary: "conversation already has an active turn",
          };
        }
        if (
          err.code === "NOT_FOUND" ||
          (err.status === 409 && /archived/i.test(err.message))
        ) {
          return {
            status: "failed",
            failureCode: "TARGET_UNAVAILABLE",
            errorSummary: err.message,
          };
        }
        return {
          status: "failed",
          failureCode: "EXECUTOR_FAILED",
          errorSummary: err.message,
        };
      }
      throw err; // dispatch marks it interrupted — recovery rules, not a re-fire
    }
  },

  recover(occurrence, action, _leaseOwned, deps) {
    const conversationId = (action as { conversationId: string })
      .conversationId;
    // Exact identity: the send persisted the user message under the
    // occurrence id BEFORE any provider call, so a miss proves no send.
    const turn = targetService(deps, "findAssistantTurn")(
      conversationId,
      occurrence.id
    );
    if (!turn) {
      return {
        status: "interrupted",
        failureCode: "INTERRUPTED",
        errorSummary: "server restarted before the assistant turn started",
      };
    }
    return assistantTurnOutcome(turn);
  },
};

// ── create_session ────────────────────────────────────────────────────────────

const createSessionHandler: ScheduleTargetHandler = {
  kind: "create_session",
  validate(raw) {
    const obj = asObject(raw);
    if (obj.kind !== "create_session") {
      fieldError('action.kind must be "create_session"');
    }
    // The Command validator owns the security-relevant fields: agentType from
    // the session catalog, the model clamped to the STATIC catalog (a free
    // text model must never reach a launch argv), the name sanitized.
    const res = validateCreateSessionParams(obj);
    if (!res.ok) fieldError(res.reason);
    return {
      kind: "create_session",
      projectId: res.params.projectId,
      agentType: res.params.agentType,
      model: res.params.model ?? null,
      name: res.params.name ?? "",
      prompt: validateV2Prompt(obj.prompt),
    };
  },

  preflight(action) {
    return (
      getProject((action as { projectId: string }).projectId) !== undefined
    );
  },

  unavailableSummary(action) {
    return `target project ${(action as { projectId: string }).projectId} missing`;
  },

  async execute(action, ctx) {
    const target = action as {
      projectId: string;
      agentType: string;
      model: string | null;
      name: string;
      prompt: string;
    };
    const project = getProject(target.projectId);
    if (!project) {
      return {
        status: "failed",
        failureCode: "TARGET_UNAVAILABLE",
        errorSummary: `target project ${target.projectId} missing`,
      };
    }
    const resolved: ResolvedProject = {
      id: project.id,
      working_directory: project.working_directory,
      default_model: project.default_model,
    };
    const params: CreateSessionParams = {
      projectId: target.projectId,
      agentType: target.agentType as CreateSessionParams["agentType"],
      model: target.model ?? undefined,
      name: target.name || undefined,
      initialPrompt: target.prompt,
    };
    // Exactly the Command boundary: auto-approve stays hard-wired OFF.
    const created: CreatedSession = targetService(ctx.deps, "createSession")(
      params,
      resolved
    );
    // The Command boundary returns the seed prompt to a client; the scheduler
    // delivers it through the same queue path a typed-ahead prompt rides.
    if (created.initialPrompt) {
      await ctx.deps.enqueuePrompt(created.id, created.initialPrompt);
    }
    // Delivered = the requested session exists — not that the work succeeded.
    return { status: "delivered", sessionId: created.id };
  },

  recover() {
    // A session row may or may not exist and nothing links it back to this
    // occurrence (SCH-033): block further occurrences, request inspection.
    return {
      status: "failed",
      failureCode: "RECOVERY_BLOCKED",
      errorSummary:
        "a session may have been created; no recoverable identity — blocked for inspection",
    };
  },
};

// ── start_workflow ────────────────────────────────────────────────────────────

/** A terminal run status → its occurrence outcome; null while still in flight.
 * Only the run's own accepted `succeeded` maps to `succeeded` — never to
 * `completed` or `delivered`. */
function workflowRunOutcome(
  runId: string,
  status: string
): ScheduleExecuteResult | null {
  if (status === "succeeded") return { status: "succeeded", runId };
  if (
    status === "failed" ||
    status === "partial" ||
    status === "canceled" ||
    status === "interrupted"
  ) {
    return {
      status: "failed",
      failureCode: "EXECUTOR_FAILED",
      runId,
      errorSummary: `workflow run ${runId} ${status}`,
    };
  }
  return null; // pending / running — still in flight
}

function startWorkflowFailed(
  summary: string,
  disable = true
): ScheduleExecuteResult {
  return {
    status: "failed",
    failureCode: "EXECUTOR_FAILED",
    errorSummary: summary,
    // A broken/deleted/drifted workflow definition never heals on its own:
    // pause the task with the bounded diagnostic instead of failing forever.
    disableTaskWithError: disable ? summary : undefined,
  };
}

const startWorkflowHandler: ScheduleTargetHandler = {
  kind: "start_workflow",
  validate(raw) {
    const obj = asObject(raw);
    if (obj.kind !== "start_workflow") {
      fieldError('action.kind must be "start_workflow"');
    }
    const workflowId = requireId(obj.workflowId, "workflowId");
    const revision = obj.revision;
    if (revision === "follow_latest") {
      return { kind: "start_workflow", workflowId, revision: "follow_latest" };
    }
    if (
      typeof revision === "number" &&
      Number.isInteger(revision) &&
      revision >= 1
    ) {
      return { kind: "start_workflow", workflowId, revision };
    }
    fieldError('action.revision must be a positive integer or "follow_latest"');
  },

  preflight(action) {
    const target = action as {
      workflowId: string;
      revision: number | "follow_latest";
    };
    const row = queries.getSavedWorkflow(db).get(target.workflowId) as
      { revision: number | null } | undefined;
    if (!row) return false;
    // A pinned revision that is no longer current can never start faithfully
    // (only the current doc is executable) — the same disable path as a gone
    // target. follow_latest always tracks the current revision.
    return (
      target.revision === "follow_latest" ||
      (row.revision ?? 1) === target.revision
    );
  },

  unavailableSummary(action) {
    const target = action as {
      workflowId: string;
      revision: number | "follow_latest";
    };
    if (target.revision === "follow_latest") {
      return `saved workflow ${target.workflowId} missing`;
    }
    const row = queries.getSavedWorkflow(db).get(target.workflowId) as
      { revision: number | null } | undefined;
    return row
      ? `pinned revision ${target.revision} is no longer current (workflow is at ${row.revision ?? 1})`
      : `saved workflow ${target.workflowId} missing`;
  },

  async execute(action, ctx) {
    const target = action as {
      workflowId: string;
      revision: number | "follow_latest";
    };
    const workflow: SavedWorkflow | undefined = targetService(
      ctx.deps,
      "getSavedWorkflow"
    )(target.workflowId);
    if (!workflow) {
      return startWorkflowFailed(`saved workflow ${target.workflowId} missing`);
    }
    const revision =
      target.revision === "follow_latest" ? workflow.revision : target.revision;
    if (workflow.revision !== revision) {
      return startWorkflowFailed(
        `pinned revision ${revision} is no longer current (workflow is at ${workflow.revision})`
      );
    }
    let spec;
    try {
      const doc = parseBuilderDoc(JSON.stringify(workflow.doc));
      if (!doc) {
        return startWorkflowFailed("saved workflow doc is malformed");
      }
      spec = specFromDefinitionDoc(docToSpec(doc));
    } catch (err) {
      return startWorkflowFailed(
        err instanceof Error ? err.message : "saved workflow is not executable"
      );
    }
    // The occurrence id is the run's idempotency key (WF-051): a retried
    // dispatch reattaches to the existing run instead of a second start.
    const { run } = targetService(
      ctx.deps,
      "startWorkflowRun"
    )({
      spec,
      idempotencyKey: ctx.occurrenceId,
      definition: { id: workflow.id, revision },
      maxParallelism: workflow.executionDefaults.agentCount,
    });
    return { status: "running", runId: run.id };
  },

  recover(occurrence, _action, _leaseOwned, deps) {
    // Exact identity: the pending run row is persisted (with the occurrence id
    // as its idempotency key) BEFORE any worker spawns.
    const row = targetService(deps, "findWorkflowRunByKey")(occurrence.id);
    if (!row) {
      return {
        status: "interrupted",
        failureCode: "INTERRUPTED",
        errorSummary: "server restarted before the workflow run started",
      };
    }
    const outcome = workflowRunOutcome(row.id, row.status);
    if (outcome) return outcome;
    // Still pending/running: the executor died with the process; the run's own
    // startup reconciliation settles it — the occurrence is interrupted.
    return {
      status: "interrupted",
      failureCode: "INTERRUPTED",
      runId: row.id,
      errorSummary: "server restarted while the workflow run was active",
    };
  },
};

const HANDLERS: Partial<Record<ScheduleActionKind, ScheduleTargetHandler>> = {
  send_prompt: sendPromptHandler,
  assistant_turn: assistantTurnHandler,
  create_session: createSessionHandler,
  start_workflow: startWorkflowHandler,
};

/** The registry lookup for a wire action kind, or null when the kind is
 * defined in the contract but not yet executable. */
export function getTargetHandler(
  kind: ScheduleActionKind
): ScheduleTargetHandler | null {
  return HANDLERS[kind] ?? null;
}

/** The handler for a stored row. Every V3-09 row is send_prompt; a row whose
 * kind lost its handler (never produced) falls back to the legacy path. */
export function handlerForScheduleRow(row: ScheduleRow): ScheduleTargetHandler {
  return (row.action_kind as ScheduleActionKind) in HANDLERS
    ? HANDLERS[row.action_kind as ScheduleActionKind]!
    : sendPromptHandler;
}

/** True while a target of this kind keeps its occurrence open past the launch
 * (the tick reconciles these against their canonical state). */
export function isLongRunningKind(kind: string): boolean {
  return kind === "assistant_turn" || kind === "start_workflow";
}
