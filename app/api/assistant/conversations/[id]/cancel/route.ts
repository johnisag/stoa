import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { cancelAssistantTurn } from "@/lib/assistant/turns";
import { assistantErrorResponse } from "@/lib/assistant/errors";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// POST /api/assistant/conversations/[id]/cancel — abort the active one-shot
// call through the existing Ask cancellation boundary. The turn settles
// `canceled` when the call unwinds; linked sessions are never affected.
export async function POST(request: NextRequest, { params }: RouteParams) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    return NextResponse.json(cancelAssistantTurn(id));
  } catch (error) {
    return assistantErrorResponse(error);
  }
}
