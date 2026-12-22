import { NextResponse } from "next/server";
import { getWorkflowRunView } from "@/lib/pipeline/start";

/**
 * GET /api/pipelines/[id] — one workflow run (the full WorkflowRunView).
 *
 * Runs are durable (workflow_runs in SQLite), so an unknown id is simply an
 * unknown id — unlike the old in-memory registry, a restart no longer loses
 * them (a run that was live across a restart reads back `interrupted`).
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const run = getWorkflowRunView(id);
  if (!run) {
    return NextResponse.json(
      { error: "Pipeline run not found — unknown id." },
      { status: 404 }
    );
  }
  return NextResponse.json({ run });
}
