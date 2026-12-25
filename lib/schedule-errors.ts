/**
 * Shared scheduled-task error types. They live apart from lib/scheduler.ts so
 * the pure definition/target modules can throw them without importing the
 * scheduler service (which pulls in the DB singleton); lib/scheduler.ts
 * re-exports them for its legacy callers.
 */
import { NextResponse } from "next/server";

/** A validation failure. Legacy callers construct it with the message only and
 * the API route maps it to a 400; v2 field validation passes an explicit HTTP
 * status (404 unknown/inaccessible target, 422 field/schedule validation) and
 * an optional machine-readable code. */
export class ScheduleValidationError extends Error {
  status: number;
  code: string | null;
  constructor(message: string, status = 400, code: string | null = null) {
    super(message);
    this.name = "ScheduleValidationError";
    this.status = status;
    this.code = code;
  }
}

/** A stale optimistic-concurrency revision (the route maps this to a 409 with
 * the row's current version). */
export class ScheduleConflictError extends Error {
  constructor(
    message: string,
    readonly currentVersion: number,
    readonly updatedAt: string
  ) {
    super(message);
    this.name = "ScheduleConflictError";
  }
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

/** Map a schedule error to its HTTP response; null = not ours (500). */
export function scheduleErrorResponse(error: unknown): NextResponse | null {
  if (error instanceof ScheduleValidationError) {
    return NextResponse.json(
      {
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error instanceof ScheduleOverlapError
          ? { activeOccurrenceId: error.activeOccurrenceId }
          : {}),
      },
      { status: error.status }
    );
  }
  if (error instanceof ScheduleConflictError) {
    return NextResponse.json(
      {
        error: error.message,
        code: "REVISION_CONFLICT",
        current: { version: error.currentVersion, updatedAt: error.updatedAt },
      },
      { status: 409 }
    );
  }
  return null;
}
