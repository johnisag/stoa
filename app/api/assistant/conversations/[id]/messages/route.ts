import { NextRequest, NextResponse } from "next/server";
import { clampInteger, requireAdmin } from "@/lib/api-security";
import { listMessagesPage } from "@/lib/assistant/conversations";
import { sendAssistantMessage } from "@/lib/assistant/turns";
import { assistantErrorResponse } from "@/lib/assistant/errors";
import {
  ASSISTANT_MESSAGE_PAGE_DEFAULT,
  ASSISTANT_MESSAGE_PAGE_MAX,
} from "@/lib/assistant/contract";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/assistant/conversations/[id]/messages?before=<sequence>&limit= —
// a bounded page, ascending within the page; `before` pages older messages.
export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const beforeRaw = searchParams.get("before");
    const page = listMessagesPage(id, {
      before: beforeRaw === null ? null : Number(beforeRaw),
      limit: clampInteger(
        searchParams.get("limit"),
        1,
        ASSISTANT_MESSAGE_PAGE_MAX,
        ASSISTANT_MESSAGE_PAGE_DEFAULT
      ),
    });
    return NextResponse.json(page);
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

// POST /api/assistant/conversations/[id]/messages — the send (MY-010): the
// user message + turn claim commit in one transaction, the request returns
// 202 with the accepted turn, and the provider call runs in the background.
export async function POST(request: NextRequest, { params }: RouteParams) {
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
      text,
      revision,
      idempotencyKey,
      attachments,
      provider,
      model,
      retryOfTurnId,
    } = (body ?? {}) as Record<string, unknown>;
    const { conversation, turn, completion } = await sendAssistantMessage({
      conversationId: id,
      text,
      revision,
      idempotencyKey,
      attachments,
      provider,
      model,
      retryOfTurnId,
    });
    // The HTTP request ends at acceptance. A later bookkeeping failure must be
    // observable without becoming an unhandled rejection that kills Stoa.
    completion.catch((error) => {
      console.error(`[assistant] turn ${turn.id} settlement failed:`, error);
    });
    return NextResponse.json({ conversation, turn }, { status: 202 });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}
