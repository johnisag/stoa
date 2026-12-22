import { NextRequest, NextResponse } from "next/server";
import { clampInteger, requireAdmin } from "@/lib/api-security";
import {
  createConversation,
  listConversations,
} from "@/lib/assistant/conversations";
import { assistantErrorResponse } from "@/lib/assistant/errors";
import {
  ASSISTANT_CONVERSATION_PAGE_DEFAULT,
  ASSISTANT_CONVERSATION_PAGE_MAX,
} from "@/lib/assistant/contract";

/**
 * GET /api/assistant/conversations — a bounded page of conversations, newest
 * activity first. `?q=term` searches titles and message text; `limit`/`offset`
 * page through (default 50, max 100).
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const page = listConversations({
      search: searchParams.get("q") ?? undefined,
      limit: clampInteger(
        searchParams.get("limit"),
        1,
        ASSISTANT_CONVERSATION_PAGE_MAX,
        ASSISTANT_CONVERSATION_PAGE_DEFAULT
      ),
      offset: clampInteger(
        searchParams.get("offset"),
        0,
        Number.MAX_SAFE_INTEGER,
        0
      ),
    });
    return NextResponse.json(page);
  } catch (error) {
    return assistantErrorResponse(error);
  }
}

// POST /api/assistant/conversations — create a conversation. A project-free
// conversation needs no repository, worktree, or terminal.
export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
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
    const { title, projectId, defaultProvider, defaultModel, attachments } =
      (body ?? {}) as Record<string, unknown>;
    const conversation = await createConversation({
      title,
      projectId,
      defaultProvider,
      defaultModel,
      attachments,
    });
    return NextResponse.json({ conversation }, { status: 201 });
  } catch (error) {
    return assistantErrorResponse(error);
  }
}
