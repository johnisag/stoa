import { NextRequest, NextResponse } from "next/server";
import { getCommitFileDiff, isSafeRevision } from "@/lib/git-history";
import { expandPath, isGitRepo, resolveGitCommit } from "@/lib/git-status";
import {
  getAllowedPathRoots,
  requireAdmin,
  resolveRealSandboxedPath,
} from "@/lib/api-security";

interface RouteParams {
  params: Promise<{ hash: string }>;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  const adminError = requireAdmin(request);
  if (adminError) return adminError;

  try {
    const { hash } = await params;
    const searchParams = request.nextUrl.searchParams;
    const rawPath = searchParams.get("path");
    const file = searchParams.get("file");

    // Reject option-shaped or control-character revisions before any git call.
    if (!isSafeRevision(hash)) {
      return NextResponse.json(
        { error: "Invalid commit hash" },
        { status: 400 }
      );
    }

    if (!rawPath) {
      return NextResponse.json(
        { error: "Missing path parameter" },
        { status: 400 }
      );
    }

    if (!file || file.includes("\0")) {
      return NextResponse.json(
        { error: "Missing file parameter" },
        { status: 400 }
      );
    }

    const roots = getAllowedPathRoots();
    const { allowed, resolved } = await resolveRealSandboxedPath(
      expandPath(rawPath),
      roots
    );
    if (!allowed) {
      return NextResponse.json(
        { error: "Path is outside the allowed workspace" },
        { status: 403 }
      );
    }

    if (!isGitRepo(resolved)) {
      return NextResponse.json(
        { error: "Not a git repository" },
        { status: 400 }
      );
    }

    const sha = resolveGitCommit(resolved, hash);
    if (!sha) {
      return NextResponse.json({ error: "Commit not found" }, { status: 404 });
    }

    const diff = getCommitFileDiff(resolved, sha, file);
    return NextResponse.json({ diff });
  } catch (error) {
    console.error("Error getting commit file diff:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to get commit file diff",
      },
      { status: 500 }
    );
  }
}
