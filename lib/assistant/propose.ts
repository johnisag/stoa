/**
 * The propose service — the logic that used to live inline in
 * /api/command/propose/route.ts, now shared by that route and the My Stoa
 * background turn (V3-07: ONE parser, ONE allowlist gate). Takes an
 * already-validated `{ message, history, provider, model }`, gathers the
 * grounded context, builds the prompt, runs the one-shot ask, and returns the
 * exact reply shapes the route has always returned:
 *   { kind: "answer", text }
 * | { kind: "proposal", action, params, summary, digest, preview, project }
 * | { kind: "plan", name, steps, projectNames, digest }
 * NOTHING is executed here — a proposal is a confirm card, never a run.
 *
 * A provider failure throws ProposeProviderError (the route maps it to 502);
 * any other throw propagates to the caller's existing 500 path. Degradations
 * (a proposal that fails the allowlist, an unknown project/repo) audit
 * command_rejected and come back as plain answers.
 */
import {
  gatherStoaContext,
  runAsk,
  AskCanceledError,
  type AskHistoryTurn,
  type AskProvider,
} from "@/lib/ask";
import { getAllProjects, getProject } from "@/lib/projects";
import {
  buildCommandPrompt,
  parseAgentReply,
  type CommandProject,
} from "@/lib/command/plan";
import {
  validateProposal,
  validatePlan,
  type CommandProposal,
  type PlanStep,
} from "@/lib/command/actions";
import { resolveStepProjects } from "@/lib/command/plan-resolve";
import { resolveProposalPreview } from "@/lib/command/preview-resolve";
import {
  scheduleCatalog,
  workflowCatalog,
} from "@/lib/command/context-catalog";
import { auditCommand } from "@/lib/command/audit";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { sanitizeDigest } from "@/lib/summarize";
import { getDb, queries } from "@/lib/db";
import type { ProposalPreview } from "@/lib/assistant/contract";

/** The route's reply envelope. Proposal/plan cards carry the confirmation
 * digest (MY-021) that /api/command/execute requires on every confirmation,
 * and a proposal carries its server-built preview (MY-020). */
export type ProposeReply =
  | { kind: "answer"; text: string }
  | {
      kind: "proposal";
      action: string;
      params: Record<string, unknown>;
      summary: string;
      digest: string;
      preview: ProposalPreview;
      project: { id: string; name: string };
    }
  | {
      kind: "plan";
      name: string;
      steps: PlanStep[];
      projectNames: Record<string, string>;
      digest: string;
    };

/** runAsk failed (non-zero exit, timeout, spawn error, abort). */
export class ProposeProviderError extends Error {
  readonly provider: AskProvider;

  constructor(provider: AskProvider) {
    super(`Couldn't reach the ${provider} agent`);
    this.name = "ProposeProviderError";
    this.provider = provider;
  }
}

export interface ProposeInput {
  message: string;
  history: AskHistoryTurn[];
  provider: AskProvider;
  /** A trusted Ask-catalog token, or undefined for the agent's own default. */
  model?: string;
  /** Cancellation boundary threaded into runAsk (the assistant turn's cancel). */
  signal?: AbortSignal;
  /** Grounded context for the assistant turn's validated attachments, appended
   * after the fleet snapshot. The legacy route passes nothing. */
  extraContext?: string;
  /** Test seam — defaults to the real runAsk. */
  runAskImpl?: typeof runAsk;
}

/** The route's exact history coercion, shared so both callers agree. */
export function sanitizeProposeHistory(raw: unknown): AskHistoryTurn[] {
  return Array.isArray(raw)
    ? raw
        .filter(
          (t): t is AskHistoryTurn =>
            !!t &&
            typeof t === "object" &&
            ((t as AskHistoryTurn).role === "user" ||
              (t as AskHistoryTurn).role === "assistant") &&
            typeof (t as AskHistoryTurn).content === "string"
        )
        .map((t) => ({ role: t.role, content: t.content }))
    : [];
}

