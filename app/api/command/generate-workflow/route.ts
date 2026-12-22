import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import {
  isClientId,
  GENERATION_SUMMARY_MAX_CHARS,
  type GenerateWorkflowRequest,
} from "@/lib/pipeline/generation-contract";
import {
  SAME_FOR_ALL_AGENTS,
  resolveExecutionProfile,
} from "@/lib/pipeline/generation-profiles";
import {
  AGENT_COUNT_MAX,
  AGENT_COUNT_MIN,
  parseAgentCount,
} from "@/lib/pipeline/run-contract";
import { SpecImportError } from "@/lib/pipeline/spec-manifest";
import { generateWorkflow } from "@/lib/command/generate-workflow";
import { auditCommand } from "@/lib/command/audit";

/**
 * POST /api/command/generate-workflow — the V3 "generate from specifications"
 * conductor (generation-only, WF-020…WF-027). The body is a
 * GenerateWorkflowRequest (see lib/pipeline/generation-contract.ts): one draft
 * id, one generation id, the registered project, one source choice (file or
 * folder), an optional summary, an agent count 1..40 and the trusted
 * conductor/worker execution profiles.
 *
 * NOTHING is executed here: the service imports + bounds the specification
 * sandbox-side, runs the conductor one-shot, validates the structured reply
 * (structure first, trusted profiles second) and returns a laid-out draft
 * BuilderDoc. The user reviews/edits it in the canvas and SEPARATELY starts a
 * run. Errors are `{ error, code, ... }`; a rejected source carries its own
 * SpecImportErrorCode plus `path`, and no error body ever contains
 * specification contents.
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

  // Client-minted ids are UUID-safe tokens only — anything else is a bad id.
  if (!isClientId(body.draftId) || !isClientId(body.generationId)) {
    return NextResponse.json(
      {
        error: "draftId and generationId are required (8-64 url-safe chars)",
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
  const agentCount = parseAgentCount(body.agentCount);
  if (agentCount === null) {
    return NextResponse.json(
      {
        error: `agentCount must be an integer from ${AGENT_COUNT_MIN} to ${AGENT_COUNT_MAX}`,
        code: "INVALID_REQUEST",
      },
      { status: 400 }
    );
  }
  const summary = typeof body.summary === "string" ? body.summary.trim() : "";
  if (summary.length > GENERATION_SUMMARY_MAX_CHARS) {
    return NextResponse.json(
      {
        error: `summary is limited to ${GENERATION_SUMMARY_MAX_CHARS} characters`,
        code: "INVALID_REQUEST",
      },
      { status: 400 }
    );
  }
  if (typeof body.sameProfileForAll !== "boolean") {
    return NextResponse.json(
      { error: "sameProfileForAll must be a boolean", code: "INVALID_REQUEST" },
      { status: 400 }
    );
  }
  const sameProfileForAll = body.sameProfileForAll;
  const conductor = resolveExecutionProfile(body.conductor, "conductor");
  if (!conductor.ok) {
    return NextResponse.json(
      { error: conductor.error, code: "INVALID_REQUEST" },
      { status: 400 }
    );
  }
  const worker = resolveExecutionProfile(body.worker, "worker");
  if (!worker.ok) {
    return NextResponse.json(
      { error: worker.error, code: "INVALID_REQUEST" },
      { status: 400 }
    );
  }
  // WF-014: same-for-all offers only harnesses valid for BOTH the generator and
  // an unattended worker launch — anything else is refused, not swapped.
  if (
    sameProfileForAll &&
    (!(SAME_FOR_ALL_AGENTS as readonly string[]).includes(
      conductor.profile.agent
    ) ||
      !(SAME_FOR_ALL_AGENTS as readonly string[]).includes(
        worker.profile.agent
      ))
  ) {
    return NextResponse.json(
      {
        error: `same-for-all accepts only: ${SAME_FOR_ALL_AGENTS.join(", ")}`,
        code: "INVALID_REQUEST",
      },
      { status: 400 }
    );
  }

  // The source locator is validated by the sandboxed import itself; any
  // rejection surfaces as a 422 with the SpecImportErrorCode + display path.
  const generateRequest: GenerateWorkflowRequest = {
    draftId: body.draftId,
    generationId: body.generationId,
    projectId,
    source: body.source as GenerateWorkflowRequest["source"],
    summary: summary || null,
    agentCount,
    sameProfileForAll,
    conductor: conductor.profile,
    worker: worker.profile,
  };

  try {
    const result = await generateWorkflow(generateRequest, {
      signal: request.signal,
    });
    if (!result.ok) {
      switch (result.code) {
        case "GENERATION_IN_FLIGHT":
          return NextResponse.json(
            {
              error: result.message,
              code: result.code,
              activeGenerationId: result.activeGenerationId,
            },
            { status: 409 }
          );
        case "GENERATION_CANCELED":
          // Recorded under workflow_failed with a canceled reason (the ledger's
          // event-type union is outside this packet's write set).
          auditCommand("workflow_failed", {
            stage: "generate",
            reason: "canceled",
            draftId: generateRequest.draftId,
            generationId: generateRequest.generationId,
          });
          return NextResponse.json(
            { error: result.message, code: result.code },
            { status: 409 }
          );
        case "GENERATION_FAILED":
          auditCommand("workflow_failed", {
            stage: "generate",
            reason: result.message,
          });
          return NextResponse.json(
            { error: result.message, code: result.code },
            { status: 502 }
          );
        default:
          auditCommand("workflow_rejected", {
            stage: "generate",
            reason: result.message,
            fields: result.fields?.length ?? 0,
          });
          return NextResponse.json(
            {
              error: result.message,
              code: result.code,
              fields: result.fields ?? [],
            },
            { status: 422 }
          );
      }
    }
    auditCommand("workflow_proposed", {
      stage: "generate",
      draftId: generateRequest.draftId,
      generationId: generateRequest.generationId,
      steps: result.response.doc.nodes.length,
      agentCount,
      files: result.response.manifest.files.length,
      digest: result.response.manifest.digest,
      conductor: conductor.profile.agent,
      worker: worker.profile.agent,
      durationMs: result.durationMs,
    });
    return NextResponse.json(result.response);
  } catch (error) {
    if (error instanceof SpecImportError) {
      // The message names the rule and the fix; never file contents.
      return NextResponse.json(
        { error: error.message, code: error.code, path: error.path },
        { status: 422 }
      );
    }
    console.error("Error generating workflow:", error);
    auditCommand("workflow_failed", {
      stage: "generate",
      error:
        error instanceof Error ? error.message.slice(0, 200) : "Unknown error",
    });
    return NextResponse.json(
      { error: "Generation failed unexpectedly", code: "GENERATION_FAILED" },
      { status: 500 }
    );
  }
}
