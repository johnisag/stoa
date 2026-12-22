/**
 * Shared scheduled-task error types. They live apart from lib/scheduler.ts so
 * the pure definition/target modules can throw them without importing the
 * scheduler service (which pulls in the DB singleton); lib/scheduler.ts
 * re-exports them for its legacy callers.
 */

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
