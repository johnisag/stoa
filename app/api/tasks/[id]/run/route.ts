import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { runTaskNow } from "@/lib/schedule-manual";
import { scheduleErrorResponse } from "@/lib/schedule-errors";
import { isNextResponse, readOptionalJsonObject } from "../../helpers";

// POST /api/tasks/[id]/run -> 201 { occurrence, created: true } (200 on replay)
// Works while paused without consuming or shifting the schedule cadence.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  const body = await readOptionalJsonObject(request);
  if (isNextResponse(body)) return body;
  try {
    const { id } = await params;
    const { occurrence, created } = await runTaskNow(id, {
      idempotencyKey: body.idempotencyKey,
      version: body.version,
    });
    return NextResponse.json(
      { occurrence, created },
      { status: created ? 201 : 200 }
    );
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("task run-now failed:", error);
    return NextResponse.json({ error: "Failed to run task" }, { status: 500 });
  }
}
