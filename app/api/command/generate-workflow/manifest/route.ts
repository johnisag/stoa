import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { SpecImportError } from "@/lib/pipeline/spec-manifest";
import { previewSpecificationSource } from "@/lib/command/generate-workflow";

/**
 * POST /api/command/generate-workflow/manifest — preview the specification
 * source (WF-020): imports + bounds `{ projectId, source }` and returns
 * `{ manifest }` (file count, sizes, ignored count, digest) so the form can
 * show what Generate would read BEFORE anything launches. It launches NOTHING.
 * A rejected source is a 422 `{ error, code: SpecImportErrorCode, path }` whose
 * message names the rule and the fix, never file contents.
 */
export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      {
        error: "the request body must be a JSON object",
        code: "INVALID_REQUEST",
      },
      { status: 400 }
    );
  }
  const projectId =
    typeof body.projectId === "string" ? body.projectId.trim() : "";
  if (!projectId) {
    return NextResponse.json(
      { error: "projectId is required", code: "INVALID_REQUEST" },
      { status: 400 }
    );
  }

  try {
    const manifest = await previewSpecificationSource({
      projectId,
      source: body.source as Parameters<
        typeof previewSpecificationSource
      >[0]["source"],
    });
    return NextResponse.json({ manifest });
  } catch (error) {
    if (error instanceof SpecImportError) {
      return NextResponse.json(
        { error: error.message, code: error.code, path: error.path },
        { status: 422 }
      );
    }
    console.error("Error previewing specification source:", error);
    return NextResponse.json(
      {
        error: "Failed to read the specification source",
        code: "SPEC_UNREADABLE",
      },
      { status: 500 }
    );
  }
}
