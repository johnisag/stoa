import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { realScheduleDeps, runScheduledTaskNow } from "@/lib/schedule-manual";
import { scheduleErrorResponse } from "@/lib/schedule-errors";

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
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("schedule run-now failed:", error);
    return NextResponse.json(
      { error: "Failed to run schedule" },
      { status: 500 }
    );
  }
}
