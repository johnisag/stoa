import { NextRequest, NextResponse } from "next/server";
import {
  deleteSavedWorkflow,
  getSavedWorkflow,
  updateSavedWorkflow,
  parseExecutionDefaultsInput,
  parseSourceManifestInput,
} from "@/lib/saved-workflows";
import { parseBuilderDoc } from "@/lib/pipeline/builder-model";
import { requireAdmin } from "@/lib/api-security";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/saved-workflows/[id]
export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const workflow = getSavedWorkflow(id);
    if (!workflow) {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }
    return NextResponse.json({ workflow });
  } catch (error) {
    console.error("Error getting saved workflow:", error);
    return NextResponse.json(
      { error: "Failed to get saved workflow" },
      { status: 500 }
    );
  }
}

// PATCH /api/saved-workflows/[id] - optimistic-revision save of name + doc.
// A stale revision is a 409 REVISION_CONFLICT (never last-write-wins); an
// invalid graph is a 422 INVALID_WORKFLOW with bounded field errors.
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  const { id } = await params;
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
    const { name, doc, revision, executionDefaults, sourceManifest } = (body ??
      {}) as {
      name?: unknown;
      doc?: unknown;
      revision?: unknown;
      executionDefaults?: unknown;
      sourceManifest?: unknown;
    };
    // Reject a missing OR whitespace-only name (mirrors POST).
    const trimmedName = typeof name === "string" ? name.trim() : "";
    if (!trimmedName) {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    const parsedDoc = parseBuilderDoc(JSON.stringify(doc ?? null));
    if (!parsedDoc) {
      return NextResponse.json({ error: "doc is malformed" }, { status: 400 });
    }
    if (
      typeof revision !== "number" ||
      !Number.isInteger(revision) ||
      revision < 1
    ) {
      return NextResponse.json(
        { error: "revision must be the integer revision you loaded" },
        { status: 400 }
      );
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
    // Optional latest-generation source manifest (WF-006): validated + digest
    // recomputed server-side; a present-but-invalid one is a 400.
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
    const result = updateSavedWorkflow(id, {
      name: trimmedName,
      doc: parsedDoc,
      revision,
      executionDefaults: defaults,
      sourceManifest: manifest,
    });
    if (!result.ok) {
      if (result.error === "not_found") {
        return NextResponse.json(
          { error: "Workflow not found" },
          { status: 404 }
        );
      }
      if (result.error === "invalid_workflow") {
        return NextResponse.json(
          {
            error: "Workflow graph is not executable",
            code: "INVALID_WORKFLOW",
            errors: result.errors,
          },
          { status: 422 }
        );
      }
      return NextResponse.json(
        {
          error: "This workflow was changed elsewhere; reload or save a copy.",
          code: "REVISION_CONFLICT",
          current: {
            revision: result.currentRevision,
            updatedAt: result.updatedAt,
          },
        },
        { status: 409 }
      );
    }
    return NextResponse.json({ workflow: result.workflow });
  } catch (error) {
    console.error("Error updating saved workflow:", error);
    return NextResponse.json(
      { error: "Failed to update saved workflow" },
      { status: 500 }
    );
  }
}

// DELETE /api/saved-workflows/[id]
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    if (!deleteSavedWorkflow(id)) {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting saved workflow:", error);
    return NextResponse.json(
      { error: "Failed to delete saved workflow" },
      { status: 500 }
    );
  }
}
