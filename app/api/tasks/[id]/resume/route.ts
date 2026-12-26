import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { resumeTask } from "@/lib/schedule-service";
import { scheduleErrorResponse } from "@/lib/schedule-errors";
import { isNextResponse, readOptionalJsonObject } from "../../helpers";

// POST /api/tasks/[id]/resume -> { task } (next future instant; no backlog replay)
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
    const task = resumeTask(id, Date.now(), body.version as number | undefined);
    return NextResponse.json({ task });
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("task resume failed:", error);
    return NextResponse.json(
      { error: "Failed to resume task" },
      { status: 500 }
    );
  }
}
