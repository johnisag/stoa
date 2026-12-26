import { NextRequest, NextResponse } from "next/server";
import {
  commit,
  isGitRepo,
  isMainBranch,
  createBranch,
  isValidBranchName,
  getGitStatus,
  expandPath,
} from "@/lib/git-status";
import {
  parseJsonBody,
  getAllowedPathRoots,
  resolveRealSandboxedPath,
} from "@/lib/api-security";

export async function POST(request: NextRequest) {
  const parsed = await parseJsonBody<{
    path?: unknown;
    message?: unknown;
    branchName?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  const { path: rawPath, message, branchName } = body;

  if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0")) {
    return NextResponse.json({ error: "Path is required" }, { status: 400 });
  }

  if (
    typeof message !== "string" ||
    !message.trim() ||
    message.includes("\0")
  ) {
    return NextResponse.json(
      { error: "Commit message is required" },
      { status: 400 }
    );
  }

  if (branchName !== undefined && branchName !== null) {
    if (typeof branchName !== "string" || !isValidBranchName(branchName)) {
      return NextResponse.json(
        { error: "Invalid branch name" },
        { status: 400 }
      );
    }
  }

  const expandedPath = expandPath(rawPath);
  const roots = getAllowedPathRoots();
  const { allowed } = await resolveRealSandboxedPath(expandedPath, roots);
  if (!allowed) {
    return NextResponse.json(
      { error: "Path is outside the allowed workspace" },
      { status: 403 }
    );
  }

  if (!isGitRepo(expandedPath)) {
    return NextResponse.json(
      { error: "Not a git repository" },
      { status: 400 }
    );
  }

  try {
    // Check if there are staged changes in THIS checkout
    const status = getGitStatus(expandedPath);
    if (status.staged.length === 0) {
      return NextResponse.json(
        { error: "No staged changes to commit" },
        { status: 400 }
      );
    }

    // Create new branch if on main/master and branch name provided
    let newBranch = false;
    const requestedBranch = typeof branchName === "string" ? branchName : "";
    if (requestedBranch && isMainBranch(expandedPath)) {
      createBranch(expandedPath, requestedBranch);
      newBranch = true;
    }

    // Commit (execFileSync argv — non-zero exit throws into the 500 catch below)
    const output = commit(expandedPath, message);

    return NextResponse.json({
      success: true,
      output,
      newBranch,
      branchName: newBranch ? requestedBranch : undefined,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to commit" },
      { status: 500 }
    );
  }
}
