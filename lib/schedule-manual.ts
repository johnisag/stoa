/**
 * The operator-facing occurrence operations (docs/v3 §7.3/§7.4, SCH-021,
 * SCH-014, SCH-UI-004/005): Run now (a MANUAL occurrence with the current
 * definition version and the same approval and overlap rules — 409 with a link
 * instead of a silent skip), per-target occurrence cancel, archive (the
 * DEFAULT removal: hide + pause, keep every occurrence) and the bounded
 * occurrence history. Physical delete stays on the legacy DELETE path.
 */
import { randomUUID } from "crypto";
import { db, queries, type ScheduleRow, type ScheduleRunRow } from "./db";
import {
  type ScheduleOccurrence,
  SCHEDULE_DISPATCH_LEASE_MS,
  SCHEDULE_RUN_LIST_DEFAULT_LIMIT,
  SCHEDULE_RUN_LIST_MAX_LIMIT,
} from "./schedule-contract";
import {
  actionFromRow,
  definitionSnapshotJson,
  wireSchedule,
  wireScheduleRun,
  type ScheduleWireDefinition,
} from "./schedule-definition";
import {
  handlerForScheduleRow,
  targetService,
  type ScheduleDispatchDeps,
} from "./schedule-targets";
import { executePlanned } from "./schedule-tick";
import {
  ScheduleConflictError,
  ScheduleValidationError,
} from "./schedule-errors";
import { getSchedule } from "./scheduler";
import { listQueue, removeAt, enqueuePrompt } from "./prompt-queue";
import { AssistantError } from "@/lib/assistant/errors";
import { broadcastServerEvent } from "./server-events";

/** The process-real dispatch deps for route callers: the same in-memory queue
 * the status ticker drains (server.ts arms the scheduler with this exact set). */
