/**
 * Occurrence settlement for Durable Tasks: CAS on `id AND status = 'dispatching'`
 * so a late executor result never overwrites a recovered/interrupted row (or a
 * deleted task's row). Error summaries stay bounded.
 */
import { db } from "./db";
import { createTaskQueries } from "./db/queries/tasks";
import type {
  TaskFailureCode,
  TaskOccurrenceStatus,
} from "./schedule-contract";
import { broadcastServerEvent } from "./server-events";

const q = createTaskQueries();

export function boundedSummary(raw: unknown, max = 200): string {
  if (raw == null) return "";
  const text = raw instanceof Error ? raw.message : String(raw);
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 9 || c === 10 || c === 13) out += " ";
    else if (c >= 32 && c !== 127) out += ch;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Static-only executor failure summary: bounded (<=200 chars) static fallback
 * text and NEVER executor-thrown error text or prompt text. Arbitrary partial,
 * escaped, or normalized error echoes cannot cross this boundary.
 */
export function executorErrorSummary(fallback: string): string {
  return boundedSummary(fallback);
}

export interface OccurrenceOutcome {
  status: TaskOccurrenceStatus;
  sessionId?: string | null;
  failureCode?: TaskFailureCode | null;
  errorSummary?: string | null;
  /** Pause the task (`enabled = 0`) for human inspection. */
  disableTask?: boolean;
}

export function applyOccurrenceOutcome(
  taskId: string,
  occurrenceId: string,
  outcome: OccurrenceOutcome,
  nowMs: number
): boolean {
  const endedAt = new Date(nowMs).toISOString();
  const failureCode =
    outcome.status === "delivered" || outcome.status === "skipped_overlap"
      ? null
      : (outcome.failureCode ?? null);
  const summary = outcome.errorSummary
    ? boundedSummary(outcome.errorSummary)
    : null;

  const applied = db.transaction(() => {
    const res = q
      .completeOccurrenceCas(db)
      .run(
        outcome.status,
        outcome.sessionId ?? null,
        failureCode,
        summary,
        endedAt,
        occurrenceId
      );
    if (res.changes === 0) return false;
    if (outcome.disableTask) {
      q.disableTaskWithError(db).run(
        boundedSummary(outcome.errorSummary || "blocked for inspection"),
        endedAt,
        taskId
      );
    } else if (
      outcome.status === "failed" ||
      outcome.status === "interrupted"
    ) {
      q.setTaskLastError(db).run(
        summary || failureCode || "occurrence failed",
        endedAt,
        taskId
      );
    }
    return true;
  })();

  if (applied) {
    broadcastServerEvent({
      type: "task_changed",
      taskId,
      occurrenceId,
    });
  }
  return applied;
}
