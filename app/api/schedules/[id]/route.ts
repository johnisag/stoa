import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import {
  setScheduleEnabled,
  deleteSchedule,
  ScheduleValidationError,
} from "@/lib/scheduler";
import { getScheduleTask, updateScheduledTask } from "@/lib/schedule-service";
import { ScheduleConflictError } from "@/lib/schedule-errors";

// GET    /api/schedules/[id]            → one schedule (404 if missing)
// PATCH  /api/schedules/[id]            → pause/resume ({enabled}) or a v2 edit
//                                         (any of action/schedule/recurrence/
//                                         timezone/missedPolicy/name/enabled,
//                                         + version for optimistic concurrency)
// DELETE /api/schedules/[id]            → remove it
//
// Errors: 409 stale revision, 422 field/schedule validation, 404 unknown or
// inaccessible target; the legacy {enabled} body keeps its 400s.

/** A PATCH body touching any v2 field goes to the v2 update; an enabled-only
 * body keeps the legacy path byte-for-byte. */
function isV2Body(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return false;
  }
  return [
    "action",
    "schedule",
    "recurrence",
    "timezone",
    "missedPolicy",
    "name",
    "version",
  ].some((key) => Object.hasOwn(body, key));
}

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

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const schedule = getScheduleTask(id);
    if (!schedule) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    return NextResponse.json({ schedule });
  } catch (error) {
    console.error("schedule GET failed:", error);
    return NextResponse.json(
      { error: "Failed to get schedule" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON" },
      { status: 400 }
    );
  }
  const { id } = await params;
  try {
    if (isV2Body(body)) {
      const schedule = updateScheduledTask(id, body, Date.now());
      return NextResponse.json({ schedule });
    }
    const { enabled } = (body ?? {}) as { enabled?: unknown };
    if (typeof enabled !== "boolean") {
      return NextResponse.json(
        { error: "enabled must be a boolean" },
        { status: 400 }
      );
    }
    const schedule = setScheduleEnabled(id, enabled);
    if (!schedule) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    return NextResponse.json({ schedule });
  } catch (error) {
    const mapped = errorResponse(error);
    if (mapped) return mapped;
    console.error("schedules PATCH failed:", error);
    return NextResponse.json(
      { error: "Failed to update schedule" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    return NextResponse.json({ removed: deleteSchedule(id) });
  } catch (error) {
    console.error("schedule DELETE failed:", error);
    return NextResponse.json(
      { error: "Failed to delete schedule" },
      { status: 500 }
    );
  }
}
