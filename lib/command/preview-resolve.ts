/**
 * The ONE server-side resolver behind a proposal card (MY-020): every target
 * is resolved from ids SERVER-SIDE — project, dispatch repo, saved workflow and
 * its current revision — into the facts a human checks before confirming
 * (action kind, target, working directory, harness/model, the pinned revision,
 * and the unattended/auto-approve consequences). Shared by the preview route
 * (/api/command/preview, the re-preview after an edit) and the assistant's
 * propose path, so a card and a later re-preview can never disagree.
 *
 * NOTHING is executed here: the mutating paths resolve and describe only —
 * every executor stays behind /api/command/execute's digest gate (MY-021).
 */
import { getProject } from "@/lib/projects";
import { getDb, queries } from "@/lib/db";
import type { Session } from "@/lib/db/types";
import {
  describeProposal,
  validateWorkflowProposal,
  type CommandProposal,
} from "@/lib/command/actions";
import { executeInspect } from "@/lib/command/inspect";
import { resolveGenerationProfiles } from "@/lib/command/generate-workflow-action";
import {
  getSavedWorkflow,
  parseExecutionDefaultsInput,
} from "@/lib/saved-workflows";
import { getScheduleTask } from "@/lib/schedule-service";
import { parseScheduleWriteBody } from "@/lib/schedule-definition";
import { ScheduleValidationError } from "@/lib/schedule-errors";
import type { ScheduleAction } from "@/lib/schedule-contract";
import { expandHome } from "@/lib/platform";
import type { ProposalPreview } from "@/lib/assistant/contract";
import type { DispatchRepo } from "@/lib/dispatch/types";

export type PreviewResolution =
  | { ok: true; preview: ProposalPreview }
  | {
      ok: false;
      status: number;
      error: string;
      extra?: Record<string, unknown>;
    };

/** Resolve one validated proposal into the facts its card shows, or the
 * refusal (HTTP status + reason) that stops it becoming a card at all. */
