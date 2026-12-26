import { NextRequest, NextResponse } from "next/server";
import { readFileContent, writeFileContent } from "@/lib/files";
import {
  getAllowedPathRoots,
  resolveRealSandboxedPath,
  resolveRealSandboxedWritePath,
  parseJsonBody,
  requireAdmin,
} from "@/lib/api-security";

/**
 * GET /api/files/content?path=...
 * Read UTF-8 text file contents (admin-only, realpath-contained, 1 MiB cap).
 * Binary and oversized files return honest status text, never raw bytes.
 */
export async function GET(request: NextRequest) {
  const adminError = requireAdmin(request);
  if (adminError) return adminError;

  try {
    const searchParams = request.nextUrl.searchParams;
    const path = searchParams.get("path");

    if (!path || path.includes("\0")) {
      return NextResponse.json(
        { error: "Path parameter is required" },
        { status: 400 }
      );
    }

    const roots = getAllowedPathRoots();
    const { allowed, resolved } = await resolveRealSandboxedPath(path, roots);
    if (!allowed) {
      return NextResponse.json(
        { error: "Path is outside the allowed workspace" },
        { status: 403 }
      );
    }

    const result = readFileContent(resolved);

    return NextResponse.json({
      ...result,
      path: resolved,
    });
  } catch (error) {
    console.error("Error reading file:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to read file" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/files/content
 * Write or create a UTF-8 text file (the single supported workspace file
 * mutation). Confined to allowed roots via realpath write resolution; size is
 * bounded to 1 MiB. No rename, delete, mkdir, or binary upload exists here.
 *
 * Admin authority comes from server.ts, which stamps `x-stoa-scope: admin` on
 * every request that passes its auth decision (there is no per-method gate and
 * no middleware). Unlike GET, this handler does not re-check the scope itself,
 * so it relies on that custom server — running the routes under a plain
 * `next start` would leave this write ungated.
 */
export async function POST(request: NextRequest) {
  const parsed = await parseJsonBody<{
    path?: unknown;
    content?: unknown;
  } | null>(request);
  if (!parsed.ok) return parsed.response;

  const body =
    parsed.data && typeof parsed.data === "object" ? parsed.data : {};
  const { path, content } = body;

  if (typeof path !== "string" || !path || path.includes("\0")) {
    return NextResponse.json({ error: "Path is required" }, { status: 400 });
  }

  if (typeof content !== "string") {
    return NextResponse.json({ error: "Content is required" }, { status: 400 });
  }

  const roots = getAllowedPathRoots();
  const { allowed, resolved } = await resolveRealSandboxedWritePath(
    path,
    roots
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "Path is outside the allowed workspace" },
      { status: 403 }
    );
  }

  try {
    const result = writeFileContent(resolved, content);

    return NextResponse.json({
      ...result,
      path: resolved,
    });
  } catch (error) {
    console.error("Error writing file:", error);
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Failed to write file",
      },
      { status: 500 }
    );
  }
}
