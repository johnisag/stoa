import path from "path";
import { NextRequest, NextResponse } from "next/server";
import {
  searchCode,
  formatSearchResults,
  CodeSearchRejectedError,
  MAX_QUERY_LENGTH,
  MAX_FILE_PATTERN_LENGTH,
} from "@/lib/code-search";
import {
  getAllowedPathRoots,
  resolveRealSandboxedPath,
  parseBoundedInt,
  requireAdmin,
} from "@/lib/api-security";

const MAX_RESULTS = 1000;
const MAX_CONTEXT_LINES = 10;

export async function GET(request: NextRequest) {
  const adminError = requireAdmin(request);
  if (adminError) return adminError;

  try {
    const { searchParams } = request.nextUrl;
    const query = searchParams.get("query");
    const inputPath = searchParams.get("path");
    const maxResults = parseBoundedInt(
      searchParams.get("maxResults"),
      1,
      MAX_RESULTS,
      100
    );
    const contextLines = parseBoundedInt(
      searchParams.get("contextLines"),
      0,
      MAX_CONTEXT_LINES,
      2
    );
    const caseSensitive = searchParams.get("caseSensitive") === "true";
    const fixedStrings = searchParams.get("fixedStrings") === "true";
    const filePattern = searchParams.get("filePattern");

    if (!query || !query.trim()) {
      return NextResponse.json(
        { error: "Query parameter is required" },
        { status: 400 }
      );
    }

    if (!inputPath) {
      return NextResponse.json(
        { error: "Path parameter is required" },
        { status: 400 }
      );
    }

    if (
      query.includes("\0") ||
      inputPath.includes("\0") ||
      (filePattern && filePattern.includes("\0"))
    ) {
      return NextResponse.json(
        { error: "Invalid NUL byte in search parameters" },
        { status: 400 }
      );
    }
    if (query.length > MAX_QUERY_LENGTH) {
      return NextResponse.json(
        { error: `Query is too long (maximum ${MAX_QUERY_LENGTH} characters)` },
        { status: 400 }
      );
    }
    if (filePattern && filePattern.length > MAX_FILE_PATTERN_LENGTH) {
      return NextResponse.json(
        { error: "filePattern is too long" },
        { status: 400 }
      );
    }

    // Realpath containment: lexical `..`, sibling-prefix traps and symlink /
    // junction escapes to outside directories are all refused with 403.
    const roots = getAllowedPathRoots();
    const { allowed, resolved } = await resolveRealSandboxedPath(
      inputPath,
      roots
    );
    if (!allowed) {
      return NextResponse.json(
        { error: "Path is outside the allowed workspace" },
        { status: 403 }
      );
    }

    const rootAbs = path.resolve(resolved);
    if (request.signal?.aborted) {
      return NextResponse.json({
        results: [],
        query,
        path: rootAbs,
        count: 0,
        maxResults,
      });
    }

    const rawMatches = searchCode(resolved, query, {
      maxResults,
      contextLines,
      caseSensitive,
      fixedStrings,
      filePattern:
        filePattern && filePattern.length > 0 ? filePattern : undefined,
    });

    const results = formatSearchResults(rawMatches)
      .map((m) => {
        const abs = path.resolve(rootAbs, m.file);
        const rel = path.relative(rootAbs, abs);
        const inside =
          rel !== "" &&
          rel !== ".." &&
          !rel.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(rel);
        return inside ? { ...m, file: rel } : null;
      })
      .filter((m): m is NonNullable<typeof m> => m !== null)
      .slice(0, maxResults);

    return NextResponse.json({
      results,
      query,
      path: rootAbs,
      count: results.length,
      maxResults,
      // Honest "there may be more": the budget was filled, so this list is a
      // prefix of the matches, not the whole answer.
      truncated: rawMatches.length >= maxResults,
    });
  } catch (error) {
    console.error("Code search error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to search code";
    // A pattern or glob ripgrep refused is the caller's fault, and saying so
    // beats a 200 that reads as "nothing matched".
    if (error instanceof CodeSearchRejectedError) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
