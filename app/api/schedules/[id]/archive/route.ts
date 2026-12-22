import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { archiveScheduledTask } from "@/lib/schedule-manual";
import {
  ScheduleValidationError,
  ScheduleConflictError,
} from "@/lib/schedule-errors";

// POST /api/schedules/[id]/archive — archive is the DEFAULT removal (SCH-UI-005):
// the task is hidden from the list, paused and never dispatches again, while
// every occurrence is retained. Physical delete (which cascades the history)
// stays the separate confirmed DELETE /api/schedules/[id]. Idempotent.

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
  { params }: { params: Promise<{ id: string }> }
) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    return NextResponse.json({
      schedule: archiveScheduledTask(id, Date.now()),
    });
  } catch (error) {
    const mapped = errorResponse(error);
    if (mapped) return mapped;
    console.error("schedule archive failed:", error);
    return NextResponse.json(
      { error: "Failed to archive schedule" },
      { status: 500 }
    );
  }
}
