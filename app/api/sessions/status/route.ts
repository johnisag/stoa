import { NextResponse } from "next/server";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { statusDetector, type SessionStatus } from "@/lib/status-detector";
import type { RateLimitState } from "@/lib/rate-limit";
import type { AgentType } from "@/lib/providers";
import {
  backendKeyForSession,
  getManagedSessionPattern,
  getProviderIdFromSessionName,
  getSessionIdFromName,
} from "@/lib/providers/registry";
import { getDb, queries, type Session } from "@/lib/db";
import { getSessionBackend, type SessionActivity } from "@/lib/session-backend";
import {
  getAllowedPathRoots,
  resolveRealSandboxedPath,
} from "@/lib/api-security";
import {
  claudeProjectDirName,
  expandHome,
  findClaudeProjectDir,
  isMac,
  isWindows,
} from "@/lib/platform";

const backend = () => getSessionBackend();

interface SessionStatusResponse {
  sessionName: string;
  status: SessionStatus;
  lastLine?: string;
  claudeSessionId?: string | null;
  agentType?: AgentType;
  /** Rate-limit state off the rendered screen (null when not limited). */
  rateLimit?: RateLimitState | null;
  /** True when an ACTUAL prompt is on screen (vs "waiting" = finished its turn). */
  hasPrompt?: boolean;
  /** Live pane cwd (when drifted and inside sandbox); else null so callers use
   * the stored working_directory. Never written back to working_directory. */
  cwd?: string | null;
}

async function getBackendSessions(): Promise<SessionActivity[]> {
  try {
    const withActivity = await backend().listWithActivity();
    if (withActivity.length > 0) return withActivity;
  } catch {
    // Fall through to the name-only list below.
  }
  try {
    return (await backend().list()).map((name) => ({ name, activity: null }));
  } catch {
    return [];
  }
}

/**
 * Whether a pane path and the stored working_directory denote the SAME
 * directory. Strict string equality is not enough: the backend and the DB can
 * differ by trailing separator or slash style anywhere, and by casing on the
 * case-insensitive filesystems Stoa actually runs on (Windows, macOS/APFS —
 * macOS also normalizes NFC/NFD).
 */
function sameDirectory(panePath: string, stored: string): boolean {
  const a = path.resolve(expandHome(panePath));
  const b = path.resolve(expandHome(stored));
  if (isWindows || isMac) {
    return (
      a.toLowerCase().normalize("NFC") === b.toLowerCase().normalize("NFC")
    );
  }
  return a === b;
}

async function getLiveFilesCwd(
  panePath: string | null,
  stored: string | null | undefined,
  getRoots: () => string[]
): Promise<string | null> {
  if (!panePath) return null;
  if (stored && sameDirectory(panePath, stored)) return null;
  try {
    const { allowed, resolved } = await resolveRealSandboxedPath(
      panePath,
      getRoots()
    );
    return allowed ? resolved : null;
  } catch {
    return null;
  }
}

// Get Claude session ID by looking at session files on disk
function getClaudeSessionIdFromFiles(
  projectPath: string,
  taken: Set<string>
): string | null {
  const home = os.homedir();
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const projectDir = process.env.CLAUDE_CONFIG_DIR
    ? path.join(claudeDir, "projects", claudeProjectDirName(projectPath))
    : findClaudeProjectDir(projectPath);

  if (!projectDir || !fs.existsSync(projectDir)) {
    return null;
  }

  const uuidPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;

  try {
    const files = fs.readdirSync(projectDir);
    let mostRecent: string | null = null;
    let mostRecentTime = 0;

    for (const file of files) {
      if (file.startsWith("agent-")) continue;
      if (!uuidPattern.test(file)) continue;

      const id = file.replace(".jsonl", "");
      if (taken.has(id)) continue;

      const filePath = path.join(projectDir, file);
      const stat = fs.statSync(filePath);

      if (stat.mtimeMs > mostRecentTime) {
        mostRecentTime = stat.mtimeMs;
        mostRecent = id;
      }
    }

    if (mostRecent && Date.now() - mostRecentTime < 5 * 60 * 1000) {
      taken.add(mostRecent);
      return mostRecent;
    }

    return null;
  } catch {
    return null;
  }
}

// Resolve an agent's own resume session id per provider (stored in the shared
// `claude_session_id` column). Claude reads on-disk project files; Hermes and
// Kimi print their id in the rendered startup banner (captured by the status
// detector). Other agents have no Stoa resume id.
async function getProviderSessionId(
  sessionName: string,
  agentType: AgentType,
  panePath: string | null,
  takenClaudeIds: Set<string>
): Promise<string | null> {
  if (agentType === "hermes") {
    return statusDetector.getHermesSessionId(sessionName);
  }
  if (agentType === "claude") {
    return panePath
      ? getClaudeSessionIdFromFiles(panePath, takenClaudeIds)
      : null;
  }
  if (agentType === "kimi") {
    return statusDetector.getKimiSessionId(sessionName);
  }
  return null;
}

