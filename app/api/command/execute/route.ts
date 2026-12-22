import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { getProject } from "@/lib/projects";
import { getDb, queries } from "@/lib/db";
import {
  validatePlan,
  validateProposal,
  type CommandProposal,
} from "@/lib/command/actions";
import { executeCreateSession } from "@/lib/command/create-session";
import { executeDispatchIssue } from "@/lib/command/dispatch-issue";
import { executeListSessions } from "@/lib/command/list-sessions";
import { executeBestOfN } from "@/lib/command/best-of-n-action";
import { executePlan } from "@/lib/command/execute-plan";
import { executeSaveWorkflowDraft } from "@/lib/command/save-workflow-draft";
import { executeGenerateWorkflow } from "@/lib/command/generate-workflow-action";
import { executeStartWorkflow } from "@/lib/command/start-workflow";
import { executeScheduleAction } from "@/lib/command/schedule-actions";
import { executeInspect } from "@/lib/command/inspect";
import {
  consumeApproval,
  planDigest,
  settleAction,
  type ApprovalContext,
} from "@/lib/command/approval";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { auditCommand } from "@/lib/command/audit";
import { broadcastServerEvent } from "@/lib/server-events";
import { SpecImportError } from "@/lib/pipeline/spec-manifest";
import type { DispatchRepo } from "@/lib/dispatch/types";

/**
 * POST /api/command/execute — run a confirmed command. The user has approved a
 * proposal in the chatbox; this is the ONLY place a command actually takes effect.
 *
 * Authority (MY-021/MY-022): the route is admin-gated and the body must carry
 * the confirmation DIGEST of the canonical `{ action, params }` (or the plan).
 * The digest is RECOMPUTED from the re-validated action — a proposal edited
 * after confirmation (or a digest minted without a preview) is refused with
 * 409 CONFIRMATION_MISMATCH. When `actionId` names a persisted proposal, the
 * approval is SINGLE-USE: it is written (inside one transaction, before the
 * action runs) or refused with 409 CONFIRMATION_CONSUMED. A model response, an
 * imported specification, or a scheduled occurrence has no code path past
 * these gates — only a human-confirmed request reaches an executor.
 *
 * Defense-in-depth: the body is RE-VALIDATED against the same fail-closed
 * allowlist (lib/command/actions) — the client is never trusted, even though
 * /propose already validated. Resources are resolved SERVER-SIDE from their ids
 * (never an agent/client-supplied path). Creation runs in-process via typed
 * executors — no self-fetch, so there's no Host-derived origin to abuse. Every
 * outcome is appended to the audit ledger, and a confirmed proposal's
 * conversation gets an action_result row plus an `assistant` invalidation.
 *
 * Supported actions:
 *   create_session      → { ok, sessionId, name, initialPrompt?, project }
 *   dispatch_issue      → { ok, dispatchId, title, repoSlug }
 *   open_view           → { ok, clientAction: "open_view", view }  (client navigates)
 *   list_sessions       → { ok, sessions: SessionSummary[], total }
 *   best_of_n           → { ok, clientAction: "open_best_of_n", runId, n, project }
 *   save_workflow_draft → { ok, workflowId, revision, name, nodeCount, changeSummary }
 *   generate_workflow   → { ok, draft, executionDefaults, manifestDigest, generationId, warnings }
 *   start_workflow      → { ok, runId, revision, created }
 *   create_schedule     → { ok, scheduleId, name, version, enabled: false }  (MY-024: stored paused)
 *   edit_schedule       → { ok, scheduleId, version, name, enabled }
 *   pause_schedule      → { ok, scheduleId, version, enabled: false }
 *   resume_schedule     → { ok, scheduleId, version, enabled: true, nextRunAt }
 *   run_schedule_now    → { ok, occurrenceId, status, created }
 *   inspect             → { ok, target, id, session? | run? | workflow? }
 */

/** The digest is a SHA-256 hex string (proposal-digest). */
function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** What one action's executor produced, ready to be returned or settled. */
type ActionOutcome =
  | {
      ok: true;
      payload: Record<string, unknown>;
      record: Record<string, unknown>;
    }
  | { ok: false; status: number; body: Record<string, unknown>; error: string };

