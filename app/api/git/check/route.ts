import { NextRequest, NextResponse } from "next/server";
import {
  isGitRepo,
  getBranches,
  getDefaultBranch,
  getCurrentBranch,
} from "@/lib/git";
import {
  listWorktrees,
  annotateWorktrees,
  normalizeWorktreePath,
  type AnnotatedWorktree,
} from "@/lib/worktrees";
import { findGitReposUnder } from "@/lib/repo-scan";
import { getDb, queries, type Session } from "@/lib/db";
import {
  parseJsonBody,
  getAllowedPathRoots,
  resolveRealSandboxedPath,
  requireAdmin,
  requireLocalhost,
} from "@/lib/api-security";
import { homeDir } from "@/lib/platform";

/**
 * POST /api/git/check
 * Check if a path is a git repository and return branch info.
 *
 * Local callers may probe the home tree for the project-creation flow. Remote
 * admin callers are limited to registered project/repo roots so the mobile New
 * Session flow can discover branches without becoming a filesystem recon oracle.
 */
export async function POST(request: NextRequest) {
  const isLocal = requireLocalhost(request).ok;
  if (!isLocal) {
    const adminError = requireAdmin(request);
    if (adminError) return adminError;
  }

  const parsed = await parseJsonBody<unknown>(request);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !("path" in body) ||
    typeof body.path !== "string" ||
    !body.path.trim()
  ) {
    return NextResponse.json({ error: "Path is required" }, { status: 400 });
  }
  const dirPath = body.path;

  // Only localhost gets the broader home-tree project discovery scope. Remote
  // callers have already passed the server's admin-only POST gate and remain
  // confined to registered project/repo/worktree roots.
  const roots = getAllowedPathRoots();
  const sandboxRoots = isLocal ? [...roots, homeDir()] : roots;
  const { allowed, resolved } = await resolveRealSandboxedPath(
    dirPath,
    sandboxRoots
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Path is outside the allowed workspace" },
      { status: 403 }
    );
  }

  try {
    // Check if it's a git repo
    const isRepo = await isGitRepo(resolved);

    if (!isRepo) {
      // Not a git repo itself — but it may be a ROOT holding several sibling
      // repos (≤2 deep), e.g. ~/my-projects/pocs. Surface them so the New Session
      // dialog can offer a multi-repo "workspace" (one worktree per picked repo).
      const subRepos = await findGitReposUnder(resolved, 2);
      return NextResponse.json({
        isGitRepo: false,
        branches: [],
        defaultBranch: null,
        currentBranch: null,
        subRepos: subRepos.map((r) => ({
          path: r.path,
          name: r.name,
          depth: r.depth,
        })),
      });
    }

    // Get branch info + existing worktrees
    const [branches, defaultBranch, currentBranch, rawWorktrees] =
      await Promise.all([
        getBranches(resolved),
        getDefaultBranch(resolved),
        getCurrentBranch(resolved),
        listWorktrees(resolved),
      ]);

    // Offer live LINKED worktrees for explicit attach (Stoa-managed owned=1 and
    // external canonically registered owned=0 alike). git porcelain puts the main
    // checkout first; exclude it so main source checkout is never offered.
    // Server attach still revalidates linked status, common repo, registration.
    let worktrees: AnnotatedWorktree[] = [];
    let sessionDirs: string[] = [];
    try {
      const db = getDb();
      const sessions = queries.getAllSessions(db).all() as Session[];
      sessionDirs = sessions.flatMap((s) =>
        [s.working_directory, s.current_directory, s.worktree_path].filter(
          (dir): dir is string => typeof dir === "string" && dir.length > 0
        )
      );
    } catch {
      // DB unavailable for advisory attached flags — still return git worktrees;
      // session create re-checks occupancy atomically in the DB transaction.
    }
    const mainPathKey = rawWorktrees[0]?.path
      ? normalizeWorktreePath(rawWorktrees[0].path)
      : null;
    const linkedWorktrees = rawWorktrees.filter(
      (w) => !mainPathKey || normalizeWorktreePath(w.path) !== mainPathKey
    );
    worktrees = annotateWorktrees(linkedWorktrees, sessionDirs);

    return NextResponse.json({
      isGitRepo: true,
      branches,
      defaultBranch,
      currentBranch,
      worktrees,
    });
  } catch (error) {
    console.error("Error checking git repo:", error);
    return NextResponse.json(
      { error: "Failed to check git repository" },
      { status: 500 }
    );
  }
}
