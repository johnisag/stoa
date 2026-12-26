import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { deleteTask, getTask, updateTask } from "@/lib/schedule-service";
import { scheduleErrorResponse } from "@/lib/schedule-errors";
import { isNextResponse, readRequiredJson } from "../helpers";

type Ctx = { params: Promise<{ id: string }> };

// GET    /api/tasks/[id] -> { task } (404 when missing)
// PATCH  /api/tasks/[id] -> { task } (edit and/or { enabled } pause-resume + version)
// DELETE /api/tasks/[id] -> { removed: true } (cascades occurrence history)
export async function GET(_request: NextRequest, { params }: Ctx) {
  try {
    const { id } = await params;
    const task = getTask(id);
    if (!task)
      return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ task });
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("task GET failed:", error);
    return NextResponse.json({ error: "Failed to get task" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest, { params }: Ctx) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  const body = await readRequiredJson(request);
  if (isNextResponse(body)) return body;
  try {
    const { id } = await params;
    const task = updateTask(id, body, Date.now());
    return NextResponse.json({ task });
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("task PATCH failed:", error);
    return NextResponse.json(
      { error: "Failed to update task" },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest, { params }: Ctx) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    if (!deleteTask(id)) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }
    return NextResponse.json({ removed: true });
  } catch (error) {
    const mapped = scheduleErrorResponse(error);
    if (mapped) return mapped;
    console.error("task DELETE failed:", error);
    return NextResponse.json(
      { error: "Failed to delete task" },
      { status: 500 }
    );
  }
}