export function resolveProposalPreview(
  proposal: CommandProposal
): PreviewResolution {
  // ── create_session ──────────────────────────────────────────────────────
  if (proposal.action === "create_session") {
    const project = getProject(proposal.params.projectId);
    if (!project) return { ok: false, status: 400, error: "Unknown project" };
    return {
      ok: true,
      preview: {
        action: proposal.action,
        summary: describeProposal(proposal, project.name),
        target: project.name,
        workingDirectory: expandHome(project.working_directory),
        provider: proposal.params.agentType,
        model: proposal.params.model ?? null,
        revision: null,
        unattended: [
          "The session starts with auto-approve off — permission prompts wait for you.",
        ],
      },
    };
  }

  // ── dispatch_issue ───────────────────────────────────────────────────────
  if (proposal.action === "dispatch_issue") {
    const repo = queries
      .getDispatchRepo(getDb())
      .get(proposal.params.repoId) as DispatchRepo | undefined;
    if (!repo) {
      return { ok: false, status: 400, error: "Unknown dispatch repo" };
    }
    return {
      ok: true,
      preview: {
        action: proposal.action,
        summary: describeProposal(proposal, repo.repo_slug),
        target: repo.repo_slug,
        workingDirectory: expandHome(repo.repo_path),
        provider: repo.agent_type,
        model: null,
        revision: null,
        unattended: [],
      },
    };
  }

  // ── open_view (client-side only) ─────────────────────────────────────────
  if (proposal.action === "open_view") {
    return {
      ok: true,
      preview: {
        action: proposal.action,
        summary: describeProposal(proposal, ""),
        target: proposal.params.view,
        workingDirectory: null,
        provider: null,
        model: null,
        revision: null,
        unattended: [],
      },
    };
  }

  // ── list_sessions (read-only) ────────────────────────────────────────────
  if (proposal.action === "list_sessions") {
    return {
      ok: true,
      preview: {
        action: proposal.action,
        summary: describeProposal(proposal, ""),
        target: proposal.params.status
          ? `${proposal.params.status} sessions`
          : "all sessions",
        workingDirectory: null,
        provider: null,
        model: null,
        revision: null,
        unattended: [],
      },
    };
  }

  // ── best_of_n ────────────────────────────────────────────────────────────
  if (proposal.action === "best_of_n") {
    const project = getProject(proposal.params.projectId);
    if (!project) return { ok: false, status: 400, error: "Unknown project" };
    return {
      ok: true,
      preview: {
        action: proposal.action,
        summary: describeProposal(proposal, project.name),
        target: project.name,
        workingDirectory: expandHome(project.working_directory),
        provider: null,
        model: null,
        revision: null,
        unattended: [
          `Starts ${proposal.params.n} agent sessions in parallel without supervision.`,
        ],
      },
    };
  }

  // ── save_workflow_draft (draft-only; mirrors the executor's trust gates) ─
  if (proposal.action === "save_workflow_draft") {
    return resolveSaveWorkflowDraftPreview(proposal);
  }

  // ── generate_workflow (conductor NOT run here) ───────────────────────────
  if (proposal.action === "generate_workflow") {
    const project = getProject(proposal.params.projectId);
    if (!project) return { ok: false, status: 400, error: "Unknown project" };
    const trusted = resolveGenerationProfiles(proposal.params);
    if (!trusted.ok) return { ok: false, status: 400, error: trusted.message };
    return {
      ok: true,
      preview: {
        action: proposal.action,
        summary: describeProposal(proposal, project.name),
        target: proposal.params.source.path,
        workingDirectory: expandHome(project.working_directory),
        provider: trusted.request.conductor.agent,
        model: trusted.request.conductor.model,
        revision: null,
        unattended: [
          "Runs the conductor once to design the graph — nothing is executed.",
        ],
      },
    };
  }

  // ── start_workflow ───────────────────────────────────────────────────────
  if (proposal.action === "start_workflow") {
    const workflow = getSavedWorkflow(proposal.params.workflowId);
    if (!workflow) {
      return { ok: false, status: 404, error: "Unknown workflow" };
    }
    if (workflow.revision !== proposal.params.revision) {
      return {
        ok: false,
        status: 409,
        error: "This workflow changed; start the revision you reviewed.",
        extra: {
          code: "REVISION_CONFLICT",
          current: {
            revision: workflow.revision,
            updatedAt: workflow.updatedAt,
          },
        },
      };
    }
    return {
      ok: true,
      preview: {
        action: proposal.action,
        summary: describeProposal(proposal, workflow.name),
        target: workflow.name,
        workingDirectory: expandHome(workflow.doc.workingDirectory),
        provider: workflow.executionDefaults.worker.agent,
        model: workflow.executionDefaults.worker.model,
        revision: {
          kind: "workflow",
          id: workflow.id,
          value: proposal.params.revision,
        },
        unattended: [
          `Starts the workflow and runs up to ${workflow.executionDefaults.agentCount} workers unattended.`,
          "Agents keep their own harness approval rules; no blanket auto-approve is added.",
        ],
      },
    };
  }

  // ── scheduled tasks (MY-020/MY-024) ──────────────────────────────────────
  if (proposal.action === "create_schedule") {
    return resolveCreateSchedulePreview(proposal);
  }
  if (
    proposal.action === "edit_schedule" ||
    proposal.action === "pause_schedule" ||
    proposal.action === "resume_schedule" ||
    proposal.action === "run_schedule_now"
  ) {
    return resolveScheduleMutationPreview(proposal);
  }

  // ── inspect (read-only — the same read the execute half performs) ────────
  const inspected = executeInspect(proposal.params);
  if (!inspected.ok) {
    return { ok: false, status: 404, error: inspected.message };
  }
  const target =
    inspected.session?.name ??
    inspected.run?.name ??
    inspected.workflow?.name ??
    inspected.id;
  return {
    ok: true,
    preview: {
      action: proposal.action,
      summary: describeProposal(proposal, target),
      target,
      workingDirectory: null,
      provider: inspected.session?.agentType ?? null,
      model: null,
      revision: null,
      unattended: [],
    },
  };
}

/** save_workflow_draft: resolve exactly what the executor would trust — the
 * project, the trusted defaults, the design gate, and (for a revision) the
 * current saved revision — without persisting anything. */
function resolveSaveWorkflowDraftPreview(
  proposal: Extract<CommandProposal, { action: "save_workflow_draft" }>
): PreviewResolution {
  const params = proposal.params;
  const project = getProject(params.projectId);
  if (!project) return { ok: false, status: 400, error: "Unknown project" };

  const defaults = parseExecutionDefaultsInput(params.executionDefaults);
  if (!defaults) {
    return {
      ok: false,
      status: 400,
      error: "the execution defaults name an unknown harness or model",
    };
  }

  let current: { revision: number; updatedAt: string } | null = null;
  if (params.workflowId !== undefined) {
    const existing = getSavedWorkflow(params.workflowId);
    if (!existing) {
      return { ok: false, status: 404, error: "Unknown workflow" };
    }
    if (existing.revision !== params.expectedRevision) {
      return {
        ok: false,
        status: 409,
        error:
          "the workflow changed since this draft was proposed; review the current revision",
        extra: {
          code: "REVISION_CONFLICT",
          current: {
            revision: existing.revision,
            updatedAt: existing.updatedAt,
          },
        },
      };
    }
    current = { revision: existing.revision, updatedAt: existing.updatedAt };
  }

  // The same two-step design gate the executor runs (structure + trusted
  // worker profile + server-side working directory) — pure, no writes.
  const design = validateWorkflowProposal(params.design, {
    projectId: project.id,
    projectDir: expandHome(project.working_directory),
    agentCount: defaults.agentCount,
    workerProfile: defaults.worker,
  });
  if (!design.ok) {
    return {
      ok: false,
      status: 400,
      error: design.reason,
      extra: { fields: design.fields },
    };
  }

  return {
    ok: true,
    preview: {
      action: proposal.action,
      summary: describeProposal(proposal, project.name),
      target: params.name,
      workingDirectory: expandHome(project.working_directory),
      provider: defaults.worker.agent,
      model: defaults.worker.model,
      revision: params.workflowId
        ? {
            kind: "workflow",
            id: params.workflowId,
            value: params.expectedRevision ?? current?.revision ?? 1,
          }
        : null,
      unattended: [],
    },
  };
}

