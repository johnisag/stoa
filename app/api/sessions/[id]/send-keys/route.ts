import { NextRequest, NextResponse } from "next/server";
import { getDb, queries, type Session } from "@/lib/db";
import { backendKeyForSession } from "@/lib/providers/registry";
import { getSessionBackend } from "@/lib/session-backend";
import { parseJsonBody, SEND_KEYS_MAX_LENGTH } from "@/lib/api-security";
import {
  assertGenericSessionRouteAccess,
  genericSessionRouteFailure,
} from "@/lib/session-route-access";

// Reject C0 control characters except tab and newline, which are intentional
// terminal input. Keeps backspace/escape/bell from being injected as keystrokes.
function hasDisallowedControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10) return true;
    if (code === 127) return true;
  }
  return false;
}

// POST /api/sessions/[id]/send-keys - Send text to a tmux session
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const parsed = await parseJsonBody<{
    text?: string;
    pressEnter?: boolean;
  }>(request);
  if (!parsed.ok) return parsed.response;

  try {
    const { id } = await params;
    const { text, pressEnter = true } = parsed.data;

    if (!text) {
      return NextResponse.json({ error: "No text provided" }, { status: 400 });
    }

    if (text.length > SEND_KEYS_MAX_LENGTH) {
      return NextResponse.json(
        { error: `Text exceeds maximum length of ${SEND_KEYS_MAX_LENGTH}` },
        { status: 400 }
      );
    }

    if (hasDisallowedControlChars(text)) {
      return NextResponse.json(
        { error: "Text contains disallowed control characters" },
        { status: 400 }
      );
    }

    const db = getDb();
    const session = queries.getSession(db).get(id) as Session | undefined;

    const denied = genericSessionRouteFailure(session);
    if (denied) {
      return NextResponse.json(
        { error: denied.error },
        { status: denied.status }
      );
    }
    assertGenericSessionRouteAccess(session);

    // Authoritative backend key (honors a renamed session's tmux_name), same as
    // the DELETE/respond routes — sessionKey() alone would 400 after a rename.
    const tmuxSessionName = backendKeyForSession(session);

    const backend = getSessionBackend();

    // Check if tmux session exists
    if (!(await backend.exists(tmuxSessionName))) {
      return NextResponse.json(
        { error: "Tmux session not running" },
        { status: 400 }
      );
    }

    await backend.pasteText(tmuxSessionName, text, { enter: pressEnter });

    return NextResponse.json({ success: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("Error sending keys:", error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
