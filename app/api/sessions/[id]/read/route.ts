import { NextRequest, NextResponse } from "next/server";
import { getDb, queries, type Session } from "@/lib/db";
import { backendKeyForSession } from "@/lib/providers/registry";
import { getSessionBackend } from "@/lib/session-backend";
import { statusDetector } from "@/lib/status-detector";
import { parseJsonBody } from "@/lib/api-security";
import { genericSessionRouteFailure } from "@/lib/session-route-access";

/**
 * POST /api/sessions/[id]/read — read a session's rendered screen content.
 *
 * Read-only capture of the rendered terminal screen (never a raw byte stream,
 * never a keystroke). Safe for multiple concurrent viewers: capture does not
 * attach, resize, or detach any client.
 *
 * Body (optional):
 *   { maxLines?: number }  — limit to the last N lines (default: all)
 *
 * Reply: { content, lastLine, status }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const parsed = await parseJsonBody<{ maxLines?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  const { maxLines } = parsed.data;
  if (
    maxLines !== undefined &&
    maxLines !== null &&
    (typeof maxLines !== "number" ||
      !Number.isInteger(maxLines) ||
      maxLines <= 0 ||
      maxLines > 10_000)
  ) {
    return NextResponse.json(
      { error: "maxLines must be a positive integer up to 10000" },
      { status: 400 }
    );
  }

  try {
    const { id } = await params;
    const db = getDb();
    const session = queries.getSession(db).get(id) as Session | undefined;
    const denied = genericSessionRouteFailure(session);
    if (denied) {
      return NextResponse.json(
        { error: denied.error },
        { status: denied.status }
      );
    }

    const key = backendKeyForSession(session!);
    const backend = getSessionBackend();
    if (!(await backend.exists(key))) {
      return NextResponse.json(
        { error: "Session is not running" },
        { status: 400 }
      );
    }

    const captured = await backend.capture(key);
    const detail = await statusDetector.getStatusDetail(key);
    const trimmed = captured.trim();
    const content =
      typeof maxLines === "number"
        ? trimmed.split("\n").slice(-maxLines).join("\n")
        : trimmed;

    return NextResponse.json({
      content,
      lastLine: detail.lastLine,
      status: detail.status,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[read] Error:", error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
