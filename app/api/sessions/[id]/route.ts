import { existsSync, statSync } from "fs";
import { NextRequest, NextResponse } from "next/server";
import { getDb, queries, type Session } from "@/lib/db";
import {
  canonicalFolderPath,
  ensureProjectForDirectory,
  getProject,
  isRegistrableFolder,
} from "@/lib/projects";
import { isStoaWorktree } from "@/lib/worktrees";
import {
  generateBranchName,
  getCurrentBranch,
  remoteBranchExists,
  renameBranch,
} from "@/lib/git";
import { getSessionBackend } from "@/lib/session-backend";
import { backendKeyForSession } from "@/lib/providers/registry";
import { clearQueue } from "@/lib/prompt-queue";
import { expandHome, homeDir } from "@/lib/platform";
import {
  parseJsonBody,
  resolveRealSandboxedPath,
  sanitizeSessionName,
} from "@/lib/api-security";
import {
  assertGenericSessionRouteAccess,
  backendKeyOwners,
  genericSessionRouteFailure,
} from "@/lib/session-route-access";
import {
  claimSessionDeletion,
  commitSessionDeletion,
  isSessionDeletionBoundaryFenced,
  SessionDeletionRejectedError,
} from "@/lib/session-deletion";

class SessionDeletionBackendStopError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionDeletionBackendStopError";
  }
}

class SessionRenameDeletionRaceError extends Error {
  constructor() {
    super("Session deletion is in progress");
    this.name = "SessionRenameDeletionRaceError";
  }
}

async function killRenameCandidates(
  backend: ReturnType<typeof getSessionBackend>,
  oldKey: string,
  newKey: string
): Promise<void> {
  await Promise.allSettled([backend.kill(newKey), backend.kill(oldKey)]);
}

async function rollbackRenameOrStop(
  db: ReturnType<typeof getDb>,
  sessionId: string,
  backend: ReturnType<typeof getSessionBackend>,
  oldKey: string,
  newKey: string
): Promise<boolean> {
  const fenced = () =>
    isSessionDeletionBoundaryFenced(db, sessionId, [oldKey, newKey]);
  if (fenced()) {
    await killRenameCandidates(backend, oldKey, newKey);
    return true;
  }

  let rolledBack = false;
  try {
    await backend.rename(newKey, oldKey);
    rolledBack = true;
  } catch {
    // Re-check the fence before deciding whether only the orphan is safe to kill.
  }

  if (fenced()) {
    await killRenameCandidates(backend, oldKey, newKey);
    return true;
  }
  if (!rolledBack) await backend.kill(newKey).catch(() => undefined);
  return false;
}

function sanitizeTmuxName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

const ALLOWED_SESSION_STATUS: Set<string> = new Set([
  "idle",
  "running",
  "waiting",
  "error",
  "dead",
]);

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/sessions/[id] - Get single session
export async function GET(request: NextRequest, { params }: RouteParams) {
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

    return NextResponse.json({ session });
  } catch (error) {
    console.error("Error fetching session:", error);
    return NextResponse.json(
      { error: "Failed to fetch session" },
      { status: 500 }
    );
  }
}

