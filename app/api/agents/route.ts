import { NextResponse, type NextRequest } from "next/server";
import { listAgents } from "@/lib/agent-updates-server";
import { requireAdmin } from "@/lib/api-security";

// GET /api/agents - every agent CLI with its version (AgentsPayload).
// Admin only: installed CLIs and versions are reconnaissance on a shared
// instance, the reason /api/readiness is gated too. No localhost gate: an admin
// can already type into terminals. Each call starts every installed CLI once,
// so the panel fetches this only while it is open, and concurrent calls share
// one round.
// Loopback needs no token, so a page on another site (or another port of this
// host) could make the browser send this GET, and each one starts every
// installed CLI. Such a GET may carry no Origin, but the browser marks it with
// Sec-Fetch-Site: only same-origin and "none" (an address typed by hand) pass,
// and curl sends no such header.
export async function GET(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    return NextResponse.json(
      { error: "cross-origin request refused" },
      { status: 403 }
    );
  }
  return NextResponse.json(await listAgents());
}
