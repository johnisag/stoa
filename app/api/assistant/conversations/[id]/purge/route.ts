import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { purgeConversation } from "@/lib/assistant/conversations";
import { assistantErrorResponse } from "@/lib/assistant/errors";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// DELETE /api/assistant/conversations/[id]/purge — the SEPARATE confirmed
// physical delete (section 5 of the assistant spec): removes the conversation
// and its messages forever. Linked sessions/runs are never touched. The normal
// removal is the archive DELETE on …/[id].
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    return NextResponse.json(purgeConversation(id));
  } catch (error) {
    return assistantErrorResponse(error);
  }
}
