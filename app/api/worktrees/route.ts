import { NextRequest, NextResponse } from "next/server";
import { readdirSync, existsSync, realpathSync } from "fs";
import path from "path";
import { getDb, queries, type Session } from "@/lib/db";
import { getCurrentBranch, getGitStatus } from "@/lib/git";
import {
  isStoaWorktree,
  getMainRepoPath,
  deleteWorktree,
  precheckWorktreeRemoval,
  getWorktreesDir,
  getWorktreeRecordByPath,
  listWorktreeRecords,
  normalizeWorktreePath,
} from "@/lib/worktrees";
import {
  claimSessionDeletion,
  commitSessionDeletion,
  type SessionDeletionPlan,
} from "@/lib/session-deletion";
import { getSessionBackend } from "@/lib/session-backend";
import { backendKeyForSession } from "@/lib/providers/registry";
import { clearQueue } from "@/lib/prompt-queue";
import { expandHome } from "@/lib/platform";

/** A Stoa-managed worktree, enriched for inspection and explicit removal. */
interface WorktreeRow {
  path: string;
  branch: string;
  projectId: string;
  projectName: string;
  attached: boolean;
  sessionId: string | null;
  sessionName: string | null;
  /** Every session referencing this worktree (sessionId/sessionName are first). */
  sessions: Array<{ id: string; name: string }>;
  dirty: boolean;
  ahead: number;
  behind: number;
  owned: boolean;
}

/** Error carrying an HTTP status and an honest partial-progress message. */
class WorktreeRemovalFlowError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "WorktreeRemovalFlowError";
    this.status = status;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const baseName = (p: string) => p.split(/[/\\]/).filter(Boolean).pop() || p;

/** Path comparison keys (lexical resolved + canonical realpath when available). */
function comparisonKeys(candidate: string): string[] {
  if (
    typeof candidate !== "string" ||
    !candidate.trim() ||
    candidate.includes("\0")
  ) {
    return [];
  }
  const expanded = expandHome(candidate);
  const keys = new Set<string>([normalizeWorktreePath(expanded)]);
  try {
    keys.add(normalizeWorktreePath(realpathSync(expanded)));
  } catch {
    // Missing/unresolvable path: lexical key still participates in matching.
  }
  return [...keys];
}

function isSameOrInsideKey(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const base = root.replace(/[\\/]+$/, "");
  if (!base) return false;
  return candidate.startsWith(base + path.sep);
}

/** All filesystem paths a session references (configured cwd, live cwd, worktree path). */
function sessionPathCandidates(session: Session): string[] {
  const out: string[] = [];
  if (session.working_directory) out.push(session.working_directory);
  if (session.current_directory) out.push(session.current_directory);
  if (session.worktree_path) out.push(session.worktree_path);
  return out;
}

