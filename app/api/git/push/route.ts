import { NextRequest, NextResponse } from "next/server";
import {
  push,
  isGitRepo,
  hasUpstream,
  getRemoteUrl,
  getGitStatus,
  expandPath,
} from "@/lib/git-status";
import {
  parseJsonBody,
  getAllowedPathRoots,
  resolveRealSandboxedPath,
} from "@/lib/api-security";

export async function POST(request: NextRequest) {
  const parsed = await parseJsonBody<{ path?: unknown }>(request);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  const rawPath = body.path;

  if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0")) {
    return NextResponse.json({ error: "Path is required" }, { status: 400 });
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
    // Check if remote exists
    const remoteUrl = getRemoteUrl(expandedPath);
    if (!remoteUrl) {
      return NextResponse.json(
        { error: "No remote origin configured" },
        { status: 400 }
      );
    }

    const upstream = hasUpstream(expandedPath);
    // Only claim "up to date" when an upstream actually exists and HEAD is not
    // ahead of it. A branch with NO upstream reports ahead=0 and still needs pushing.
    if (upstream) {
      const status = getGitStatus(expandedPath);
      if (status.ahead === 0) {
        return NextResponse.json({
          success: true,
          message: "Already up to date",
          pushed: false,
        });
      }
    }

    // Push (set upstream if needed); non-zero push throws into the 500 below.
    const needsUpstream = !upstream;
    const output = push(expandedPath, needsUpstream);

    return NextResponse.json({
      success: true,
      output,
      pushed: true,
      setUpstream: needsUpstream,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to push" },
      { status: 500 }
    );
  }
}