export async function runPropose({
  message,
  history,
  provider,
  model,
  signal,
  extraContext,
  runAskImpl = runAsk,
}: ProposeInput): Promise<ProposeReply> {
  // Gather the same grounded context as Ask Stoa, plus the projects the planner
  // may target (id/name/dir). The directory is shown for the agent's reasoning
  // only — the executor re-derives it from projectId, never trusts the agent.
  const projectRows = getAllProjects();
  const projects: CommandProject[] = projectRows.map((p) => ({
    id: p.id,
    name: p.name,
    directory: p.working_directory,
    agentType: p.agent_type,
  }));
  let context = await gatherStoaContext();
  // The id catalogs the scheduled-task/workflow actions need: the model may
  // only reference ids it was actually shown (MY-005), so both lists ride the
  // context ahead of the operator's attachments.
  context = `${context}\n\n=== SAVED WORKFLOWS ===\n${renderWorkflowCatalog()}\n\n=== SCHEDULED TASKS ===\n${renderScheduleCatalog()}`;
  if (extraContext) context = `${context}\n\n${extraContext}`;
  const prompt = buildCommandPrompt({ context, projects, history, message });

  let reply: string;
  try {
    reply = await runAskImpl(provider, prompt, { model, signal });
  } catch (err) {
    if (err instanceof AskCanceledError) throw err;
    console.error(`[command] ${provider} planner failed:`, err);
    throw new ProposeProviderError(provider);
  }

  const parsed = parseAgentReply(reply);
  if (parsed.kind === "answer") {
    return { kind: "answer", text: parsed.text };
  }

  // A plan: validate all steps against the fail-closed per-action validators,
  // then resolve project/repo ids for each step. Any failure degrades to an
  // answer (never a card).
  if (parsed.kind === "plan") {
    const planValidation = validatePlan(parsed.data);
    if (!planValidation.ok) {
      auditCommand("command_rejected", {
        stage: "propose",
        reason: planValidation.reason,
        raw: parsed.data,
      });
      return {
        kind: "answer",
        text: `I couldn't form a valid plan (${planValidation.reason}). Would you like me to propose individual steps instead?`,
      };
    }
    const resolved = resolveStepProjects(planValidation.steps);
    if (!resolved.ok) {
      auditCommand("command_rejected", {
        stage: "propose",
        reason: resolved.reason,
        raw: parsed.data,
      });
      return { kind: "answer", text: resolved.reason };
    }
    auditCommand("command_proposed", {
      action: "execute_plan",
      planName: planValidation.name,
    });
    return {
      kind: "plan",
      name: planValidation.name,
      steps: resolved.steps,
      projectNames: resolved.projectNames,
      // The confirmation digest (MY-021) the execute boundary requires.
      digest: proposalDigest("execute_plan", {
        name: planValidation.name,
        steps: resolved.steps,
      }),
    };
  }

  // A proposal: validate the SHAPE against the fail-closed allowlist, then
  // resolve it with the SAME server-side resolver the preview route uses
  // (MY-020). Any failure degrades to an answer (never a card).
  const validated = validateProposal(parsed.data);
  if (!validated.ok) {
    auditCommand("command_rejected", {
      stage: "propose",
      reason: validated.reason,
      raw: parsed.data,
    });
    return {
      kind: "answer",
      text: `I can only run a small set of safe actions, and I couldn't do that one (${validated.reason}). I can create a new session, create a dispatch task, navigate to a view, or list your sessions — what would you like?`,
    };
  }

  const proposal = validated.proposal;
  const resolved = resolveProposalPreview(proposal);
  if (!resolved.ok) {
    const refusal = describeRefusal(proposal, resolved.error);
    auditCommand("command_rejected", {
      stage: "propose",
      reason: refusal.reason,
      proposal,
    });
    return { kind: "answer", text: refusal.text };
  }

  const project = proposeProject(proposal);
  auditCommand("command_proposed", {
    proposal,
    ...(proposal.action === "create_session"
      ? { project }
      : proposal.action === "dispatch_issue"
        ? { repoSlug: project.name }
        : {}),
  });
  return {
    kind: "proposal",
    action: proposal.action,
    params: proposal.params as unknown as Record<string, unknown>,
    summary: resolved.preview.summary,
    digest: proposalDigest(proposal.action, proposal.params),
    preview: resolved.preview,
    project,
  };
}

/** The id catalogs the planner may target, rendered like renderProjects
 * (digest-sanitized names, one line per row, or a none sentinel). */
function renderWorkflowCatalog(): string {
  const workflows = workflowCatalog();
  if (workflows.length === 0) return "(none saved)";
  return workflows
    .map(
      (wf) =>
        `- id: ${wf.id} — name: ${sanitizeDigest(wf.name)} — revision: ${wf.revision}`
    )
    .join("\n");
}

function renderScheduleCatalog(): string {
  const tasks = scheduleCatalog();
  if (tasks.length === 0) return "(none)";
  return tasks
    .map(
      (task) =>
        `- id: ${task.id} — name: ${sanitizeDigest(task.name)} — ${task.enabled ? "enabled" : "paused"} — version: ${task.version} — kind: ${task.kind} — next run: ${task.nextRunAt ?? "none"}`
    )
    .join("\n");
}

/** The card's project reference: real for the two id-bound actions, the
 * sentinel otherwise (every reply carries one, for the client type contract). */
function proposeProject(proposal: CommandProposal): {
  id: string;
  name: string;
} {
  if (proposal.action === "create_session") {
    const project = getProject(proposal.params.projectId);
    return project
      ? { id: project.id, name: project.name }
      : { id: "", name: "" };
  }
  if (proposal.action === "dispatch_issue") {
    const repo = queries
      .getDispatchRepo(getDb())
      .get(proposal.params.repoId) as
      { id: string; repo_slug: string } | undefined;
    return repo ? { id: repo.id, name: repo.repo_slug } : { id: "", name: "" };
  }
  return { id: "", name: "" };
}

/** The two resource refusals keep the wording the chatbox has always used;
 * every other unresolved target answers with the resolver's own reason. */
function describeRefusal(
  proposal: CommandProposal,
  error: string
): { reason: string; text: string } {
  if (proposal.action === "create_session") {
    return {
      reason: "unknown project",
      text: "I couldn't match that to one of your projects. Which project should I create the session in?",
    };
  }
  if (proposal.action === "dispatch_issue") {
    return {
      reason: "unknown dispatch repo",
      text: "I couldn't find a dispatch repo with that id. Check the Dispatch view for the configured repos.",
    };
  }
  return {
    reason: error,
    text: `I couldn't prepare that action: ${error}`,
  };
}