/** The harness a task's target dispatches through, resolved server-side —
 * "when known": an unknown target leaves the facts null (the service's
 * preflight refuses the dispatch later). */
function scheduleHarness(action: ScheduleAction): {
  provider: string | null;
  model: string | null;
  workingDirectory: string | null;
} {
  const unknown = {
    provider: null,
    model: null,
    workingDirectory: null,
  };
  if (action.kind === "send_prompt") {
    const session = queries.getSession(getDb()).get(action.sessionId) as
      Session | undefined;
    return session
      ? {
          provider: session.agent_type,
          model: session.model || null,
          workingDirectory: expandHome(session.working_directory),
        }
      : unknown;
  }
  if (action.kind === "create_session") {
    const project = getProject(action.projectId);
    return {
      provider: action.agentType,
      model: action.model,
      workingDirectory: project ? expandHome(project.working_directory) : null,
    };
  }
  if (action.kind === "start_workflow") {
    const workflow = getSavedWorkflow(action.workflowId);
    return workflow
      ? {
          provider: workflow.executionDefaults.worker.agent,
          model: workflow.executionDefaults.worker.model,
          workingDirectory: expandHome(workflow.doc.workingDirectory),
        }
      : unknown;
  }
  return unknown;
}

/** create_schedule: validate the definition WITHOUT writing (the service's
 * own parser is authoritative), then resolve the harness it would dispatch
 * through. revision stays null — there is no version to bind yet. */
function resolveCreateSchedulePreview(
  proposal: Extract<CommandProposal, { action: "create_schedule" }>
): PreviewResolution {
  try {
    parseScheduleWriteBody(proposal.params, Date.now());
  } catch (err) {
    if (err instanceof ScheduleValidationError) {
      return {
        ok: false,
        status: err.status,
        error: err.message,
        ...(err.code ? { extra: { code: err.code } } : {}),
      };
    }
    throw err;
  }
  const harness = scheduleHarness(proposal.params.action);
  return {
    ok: true,
    preview: {
      action: proposal.action,
      summary: describeProposal(proposal, ""),
      target: proposal.params.name,
      workingDirectory: harness.workingDirectory,
      provider: harness.provider,
      model: harness.model,
      revision: null,
      unattended: [
        "The task is saved paused — nothing runs until you enable it (Resume) after reviewing it.",
      ],
    },
  };
}

/** The four id-bound mutations: resolve the task server-side and bind the
 * confirmation to its CURRENT version (MY-021). */
function resolveScheduleMutationPreview(
  proposal: Extract<
    CommandProposal,
    {
      action:
        | "edit_schedule"
        | "pause_schedule"
        | "resume_schedule"
        | "run_schedule_now";
    }
  >
): PreviewResolution {
  const { scheduleId, expectedVersion } = proposal.params;
  const task = getScheduleTask(scheduleId);
  if (!task) {
    return { ok: false, status: 404, error: "Unknown scheduled task" };
  }
  if (task.archived_at) {
    return {
      ok: false,
      status: 409,
      error: "task is archived",
      extra: { code: "ARCHIVED" },
    };
  }
  if (task.version !== expectedVersion) {
    return {
      ok: false,
      status: 409,
      error:
        "the task changed since this action was proposed; review the current version",
      extra: {
        code: "REVISION_CONFLICT",
        current: { version: task.version, updatedAt: task.updatedAt },
      },
    };
  }

  const unattended: string[] = [];
  if (proposal.action === "edit_schedule") {
    unattended.push(
      "Editing never enables or pauses the task — that stays exactly as it is now."
    );
    if (task.enabled === 1) {
      unattended.push(
        "The task is currently enabled — this edit leaves it running on its schedule."
      );
    }
  } else if (proposal.action === "resume_schedule") {
    unattended.push(
      `Enables version ${expectedVersion}: Stoa dispatches this exact task definition unattended on its schedule.`,
      "It does not approve permission prompts, auto-merge, or a later edited version."
    );
  } else if (proposal.action === "run_schedule_now") {
    unattended.push(
      "Runs the task once now, unattended, under its own harness approval rules.",
      "A manual run leaves the schedule untouched."
    );
  }

  const harness = scheduleHarness(task.action);
  return {
    ok: true,
    preview: {
      action: proposal.action,
      summary: describeProposal(proposal, task.name),
      target: task.name,
      workingDirectory: harness.workingDirectory,
      provider: harness.provider,
      model: harness.model,
      revision: { kind: "schedule", id: task.id, value: expectedVersion },
      unattended,
    },
  };
}
