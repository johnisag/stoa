import { NextRequest, NextResponse } from "next/server";
import { listTaskOccurrences } from "@/lib/schedule-manual";
import { scheduleErrorResponse } from "@/lib/schedule-errors";
import { parsePageParams } from "../../helpers";

// GET /api/tasks/[id]/occurrences?limit=&offset= -> { occurrences, nextOffset }
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { limit, offset } = parsePageParams(request);
    return NextResponse.json(listTaskOccurrences(id, limit, offset));
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("task occurrences GET failed:", error);
    return NextResponse.json(
      { error: "Failed to list occurrences" },
      { status: 500 }
    );
  }
}
