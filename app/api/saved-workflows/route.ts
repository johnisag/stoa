import { NextRequest, NextResponse } from "next/server";
import {
  createSavedWorkflow,
  listSavedWorkflows,
  parseExecutionDefaultsInput,
  parseSourceManifestInput,
  SavedWorkflowValidationError,
} from "@/lib/saved-workflows";
import { parseBuilderDoc } from "@/lib/pipeline/builder-model";
import { requireAdmin } from "@/lib/api-security";

// GET /api/saved-workflows - list all saved workflows (newest first)
export async function GET() {
  try {
    return NextResponse.json({ workflows: listSavedWorkflows() });
  } catch (error) {
    console.error("Error listing saved workflows:", error);
    return NextResponse.json(
      { error: "Failed to list saved workflows" },
      { status: 500 }
    );
  }
}

// POST /api/saved-workflows - create a saved workflow (revision 1)
export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON" },
      { status: 400 }
    );
  }
  try {
    const { name, doc, executionDefaults, sourceManifest } = (body ?? {}) as {
      name?: unknown;
      doc?: unknown;
      executionDefaults?: unknown;
      sourceManifest?: unknown;
    };
    // Reject a missing OR whitespace-only name (a truthy "   " would otherwise
    // pass and persist as a blank-looking workflow).
    const trimmedName = typeof name === "string" ? name.trim() : "";
    if (!trimmedName) {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    // Validate + sanitize the doc at the boundary — never trust the client's shape.
    const parsedDoc = parseBuilderDoc(JSON.stringify(doc ?? null));
    if (!parsedDoc) {
      return NextResponse.json({ error: "doc is malformed" }, { status: 400 });
    }
    const defaults = parseExecutionDefaultsInput(executionDefaults);
    if (!defaults) {
      return NextResponse.json(
        {
          error: "executionDefaults.agentCount must be an integer from 1 to 40",
        },
        { status: 400 }
      );
    }
    // Optional latest-generation source manifest: shape-validated, bounded, and
    // its digest recomputed server-side (WF-006). A present-but-invalid one is a 400.
    const manifest =
      sourceManifest === undefined || sourceManifest === null
        ? null
        : parseSourceManifestInput(sourceManifest);
    if (sourceManifest !== undefined && sourceManifest !== null && !manifest) {
      return NextResponse.json(
        { error: "sourceManifest is malformed" },
        { status: 400 }
      );
    }
    const workflow = createSavedWorkflow({
      name: trimmedName,
      doc: parsedDoc,
      executionDefaults: defaults,
      sourceManifest: manifest,
    });
    return NextResponse.json({ workflow }, { status: 201 });
  } catch (error) {
    if (error instanceof SavedWorkflowValidationError) {
      return NextResponse.json(
        {
          error: error.message,
          code: "INVALID_WORKFLOW",
          errors: error.errors,
        },
        { status: 422 }
      );
    }
    console.error("Error creating saved workflow:", error);
    return NextResponse.json(
      { error: "Failed to create saved workflow" },
      { status: 500 }
    );
  }
}
