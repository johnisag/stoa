import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { getCodexModelOptions } from "@/lib/codex-models";

// GET /api/codex-models — the installed codex CLI's current model catalog as
// { models: ModelOption[] }, for the free-text Codex model field's datalist
// suggestions. Executing a local binary + revealing its catalog is the same
// reconnaissance class as /api/agents, so this is gated identically: admin
// scope + a same-origin Sec-Fetch-Site check. Any client (including a
// non-admin observer) still gets a working plain free-text input on failure.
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
  const models = await getCodexModelOptions();
  return NextResponse.json({ models });
}