/** Cap the error text that rides into an action_result row. */
function boundError(message: string): string {
  return message.slice(0, 200);
}

/**
 * Dispatch a validated proposal to its typed executor. Every branch resolves
 * its resources SERVER-SIDE (project, repo, workflow), audits its outcome, and
 * returns a bounded response — identical to the pre-digest behavior, now
 * behind the confirmation gate.
 */
async function runAction(proposal: CommandProposal): Promise<ActionOutcome> {
  // ── create_session ──────────────────────────────────────────────────────
  if (proposal.action === "create_session") {
    const project = getProject(proposal.params.projectId);
    if (!project) {
      auditCommand("command_rejected", {
        stage: "execute",
        reason: "unknown project",
        proposal,
      });
      return {
        ok: false,
        status: 400,
        body: { error: "Unknown project" },
        error: "Unknown project",
      };
    }

    try {
      const created = executeCreateSession(proposal.params, {
        id: project.id,
        working_directory: project.working_directory,
        default_model: project.default_model,
      });
      auditCommand("command_executed", {
        action: "create_session",
        params: proposal.params,
        sessionId: created.id,
        project: { id: project.id, name: project.name },
      });
      return {
        ok: true,
        payload: {
          ok: true,
          sessionId: created.id,
          name: created.name,
          ...(created.initialPrompt !== undefined
            ? { initialPrompt: created.initialPrompt }
            : {}),
          project: { id: project.id, name: project.name },
        },
        record: {
          sessionId: created.id,
          name: created.name,
          projectId: project.id,
        },
      };
    } catch (err) {
      console.error("[command] create_session failed:", err);
      const message = err instanceof Error ? err.message : "unknown error";
      auditCommand("command_failed", {
        action: "create_session",
        params: proposal.params,
        project: { id: project.id, name: project.name },
        error: message,
      });
      return {
        ok: false,
        status: 502,
        body: { error: "Failed to create the session" },
        error: message,
      };
    }
  }

  // ── dispatch_issue ───────────────────────────────────────────────────────
  if (proposal.action === "dispatch_issue") {
    const db = getDb();
    const repo = queries.getDispatchRepo(db).get(proposal.params.repoId) as
      DispatchRepo | undefined;
    if (!repo) {
      auditCommand("command_rejected", {
        stage: "execute",
        reason: "unknown dispatch repo",
        proposal,
      });
      return {
        ok: false,
        status: 400,
        body: { error: "Unknown dispatch repo" },
        error: "Unknown dispatch repo",
      };
    }

    try {
      const created = executeDispatchIssue(proposal.params, {
        id: repo.id,
        repo_slug: repo.repo_slug,
      });
      auditCommand("command_executed", {
        action: "dispatch_issue",
        params: proposal.params,
        dispatchId: created.dispatchId,
        repoSlug: created.repoSlug,
      });
      return {
        ok: true,
        payload: {
          ok: true,
          dispatchId: created.dispatchId,
          title: created.title,
          repoSlug: created.repoSlug,
        },
        record: { dispatchId: created.dispatchId, repoId: repo.id },
      };
    } catch (err) {
      console.error("[command] dispatch_issue failed:", err);
      const message = err instanceof Error ? err.message : "unknown error";
      auditCommand("command_failed", {
        action: "dispatch_issue",
        params: proposal.params,
        repoId: proposal.params.repoId,
        error: message,
      });
      return {
        ok: false,
        status: 502,
        body: { error: "Failed to create the dispatch task" },
        error: message,
      };
    }
  }

  // ── open_view ────────────────────────────────────────────────────────────
  if (proposal.action === "open_view") {
    auditCommand("command_executed", {
      action: "open_view",
      params: proposal.params,
    });
    // open_view is a client-side navigation instruction — nothing runs on the
    // server. The clientAction field tells the My Stoa view to switch views.
    return {
      ok: true,
      payload: {
        ok: true,
        clientAction: "open_view",
        view: proposal.params.view,
      },
      record: { view: proposal.params.view },
    };
  }

  // ── list_sessions ────────────────────────────────────────────────────────
  if (proposal.action === "list_sessions") {
    try {
      const result = executeListSessions(proposal.params);
      auditCommand("command_executed", {
        action: "list_sessions",
        params: proposal.params,
        total: result.total,
      });
      return {
        ok: true,
        payload: { ok: true, ...result },
        record: { total: result.total },
      };
    } catch (err) {
      console.error("[command] list_sessions failed:", err);
      const message = err instanceof Error ? err.message : "unknown error";
      auditCommand("command_failed", {
        action: "list_sessions",
        params: proposal.params,
        error: message,
      });
      return {
        ok: false,
        status: 502,
        body: { error: "Failed to list sessions" },
        error: message,
      };
    }
  }

  // ── best_of_n ────────────────────────────────────────────────────────────
  if (proposal.action === "best_of_n") {
    const project = getProject(proposal.params.projectId);
    if (!project) {
      auditCommand("command_rejected", {
        stage: "execute",
        reason: "unknown project",
        proposal,
      });
      return {
        ok: false,
        status: 400,
        body: { error: "Unknown project" },
        error: "Unknown project",
      };
    }

    try {
      const result = await executeBestOfN(proposal.params, {
        id: project.id,
        working_directory: project.working_directory,
      });
      auditCommand("command_executed", {
        action: "best_of_n",
        params: proposal.params,
        runId: result.runId,
        project: { id: project.id, name: project.name },
      });
      return {
        ok: true,
        payload: {
          ok: true,
          clientAction: "open_best_of_n",
          runId: result.runId,
          n: result.n,
          project: { id: project.id, name: project.name },
        },
        record: { runId: result.runId, projectId: project.id },
      };
    } catch (err) {
      console.error("[command] best_of_n failed:", err);
      const message = err instanceof Error ? err.message : "unknown error";
      auditCommand("command_failed", {
        action: "best_of_n",
        params: proposal.params,
        project: { id: project.id, name: project.name },
        error: message,
      });
      return {
        ok: false,
        status: 502,
        body: { error: "Failed to start Best-of-N run" },
        error: message,
      };
    }
  }

  // ── save_workflow_draft (draft-only; never a run) ────────────────────────
  if (proposal.action === "save_workflow_draft") {
    const result = executeSaveWorkflowDraft(proposal.params);
    if (!result.ok) {
      auditCommand("command_rejected", {
        stage: "execute",
        reason: result.code,
        action: "save_workflow_draft",
        message: result.message,
      });
      const status =
        result.code === "WORKFLOW_NOT_FOUND"
          ? 404
          : result.code === "REVISION_CONFLICT"
            ? 409
            : 400;
      return {
        ok: false,
        status,
        body: {
          error: result.message,
          ...(result.code === "REVISION_CONFLICT"
            ? { code: result.code, current: result.current }
            : {}),
          ...(result.fields ? { fields: result.fields } : {}),
        },
        error: result.message,
      };
    }
    auditCommand("command_executed", {
      action: "save_workflow_draft",
      workflowId: result.workflowId,
      revision: result.revision,
      nodeCount: result.nodeCount,
      changeSummary: result.changeSummary,
    });
    return {
      ok: true,
      payload: {
        ok: true,
        workflowId: result.workflowId,
        revision: result.revision,
        name: result.name,
        nodeCount: result.nodeCount,
        changeSummary: result.changeSummary,
      },
      record: {
        workflowId: result.workflowId,
        revision: result.revision,
        name: result.name,
      },
    };
  }

  // ── generate_workflow (generation-only; never a run) ─────────────────────
  if (proposal.action === "generate_workflow") {
    try {
      const result = await executeGenerateWorkflow(proposal.params);
      if (!result.ok) {
        auditCommand(
          result.code === "INVALID_REQUEST"
            ? "command_rejected"
            : "workflow_failed",
          {
            stage: "execute",
            action: "generate_workflow",
            reason: result.code,
            message: result.message,
          }
        );
        const status =
          result.code === "INVALID_REQUEST"
            ? 400
            : result.code === "GENERATION_FAILED"
              ? 502
              : result.code === "INVALID_GENERATION_OUTPUT"
                ? 422
                : 409; // IN_FLIGHT / CANCELED
        return {
          ok: false,
          status,
          body: {
            error: result.message,
            code: result.code,
            ...(result.activeGenerationId
              ? { activeGenerationId: result.activeGenerationId }
              : {}),
            ...(result.fields ? { fields: result.fields } : {}),
          },
          error: result.message,
        };
      }
      auditCommand("workflow_proposed", {
        stage: "execute",
        action: "generate_workflow",
        draftId: proposal.params.draftId,
        generationId: result.generationId,
        steps: result.nodeCount,
        manifestDigest: result.manifestDigest,
      });
      return {
        ok: true,
        payload: {
          ok: true,
          draft: result.draft,
          executionDefaults: result.executionDefaults,
          manifestDigest: result.manifestDigest,
          generationId: result.generationId,
          warnings: result.warnings,
        },
        record: {
          generationId: result.generationId,
          nodeCount: result.nodeCount,
          // The settled card reopens the draft from this record after a reload.
          draft: result.draft,
        },
      };
    } catch (err) {
      if (err instanceof SpecImportError) {
        // The message names the rule and the fix; never file contents.
        auditCommand("command_rejected", {
          stage: "execute",
          action: "generate_workflow",
          reason: err.code,
        });
        return {
          ok: false,
          status: 422,
          body: { error: err.message, code: err.code, path: err.path },
          error: err.message,
        };
      }
      throw err;
    }
  }

  // ── start_workflow (the only new action that starts execution) ───────────
  if (proposal.action === "start_workflow") {
    const result = executeStartWorkflow(proposal.params);
    if (!result.ok) {
      auditCommand("command_rejected", {
        stage: "execute",
        reason: result.code,
        action: "start_workflow",
        workflowId: proposal.params.workflowId,
        expectedRevision: proposal.params.revision,
      });
      const status =
        result.code === "WORKFLOW_NOT_FOUND"
          ? 404
          : result.code === "REVISION_CONFLICT" ||
              result.code === "IDEMPOTENCY_CONFLICT"
            ? 409
            : result.code === "INVALID_WORKFLOW"
              ? 422
              : 400;
      return {
        ok: false,
        status,
        body: {
          error: result.message,
          ...(result.code === "REVISION_CONFLICT" ||
          result.code === "IDEMPOTENCY_CONFLICT"
            ? { code: result.code, current: result.current }
            : {}),
          ...(result.errors ? { errors: result.errors } : {}),
        },
        error: result.message,
      };
    }
    auditCommand("command_executed", {
      action: "start_workflow",
      workflowId: proposal.params.workflowId,
      revision: result.revision,
      runId: result.runId,
      created: result.created,
    });
    return {
      ok: true,
      payload: {
        ok: true,
        runId: result.runId,
        revision: result.revision,
        created: result.created,
      },
      record: {
        runId: result.runId,
        workflowId: proposal.params.workflowId,
        revision: result.revision,
      },
    };
  }

  // ── scheduled tasks (MY-024: create is stored paused; resume is the
  // version-bound enable; run-now dispatches one manual occurrence) ─────────
  if (
    proposal.action === "create_schedule" ||
    proposal.action === "edit_schedule" ||
    proposal.action === "pause_schedule" ||
    proposal.action === "resume_schedule" ||
    proposal.action === "run_schedule_now"
  ) {
    try {
      const outcome = await executeScheduleAction(proposal);
      if (outcome.ok) {
        auditCommand("command_executed", {
          action: proposal.action,
          params: proposal.params,
          ...outcome.record,
        });
      } else {
        auditCommand("command_rejected", {
          stage: "execute",
          reason: (outcome.body.code as string | undefined) ?? "REFUSED",
          action: proposal.action,
          scheduleId: (proposal.params as { scheduleId?: string }).scheduleId,
          message: outcome.error,
        });
      }
      return outcome;
    } catch (err) {
      console.error("[command] schedule action failed:", err);
      const message = err instanceof Error ? err.message : "unknown error";
      auditCommand("command_failed", {
        action: proposal.action,
        params: proposal.params,
        error: message,
      });
      return {
        ok: false,
        status: 502,
        body: { error: "Failed to update the scheduled task" },
        error: message,
      };
    }
  }

  // ── inspect (read-only) ──────────────────────────────────────────────────
  if (proposal.action === "inspect") {
    const result = executeInspect(proposal.params);
    if (!result.ok) {
      auditCommand("command_rejected", {
        stage: "execute",
        reason: "NOT_FOUND",
        action: "inspect",
        target: proposal.params.target,
        id: proposal.params.id,
      });
      return {
        ok: false,
        status: 404,
        body: { error: result.message },
        error: result.message,
      };
    }
    auditCommand("command_executed", {
      action: "inspect",
      target: result.target,
      id: result.id,
    });
    return {
      ok: true,
      payload: {
        ok: true,
        target: result.target,
        id: result.id,
        ...(result.session ? { session: result.session } : {}),
        ...(result.run ? { run: result.run } : {}),
        ...(result.workflow ? { workflow: result.workflow } : {}),
      },
      record: { target: result.target, id: result.id },
    };
  }

  // Should never reach here — validateProposal is exhaustive over the allowlist.
  return {
    ok: false,
    status: 400,
    body: { error: "Unhandled action" },
    error: "Unhandled action",
  };
}

