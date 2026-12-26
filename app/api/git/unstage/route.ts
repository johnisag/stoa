import { NextRequest, NextResponse } from "next/server";
import {
  unstageFile,
  unstageAll,
  isGitRepo,
  expandPath,
} from "@/lib/git-status";
import {
  parseJsonBody,
  getAllowedPathRoots,
  resolveRealSandboxedPath,
} from "@/lib/api-security";

const MAX_FILES_PER_REQUEST = 2000;

export async function POST(request: NextRequest) {
  const parsed = await parseJsonBody<{
    path?: unknown;
    files?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  const rawPath = body.path;
  const files = body.files;

  if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0")) {
    return NextResponse.json({ error: "Path is required" }, { status: 400 });
  }

  if (
    files !== undefined &&
    (!Array.isArray(files) ||
      files.length > MAX_FILES_PER_REQUEST ||
      files.some(
        (f) => typeof f !== "string" || f.length === 0 || f.includes("\0")
      ))
  ) {
    return NextResponse.json({ error: "Invalid files list" }, { status: 400 });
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
    // Unstage specific files or all; a failure throws out of the loop and
    // surfaces as a structured 500 (never a false success).
    if (Array.isArray(files) && files.length > 0) {
      for (const file of files as string[]) {
        unstageFile(expandedPath, file);
      }
    } else {
      unstageAll(expandedPath);
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to unstage files",
      },
      { status: 500 }
    );
  }
}
