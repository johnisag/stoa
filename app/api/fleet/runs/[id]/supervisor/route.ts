import { NextResponse } from "next/server";
import { getFleetSupervisorSnapshot } from "@/lib/fleet/supervisor";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const snapshot = getFleetSupervisorSnapshot(id);
    return snapshot
      ? NextResponse.json(snapshot)
      : NextResponse.json({ error: "Fleet run not found" }, { status: 404 });
  } catch (error) {
    console.error("[fleet] GET /api/fleet/runs/[id]/supervisor failed:", error);
    return NextResponse.json(
      { error: "Failed to load Fleet supervisor snapshot" },
      { status: 500 }
    );
  }
}