/** The plan half: revalidate, gate on the plan digest, execute sequentially. */
async function executePlanRequest(body: unknown): Promise<NextResponse> {
  const b = body as Record<string, unknown>;
  if (!isDigest(b.digest)) {
    auditCommand("command_rejected", {
      stage: "execute_plan",
      reason: "digest_missing",
    });
    return NextResponse.json(
      {
        error: "Refused: a confirmation digest is required",
        code: "CONFIRMATION_REQUIRED",
      },
      { status: 400 }
    );
  }
  const validation = validatePlan({
    kind: "plan",
    name: b.name,
    steps: b.steps,
  });
  if (!validation.ok) {
    return NextResponse.json(
      { error: `Refused: ${validation.reason}` },
      { status: 400 }
    );
  }
  const computed = planDigest(validation.name, validation.steps);
  if (computed !== b.digest) {
    auditCommand("command_rejected", {
      stage: "execute_plan",
      reason: "digest_mismatch",
      planName: validation.name,
    });
    return NextResponse.json(
      {
        error:
          "Refused: the plan changed since it was confirmed — review it again",
        code: "CONFIRMATION_MISMATCH",
      },
      { status: 409 }
    );
  }

  const result = await executePlan(body);
  if (!result.ok) {
    return NextResponse.json(
      { error: `Refused: ${result.reason}` },
      { status: 400 }
    );
  }
  return NextResponse.json({ ok: true, results: result.results });
}

