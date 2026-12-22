import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import {
  archiveConversation,
  getConversation,
  patchConversation,
} from "@/lib/assistant/conversations";
import { assistantErrorResponse } from "@/lib/assistant/errors";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/assistant/conversations/[id]
export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    return NextResponse.json({ conversation: getConversation(id) });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

// PATCH /api/assistant/conversations/[id] — optimistic-revision edit of the
// title, default project, default provider/model, and context attachments.
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  const { id } = await params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON" },
      { status: 400 }
    );
  }
  try {
    const {
      revision,
      title,
      projectId,
      defaultProvider,
      defaultModel,
      attachments,
    } = (body ?? {}) as Record<string, unknown>;
    const conversation = await patchConversation(id, {
      revision,
      title,
      projectId,
      defaultProvider,
      defaultModel,
      attachments,
    });
    return NextResponse.json({ conversation });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

// DELETE /api/assistant/conversations/[id] — ARCHIVE (the normal removal):
// the conversation is hidden, linked sessions/runs stay untouched. Physical
// deletion is the separate confirmed DELETE …/[id]/purge.
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    return NextResponse.json({ conversation: archiveConversation(id) });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}
