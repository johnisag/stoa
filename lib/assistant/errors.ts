/**
 * My Stoa — the service's typed refusal (MY-011, section 9 of the assistant
 * spec): a code from the contract plus the HTTP status the route maps it to.
 * Routes render it as `{ error, code, ... }`; unknown errors pass through.
 */
import { NextResponse } from "next/server";
import type { AssistantErrorCode } from "./contract";

export class AssistantError extends Error {
  readonly code: AssistantErrorCode;
  readonly status: number;
  /** Set on TURN_ACTIVE: the generation already running. */
  readonly activeTurnId: string | null;
  /** Set on REVISION_CONFLICT: the conversation's current revision. */
  readonly currentRevision: number | null;

  constructor(
    code: AssistantErrorCode,
    status: number,
    message: string,
    extra?: { activeTurnId?: string; currentRevision?: number }
  ) {
    super(message);
    this.name = "AssistantError";
    this.code = code;
    this.status = status;
    this.activeTurnId = extra?.activeTurnId ?? null;
    this.currentRevision = extra?.currentRevision ?? null;
  }
}

/** Render one AssistantError as the route's JSON response; anything else is
 * rethrown so the route's own 500 path stays responsible. */
export function assistantErrorResponse(error: unknown): NextResponse {
  if (!(error instanceof AssistantError)) throw error;
  const body: Record<string, unknown> = {
    error: error.message,
    code: error.code,
  };
  if (error.activeTurnId) body.activeTurnId = error.activeTurnId;
  if (error.currentRevision !== null) {
    body.current = { revision: error.currentRevision };
  }
  return NextResponse.json(body, { status: error.status });
}