const UUID_PATTERN = getManagedSessionPattern();

const previousStatuses = new Map<string, SessionStatus>();
const resolvedSessionIds = new Map<string, string>();

function getAgentTypeFromSessionName(sessionName: string): AgentType {
  return getProviderIdFromSessionName(sessionName) || "claude";
}

export async function GET() {
  try {
    const backendSessions = await getBackendSessions();
    const sessions = backendSessions.map((s) => s.name);

    const db = getDb();
    const allRows = queries.getAllSessions(db).all() as Session[];
    const rowsByKey = new Map(
      allRows.map((s) => [backendKeyForSession(s), s] as const)
    );
    const managedSessions = sessions.filter(
      (s) => rowsByKey.has(s) || UUID_PATTERN.test(s)
    );

    // Read allowed roots at most once per poll, and only if a session drifted.
    let allowedRoots: string[] | null = null;
    const getAllowedRoots = () => (allowedRoots ??= getAllowedPathRoots());

    const statusMap: Record<string, SessionStatusResponse> = {};

    const takenClaudeIds = new Set(
      allRows
        .map((s) => s.claude_session_id)
        .filter((v): v is string => Boolean(v))
    );
    const sessionsToUpdate: string[] = [];
    const getSessionStmt = queries.getSession(db);

    const sessionPromises = managedSessions.map(async (sessionName) => {
      const keyRow = rowsByKey.get(sessionName);
      const id = keyRow?.id ?? getSessionIdFromName(sessionName);
      const sessionRow =
        keyRow ?? (getSessionStmt.get(id) as Session | undefined) ?? null;
      const agentType =
        sessionRow?.agent_type ?? getAgentTypeFromSessionName(sessionName);
      const { status, lastLine, rateLimit, prompt } =
        await statusDetector.getStatusDetail(sessionName);
      const panePath = await backend()
        .getPanePath(sessionName)
        .catch(() => null);

      let claudeSessionId =
        resolvedSessionIds.get(id) ?? sessionRow?.claude_session_id ?? null;
      if (!claudeSessionId) {
        claudeSessionId = await getProviderSessionId(
          sessionName,
          agentType,
          panePath,
          takenClaudeIds
        );
        if (claudeSessionId) resolvedSessionIds.set(id, claudeSessionId);
      }

      const cwd = sessionRow
        ? await getLiveFilesCwd(
            panePath,
            sessionRow.working_directory ?? null,
            getAllowedRoots
          )
        : null;

      return {
        sessionName,
        id,
        status,
        claudeSessionId,
        lastLine,
        agentType,
        rateLimit,
        hasPrompt: prompt != null,
        cwd,
      };
    });

    const results = await Promise.all(sessionPromises);

    for (const { id, status } of results) {
      const prevStatus = previousStatuses.get(id);
      if (status === "running" || status === "waiting" || status === "error") {
        if (prevStatus !== status) {
          sessionsToUpdate.push(id);
        }
      }
      previousStatuses.set(id, status);
    }

    const updateStatusStmt = db.prepare(
      "UPDATE sessions SET updated_at = datetime('now') WHERE id = ?"
    );
    const updateClaudeIdStmt = db.prepare(
      "UPDATE sessions SET claude_session_id = ? WHERE id = ? AND (claude_session_id IS NULL OR claude_session_id != ?)"
    );

    for (const id of sessionsToUpdate) {
      updateStatusStmt.run(id);
    }

    for (const { id, claudeSessionId } of results) {
      if (claudeSessionId) {
        updateClaudeIdStmt.run(claudeSessionId, id, claudeSessionId);
      }
    }

    for (const {
      sessionName,
      id,
      status,
      claudeSessionId,
      lastLine,
      agentType,
      rateLimit,
      hasPrompt,
      cwd,
    } of results) {
      statusMap[id] = {
        sessionName,
        status,
        lastLine,
        claudeSessionId,
        agentType,
        rateLimit,
        hasPrompt,
        cwd: cwd ?? null,
      };
    }

    statusDetector.cleanup();

    const liveIds = new Set(results.map((r) => r.id));
    for (const id of previousStatuses.keys()) {
      if (!liveIds.has(id)) previousStatuses.delete(id);
    }
    for (const id of resolvedSessionIds.keys()) {
      if (!liveIds.has(id)) resolvedSessionIds.delete(id);
    }

    return NextResponse.json({ statuses: statusMap });
  } catch (error) {
    console.error("Error getting session statuses:", error);
    const message =
      error instanceof Error ? error.message : "Backend status check failed";
    return NextResponse.json({ error: message, statuses: {} }, { status: 503 });
  }
}
