import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { createSchedule, ScheduleValidationError } from "@/lib/scheduler";
import { createScheduledTask, listScheduleTasks } from "@/lib/schedule-service";
import { ScheduleConflictError } from "@/lib/schedule-errors";

// General-purpose scheduler — the SAME endpoint the orchestration MCP server's
// schedule_* tools call (and the shared surface a human UI uses). A schedule
// fires a prompt into a session on a cadence; at the due time the server
// enqueues the prompt into the session's prompt queue (delivered by the
// existing safe turn-boundary path).
//
// Bodies are additive: the legacy {sessionId, prompt, recurrence?, runAt?,
// name?} shape behaves exactly as before, while a body carrying `action`
// and/or `schedule` creates a v2 task (lib/schedule-contract.ts).

/** A v2 body carries the `action` or `schedule` field. */
function isV2Body(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    (Object.hasOwn(body, "action") || Object.hasOwn(body, "schedule"))
  );
}

/** Map a schedule error to its HTTP response (400 legacy / 404+422 v2). */
function errorResponse(error: unknown): NextResponse | null {
  if (error instanceof ScheduleValidationError) {
    return NextResponse.json(
      {
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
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

// GET  /api/schedules → bounded list (enabled first, then soonest next-run;
//                         archived tasks excluded). ?limit=&offset= page it
//                         and the response carries nextOffset.
export async function GET(request?: NextRequest) {
  try {
    let limit: number | undefined;
    let offset = 0;
    if (request) {
      const url = new URL(request.url);
      const parsedLimit = Number.parseInt(
        url.searchParams.get("limit") ?? "",
        10
      );
      const parsedOffset = Number.parseInt(
        url.searchParams.get("offset") ?? "",
        10
      );
      if (Number.isFinite(parsedLimit) && parsedLimit > 0) limit = parsedLimit;
      if (Number.isFinite(parsedOffset) && parsedOffset > 0) {
        offset = parsedOffset;
      }
    }
    return NextResponse.json(listScheduleTasks(limit, offset));
  } catch (error) {
    console.error("schedules GET failed:", error);
    return NextResponse.json(
      { error: "Failed to read schedules" },
      { status: 500 }
    );
  }
}

// POST /api/schedules
//   legacy: { sessionId, prompt, recurrence?, runAt?, name? }
//   v2:     { name?, enabled?, action, schedule | recurrence, timezone?,
//             missedPolicy?, actor?: "mcp" }
export async function POST(request: NextRequest) {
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
  try {
    if (isV2Body(body)) {
      // MCP v2 creations identify their non-human actor so the service can
      // fail closed to paused. No request may assert assistant_proposal.
      const actor = (body as { actor?: unknown }).actor;
      const schedule = createScheduledTask(body, Date.now(), {
        actor: actor === "mcp" ? "mcp" : "operator",
      });
      return NextResponse.json({ schedule }, { status: 201 });
    }
    const { sessionId, prompt, recurrence, runAt, name } = (body ?? {}) as {
      sessionId?: unknown;
      prompt?: unknown;
      recurrence?: unknown;
      runAt?: unknown;
      name?: unknown;
    };
    const schedule = createSchedule({
      sessionId,
      prompt,
      recurrence,
      runAt,
      name,
    });
    return NextResponse.json({ schedule }, { status: 201 });
  } catch (error) {
    const mapped = errorResponse(error);
    if (mapped) return mapped;
    console.error("schedules POST failed:", error);
    return NextResponse.json(
      { error: "Failed to create schedule" },
      { status: 500 }
    );
  }
}
