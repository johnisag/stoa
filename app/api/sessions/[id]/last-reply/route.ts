import { NextRequest, NextResponse } from "next/server";
import { getDb, queries, type Session } from "@/lib/db";
import { backendKeyForSession } from "@/lib/providers/registry";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { getSessionBackend } from "@/lib/session-backend";
import { lastAssistantText } from "@/lib/summarize";
import {
  claudeProjectDirName,
  findClaudeProjectDir,
  expandHome,
  homeDir,
} from "@/lib/platform";
import {
  assertGenericSessionRouteAccess,
  genericSessionRouteFailure,
} from "@/lib/session-route-access";

const backend = getSessionBackend();

// Read Claude's session JSONL and return the LAST assistant turn's raw markdown.
// Parsing the lines into entries here keeps lastAssistantText pure (and tested).
function readLastReply(
  cwdExpanded: string,
  claudeSessionId: string
): string | null {
  const projectDir =
    findClaudeProjectDir(cwdExpanded) ||
    join(homedir(), ".claude", "projects", claudeProjectDirName(cwdExpanded));
  const jsonlPath = join(projectDir, `${claudeSessionId}.jsonl`);

  if (!existsSync(jsonlPath)) {
    console.log(`[last-reply] JSONL not found: ${jsonlPath}`);
    return null;
  }

  try {
    const content = readFileSync(jsonlPath, "utf-8");
    const entries: unknown[] = [];
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // skip a malformed line
      }
    }
    return lastAssistantText(entries);
  } catch (error) {
    console.error(`[last-reply] Error reading JSONL:`, error);
    return null;
  }
}

// GET /api/sessions/[id]/last-reply - The agent's last reply as raw markdown.
// Claude-only: reads the transcript JSONL (where the agent's own markdown lives,
// unlike the hard-wrapped terminal render) and returns the last assistant turn.
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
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
    assertGenericSessionRouteAccess(session);

    // The transcript JSONL only exists for Claude sessions; other agents have no
    // structured reply to copy. Be explicit so the UI can toast a clear reason.
    if (session.agent_type !== "claude") {
      return NextResponse.json(
        { error: "Copy last reply is only available for Claude sessions" },
        { status: 400 }
      );
    }

    // Authoritative backend key (honors a renamed session's tmux_name), same as
    // the send-keys/summarize routes — sessionKey() alone would miss the live
    // pane after a rename and fall back to a stale working_directory.
    const tmuxSessionName = backendKeyForSession(session);

    const cwd =
      (await backend.getPanePath(tmuxSessionName)) || session.working_directory;
    const cwdExpanded = cwd ? expandHome(cwd) : homeDir();

    const claudeSessionId = session.claude_session_id;
    if (!claudeSessionId) {
      return NextResponse.json(
        { error: "No Claude transcript found for this session" },
        { status: 400 }
      );
    }

    const reply = readLastReply(cwdExpanded, claudeSessionId);
    if (!reply) {
      return NextResponse.json(
        { error: "No agent reply found yet" },
        { status: 400 }
      );
    }

    return NextResponse.json({ reply });
  } catch (error) {
    console.error("Error reading last reply:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