// PATCH /api/sessions/[id] - Update session (name, status, projectId, workingDirectory)
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const parsed = await parseJsonBody<{
    name?: string;
    status?: string;
    workingDirectory?: string;
    projectId?: string | null;
  }>(request);
  if (!parsed.ok) return parsed.response;

  try {
    const { id } = await params;
    const body = parsed.data;
    const db = getDb();

    const existing = queries.getSession(db).get(id) as Session | undefined;
    const denied = genericSessionRouteFailure(existing);
    if (denied) {
      return NextResponse.json(
        { error: denied.error },
        { status: denied.status }
      );
    }
    assertGenericSessionRouteAccess(existing);
    if (
      isSessionDeletionBoundaryFenced(db, id, [backendKeyForSession(existing)])
    ) {
      return NextResponse.json(
        { error: "Session deletion is in progress" },
        { status: 409 }
      );
    }

    const project = existing.project_id
      ? (getProject(existing.project_id) ?? null)
      : null;
    const projectRoot = project ? expandHome(project.directory) : homeDir();
    const projectBound = Boolean(project);

    const updates: string[] = [];
    const values: unknown[] = [];
    let completedBackendRename: {
      oldKey: string;
      newKey: string;
      backend: ReturnType<typeof getSessionBackend>;
    } | null = null;

    if (body.name !== undefined && body.name !== existing.name) {
      const sanitized = sanitizeSessionName(body.name);
      if (!sanitized) {
        return NextResponse.json(
          { error: "Invalid session name" },
          { status: 400 }
        );
      }
      const newTmuxName = sanitizeTmuxName(sanitized);
      const oldTmuxName = backendKeyForSession(existing);
      const renameDeletionFenced = () =>
        isSessionDeletionBoundaryFenced(db, id, [oldTmuxName, newTmuxName]);

      if (newTmuxName && newTmuxName !== oldTmuxName) {
        if (renameDeletionFenced()) {
          return NextResponse.json(
            { error: "Session deletion is in progress" },
            { status: 409 }
          );
        }
        const allSessions = queries.getAllSessions(db).all() as Session[];
        if (
          backendKeyOwners(allSessions, newTmuxName, existing.id).length > 0
        ) {
          return NextResponse.json(
            { error: "The requested session name is already reserved" },
            { status: 409 }
          );
        }
        try {
          const backend = getSessionBackend();
          if (await backend.exists(oldTmuxName)) {
            if (await backend.exists(newTmuxName)) {
              return NextResponse.json(
                { error: "The requested session name is already reserved" },
                { status: 409 }
              );
            }
            if (renameDeletionFenced()) {
              return NextResponse.json(
                { error: "Session deletion is in progress" },
                { status: 409 }
              );
            }
            await backend.rename(oldTmuxName, newTmuxName);
            updates.push("tmux_name = ?");
            values.push(newTmuxName);
            completedBackendRename = {
              oldKey: oldTmuxName,
              newKey: newTmuxName,
              backend,
            };
            if (renameDeletionFenced()) {
              await killRenameCandidates(backend, oldTmuxName, newTmuxName);
              return NextResponse.json(
                { error: "Session deletion is in progress" },
                { status: 409 }
              );
            }
          }
        } catch (error) {
          console.error("Failed to rename session backend:", error);
          // Display name may still change; durable tmux_name is left untouched.
        }
      }

      if (existing.worktree_path && isStoaWorktree(existing.worktree_path)) {
        try {
          const currentBranch = await getCurrentBranch(existing.worktree_path);
          const newBranchName = generateBranchName(body.name);
          if (
            currentBranch !== newBranchName &&
            currentBranch.startsWith("feature/") &&
            !(await remoteBranchExists(existing.worktree_path, currentBranch))
          ) {
            await renameBranch(
              existing.worktree_path,
              currentBranch,
              newBranchName
            );
            updates.push("branch_name = ?");
            values.push(newBranchName);
          }
        } catch (error) {
          console.error("Failed to rename git branch:", error);
        }
      }

      updates.push("name = ?");
      values.push(sanitized);
    }

    if (body.status !== undefined) {
      if (!ALLOWED_SESSION_STATUS.has(body.status)) {
        return NextResponse.json(
          { error: `Invalid status: ${body.status}` },
          { status: 400 }
        );
      }
      updates.push("status = ?");
      values.push(body.status);
    }

    const hasProjectUpdate = body.projectId !== undefined;
    const unfileRequested =
      body.projectId === "uncategorized" ||
      body.projectId === null ||
      body.projectId === "";
    const requestedProjectId =
      typeof body.projectId === "string" &&
      body.projectId !== "" &&
      body.projectId !== "uncategorized"
        ? body.projectId
        : null;
    if (
      hasProjectUpdate &&
      !unfileRequested &&
      (typeof body.projectId !== "string" || !requestedProjectId)
    ) {
      return NextResponse.json({ error: "Project not found" }, { status: 400 });
    }
    const targetProject = requestedProjectId
      ? (getProject(requestedProjectId) ?? null)
      : null;
    if (hasProjectUpdate && !unfileRequested && !targetProject) {
      return NextResponse.json({ error: "Project not found" }, { status: 400 });
    }

    let resolvedWorkingDirectory: string | undefined;
    let refiledProjectId: string | null = null;
    if (body.workingDirectory !== undefined) {
      if (
        typeof body.workingDirectory !== "string" ||
        !body.workingDirectory.trim() ||
        body.workingDirectory.includes("\0")
      ) {
        return NextResponse.json(
          { error: "workingDirectory must be a valid path" },
          { status: 400 }
        );
      }
      const judgedBy = targetProject
        ? { root: expandHome(targetProject.directory), bound: true }
        : hasProjectUpdate && unfileRequested
          ? { root: homeDir(), bound: false }
          : { root: projectRoot, bound: projectBound };
      let { allowed, resolved } = await resolveRealSandboxedPath(
        body.workingDirectory,
        [judgedBy.root]
      );
      const target = canonicalFolderPath(expandHome(body.workingDirectory));
      if (existsSync(target) && !statSync(target).isDirectory()) {
        return NextResponse.json(
          { error: "workingDirectory must be a directory" },
          { status: 400 }
        );
      }
      if (
        !hasProjectUpdate &&
        existing.agent_type !== "shell" &&
        !existing.worktree_path &&
        existsSync(target) &&
        isRegistrableFolder(target)
      ) {
        // Re-file under the deepest project for the destination folder while
        // keeping the exact requested folder as cwd (never rewritten).
        const ensured = ensureProjectForDirectory({ directory: target });
        const candidate = ensured?.project ?? null;
        if (candidate) {
          const retry = await resolveRealSandboxedPath(target, [
            candidate.directory,
          ]);
          if (retry.allowed) {
            allowed = true;
            resolved = target;
            refiledProjectId = candidate.id;
          }
        }
      }
      if (!allowed) {
        return NextResponse.json(
          {
            error: judgedBy.bound
              ? "workingDirectory is outside the project workspace"
              : "workingDirectory is outside the home folder. A session without a project can only work there",
          },
          { status: 403 }
        );
      }
      updates.push("working_directory = ?");
      values.push(resolved);
      resolvedWorkingDirectory = resolved;
      if (refiledProjectId) {
        updates.push("project_id = ?");
        values.push(refiledProjectId);
      }
    }

    if (hasProjectUpdate && !unfileRequested) {
      const target = targetProject!;
      const roots = [expandHome(target.directory)];
      const wd = resolvedWorkingDirectory ?? existing.working_directory;
      const wdCheck = wd
        ? await resolveRealSandboxedPath(wd, roots)
        : { allowed: true };
      const wtCheck = existing.worktree_path
        ? await resolveRealSandboxedPath(existing.worktree_path, roots)
        : { allowed: true };
      if (!wdCheck.allowed || !wtCheck.allowed) {
        return NextResponse.json(
          { error: "Session paths are outside the target project workspace" },
          { status: 403 }
        );
      }
      updates.push("project_id = ?");
      values.push(target.id);
    } else if (hasProjectUpdate) {
      // Unfile: cwd and any worktree path must lie under home; cwd is unchanged.
      const roots = [homeDir()];
      const wd = resolvedWorkingDirectory ?? existing.working_directory;
      const wdCheck = wd
        ? await resolveRealSandboxedPath(wd, roots)
        : { allowed: true };
      const wtCheck = existing.worktree_path
        ? await resolveRealSandboxedPath(existing.worktree_path, roots)
        : { allowed: true };
      if (!wdCheck.allowed || !wtCheck.allowed) {
        return NextResponse.json(
          { error: "Session paths are outside the target project workspace" },
          { status: 403 }
        );
      }
      updates.push("project_id = NULL");
    }

    if (updates.length > 0) {
      updates.push("updated_at = datetime('now')");
      values.push(id);

      try {
        const persistUpdates = () => {
          if (completedBackendRename) {
            if (
              isSessionDeletionBoundaryFenced(db, id, [
                completedBackendRename.oldKey,
                completedBackendRename.newKey,
              ])
            ) {
              throw new SessionRenameDeletionRaceError();
            }
            const current = queries.getAllSessions(db).all() as Session[];
            if (
              backendKeyOwners(
                current,
                completedBackendRename.newKey,
                existing.id
              ).length > 0
            ) {
              throw new Error("Session key was reserved during rename");
            }
          }
          db.prepare(
            `UPDATE sessions SET ${updates.join(", ")} WHERE id = ?`
          ).run(...values);
          if (
            completedBackendRename &&
            isSessionDeletionBoundaryFenced(db, id, [
              completedBackendRename.oldKey,
              completedBackendRename.newKey,
            ])
          ) {
            throw new SessionRenameDeletionRaceError();
          }
        };
        db.transaction(persistUpdates)();
      } catch (error) {
        if (completedBackendRename) {
          const { backend, oldKey, newKey } = completedBackendRename;
          const fenced = await rollbackRenameOrStop(
            db,
            id,
            backend,
            oldKey,
            newKey
          );
          if (fenced) throw new SessionRenameDeletionRaceError();
        }
        throw error;
      }
    }

    const session = queries.getSession(db).get(id) as Session;
    return NextResponse.json({ session });
  } catch (error) {
    console.error("Error updating session:", error);
    if (error instanceof SessionRenameDeletionRaceError) {
      return NextResponse.json(
        { error: "Session deletion is in progress" },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { error: "Failed to update session" },
      { status: 500 }
    );
  }
}