/** The single-action half: digest gate, optional single-use approval, execute. */
async function executeActionRequest(body: unknown): Promise<NextResponse> {
  const { action, params, digest, actionId } = body as {
    action?: unknown;
    params?: unknown;
    digest?: unknown;
    actionId?: unknown;
  };

  // The confirmation digest is REQUIRED (MY-021) — a request without one never
  // reaches an executor.
  if (!isDigest(digest)) {
    auditCommand("command_rejected", {
      stage: "execute",
      reason: "digest_missing",
      body: { action, params },
    });
    return NextResponse.json(
      {
        error:
          "Refused: a confirmation digest is required — preview the action first",
        code: "CONFIRMATION_REQUIRED",
      },
      { status: 400 }
    );
  }

  // Re-validate the action SHAPE (defense-in-depth — propose's pass is not
  // trusted on the way back in).
  const validated = validateProposal({ action, params });
  if (!validated.ok) {
    auditCommand("command_rejected", {
      stage: "execute",
      reason: validated.reason,
      body: { action, params },
    });
    return NextResponse.json(
      { error: `Refused: ${validated.reason}` },
      { status: 400 }
    );
  }
  const proposal = validated.proposal;

  // The digest is recomputed from the VALIDATED and normalized action — any
  // material edit after confirmation changes it and voids the confirmation.
  const computed = proposalDigest(proposal.action, proposal.params);
  if (computed !== digest) {
    auditCommand("command_rejected", {
      stage: "execute",
      reason: "digest_mismatch",
      action: proposal.action,
    });
    return NextResponse.json(
      {
        error:
          "Refused: the proposal changed since it was confirmed — preview and confirm it again",
        code: "CONFIRMATION_MISMATCH",
      },
      { status: 409 }
    );
  }

  // A persisted proposal (actionId) is confirmed exactly once. The approval
  // row is written BEFORE the action runs — inside one transaction with the
  // single-use checks.
  let approval: ApprovalContext | null = null;
  if (actionId !== undefined) {
    if (typeof actionId !== "string" || !actionId.trim()) {
      auditCommand("command_rejected", {
        stage: "execute",
        reason: "invalid actionId",
        action: proposal.action,
      });
      return NextResponse.json(
        { error: "Refused: actionId must be a non-empty string" },
        { status: 400 }
      );
    }
    const confirmation = consumeApproval({
      actionId,
      digest,
      action: proposal.action,
    });
    if (!confirmation.ok) {
      auditCommand("command_rejected", {
        stage: "execute",
        reason: confirmation.code,
        action: proposal.action,
        actionId,
      });
      return NextResponse.json(
        { error: `Refused: ${confirmation.message}`, code: confirmation.code },
        { status: confirmation.code === "NOT_FOUND" ? 404 : 409 }
      );
    }
    approval = confirmation.context;
  }

  let outcome: ActionOutcome;
  try {
    outcome = await runAction(proposal);
  } catch (error) {
    // Once an approval is consumed, even an unexpected executor fault must
    // become durable testimony; otherwise the card is consumed forever with no
    // result and its conversation remains stuck at needs_approval.
    console.error(`[command] ${proposal.action} failed unexpectedly:`, error);
    const message = error instanceof Error ? error.message : "Unknown error";
    auditCommand("command_failed", {
      action: proposal.action,
      params: proposal.params,
      error: message,
    });
    outcome = {
      ok: false,
      status: 500,
      body: { error: "Failed to execute the action" },
      error: message,
    };
  }

  // Record what actually happened against the proposal (MY-026) and free the
  // conversation that was waiting on this approval. Bookkeeping only ever
  // inserts a message and updates a conversation status — it never touches a
  // session or a run.
  if (approval) {
    try {
      settleAction({
        context: approval,
        action: proposal.action,
        ok: outcome.ok,
        result: outcome.ok ? outcome.record : {},
        error: outcome.ok ? undefined : boundError(outcome.error),
      });
      broadcastServerEvent({
        type: "assistant",
        conversationIds: [approval.conversationId],
      });
    } catch (err) {
      // The action ran; a bookkeeping fault must not mask its result.
      console.error("[command] action bookkeeping failed:", err);
    }
  }

  if (!outcome.ok) {
    return NextResponse.json(outcome.body, { status: outcome.status });
  }
  return NextResponse.json(outcome.payload);
}

export async function POST(request: NextRequest) {
  // Same admin gate as the manual mutation routes (MY-022): an observer — or
  // any non-admin scope — can never execute a command.
  const denied = requireAdmin(request);
  if (denied) return denied;

  // Parse the body once, outside the try, so the catch block can include plan
  // context in the audit entry without re-reading the already-consumed stream.
  const body = await request.json().catch(() => ({}));
  try {
    // Plan execution: body carries { kind: "plan", name, steps, digest }.
    if ((body as Record<string, unknown>).kind === "plan") {
      return await executePlanRequest(body);
    }
    return await executeActionRequest(body);
  } catch (error) {
    // Unexpected throw (e.g. a DB fault): audit it so the ledger has no blind
    // spot, then surface a 500. Include the plan name/kind when the body
    // carried a plan (body is hoisted above the try so it's in scope here).
    console.error("Error executing command:", error);
    const b = body as Record<string, unknown>;
    auditCommand("command_failed", {
      stage: "execute",
      ...(b.kind === "plan" ? { kind: "plan", planName: b.name } : {}),
      error: error instanceof Error ? error.message : "Unknown error",
    });
    const messageText =
      error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: messageText }, { status: 500 });
  }
}
