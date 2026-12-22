import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import {
  cancelScheduleOccurrence,
  realScheduleDeps,
} from "@/lib/schedule-manual";
import {
  ScheduleValidationError,
  ScheduleConflictError,
} from "@/lib/schedule-errors";

// POST /api/schedules/[id]/runs/[runId]/cancel — cancel ONE occurrence
// according to its target (SCH-014): a still-queued prompt is removed from the
// queue; a workflow run is cancelled through the existing cancel service. A
// create_session occurrence that already created its session cannot be undone
// and is refused with 409; a legacy assistant_turn occurrence is retired (the
// assistant backend is gone) and refused with 409.
//
// Responses: 200 { occurrence }; 409 { error, code: "CANCEL_CONFLICT" };
// 404 unknown task/occurrence.

function errorResponse(error: unknown): NextResponse | null {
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
  { params }: { params: Promise<{ id: string; runId: string }> }
) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  const { id, runId } = await params;
  try {
    const occurrence = await cancelScheduleOccurrence(id, runId, {
      deps: realScheduleDeps(),
      nowMs: Date.now(),
    });
    return NextResponse.json({ occurrence });
  } catch (error) {
    const mapped = errorResponse(error);
    if (mapped) return mapped;
    console.error("schedule occurrence cancel failed:", error);
    return NextResponse.json(
      { error: "Failed to cancel occurrence" },
      { status: 500 }
    );
  }
}
