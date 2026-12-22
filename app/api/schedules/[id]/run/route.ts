import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import {
  realScheduleDeps,
  runScheduledTaskNow,
  ScheduleOverlapError,
} from "@/lib/schedule-manual";
import {
  ScheduleValidationError,
  ScheduleConflictError,
} from "@/lib/schedule-errors";

// POST /api/schedules/[id]/run — Run now (SCH-021): a MANUAL occurrence at the
// current definition version with the same approval and overlap rules. While a
// long-running occurrence is active this is a 409 OVERLAP_CONFLICT carrying the
// blocking occurrence's id — a manual request is never silently skipped. A
// retry with the same optional body `idempotencyKey` returns the SAME
// occurrence (200). The cadence is untouched.
//
// Responses: 201 { occurrence, created: true } (or 200 on an idempotent
// replay); 409 { error, code: "OVERLAP_CONFLICT" | "ARCHIVED" |
// "REVISION_CONFLICT", ... }; 404 { error, code: "TARGET_UNAVAILABLE" };
// 422 { error, code: "INVALID_SCHEDULE" }.

function errorResponse(error: unknown): NextResponse | null {
  if (error instanceof ScheduleOverlapError) {
    return NextResponse.json(
      {
        error: error.message,
        code: "OVERLAP_CONFLICT",
        activeOccurrenceId: error.activeOccurrenceId,
      },
      { status: 409 }
    );
  }
  if (error instanceof ScheduleValidationError) {
    return NextResponse.json(
      { error: error.message, ...(error.code ? { code: error.code } : {}) },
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

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  let body: unknown = {};
  try {
    const text = await request.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON" },
      { status: 400 }
    );
  }
  const { id } = await params;
  try {
    const idempotencyKey = (body as { idempotencyKey?: unknown })
      ?.idempotencyKey;
    const { occurrence, created } = await runScheduledTaskNow(id, {
      idempotencyKey,
      deps: realScheduleDeps(),
      nowMs: Date.now(),
    });
    return NextResponse.json(
      { occurrence, created },
      { status: created ? 201 : 200 }
    );
  } catch (error) {
    const mapped = errorResponse(error);
    if (mapped) return mapped;
    console.error("schedule run-now failed:", error);
    return NextResponse.json(
      { error: "Failed to run schedule" },
      { status: 500 }
    );
  }
}