function sessionUsesWorktree(
  session: Session,
  targetKeys: string[],
  worktreeRecordId: string | null
): boolean {
  if (worktreeRecordId && session.worktree_id === worktreeRecordId) {
    return true;
  }
  if (targetKeys.length === 0) return false;
  for (const candidate of sessionPathCandidates(session)) {
    for (const cKey of comparisonKeys(candidate)) {
      if (targetKeys.some((tKey) => isSameOrInsideKey(cKey, tKey))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * GET /api/worktrees — Stoa-managed worktrees scanned from the worktrees dir,
 * enriched with owning repo, branch, dirty/ahead/behind and session attachment.
 * Every session row is an ordinary interactive session (no role or subsystem
 * filtering): if any session is bound via worktree_id, worktree_path, or cwd
 * (or a subdirectory of it), the worktree is `attached`.
 */
export async function GET() {
  try {
    const dir = getWorktreesDir();
    if (!existsSync(dir)) return NextResponse.json({ worktrees: [] });

    const db = getDb();
    const allSessions = queries.getAllSessions(db).all() as Session[];
    const records = listWorktreeRecords(db);
    const recordByPathKey = new Map<string, (typeof records)[number]>();
    for (const r of records) {
      recordByPathKey.set(normalizeWorktreePath(r.path), r);
    }

    const entries = readdirSync(dir, { withFileTypes: true }).filter((e) =>
      e.isDirectory()
    );

    const rows: WorktreeRow[] = [];
    for (const entry of entries) {
      const wtPath = path.join(dir, entry.name);
      if (!isStoaWorktree(wtPath)) continue;
      const wtKeys = comparisonKeys(wtPath);
      const rec =
        recordByPathKey.get(normalizeWorktreePath(wtPath)) ??
        recordByPathKey.get(wtKeys[wtKeys.length - 1]) ??
        null;
      const recordId = rec?.id ?? null;
      const usingSessions = allSessions.filter((s) =>
        sessionUsesWorktree(s, wtKeys, recordId)
      );

      let branch = "";
      try {
        branch = await getCurrentBranch(wtPath);
      } catch {
        branch = entry.name;
      }

      let dirty = false;
      let ahead = 0;
      let behind = 0;
      try {
        const st = await getGitStatus(wtPath);
        dirty = st.staged + st.unstaged + st.untracked > 0;
        ahead = st.ahead;
        behind = st.behind;
      } catch {
        // Broken worktree — leave as clean/zero; removal still revalidates and refuses.
      }

      const mainRepo = await getMainRepoPath(wtPath);
      rows.push({
        path: wtPath,
        branch,
        projectId: mainRepo ?? "",
        projectName: mainRepo ? baseName(mainRepo) : entry.name,
        attached: usingSessions.length > 0,
        sessionId: usingSessions[0]?.id ?? null,
        sessionName: usingSessions[0]?.name ?? null,
        sessions: usingSessions.map((s) => ({ id: s.id, name: s.name })),
        dirty,
        ahead,
        behind,
        owned: rec?.owned === 1,
      });
    }

    // Orphans first, then by project, then branch.
    rows.sort(
      (a, b) =>
        Number(a.attached) - Number(b.attached) ||
        a.projectName.localeCompare(b.projectName) ||
        a.branch.localeCompare(b.branch)
    );

    return NextResponse.json({ worktrees: rows });
  } catch (error) {
    console.error("Error listing worktrees:", error);
    return NextResponse.json(
      { error: "Failed to list worktrees" },
      { status: 500 }
    );
  }
}

/**
 * Stop and permanently delete every session referencing the worktree using the
 * shared tombstone claim/kill/commit service (same sequence as session DELETE).
 * Throws an honest WorktreeRemovalFlowError naming how many sessions were
 * already deleted if a later session fails; the caller never removes the
 * worktree in that case.
 */
async function deleteReferencingSessions(
  db: ReturnType<typeof getDb>,
  referencing: Session[]
): Promise<string[]> {
  const deletedIds: string[] = [];
  const deletedLabels: string[] = [];
  const summarySoFar = () =>
    deletedIds.length > 0
      ? `${deletedIds.length} of ${referencing.length} referencing session(s) (${deletedLabels.join(", ")}) were permanently deleted after stopping their terminals, but `
      : `No referencing sessions were deleted, and `;

  for (const session of referencing) {
    const label = `"${session.name}" (${session.id})`;
    let plan: SessionDeletionPlan;
    try {
      plan = claimSessionDeletion(db, session.id);
    } catch (error) {
      throw new WorktreeRemovalFlowError(
        409,
        `${summarySoFar()}the worktree was NOT removed. Could not claim deletion of session ${label}: ${errorMessage(error)}`
      );
    }

    try {
      await getSessionBackend().kill(backendKeyForSession(session));
    } catch (error) {
      throw new WorktreeRemovalFlowError(
        503,
        `${summarySoFar()}the worktree was NOT removed. Failed to stop the terminal for session ${label}; its session row was kept and its deletion is safely claimed for retry (${errorMessage(error)}).`
      );
    }

    try {
      commitSessionDeletion(db, plan);
      clearQueue(session.id);
    } catch (error) {
      throw new WorktreeRemovalFlowError(
        500,
        `${summarySoFar()}the worktree was NOT removed. The terminal for session ${label} was stopped, but deleting its session row failed (${errorMessage(error)}).`
      );
    }

    deletedIds.push(session.id);
    deletedLabels.push(label);
  }
  return deletedIds;
}

/**
 * DELETE /api/worktrees — explicit, targeted removal of ONE owned=1 Stoa
 * worktree. Requires `confirm: true` and `confirmation` equal to `path` exactly,
 * requires an owned=1 `worktrees` record (never an attached owned=0 worktree),
 * and delegates to deleteWorktree's fail-closed realpath/registration/dirty/
 * untracked/ignored/nested-repo/link/merged-commit checks and final zero-session
 * occupancy fence. Never removes implicitly or with --force.
 *
 * By default refuses while ANY session references the worktree (409). When the
 * caller explicitly passes `deleteSessions: true`, all worktree safety prechecks
 * run FIRST (refusing before any session is touched), then every referencing
 * session's terminal is stopped and its session row deleted, then deleteWorktree
 * revalidates and removes the worktree. Partial failures report honestly what
 * was already deleted and that the worktree was kept.
 */
export async function DELETE(request: NextRequest) {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return NextResponse.json(
      { error: "Request body must be a JSON object" },
      { status: 400 }
    );
  }

  const body = rawBody as {
    path?: unknown;
    confirm?: unknown;
    confirmation?: unknown;
    deleteBranch?: unknown;
    deleteSessions?: unknown;
  };

  const worktreePath = body.path;
  if (
    typeof worktreePath !== "string" ||
    !worktreePath.trim() ||
    worktreePath.includes("\0")
  ) {
    return NextResponse.json({ error: "path is required" }, { status: 400 });
  }
  if (!path.isAbsolute(expandHome(worktreePath))) {
    return NextResponse.json(
      { error: "path must be an absolute path" },
      { status: 400 }
    );
  }
  if (body.confirm !== true) {
    return NextResponse.json(
      { error: "Explicit confirmation (confirm: true) is required" },
      { status: 400 }
    );
  }
  if (
    typeof body.confirmation !== "string" ||
    body.confirmation.length === 0 ||
    body.confirmation !== worktreePath
  ) {
    return NextResponse.json(
      { error: "confirmation must exactly match the worktree path" },
      { status: 400 }
    );
  }
  if (
    body.deleteBranch !== undefined &&
    typeof body.deleteBranch !== "boolean"
  ) {
    return NextResponse.json(
      { error: "deleteBranch must be a boolean when provided" },
      { status: 400 }
    );
  }
  if (
    body.deleteSessions !== undefined &&
    typeof body.deleteSessions !== "boolean"
  ) {
    return NextResponse.json(
      { error: "deleteSessions must be a boolean when provided" },
      { status: 400 }
    );
  }

  if (!isStoaWorktree(worktreePath)) {
    return NextResponse.json(
      { error: "Refusing to remove a non-Stoa worktree" },
      { status: 400 }
    );
  }

  try {
    const db = getDb();

    // Strict ownership record fence: only Stoa-owned rows (owned=1) qualify.
    const record = getWorktreeRecordByPath(worktreePath, db);
    if (!record || record.owned !== 1) {
      return NextResponse.json(
        { error: "Only Stoa-owned worktrees can be removed" },
        { status: 409 }
      );
    }

    const sessions = queries.getAllSessions(db).all() as Session[];
    const targetKeys = comparisonKeys(worktreePath);
    const referencing = sessions.filter((s) =>
      sessionUsesWorktree(s, targetKeys, record.id)
    );
    if (referencing.length > 0 && body.deleteSessions !== true) {
      return NextResponse.json(
        { error: "Worktree is in use by a session — delete the session first" },
        { status: 409 }
      );
    }

    let deletedSessionIds: string[] = [];
    if (referencing.length > 0) {
      // Run ALL worktree safety prechecks BEFORE stopping or deleting a single
      // session: dirty/unmerged/locked/unowned worktrees refuse with sessions intact.
      await precheckWorktreeRemoval(worktreePath, undefined, db);
      deletedSessionIds = await deleteReferencingSessions(db, referencing);
    }

    let result: Awaited<ReturnType<typeof deleteWorktree>>;
    try {
      result = await deleteWorktree(
        worktreePath,
        undefined,
        body.deleteBranch !== false,
        {
          confirm: true,
          confirmation: body.confirmation,
          db,
        }
      );
    } catch (error) {
      if (deletedSessionIds.length > 0) {
        const status = (error as { status?: unknown } | null)?.status;
        throw new WorktreeRemovalFlowError(
          status === 400 || status === 409 ? status : 500,
          `${deletedSessionIds.length} referencing session(s) were already permanently deleted and their terminals stopped, but worktree removal failed and the worktree directory was kept: ${errorMessage(error)}`
        );
      }
      throw error;
    }

    return NextResponse.json({
      success: true,
      branchDeleted: result.branchDeleted,
      deletedSessionIds,
      ...(result.warning ? { warning: result.warning } : {}),
    });
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    const httpStatus =
      status === 400 || status === 409 || status === 503 ? status : 500;
    if (httpStatus === 500) {
      console.error("Error removing worktree:", error);
    }
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to remove worktree",
      },
      { status: httpStatus }
    );
  }
}
