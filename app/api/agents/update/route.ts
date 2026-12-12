import { NextResponse, type NextRequest } from "next/server";
import { isAgentId } from "@/lib/agent-updates";
import { updateAgent } from "@/lib/agent-updates-server";
import { parseJsonBody, requireAdmin } from "@/lib/api-security";
import {
  configuredAllowedOrigins,
  isOriginAllowed,
  readSharedOrigins,
} from "@/lib/auth";

// POST /api/agents/update {"agent": "<AgentId>"} - runs that agent CLI's own
// updater. Every handled outcome (updated, unchanged, failed, broken, skipped)
// is a 200 with AgentUpdateResult.
// The server's HTTP gate checks only token and scope, and loopback needs no
// token, so any page open in the local browser could POST here as admin. Three
// checks close that: admin scope; a same-origin Origin, with the same allowlist
// as the terminal WebSocket; and a JSON content type, which a cross-site page
// cannot send without a CORS preflight that this server never grants.
export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;

  const allowedOrigins = [
    ...configuredAllowedOrigins(),
    ...readSharedOrigins(),
  ];
  const origin = request.headers.get("origin");
  if (!isOriginAllowed(origin, request.headers.get("host"), allowedOrigins)) {
    return NextResponse.json(
      { error: "cross-origin request refused" },
      { status: 403 }
    );
  }
  const mediaType = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return NextResponse.json(
      { error: "Content-Type must be application/json" },
      { status: 415 }
    );
  }

  const body = await parseJsonBody<{ agent?: unknown } | null>(request);
  if (!body.ok) return body.response;
  const agent = body.data?.agent;
  if (!isAgentId(agent)) {
    return NextResponse.json({ error: "unknown agent" }, { status: 400 });
  }

  const outcome = await updateAgent(agent);
  if (outcome.kind === "refused") {
    // JSON drops `running: undefined`, so only a 409 carries it.
    return NextResponse.json(
      { error: outcome.error, running: outcome.running },
      { status: outcome.status }
    );
  }
  return NextResponse.json(outcome.result);
}