// DELETE /api/sessions/[id] - Stop the backend and delete the session row only.
// Never removes a worktree, project, or filesystem folder. Owned worktree
// removal is explicit through the worktrees routes only.
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const db = getDb();

    const existing = queries.getSession(db).get(id) as Session | undefined;
    const denied = genericSessionRouteFailure(existing);
    if (denied) {
      return NextResponse.json(
        { error: denied.error },
        { status: denied.status }
      );
    }
    assertGenericSessionRouteAccess(existing);

    // Tombstone FIRST so an in-flight launch/rename cannot respawn the key.
    const plan = claimSessionDeletion(db, id);
    try {
      await getSessionBackend().kill(backendKeyForSession(existing));
    } catch (error) {
      throw new SessionDeletionBackendStopError(
        `Failed to stop session backend ${plan.backendKey}`,
        { cause: error }
      );
    }
    commitSessionDeletion(db, plan);
    clearQueue(id);

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof SessionDeletionRejectedError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof SessionDeletionBackendStopError) {
      console.error(error.message, error.cause);
      return NextResponse.json(
        {
          error:
            "Failed to stop the session backend. The deletion is safely claimed; retry to continue.",
        },
        { status: 503 }
      );
    }
    console.error("Error deleting session:", error);
    return NextResponse.json(
      { error: "Failed to delete session" },
      { status: 500 }
    );
  }
}
