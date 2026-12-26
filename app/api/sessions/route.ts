import { NextRequest, NextResponse } from "next/server";
import { getDb, queries, type Session } from "@/lib/db";
import { homeDir, isWindows } from "@/lib/platform";
import { parseJsonBody } from "@/lib/api-security";
import { createSession, SessionCreateError } from "@/lib/session-service";

// GET /api/sessions - List all sessions
export async function GET() {
  try {
    const db = getDb();
    const sessions = queries.getAllSessions(db).all() as Session[];
    return NextResponse.json({
      sessions,
      homeDir: homeDir(),
      isWindows,
    });
  } catch (error) {
    console.error("Error fetching sessions:", error);
    return NextResponse.json(
      { error: "Failed to fetch sessions" },
      { status: 500 }
    );
  }
}

// POST /api/sessions - Create new session
export async function POST(request: NextRequest) {
  const parsed = await parseJsonBody<Record<string, unknown>>(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data ?? {};

  // Removed spend-cap / playbook fields fail before any side effect.
  for (const field of ["budgetUsd", "playbookId"] as const) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      return NextResponse.json(
        {
          error: `${field} was removed. Remove the field and retry`,
          code: "REMOVED_FIELD",
          field,
        },
        { status: 400 }
      );
    }
  }

  try {
    const result = await createSession(body);
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof SessionCreateError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    }
    console.error("Error creating session:", error);
    return NextResponse.json(
      { error: "Failed to create session" },
      { status: 500 }
    );
  }
}
