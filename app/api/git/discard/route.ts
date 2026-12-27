import { NextRequest, NextResponse } from "next/server";
import { discardChanges, isGitRepo, expandPath } from "@/lib/git-status";
import {
  parseJsonBody,
  getAllowedPathRoots,
  resolveRealSandboxedPath,
} from "@/lib/api-security";

/**
 * POST /api/git/discard
 *
 * Destructive single-file operation. Requires explicit `path` and `file`
 * strings (never a bulk/all-files mode). `file` is validated and contained to
 * one literal path inside the checkout by `discardChanges` before any git
 * checkout or unlink runs. Callers with an explicit confirmation flag must
 * pass `confirm: true` (an explicit `confirm: false` is refused).
 */
export async function POST(request: NextRequest) {
  const parsed = await parseJsonBody<{
    path?: unknown;
    file?: unknown;
    confirm?: unknown;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  const { path: rawPath, file, confirm } = body;

  if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0")) {
    return NextResponse.json({ error: "Path is required" }, { status: 400 });
  }

  if (typeof file !== "string" || !file) {
    return NextResponse.json({ error: "File is required" }, { status: 400 });
  }

  // Fail closed: an ABSENT `confirm` is not confirmation. Only the literal
  // boolean true authorizes a permanent discard, so a caller that simply omits
  // the field cannot destroy uncommitted work.
  if (confirm !== true) {
    return NextResponse.json(
      { error: "Explicit confirmation is required to discard changes" },
      { status: 400 }
    );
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
    discardChanges(expandedPath, file);

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to discard changes",
      },
      { status: 500 }
    );
  }
}
