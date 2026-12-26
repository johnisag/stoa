import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { createTask, listTasks } from "@/lib/schedule-service";
import { scheduleErrorResponse } from "@/lib/schedule-errors";
import { isNextResponse, parsePageParams, readRequiredJson } from "./helpers";

// GET  /api/tasks -> { tasks, nextOffset } (enabled first, then soonest next run)
// POST /api/tasks -> { task } (201) — exactly two action kinds, four rule kinds
export async function GET(request?: NextRequest) {
  try {
    const { limit, offset } = request
      ? parsePageParams(request)
      : { limit: undefined, offset: 0 };
    return NextResponse.json(listTasks(limit, offset));
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("tasks GET failed:", error);
    return NextResponse.json(
      { error: "Failed to list tasks" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  const body = await readRequiredJson(request);
  if (isNextResponse(body)) return body;
  try {
    const task = createTask(body, Date.now());
    return NextResponse.json({ task }, { status: 201 });
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("tasks POST failed:", error);
    return NextResponse.json(
      { error: "Failed to create task" },
      { status: 500 }
    );
  }
}
