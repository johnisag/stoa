import { NextRequest, NextResponse } from "next/server";
import {
  getBranches,
  getCurrentBranch,
  getDefaultBranch,
  isGitRepo,
} from "@/lib/git";
import { createBranch, isValidBranchName } from "@/lib/git-status";
import {
  getAllowedPathRoots,
  parseJsonBody,
  requireAdmin,
  resolveRealSandboxedPath,
} from "@/lib/api-security";
import { expandHome } from "@/lib/platform";

/**
 * GET /api/git/branch?path=... — current branch, local branches and default
 * branch for ONE checkout (linked worktrees report their own HEAD branch).
 * Branch metadata is non-content, matching /api/git/status.
 */
export async function GET(request: NextRequest) {
  const rawPath = request.nextUrl.searchParams.get("path");
  if (!rawPath) {
    return NextResponse.json({ error: "Path is required" }, { status: 400 });
  }

  try {
    const roots = getAllowedPathRoots();
    const { allowed, resolved } = await resolveRealSandboxedPath(
      expandHome(rawPath),
      roots
    );
    if (!allowed) {
      return NextResponse.json(
        { error: "Path is outside the allowed workspace" },
        { status: 403 }
      );
    }

    if (!(await isGitRepo(resolved))) {
      return NextResponse.json(
        { error: "Not a git repository" },
        { status: 400 }
      );
    }

    const [branch, branches, defaultBranch] = await Promise.all([
      getCurrentBranch(resolved),
      getBranches(resolved),
      getDefaultBranch(resolved),
    ]);

    return NextResponse.json({ branch, branches, defaultBranch });
  } catch (error) {
    console.error("Error reading git branch info:", error);
    return NextResponse.json(
      { error: "Failed to read branch info" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/git/branch — create a new branch and switch to it in ONE checkout.
 * Never force-resets or overwrites an existing branch (`git checkout -b`).
 */
export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;

  const parsed = await parseJsonBody<{
    path?: unknown;
    branchName?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  const { path: rawPath, branchName } = body;
  if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0")) {
    return NextResponse.json({ error: "Path is required" }, { status: 400 });
  }

  if (typeof branchName !== "string" || !isValidBranchName(branchName)) {
    return NextResponse.json({ error: "Invalid branch name" }, { status: 400 });
  }

  const expandedPath = expandHome(rawPath);
  const roots = getAllowedPathRoots();
  const { allowed } = await resolveRealSandboxedPath(expandedPath, roots);
  if (!allowed) {
    return NextResponse.json(
      { error: "Path is outside the allowed workspace" },
      { status: 403 }
    );
  }

  if (!(await isGitRepo(expandedPath))) {
    return NextResponse.json(
      { error: "Not a git repository" },
      { status: 400 }
    );
  }

  try {
    createBranch(expandedPath, branchName);
    return NextResponse.json({ success: true, branch: branchName });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to create branch",
      },
      { status: 500 }
    );
  }
}
