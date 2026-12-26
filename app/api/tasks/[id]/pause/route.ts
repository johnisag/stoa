import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { pauseTask } from "@/lib/schedule-service";
import { scheduleErrorResponse } from "@/lib/schedule-errors";
import { isNextResponse, readOptionalJsonObject } from "../../helpers";

// POST /api/tasks/[id]/pause -> { task } (stops future timer fires; never kills work)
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
    const task = pauseTask(id, Date.now(), body.version as number | undefined);
    return NextResponse.json({ task });
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("task pause failed:", error);
    return NextResponse.json(
      { error: "Failed to pause task" },
      { status: 500 }
    );
  }
}
