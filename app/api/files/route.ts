import { NextRequest, NextResponse } from "next/server";
import { listDirectory } from "@/lib/files";
import {
  getAllowedPathRoots,
  isProtectedStoaAuthorityPath,
  requireAdmin,
  resolveSandboxedPath,
  resolveRealSandboxedPath,
} from "@/lib/api-security";

/**
 * GET /api/files?path=...&recursive=true
 * List directory contents
 */
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const inputPath = searchParams.get("path");
    // The folder PICKER's listing mode (see the sandbox note below). Forced shallow:
    // a crafted browse+recursive call must not deep-enumerate the host.
    const browse = searchParams.get("browse") === "true";
    if (browse) {
      const adminError = requireAdmin(request);
      if (adminError) return adminError;
    }
    const recursive = searchParams.get("recursive") === "true" && !browse;
    // Optional recursion depth (recursive only), clamped into 1..8 so a caller
    // can't ask the server to walk an unbounded tree. Defaults to 2 when omitted
    // or non-numeric.
    const rawDepth = searchParams.get("depth");
    const depthParam =
      rawDepth !== null && rawDepth !== "" ? Number(rawDepth) : NaN;
    const depth = Number.isFinite(depthParam)
      ? Math.max(1, Math.min(Math.floor(depthParam), 8))
      : 2;

    if (!inputPath) {
      return NextResponse.json(
        { error: "Path parameter is required" },
        { status: 400 }
      );
    }

    const roots = getAllowedPathRoots();
    // Browse intentionally relaxes authorization, but still uses the shared
    // lexical normalizer so `~` and relative paths behave as before.
    const checked = browse
      ? resolveSandboxedPath(inputPath, roots)
      : await resolveRealSandboxedPath(inputPath, roots);
    const { allowed, resolved } = checked;
    // Browse mode (the folder picker) intentionally LISTS directories outside the
    // registered workspace roots, so a user can navigate the filesystem to pick a new
    // project directory. It returns a directory listing only (entry names + their
    // paths, for navigation) and NEVER file contents (that's /api/files/content, which
    // stays strict). It rides the same server auth as every route; it relaxes ONLY the
    // workspace-root check — Stoa's own authority store (token, database, state files)
    // stays unreachable, because `allowed: false` there is indistinguishable from a
    // root miss once browse ignores it, so the guard is re-applied here.
    if (browse && isProtectedStoaAuthorityPath(resolved)) {
      return NextResponse.json(
        { error: "Path is inside Stoa's own state" },
        { status: 403 }
      );
    }
    if (!allowed && !browse) {
      return NextResponse.json(
        { error: "Path is outside the allowed workspace" },
        { status: 403 }
      );
    }

    const files = listDirectory(resolved, {
      recursive,
      maxDepth: recursive ? depth : 1,
    });

    return NextResponse.json({ files, path: resolved });
  } catch (error) {
    console.error("Error listing directory:", error);
    return NextResponse.json(
      { error: "Failed to list directory" },
      { status: 500 }
    );
  }
}
