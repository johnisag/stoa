import { NextResponse, type NextRequest } from "next/server";
import { listAgents } from "@/lib/agent-updates-server";
import { requireAdmin } from "@/lib/api-security";

// GET /api/agents - every agent CLI with its version (AgentsPayload).
// Admin only: installed CLIs and versions are reconnaissance on a shared
// instance, the reason /api/readiness is gated too. No localhost gate: an admin
// can already type into terminals. Each call starts every installed CLI once,
// so the panel fetches this only while it is open, and concurrent calls share
// one round.
export async function GET(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  return NextResponse.json(await listAgents());
}
