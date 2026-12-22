import { NextRequest, NextResponse } from "next/server";
import { cancelWorkflowRun } from "@/lib/pipeline/start";
import { requireAdmin } from "@/lib/api-security";

/**
 * POST /api/pipelines/[id]/cancel — idempotent cancel (WF-056). Aborts an
 * active executor at a poll boundary, terminates its exact owned workers, and
 * persists `canceled`. Repeated calls (and calls against an already-terminal
 * run) return the run unchanged; an unknown id is a 404.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    const run = await cancelWorkflowRun(id);
    if (!run) {
      return NextResponse.json(
        { error: "Pipeline run not found — unknown id." },
        { status: 404 }
      );
    }
    return NextResponse.json({ run });
  } catch (error) {
    console.error("Error canceling pipeline run:", error);
    return NextResponse.json(
      { error: "Failed to cancel pipeline run" },
      { status: 500 }
    );
  }
}