export function realScheduleDeps(): ScheduleDispatchDeps {
  return {
    enqueuePrompt: (sessionId, prompt) => {
      enqueuePrompt(sessionId, prompt);
    },
    isQueued: (sessionId, prompt) => listQueue(sessionId).includes(prompt),
  };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function fieldError(
  message: string,
  status = 422,
  code = "INVALID_SCHEDULE"
): never {
  throw new ScheduleValidationError(message, status, code);
}

function getRow(id: string): ScheduleRow | null {
  return (queries.getSchedule(db).get(id) as ScheduleRow | undefined) ?? null;
}

function getRun(id: string): ScheduleRunRow | null {
  return (
    (queries.getScheduleRun(db).get(id) as ScheduleRunRow | undefined) ?? null
  );
}

/** 409 with a link to the occurrence that blocks a manual dispatch. */
export class ScheduleOverlapError extends ScheduleValidationError {
  constructor(
    message: string,
    readonly activeOccurrenceId: string
  ) {
    super(message, 409, "OVERLAP_CONFLICT");
    this.name = "ScheduleOverlapError";
  }
}

export interface RunNowOptions {
  /** Optional client idempotency key: a retry returns the SAME occurrence. */
  idempotencyKey?: unknown;
  deps: ScheduleDispatchDeps;
  nowMs?: number;
}

export interface RunNowResult {
  created: boolean;
  occurrence: ScheduleOccurrence;
}

/** Run now (SCH-021): a manual occurrence at the CURRENT definition version,
 * same approval and overlap rules. The cadence is untouched — a manual run
 * never consumes a scheduled instant. */
export async function runScheduledTaskNow(
  id: string,
  opts: RunNowOptions
): Promise<RunNowResult> {
  const row = getSchedule(id);
  if (!row) fieldError("not found", 404);
  if (row.archived_at) {
    fieldError("task is archived", 409, "ARCHIVED");
  }
  const action = actionFromRow(row);
  if (!action) fieldError("stored action is corrupt");
  const handler = handlerForScheduleRow(row);
  // A manual request is answered, never silently skipped: an unavailable
  // target is a 404 (the next tick would disable the task on its own).
  if (!handler.preflight(action, opts.deps)) {
    fieldError(handler.unavailableSummary(action), 404, "TARGET_UNAVAILABLE");
  }

  let key: string | null = null;
  if (opts.idempotencyKey !== undefined && opts.idempotencyKey !== null) {
    if (
      typeof opts.idempotencyKey !== "string" ||
      !opts.idempotencyKey.trim() ||
      opts.idempotencyKey.length > 128
    ) {
      fieldError(
        "idempotencyKey must be a non-empty string of at most 128 characters"
      );
    }
    key = opts.idempotencyKey.trim();
    const existing = queries.getScheduleRunByKey(db).get(row.id, key) as
      ScheduleRunRow | undefined;
    if (existing) {
      return { created: false, occurrence: wireScheduleRun(existing) };
    }
  }

  const nowMs = opts.nowMs ?? Date.now();
  const planned = db.transaction(
    (): {
      kind: "created" | "existing";
      row: ScheduleRow;
      occurrenceId?: string;
      existing?: ScheduleRunRow;
    } => {
      const fresh = getRow(row.id)!;
      if (!fresh || fresh.archived_at) {
        fieldError("task is archived", 409, "ARCHIVED");
      }
      if (fresh.version !== row.version) {
        throw new ScheduleConflictError(
          "task changed during the request; retry",
          fresh.version,
          fresh.updated_at
        );
      }
      // Same overlap rule as the tick (SCH-020/021) — but a manual request gets
      // a 409 with the blocking occurrence's id instead of a persisted skip.
      const active = queries
        .listActiveScheduleRunsForSchedule(db)
        .get(fresh.id) as ScheduleRunRow | undefined;
      if (active) {
        throw new ScheduleOverlapError(
          `overlap of in-flight occurrence ${active.id}`,
          active.id
        );
      }
      const occurrenceKey = key ?? `manual-${randomUUID()}`;
      const dup = queries
        .getScheduleRunByKey(db)
        .get(fresh.id, occurrenceKey) as ScheduleRunRow | undefined;
      if (dup) return { kind: "existing", row: fresh, existing: dup };
      const occurrenceId = randomUUID();
      queries.insertScheduleRun(db).run(
        occurrenceId,
        fresh.id,
        fresh.version,
        definitionSnapshotJson(fresh, action),
        iso(nowMs),
        occurrenceKey,
        "dispatching",
        JSON.stringify({
          owner: `manual-${process.pid}`,
          expiresAt: iso(nowMs + SCHEDULE_DISPATCH_LEASE_MS),
        }),
        action.kind === "send_prompt" ? action.sessionId : null,
        null,
        null,
        fresh.action_hash,
        null,
        null,
        "operator",
        iso(nowMs),
        iso(nowMs),
        null
      );
      queries
        .setScheduleLastOccurrence(db)
        .run(iso(nowMs), occurrenceId, fresh.id);
      return { kind: "created", row: fresh, occurrenceId };
    }
  )();

  if (planned.kind === "existing") {
    return {
      created: false,
      occurrence: wireScheduleRun(planned.existing!),
    };
  }

  await executePlanned(
    planned.row,
    {
      occurrenceId: planned.occurrenceId!,
      action,
      scheduledFor: iso(nowMs),
    },
    "operator",
    opts.deps
  );
  const run = getRun(planned.occurrenceId!)!;
  return { created: true, occurrence: wireScheduleRun(run) };
}

/** Archive (SCH-UI-005): the DEFAULT removal. Hides the task, pauses it and
 * retains every occurrence; physical delete stays the separate DELETE route.
 * Idempotent — archiving an archived task returns it unchanged. */
export function archiveScheduledTask(
  id: string,
  nowMs = Date.now()
): ScheduleWireDefinition {
  const row = getSchedule(id);
  if (!row) fieldError("not found", 404);
  if (!row.archived_at) {
    queries.archiveSchedule(db).run(iso(nowMs), id);
    broadcastServerEvent({ type: "schedule_changed", scheduleId: id });
  }
  return wireSchedule(getRow(id)!);
}

export interface ScheduleRunListPage {
  runs: ScheduleOccurrence[];
  /** Offset of the next page, or null when this page is the last one. */
  nextOffset: number | null;
}

/** The bounded occurrence history of one task, newest first. */
export function listScheduleOccurrences(
  id: string,
  rawLimit?: number,
  offset = 0
): ScheduleRunListPage {
  if (!getSchedule(id)) fieldError("not found", 404);
  const limit = Math.max(
    1,
    Math.min(
      Math.floor(rawLimit ?? SCHEDULE_RUN_LIST_DEFAULT_LIMIT),
      SCHEDULE_RUN_LIST_MAX_LIMIT
    )
  );
  const rows = queries
    .listScheduleRuns(db)
    .all(id, limit + 1, offset) as ScheduleRunRow[];
  const hasNext = rows.length > limit;
  const page = hasNext ? rows.slice(0, limit) : rows;
  return {
    runs: page.map(wireScheduleRun),
    nextOffset: hasNext ? offset + limit : null,
  };
}

function refuseCancel(message: string): never {
  fieldError(message, 409, "CANCEL_CONFLICT");
}

/** The operator's cancel transition (also valid for a `delivered` prompt that
 * still sits in the queue — resolveActive's guard only knows active rows).
 * False when the row was settled concurrently (a progression pass won). */
async function settleCanceled(
  row: ScheduleRow,
  runId: string,
  summary: string,
  nowMs: number
): Promise<boolean> {
  const changed =
    queries.cancelScheduleRun(db).run(null, summary, iso(nowMs), runId)
      .changes > 0;
  if (changed) {
    broadcastServerEvent({
      type: "schedule_changed",
      scheduleId: row.id,
      occurrenceId: runId,
    });
    console.log(
      `scheduler-cancel: schedule=${row.id} occurrence=${runId} kind=${row.action_kind} status=canceled`
    );
  }
  return changed;
}

/** The snapshot's action for THIS occurrence (the definition may have been
 * edited since it fired — occurrences never rewrite). */
function snapshotAction(run: ScheduleRunRow): Record<string, unknown> | null {
  try {
    const snapshot = JSON.parse(run.definition_snapshot) as {
      action?: Record<string, unknown>;
    };
    return snapshot.action ?? null;
  } catch {
    return null;
  }
}

/**
 * Cancel ONE occurrence according to its target (SCH-014): a still-queued
 * prompt is removed from the queue; a workflow run is cancelled through the
 * existing cancel service; an active assistant turn through the assistant
 * cancel boundary. A create_session occurrence that already created its
 * session cannot be undone and is refused with 409. Pausing/archiving never
 * kills active work — cancel is the explicit operator action for that.
 */
export async function cancelScheduleOccurrence(
  scheduleId: string,
  runId: string,
  opts: { deps: ScheduleDispatchDeps; nowMs?: number }
): Promise<ScheduleOccurrence> {
  const row = getSchedule(scheduleId);
  if (!row) fieldError("not found", 404);
  const run = getRun(runId);
  if (!run || run.schedule_id !== scheduleId) {
    fieldError("occurrence not found", 404);
  }
  const nowMs = opts.nowMs ?? Date.now();

  if (row.action_kind === "create_session") {
    // The side effect is a session row: it already exists or is mid-flight,
    // and neither can be undone.
    refuseCancel(
      run.status === "delivered"
        ? "the session was already created and cannot be undone"
        : "a session creation cannot be canceled"
    );
  }

  if (run.status === "dispatching") {
    refuseCancel("the occurrence is still dispatching");
  }

  const action = actionFromRow(row);
  if (!action) fieldError("stored action is corrupt");

  if (action.kind === "send_prompt") {
    // Cancel is meaningful only while the prompt still sits in the queue.
    if (run.status !== "delivered") {
      refuseCancel(`a ${run.status} occurrence cannot be canceled`);
    }
    const snapshot = snapshotAction(run) as {
      sessionId?: string;
      prompt?: string;
    } | null;
    const sessionId = snapshot?.sessionId ?? run.session_id;
    const prompt = snapshot?.prompt;
    if (!sessionId || !prompt) refuseCancel("no queued prompt to cancel");
    const index = listQueue(sessionId).indexOf(prompt);
    if (index < 0) {
      refuseCancel("the prompt was already delivered to the terminal");
    }
    removeAt(sessionId, index, prompt);
    await settleCanceled(
      row,
      run.id,
      "prompt removed from the queue by the operator",
      nowMs
    );
    return wireScheduleRun(getRun(run.id)!);
  }

  if (action.kind === "assistant_turn") {
    if (run.status !== "running") {
      // waiting_approval needs an explicit human decision, terminal states are
      // done: neither is cancelable through this route.
      refuseCancel(`a ${run.status} occurrence cannot be canceled`);
    }
    const turnId = run.turn_id;
    if (!turnId) refuseCancel("no linked turn to cancel");
    const snapshot = snapshotAction(run) as {
      conversationId?: string;
    } | null;
    const conversationId = snapshot?.conversationId;
    if (!conversationId) refuseCancel("no linked conversation to cancel");
    try {
      targetService(opts.deps, "cancelAssistantTurn")(conversationId, turnId);
    } catch (err) {
      if (err instanceof AssistantError) {
        if (err.status === 404) {
          fieldError(err.message, 404, "TARGET_UNAVAILABLE");
        }
        refuseCancel(err.message);
      }
      throw err;
    }
    // The turn itself settles canceled through the abort; the occurrence is
    // the operator's cancel and is marked now.
    await settleCanceled(
      row,
      run.id,
      "assistant turn canceled by the operator",
      nowMs
    );
    return wireScheduleRun(getRun(run.id)!);
  }

  // start_workflow
  if (run.status !== "running") {
    refuseCancel(`a ${run.status} occurrence cannot be canceled`);
  }
  const workflowRunId = run.run_id;
  if (!workflowRunId) refuseCancel("no linked workflow run to cancel");
  const view = await targetService(
    opts.deps,
    "cancelWorkflowRun"
  )(workflowRunId);
  if (!view) fieldError("workflow run not found", 404, "TARGET_UNAVAILABLE");
  await settleCanceled(
    row,
    run.id,
    "workflow run canceled by the operator",
    nowMs
  );
  return wireScheduleRun(getRun(run.id)!);
}
