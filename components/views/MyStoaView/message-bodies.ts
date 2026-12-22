/**
 * Typed readers for the assistant message bodies (the wire shapes live in
 * lib/assistant/contract.ts; bodies arrive as `unknown` JSON) plus the pure
 * extraction of a conversation's canonical links (MY-026): an action_result's
 * session/run/workflow references are STATE; model prose is never one.
 */
import type {
  AssistantActionResultBody,
  AssistantConversation,
  AssistantErrorBody,
  AssistantMessage,
  AssistantPlanBody,
  AssistantProposalBody,
  AssistantUserMessageBody,
} from "@/lib/assistant/contract";
import { setPendingTasksTarget } from "@/lib/tasks-intake";

export function readUserMessage(
  m: AssistantMessage
): AssistantUserMessageBody | null {
  return m.role === "user" && m.kind === "text"
    ? (m.body as AssistantUserMessageBody)
    : null;
}

export function readProposal(
  m: AssistantMessage
): AssistantProposalBody | null {
  return m.kind === "proposal" ? (m.body as AssistantProposalBody) : null;
}

export function readPlan(m: AssistantMessage): AssistantPlanBody | null {
  return m.kind === "plan" ? (m.body as AssistantPlanBody) : null;
}

export function readActionResult(
  m: AssistantMessage
): AssistantActionResultBody | null {
  return m.kind === "action_result"
    ? (m.body as AssistantActionResultBody)
    : null;
}

export function readErrorBody(m: AssistantMessage): AssistantErrorBody | null {
  return m.kind === "error" ? (m.body as AssistantErrorBody) : null;
}

/** What a settled action produced, as far as its canonical record shows. */
export interface ActionResultLinks {
  /** create_session — the exact interactive session this conversation created. */
  sessionId: string | null;
  /** start_workflow — the durable workflow run. */
  runId: string | null;
  /** best_of_n — the comparison run (opens in its own pane tab). */
  bonRunId: string | null;
  /** save_workflow_draft — the saved draft to open in the designer. */
  workflowId: string | null;
  /** generate_workflow — the validated BuilderDoc for the designer handoff. */
  draftDoc: unknown | null;
  /** open_view — the client-side navigation instruction. */
  view: string | null;
  /** the scheduled-task actions — the task in Tasks (the occurrence when one
   * was created). */
  scheduleId: string | null;
  occurrenceId: string | null;
}

/** The actions whose canonical record is a scheduled task. */
const SCHEDULE_ACTIONS: ReadonlySet<string> = new Set([
  "create_schedule",
  "edit_schedule",
  "pause_schedule",
  "resume_schedule",
  "run_schedule_now",
]);

export function extractResultLinks(
  body: AssistantActionResultBody
): ActionResultLinks {
  const r = (body.result ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.length > 0 ? v : null;
  return {
    sessionId: body.action === "create_session" ? str(r.sessionId) : null,
    runId: body.action === "start_workflow" ? str(r.runId) : null,
    bonRunId: body.action === "best_of_n" ? str(r.runId) : null,
    workflowId:
      body.action === "save_workflow_draft" ? str(r.workflowId) : null,
    draftDoc:
      body.action === "generate_workflow" &&
      r.draft &&
      typeof r.draft === "object"
        ? r.draft
        : null,
    view: body.action === "open_view" ? str(r.view) : null,
    scheduleId: SCHEDULE_ACTIONS.has(body.action) ? str(r.scheduleId) : null,
    occurrenceId:
      body.action === "run_schedule_now" ? str(r.occurrenceId) : null,
  };
}

/** Open the task (and the occurrence, when one was created) that a result
 * touched — the Tasks view lands on exactly that record. */
export function openTaskInTasks(
  links: Pick<ActionResultLinks, "scheduleId" | "occurrenceId">,
  onNavigate: (view: string) => void
): void {
  setPendingTasksTarget({
    scheduleId: links.scheduleId,
    occurrenceId: links.occurrenceId,
  });
  onNavigate("tasks");
}

/**
 * The exact interactive sessions this conversation LINKED through its own
 * create_session action results. Internal Fleet/workflow sessions (spawns of
 * runs) never come from this action, so they never earn an Open terminal here.
 */
export function linkedSessionIds(messages: AssistantMessage[]): string[] {
  const ids: string[] = [];
  for (const m of messages) {
    const body = readActionResult(m);
    if (!body || body.action !== "create_session" || body.ok === false)
      continue;
    const { sessionId } = extractResultLinks(body);
    if (sessionId && !ids.includes(sessionId)) ids.push(sessionId);
  }
  return ids;
}

/** A short human label for an action id (proposal cards and results). */
export function actionLabel(action: string): string {
  switch (action) {
    case "create_session":
      return "Create session";
    case "dispatch_issue":
      return "Create dispatch task";
    case "open_view":
      return "Open a view";
    case "list_sessions":
      return "List sessions";
    case "best_of_n":
      return "Best-of-N comparison";
    case "save_workflow_draft":
      return "Save workflow draft";
    case "generate_workflow":
      return "Generate workflow";
    case "start_workflow":
      return "Start workflow";
    case "create_schedule":
      return "Create scheduled task";
    case "edit_schedule":
      return "Edit scheduled task";
    case "pause_schedule":
      return "Pause scheduled task";
    case "resume_schedule":
      return "Resume scheduled task";
    case "run_schedule_now":
      return "Run scheduled task now";
    case "inspect":
      return "Inspect";
    default:
      return action;
  }
}

/** A compact title for a brand-new conversation (the operator can rename it). */
export function deriveConversationTitle(text: string): string {
  const firstLine = text.split("\n")[0].trim();
  return firstLine.slice(0, 80);
}
