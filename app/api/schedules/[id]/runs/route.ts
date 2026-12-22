import { NextRequest, NextResponse } from "next/server";
import { listScheduleOccurrences } from "@/lib/schedule-manual";
import { ScheduleValidationError } from "@/lib/schedule-errors";

// GET /api/schedules/[id]/runs — the bounded occurrence history (newest first).
// ?limit=&offset= page it; the response carries nextOffset.
// Errors: 404 unknown or inaccessible task.

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const url = new URL(request.url);
    const parsedLimit = Number.parseInt(
      url.searchParams.get("limit") ?? "",
      10
    );
    const parsedOffset = Number.parseInt(
      url.searchParams.get("offset") ?? "",
      10
    );
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined;
    const offset =
      Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
    return NextResponse.json(listScheduleOccurrences(id, limit, offset));
  } catch (error) {
    if (error instanceof ScheduleValidationError) {
      return NextResponse.json(
        { error: error.message, ...(error.code ? { code: error.code } : {}) },
        { status: error.status }
      );
    }
    console.error("schedule runs GET failed:", error);
    return NextResponse.json(
      { error: "Failed to list occurrences" },
      { status: 500 }
    );
  }
}
