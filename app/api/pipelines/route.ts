import { NextRequest, NextResponse } from "next/server";
import {
  startPipeline,
  PipelineRequestError,
  WorkflowConflictError,
  WorkflowValidationError,
  specFromDefinitionDoc,
  listWorkflowRunSummaries,
} from "@/lib/pipeline/start";
import { parseBuilderDoc, docToSpec } from "@/lib/pipeline/builder-model";
import { getSavedWorkflow } from "@/lib/saved-workflows";
import type { PipelineSpec } from "@/lib/pipeline/types";
import {
  RUN_LIST_DEFAULT_LIMIT,
  RUN_LIST_MAX_LIMIT,
} from "@/lib/pipeline/run-contract";
import { requireAdmin } from "@/lib/api-security";

/**
 * POST /api/pipelines — start a workflow run.
 *
 * Shape A (Start a saved revision — the UI): { workflowId, revision,
 * idempotencyKey? }. Shape B (legacy raw spec, MCP): { spec, conductorSessionId?,
 * idempotencyKey? }. Both return the initial run; poll GET /api/pipelines/[id]
 * for progress. Shape A pins the definition revision and uses its agentCount as
 * maxParallelism.
 *
 * GET /api/pipelines?limit=50&offset=0 — bounded page of run summaries
 * (newest first, no snapshots; limit clamped to 100).
 */
export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Request body must be valid JSON" },
        { status: 400 }
      );
    }
    if (typeof body !== "object" || body === null) {
      return NextResponse.json(
        { error: "Request body must be a JSON object" },
        { status: 400 }
      );
    }
    const { workflowId, revision, spec, conductorSessionId, idempotencyKey } =
      body as {
        workflowId?: string;
        revision?: unknown;
        spec?: PipelineSpec;
        conductorSessionId?: string;
        idempotencyKey?: unknown;
      };

    if (typeof idempotencyKey !== "string" && idempotencyKey !== undefined) {
      return NextResponse.json(
        { error: "idempotencyKey must be a string" },
        { status: 400 }
      );
    }

    if (workflowId !== undefined) {
      // Shape A: Start a saved definition revision (WF-050/051).
      if (
        typeof workflowId !== "string" ||
        typeof revision !== "number" ||
        !Number.isInteger(revision) ||
        revision < 1
      ) {
        return NextResponse.json(
          { error: "workflowId and an integer revision are required" },
          { status: 400 }
        );
      }
      const workflow = getSavedWorkflow(workflowId);
      if (!workflow) {
        return NextResponse.json(
          { error: "Workflow not found" },
          { status: 404 }
        );
      }
      if (workflow.revision !== revision) {
        return NextResponse.json(
          {
            error:
              "This workflow was changed; start the revision you reviewed.",
            code: "REVISION_CONFLICT",
            current: {
              revision: workflow.revision,
              updatedAt: workflow.updatedAt,
            },
          },
          { status: 409 }
        );
      }
      const parsedDoc = parseBuilderDoc(JSON.stringify(workflow.doc));
      if (!parsedDoc) {
        return NextResponse.json(
          {
            error: "Saved workflow doc is malformed",
            code: "INVALID_WORKFLOW",
          },
          { status: 422 }
        );
      }
      const startSpec = specFromDefinitionDoc(docToSpec(parsedDoc));
      const { run, created } = startPipeline({
        spec: startSpec,
        idempotencyKey: idempotencyKey,
        definition: { id: workflow.id, revision: workflow.revision },
        maxParallelism: workflow.executionDefaults.agentCount,
      });
      return NextResponse.json({ run }, { status: created ? 201 : 200 });
    }

    // Shape B: legacy raw spec (MCP).
    if (!spec) {
      return NextResponse.json(
        { error: "Missing required fields: workflowId + revision, or spec" },
        { status: 400 }
      );
    }
    const { run, created } = startPipeline({
      spec,
      conductorSessionId: conductorSessionId ?? null,
      idempotencyKey: idempotencyKey,
    });
    return NextResponse.json({ run }, { status: created ? 201 : 200 });
  } catch (error) {
    // A PipelineRequestError is a client error (invalid spec / unknown
    // conductor); anything else is a server fault.
    if (error instanceof PipelineRequestError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof WorkflowValidationError) {
      return NextResponse.json(
        {
          error: error.message,
          code: "INVALID_WORKFLOW",
          errors: error.errors,
        },
        { status: 422 }
      );
    }
    if (error instanceof WorkflowConflictError) {
      return NextResponse.json(
        { error: error.message, code: error.code, current: error.current },
        { status: 409 }
      );
    }
    const message =
      error instanceof Error ? error.message : "Failed to start pipeline";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  try {
    const url = new URL(request.url);
    const parsedLimit = Number.parseInt(
      url.searchParams.get("limit") ?? "",
      10
    );
    const parsedOffset = Number.parseInt(
      url.searchParams.get("offset") ?? "",
      10
    );
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, RUN_LIST_MAX_LIMIT)
        : RUN_LIST_DEFAULT_LIMIT;
    const offset =
      Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
    return NextResponse.json(listWorkflowRunSummaries(limit, offset));
  } catch (error) {
    console.error("Error listing pipeline runs:", error);
    return NextResponse.json(
      { error: "Failed to list pipeline runs" },
      { status: 500 }
    );
  }
}
