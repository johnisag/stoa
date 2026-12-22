/**
 * Command Stoa — the fail-closed ALLOWLIST of actions the chatbox may perform.
 *
 * This is the security spine of Phase 2 ("the chatbox acts"). The agent only ever
 * PROPOSES a structured action; this module is the single source of truth that
 * decides whether a proposal is a known-safe SHAPE. It is a fail-CLOSED allowlist,
 * not a denylist: only an explicitly-listed action with params that pass its
 * per-action validator survives — everything else is rejected with a reason.
 *
 * It runs in BOTH directions of defense-in-depth:
 *   - /api/command/propose validates the agent's proposal before showing a card.
 *   - /api/command/execute RE-VALIDATES the (client-supplied) action before doing
 *     anything — the client is never trusted.
 *
 * Pure by construction: no DB, no fs, no spawn — just shape validation against
 * known catalogs (providers, models). The one inherently-stateful check (does the
 * chosen projectId exist?) is deliberately left to the caller, which resolves the
 * project from the DB and derives the working directory SERVER-SIDE — the agent
 * never supplies a filesystem path. Unit-tested as the allowlist regression guard.
 */

import { getProviderDefinition } from "@/lib/providers/registry";
import { getModelOptions } from "@/lib/model-catalog";
import { validateSpec } from "@/lib/pipeline/engine";
import { docFromSpec, type BuilderDoc } from "@/lib/pipeline/builder-model";
import type { PipelineSpec, PipelineStep } from "@/lib/pipeline/types";
import {
  isClientId,
  GENERATION_SUMMARY_MAX_CHARS,
  type ExecutionProfile,
} from "@/lib/pipeline/generation-contract";
import {
  AGENT_COUNT_MAX,
  AGENT_COUNT_MIN,
  parseAgentCount,
  type WorkflowFieldError,
} from "@/lib/pipeline/run-contract";
import {
  isWorkflowRole,
  MAX_GENERATED_STEPS,
} from "@/lib/command/workflow-roles";
import {
  SCHEDULE_ACTION_KINDS,
  SCHEDULE_MISSED_POLICIES,
  SCHEDULE_NAME_MAX_CHARS,
  SCHEDULE_PROMPT_MAX_CHARS,
  type ScheduleAction,
} from "@/lib/schedule-contract";
import {
  isValidTimeZone,
  validateScheduleRule,
  type StoaSchedule,
} from "@/lib/schedule-rules";

/** The actions Command Stoa can perform. Phase 2 ships create_session; extended
 * with dispatch_issue (local task creation), open_view (client-side navigation),
 * list_sessions (read-only fleet query), best_of_n (parallel N-way comparison),
 * the V3 workflow actions (MY-004/WF-060…WF-063): save_workflow_draft and
 * generate_workflow (draft-only, never a run), start_workflow (the ONLY new
 * action that starts execution — via the confirmed startPipeline seam),
 * inspect (read-only bounded summary), and the scheduled-task actions
 * (MY-024): create (always stored paused) / edit / pause / resume (the
 * version-bound enable) / run-now. Destructive shapes (delete/kill/
 * run-command/keystrokes/archive) are deliberately absent; adding one means
 * adding an entry here AND its validator below — nothing executes that isn't
 * on this list. */
export const COMMAND_ACTION_IDS = [
  "create_session",
  "dispatch_issue",
  "open_view",
  "list_sessions",
  "best_of_n",
  "save_workflow_draft",
  "generate_workflow",
  "start_workflow",
  "create_schedule",
  "edit_schedule",
  "pause_schedule",
  "resume_schedule",
  "run_schedule_now",
  "inspect",
] as const;

/** Agents a created session may run. A subset of PROVIDER_IDS — excludes "shell"
 * (the chatbox creates AI-agent sessions, not bare terminals). Keep this in sync
 * with the New Session dialog options (components/NewSessionDialog) so Command
 * Stoa can create sessions for every AI agent the UI advertises. */
export const SESSION_AGENT_IDS = [
  "claude",
  "codex",
  "hermes",
  "kilo",
  "kimi",
  "prime",
  "opencode",
  "freehand",
  "qwen",
] as const;
export type SessionAgentId = (typeof SESSION_AGENT_IDS)[number];

/** The validated, normalized params for a create_session action. Every field is
 * either a known-safe token (agentType in catalog, model a STATIC catalog token)
 * or sanitized free text (name/initialPrompt: control bytes stripped,
 * length-capped). The directory is NOT here — the executor derives it from
 * projectId server-side. */
export interface CreateSessionParams {
  projectId: string;
  agentType: SessionAgentId;
  model?: string;
  name?: string;
  /** Optional seed prompt — sent as the first keystroke to the session after it
   * starts. Control bytes stripped, length-capped at INITIAL_PROMPT_MAX. */
  initialPrompt?: string;
}

/** Views the open_view action can navigate to (client-side navigation only). */
export type CommandView =
  | "analytics"
  | "dispatch"
  | "verdict-inbox"
  | "fleet-board"
  | "fleet-management"
  | "tasks";

export const COMMAND_VIEWS: readonly CommandView[] = [
  "analytics",
  "dispatch",
  "verdict-inbox",
  "fleet-board",
  "fleet-management",
  "tasks",
];

/** Validated params for dispatch_issue: create a local (GitHub-free) task
 * against a tracked dispatch repo. */
export interface DispatchIssueParams {
  repoId: string;
  title: string;
  body?: string;
}

/** Validated params for open_view: a pure client-side navigation instruction. */
export interface OpenViewParams {
  view: CommandView;
}

/** Validated params for list_sessions: read-only fleet query. */
export interface ListSessionsParams {
  status?: "running" | "idle" | "waiting";
}

/** Validated params for best_of_n: run N parallel sessions on the same task and
 * compare their diffs to pick a winner. n must be exactly 2 or 3.
 * conductorSessionId is the Stoa session that triggered this run — it is used as
 * the FK parent for the spawned workers (required by the DB schema). */
export interface BestOfNParams {
  task: string;
  n: 2 | 3;
  projectId: string;
  conductorSessionId: string;
}

// ─── V3 workflow actions (MY-004, WF-060…WF-063) ─────────────────────────────

/** One harness/model pair inside execution defaults. The validator keeps the
 * SHAPE only (a bounded agent token + an optional bounded model string); the
 * TRUSTED catalog gate is applied by the executors via resolveExecutionProfile /
 * parseExecutionDefaultsInput — a model-chosen model is never selected as-is. */
export interface WorkflowProfileInput {
  agent: string;
  model: string | null;
}

/** The execution defaults an assistant workflow action carries (the same fields
 * as WorkflowExecutionDefaults, pre-trust-resolution). */
export interface WorkflowDefaultsInput {
  agentCount: number;
  sameProfileForAll: boolean;
  conductor: WorkflowProfileInput;
  worker: WorkflowProfileInput;
}

/** Validated params for save_workflow_draft: create or revise a visual workflow
 * DRAFT. `design` is the role-structured object validateWorkflowProposal accepts;
 * it is validated against the resolved project's directory by the executor (the
 * trusted worker profile + server-side working directory are applied there). A
 * revision names the workflowId plus the expectedRevision it was confirmed on. */
export interface SaveWorkflowDraftParams {
  name: string;
  design: Record<string, unknown>;
  projectId: string;
  executionDefaults: WorkflowDefaultsInput;
  workflowId?: string;
  expectedRevision?: number;
}

/** Validated params for generate_workflow: a GENERATION request (WF-020…027).
 * The executor runs the generation-only service and returns a draft — never a
 * run id, never a worker spawn. */
export interface GenerateWorkflowParams {
  projectId: string;
  source: { kind: "file" | "folder"; path: string };
  summary?: string;
  agentCount: number;
  sameProfileForAll: boolean;
  conductor: WorkflowProfileInput;
  worker: WorkflowProfileInput;
  draftId: string;
  generationId: string;
}

/** Validated params for start_workflow: start a SAVED workflow revision after
 * its Start review (WF-050/051). The revision must still be current; the
 * idempotency key makes a retried confirmation return the same run. */
export interface StartWorkflowParams {
  workflowId: string;
  revision: number;
  idempotencyKey?: string;
}

// ─── Scheduled-task actions (MY-020/MY-024) ──────────────────────────────────

/** The missed-policy tokens a scheduled-task action may carry. */
export type ScheduleMissedPolicyInput = "skip" | "catchup_once";

/** Validated params for create_schedule: the v2 task definition WITHOUT
 * `enabled` and WITHOUT `version`. The executor always stores the task PAUSED
 * (actor "assistant_proposal") — enabling it later is the separate human
 * confirmation via resume_schedule (MY-024). */
export interface CreateScheduleParams {
  name: string;
  action: ScheduleAction;
  /** Exactly one of a v2 rule or a legacy recurrence keyword. */
  schedule?: StoaSchedule;
  recurrence?: string;
  /** Required by daily/weekly rules (an IANA zone name). */
  timezone?: string;
  missedPolicy?: ScheduleMissedPolicyInput;
}

/** The editable fields of an existing task. `enabled` and `version` are
 * deliberately absent — a patch carrying either is rejected: an edit never
 * changes the enabled state and never asserts the revision (MY-021). */
export interface EditSchedulePatch {
  name?: string;
  action?: ScheduleAction;
  schedule?: StoaSchedule | null;
  recurrence?: string | null;
  timezone?: string | null;
  missedPolicy?: ScheduleMissedPolicyInput;
}

/** Validated params for edit_schedule, bound to the definition version it
 * confirms (MY-021); a material change moves the task past that version. */
export interface EditScheduleParams {
  scheduleId: string;
  expectedVersion: number;
  patch: EditSchedulePatch;
}

/** The shared id+version binding of pause/resume: the action only lands on the
 * exact definition version that was confirmed (MY-021/MY-024). */
export interface ScheduleRefParams {
  scheduleId: string;
  expectedVersion: number;
}

/** Validated params for run_schedule_now: one manual occurrence at the bound
 * version; the optional key makes a retried confirmation return the SAME
 * occurrence. */
export interface RunScheduleNowParams extends ScheduleRefParams {
  idempotencyKey?: string;
}

/** Targets the read-only inspect action can summarize. */
export const INSPECT_TARGETS = ["session", "run", "workflow"] as const;
export type InspectTarget = (typeof INSPECT_TARGETS)[number];

/** Validated params for inspect: a bounded, read-only summary of one existing
 * session row / workflow run / saved workflow. Never a transcript. */
export interface InspectParams {
  target: InspectTarget;
  id: string;
}

/** A compact session summary returned by the list_sessions action. Defined here
 * (pure, no server deps) so the executor (lib/command/list-sessions.ts) and
 * the execute route's reply stay in sync at the type level. */
export interface SessionSummary {
  id: string;
  name: string;
  status: string;
  agentType: string;
  /** ISO timestamp of last update. */
  updatedAt: string;
}

export type CommandProposal =
  | { action: "create_session"; params: CreateSessionParams }
  | { action: "dispatch_issue"; params: DispatchIssueParams }
  | { action: "open_view"; params: OpenViewParams }
  | { action: "list_sessions"; params: ListSessionsParams }
  | { action: "best_of_n"; params: BestOfNParams }
  | { action: "save_workflow_draft"; params: SaveWorkflowDraftParams }
  | { action: "generate_workflow"; params: GenerateWorkflowParams }
  | { action: "start_workflow"; params: StartWorkflowParams }
  | { action: "create_schedule"; params: CreateScheduleParams }
  | { action: "edit_schedule"; params: EditScheduleParams }
  | { action: "pause_schedule"; params: ScheduleRefParams }
  | { action: "resume_schedule"; params: ScheduleRefParams }
  | { action: "run_schedule_now"; params: RunScheduleNowParams }
  | { action: "inspect"; params: InspectParams };

export type ProposalValidation =
  { ok: true; proposal: CommandProposal } | { ok: false; reason: string };

const NAME_MAX = 80;
const INITIAL_PROMPT_MAX = 4000;
const ISSUE_TITLE_MAX = 200;
const ISSUE_BODY_MAX = 10000;

/**
 * Strip ASCII control bytes (keep tab/newline/carriage-return and any printable),
 * trim, and length-cap. Returns undefined for a non-string or empty result.
 *
 * Implemented as a numeric codePoint loop ON PURPOSE: writing a control-character
 * class as a regex literal risks baking real control bytes into this source file,
 * so we compare code points by number instead.
 */
function sanitizeText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  let out = "";
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    const isAllowedControl = c === 9 || c === 10 || c === 13; // tab, LF, CR
    const isPrintable = c >= 32 && c !== 127; // exclude the C0 range and DEL
    if (isAllowedControl || isPrintable) out += ch;
  }
  const trimmed = out.trim().slice(0, max);
  return trimmed.length > 0 ? trimmed : undefined;
}

function isSessionAgentId(value: unknown): value is SessionAgentId {
  return (
    typeof value === "string" &&
    (SESSION_AGENT_IDS as readonly string[]).includes(value)
  );
}

/**
 * Validate + normalize the params of a create_session proposal. Fail-closed on the
 * security-relevant fields (projectId required; agentType must be an allowed
 * agent), tolerant on the cosmetic ones (an unknown model is DROPPED to the
 * agent's default rather than rejecting the whole action; the name is sanitized).
 * projectId existence is the caller's job (needs the DB).
 */
export function validateCreateSessionParams(
  raw: Record<string, unknown>
): { ok: true; params: CreateSessionParams } | { ok: false; reason: string } {
  const projectId =
    typeof raw.projectId === "string" ? raw.projectId.trim() : "";
  if (!projectId) {
    return { ok: false, reason: "no project was specified" };
  }

  // agentType: default to claude when omitted (matches the New Session dialog),
  // but REJECT an explicitly-provided unsupported agent rather than silently
  // coercing it — so the confirm card can never misrepresent what will run.
  let agentType: SessionAgentId = "claude";
  if (raw.agentType !== undefined) {
    if (!isSessionAgentId(raw.agentType)) {
      return {
        ok: false,
        reason: `unsupported agent "${String(raw.agentType)}"`,
      };
    }
    agentType = raw.agentType;
  }

  // model: keep ONLY a STATIC catalog token (getModelOptions), never a free-text
  // value. Critical: isSupportedModelForAgent would accept ANY non-empty string
  // for a free-text agent (hermes), and that value rides UNESCAPED into the POSIX
  // tmux launch (`-m <model>`) — a prompt-injected `model` would be shell
  // injection. getModelOptions("hermes") is [] → a hermes model is always dropped
  // (session creation resolves Stoa's `kimi-k3` default). Claude is clamped to
  // its fixed, shell-inert catalog; Codex and other free-text agents likewise
  // drop model proposals and use their own configured default.
  let model: string | undefined;
  if (typeof raw.model === "string" && raw.model.trim()) {
    const candidate = raw.model.trim();
    if (getModelOptions(agentType).some((o) => o.value === candidate)) {
      model = candidate;
    }
  }

  const name = sanitizeText(raw.name, NAME_MAX);
  const initialPrompt = sanitizeText(raw.initialPrompt, INITIAL_PROMPT_MAX);

  const params: CreateSessionParams = { projectId, agentType };
  if (model) params.model = model;
  if (name) params.name = name;
  if (initialPrompt) params.initialPrompt = initialPrompt;
  return { ok: true, params };
}

/**
 * Validate + normalize params for a dispatch_issue proposal. repoId and title
 * are required; body is optional. Existence of repoId is left to the caller
 * (needs the DB).
 */
export function validateDispatchIssueParams(
  raw: Record<string, unknown>
): { ok: true; params: DispatchIssueParams } | { ok: false; reason: string } {
  const repoId = sanitizeText(raw.repoId, 128) ?? "";
  if (!repoId) {
    return { ok: false, reason: "no repo was specified" };
  }
  const title = sanitizeText(raw.title, ISSUE_TITLE_MAX);
  if (!title) {
    return { ok: false, reason: "a non-empty issue title is required" };
  }
  const body = sanitizeText(raw.body, ISSUE_BODY_MAX);
  const params: DispatchIssueParams = { repoId, title };
  if (body) params.body = body;
  return { ok: true, params };
}

/**
 * Validate params for an open_view proposal. The view must be one of the
 * allowed COMMAND_VIEWS tokens (fail-closed — never accepts an arbitrary string).
 */
export function validateOpenViewParams(
  raw: Record<string, unknown>
): { ok: true; params: OpenViewParams } | { ok: false; reason: string } {
  const view = raw.view;
  if (
    typeof view !== "string" ||
    !(COMMAND_VIEWS as readonly string[]).includes(view)
  ) {
    return {
      ok: false,
      reason: `"${String(view)}" is not a navigable view (choose one of: ${COMMAND_VIEWS.join(", ")})`,
    };
  }
  return { ok: true, params: { view: view as CommandView } };
}

/**
 * Validate params for a list_sessions proposal. status is optional; if provided
 * it must be one of the allowed values (fail-closed).
 */
export function validateListSessionsParams(
  raw: Record<string, unknown>
): { ok: true; params: ListSessionsParams } | { ok: false; reason: string } {
  const STATUS_VALUES = ["running", "idle", "waiting"] as const;
  type StatusValue = (typeof STATUS_VALUES)[number];
  const params: ListSessionsParams = {};
  if (raw.status !== undefined) {
    if (
      typeof raw.status !== "string" ||
      !(STATUS_VALUES as readonly string[]).includes(raw.status)
    ) {
      return {
        ok: false,
        reason: `"${String(raw.status)}" is not a valid session status (choose one of: ${STATUS_VALUES.join(", ")})`,
      };
    }
    params.status = raw.status as StatusValue;
  }
  return { ok: true, params };
}

const BON_TASK_MAX = 4000;

/**
 * Validate params for a best_of_n proposal.
 *
 * - task: required, non-empty, control bytes stripped, max 4000 chars.
 * - n: must be exactly 2 or 3 (integer). Fail-closed — not "up to 3".
 * - projectId: required non-empty string (existence checked by the executor).
 */
export function validateBestOfNParams(
  raw: Record<string, unknown>
): { ok: true; params: BestOfNParams } | { ok: false; reason: string } {
  const task = sanitizeText(raw.task, BON_TASK_MAX);
  if (!task) {
    return { ok: false, reason: "a non-empty task is required" };
  }

  const projectId =
    typeof raw.projectId === "string" ? raw.projectId.trim() : "";
  if (!projectId) {
    return { ok: false, reason: "no project was specified" };
  }

  // n must be exactly 2 or 3 — no coercion, no other value.
  const rawN = raw.n;
  if (rawN !== 2 && rawN !== 3) {
    return {
      ok: false,
      reason: `n must be exactly 2 or 3 (got ${JSON.stringify(rawN)})`,
    };
  }

  const conductorSessionId =
    typeof raw.conductorSessionId === "string"
      ? raw.conductorSessionId.trim()
      : "";
  if (!conductorSessionId) {
    return { ok: false, reason: "conductorSessionId is required" };
  }

  return {
    ok: true,
    params: { task, n: rawN as 2 | 3, projectId, conductorSessionId },
  };
}

// ─── V3 workflow action validators (shape-level; trusted catalogs applied by
// ─── the executors). Same posture as above: whitelist field-by-field, no
// ─── spread of the raw object, ids capped, nothing resolved from the caller. ──

const WORKFLOW_TOKEN_MAX = 128;
const SOURCE_PATH_MAX = 1024;
const PROFILE_MODEL_MAX = 200;

/** Validate one harness/model pair. Keep the shape only: a non-empty bounded
 * agent token and an optional bounded model string (absent/empty → null). */
function validateWorkflowProfile(
  raw: unknown,
  label: string
): { ok: true; profile: WorkflowProfileInput } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `the ${label} profile must be an object` };
  }
  const r = raw as Record<string, unknown>;
  const agent = sanitizeText(r.agent, WORKFLOW_TOKEN_MAX) ?? "";
  if (!agent) {
    return { ok: false, reason: `the ${label} harness is required` };
  }
  const rawModel = typeof r.model === "string" ? r.model.trim() : "";
  return {
    ok: true,
    profile: {
      agent,
      model: rawModel ? rawModel.slice(0, PROFILE_MODEL_MAX) : null,
    },
  };
}

/** Validate the execution defaults shared by the workflow draft/generation
 * actions. agentCount must be an integer in the catalog range and the
 * same-for-all flag an explicit boolean (mirrors the generation route). */
export function validateWorkflowDefaults(
  raw: unknown
):
  | { ok: true; defaults: WorkflowDefaultsInput }
  | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "the execution defaults must be an object" };
  }
  const r = raw as Record<string, unknown>;
  const agentCount = parseAgentCount(r.agentCount);
  if (agentCount === null) {
    return {
      ok: false,
      reason: `agentCount must be an integer from ${AGENT_COUNT_MIN} to ${AGENT_COUNT_MAX}`,
    };
  }
  if (typeof r.sameProfileForAll !== "boolean") {
    return { ok: false, reason: "sameProfileForAll must be a boolean" };
  }
  const conductor = validateWorkflowProfile(r.conductor, "conductor");
  if (!conductor.ok) return conductor;
  const worker = validateWorkflowProfile(r.worker, "worker");
  if (!worker.ok) return worker;
  return {
    ok: true,
    defaults: {
      agentCount,
      sameProfileForAll: r.sameProfileForAll,
      conductor: conductor.profile,
      worker: worker.profile,
    },
  };
}

/**
 * Validate params for a save_workflow_draft proposal. The design's DEEP
 * validation (structure + trusted worker profile + server-side working
 * directory) is the executor's job — it needs the resolved project. Here only
 * the envelope is gated: a bounded name, a projectId, a design OBJECT, the
 * execution defaults, and (for a revision) the workflowId + expectedRevision.
 */
export function validateSaveWorkflowDraftParams(raw: Record<string, unknown>):
  | {
      ok: true;
      params: SaveWorkflowDraftParams;
    }
  | { ok: false; reason: string } {
  const name = sanitizeText(raw.name, WORKFLOW_NAME_MAX);
  if (!name) {
    return { ok: false, reason: "a non-empty workflow name is required" };
  }
  const projectId =
    typeof raw.projectId === "string" ? raw.projectId.trim() : "";
  if (!projectId) {
    return { ok: false, reason: "no project was specified" };
  }
  const design = raw.design;
  if (!design || typeof design !== "object" || Array.isArray(design)) {
    return { ok: false, reason: "the workflow design was not an object" };
  }
  const defaults = validateWorkflowDefaults(raw.executionDefaults);
  if (!defaults.ok) return defaults;

  const params: SaveWorkflowDraftParams = {
    name,
    design: design as Record<string, unknown>,
    projectId,
    executionDefaults: defaults.defaults,
  };

  if (raw.workflowId !== undefined) {
    const workflowId = sanitizeText(raw.workflowId, WORKFLOW_TOKEN_MAX);
    if (!workflowId) {
      return { ok: false, reason: "workflowId must be a non-empty string" };
    }
    const expectedRevision = raw.expectedRevision;
    if (
      typeof expectedRevision !== "number" ||
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 1
    ) {
      return {
        ok: false,
        reason: "a revision needs a positive integer expectedRevision",
      };
    }
    params.workflowId = workflowId;
    params.expectedRevision = expectedRevision;
  }
  return { ok: true, params };
}

/**
 * Validate params for a generate_workflow proposal — the generation REQUEST
 * (generation-only). draftId/generationId are client-minted UUID-safe tokens
 * (isClientId); the source locator is re-validated by the sandboxed import.
 */
export function validateGenerateWorkflowParams(raw: Record<string, unknown>):
  | {
      ok: true;
      params: GenerateWorkflowParams;
    }
  | { ok: false; reason: string } {
  const projectId =
    typeof raw.projectId === "string" ? raw.projectId.trim() : "";
  if (!projectId) {
    return { ok: false, reason: "no project was specified" };
  }
  if (!isClientId(raw.draftId) || !isClientId(raw.generationId)) {
    return {
      ok: false,
      reason: "draftId and generationId are required (8-64 url-safe chars)",
    };
  }
  const sourceRaw = raw.source;
  if (!sourceRaw || typeof sourceRaw !== "object" || Array.isArray(sourceRaw)) {
    return { ok: false, reason: "a specification source is required" };
  }
  const s = sourceRaw as Record<string, unknown>;
  if (s.kind !== "file" && s.kind !== "folder") {
    return {
      ok: false,
      reason: 'the source kind must be "file" or "folder"',
    };
  }
  const path = sanitizeText(s.path, SOURCE_PATH_MAX);
  if (!path) {
    return { ok: false, reason: "the source path must be a non-empty string" };
  }
  const defaults = validateWorkflowDefaults({
    agentCount: raw.agentCount,
    sameProfileForAll: raw.sameProfileForAll,
    conductor: raw.conductor,
    worker: raw.worker,
  });
  if (!defaults.ok) return defaults;

  const params: GenerateWorkflowParams = {
    projectId,
    source: { kind: s.kind, path },
    agentCount: defaults.defaults.agentCount,
    sameProfileForAll: defaults.defaults.sameProfileForAll,
    conductor: defaults.defaults.conductor,
    worker: defaults.defaults.worker,
    draftId: raw.draftId,
    generationId: raw.generationId,
  };
  const summary = sanitizeText(raw.summary, GENERATION_SUMMARY_MAX_CHARS);
  if (summary) params.summary = summary;
  return { ok: true, params };
}

/**
 * Validate params for a start_workflow proposal. The workflow's existence and
 * current revision are the executor's job (needs the DB); here the shape is
 * gated: a bounded workflowId, a positive integer revision, and an optional
 * bounded idempotency key.
 */
export function validateStartWorkflowParams(
  raw: Record<string, unknown>
): { ok: true; params: StartWorkflowParams } | { ok: false; reason: string } {
  const workflowId = sanitizeText(raw.workflowId, WORKFLOW_TOKEN_MAX);
  if (!workflowId) {
    return { ok: false, reason: "no workflow was specified" };
  }
  const revision = raw.revision;
  if (
    typeof revision !== "number" ||
    !Number.isInteger(revision) ||
    revision < 1
  ) {
    return {
      ok: false,
      reason:
        "revision must be a positive integer — start the revision you reviewed",
    };
  }
  const params: StartWorkflowParams = { workflowId, revision };
  const idempotencyKey = sanitizeText(raw.idempotencyKey, WORKFLOW_TOKEN_MAX);
  if (idempotencyKey) params.idempotencyKey = idempotencyKey;
  return { ok: true, params };
}

// ─── Scheduled-task action validators (shape-level; the authoritative
// ─── definition validation stays in the schedule service, and target
// ─── existence stays its preflight). Pure: the only clock read is the
// ─── once-rule future check, the same one the service applies. ───────────────

/** Reject a prompt over the definition cap — the service rejects it too, but a
 * silent truncate here would confirm a prompt the user never read. */
function validateSchedulePrompt(
  raw: unknown
): { ok: true; prompt: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, reason: "action.prompt must be a string" };
  }
  if (raw.length > SCHEDULE_PROMPT_MAX_CHARS) {
    return {
      ok: false,
      reason: `action.prompt exceeds ${SCHEDULE_PROMPT_MAX_CHARS} characters`,
    };
  }
  const prompt = sanitizeText(raw, SCHEDULE_PROMPT_MAX_CHARS);
  if (!prompt) {
    return { ok: false, reason: "action.prompt is required" };
  }
  return { ok: true, prompt };
}

/** Validate one task's `action` payload: one of the live ScheduleAction kinds
 * (send_prompt / create_session / start_workflow) with bounded ids and
 * sanitized free text. The create_session kind reuses
 * validateCreateSessionParams, so agentType stays in the session catalog and a
 * model is clamped to the STATIC catalog — the same gate the Command boundary
 * and the schedule target handler apply. assistant_turn is RETIRED with the
 * My Stoa assistant backend: it is not a creatable action through any command
 * surface (the schedule service refuses it the same way). */
export function validateScheduleTaskAction(
  raw: unknown
): { ok: true; action: ScheduleAction } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "the task action must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  if (
    typeof kind !== "string" ||
    !(SCHEDULE_ACTION_KINDS as readonly string[]).includes(kind)
  ) {
    return {
      ok: false,
      reason:
        'action.kind must be one of "send_prompt", "assistant_turn", "create_session", "start_workflow"',
    };
  }
  if (kind === "assistant_turn") {
    // Retired with the assistant backend: never a creatable/editable action.
    return {
      ok: false,
      reason:
        "assistant_turn tasks are retired — the My Stoa assistant no longer runs",
    };
  }
  if (kind === "send_prompt") {
    const sessionId = sanitizeText(obj.sessionId, WORKFLOW_TOKEN_MAX);
    if (!sessionId) {
      return { ok: false, reason: "action.sessionId is required" };
    }
    const prompt = validateSchedulePrompt(obj.prompt);
    if (!prompt.ok) return prompt;
    return {
      ok: true,
      action: { kind: "send_prompt", sessionId, prompt: prompt.prompt },
    };
  }
  if (kind === "create_session") {
    const session = validateCreateSessionParams(obj);
    if (!session.ok) {
      return {
        ok: false,
        reason: `the task action is invalid: ${session.reason}`,
      };
    }
    const prompt = validateSchedulePrompt(obj.prompt);
    if (!prompt.ok) return prompt;
    return {
      ok: true,
      action: {
        kind: "create_session",
        projectId: session.params.projectId,
        agentType: session.params.agentType,
        model: session.params.model ?? null,
        name: session.params.name ?? "",
        prompt: prompt.prompt,
      },
    };
  }
  // start_workflow
  const workflowId = sanitizeText(obj.workflowId, WORKFLOW_TOKEN_MAX);
  if (!workflowId) {
    return { ok: false, reason: "action.workflowId is required" };
  }
  const revision = obj.revision;
  if (revision === "follow_latest") {
    return {
      ok: true,
      action: { kind: "start_workflow", workflowId, revision },
    };
  }
  if (
    typeof revision !== "number" ||
    !Number.isInteger(revision) ||
    revision < 1
  ) {
    return {
      ok: false,
      reason: 'action.revision must be a positive integer or "follow_latest"',
    };
  }
  return { ok: true, action: { kind: "start_workflow", workflowId, revision } };
}

const LEGACY_RECURRENCES = ["hourly", "daily", "weekly"] as const;

function isLegacyRecurrence(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (LEGACY_RECURRENCES as readonly string[]).includes(value)
  );
}

/** Validate a cadence for CREATE: exactly one of a v2 `schedule` rule or a
 * legacy `recurrence` keyword, with the IANA zone the daily/weekly rules
 * need. */
function validateCreateCadence(raw: Record<string, unknown>):
  | {
      ok: true;
      schedule?: StoaSchedule;
      recurrence?: string;
      timezone?: string;
    }
  | { ok: false; reason: string } {
  const hasSchedule = raw.schedule !== undefined && raw.schedule !== null;
  const hasRecurrence = raw.recurrence !== undefined && raw.recurrence !== null;
  if (hasSchedule && hasRecurrence) {
    return {
      ok: false,
      reason: "provide either schedule or recurrence, not both",
    };
  }
  if (!hasSchedule && !hasRecurrence) {
    return {
      ok: false,
      reason: "a task needs a schedule rule or a legacy recurrence",
    };
  }
  if (hasSchedule) {
    const rule = validateScheduleRule(raw.schedule, Date.now());
    if (!rule.ok) return { ok: false, reason: rule.error };
    if (rule.rule.kind === "daily" || rule.rule.kind === "weekly") {
      if (!isValidTimeZone(raw.timezone)) {
        return {
          ok: false,
          reason:
            "timezone must be a valid IANA zone name for daily/weekly rules",
        };
      }
      return { ok: true, schedule: rule.rule, timezone: raw.timezone };
    }
    return { ok: true, schedule: rule.rule };
  }
  if (!isLegacyRecurrence(raw.recurrence)) {
    return {
      ok: false,
      reason: 'recurrence must be one of "hourly", "daily", "weekly"',
    };
  }
  return { ok: true, recurrence: raw.recurrence };
}

function validateMissedPolicy(
  raw: unknown
):
  | { ok: true; missedPolicy?: ScheduleMissedPolicyInput }
  | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true };
  if (
    typeof raw === "string" &&
    (SCHEDULE_MISSED_POLICIES as readonly string[]).includes(raw)
  ) {
    return { ok: true, missedPolicy: raw as ScheduleMissedPolicyInput };
  }
  return {
    ok: false,
    reason: 'missedPolicy must be "skip" or "catchup_once"',
  };
}

/** A positive-integer definition version (the optimistic-concurrency binding). */
function expectedVersion(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : null;
}

/**
 * Validate params for a create_schedule proposal. Fail-closed on the MY-024
 * invariant: an `enabled` key is REJECTED (an assistant-proposed task is
 * always created paused; enabling it is the separate resume_schedule
 * confirmation). Definition-level validity (rule + action semantics) is
 * re-checked authoritatively by the service's own parser.
 */
export function validateCreateScheduleParams(
  raw: Record<string, unknown>
): { ok: true; params: CreateScheduleParams } | { ok: false; reason: string } {
  if (Object.hasOwn(raw, "enabled")) {
    return {
      ok: false,
      reason:
        "a task I propose is always created paused — there is nothing to enable at creation",
    };
  }
  const name = sanitizeText(raw.name, SCHEDULE_NAME_MAX_CHARS);
  if (!name) {
    return { ok: false, reason: "a non-empty task name is required" };
  }
  const action = validateScheduleTaskAction(raw.action);
  if (!action.ok) return action;
  const cadence = validateCreateCadence(raw);
  if (!cadence.ok) return cadence;
  const policy = validateMissedPolicy(raw.missedPolicy);
  if (!policy.ok) return policy;

  const params: CreateScheduleParams = { name, action: action.action };
  if (cadence.schedule) params.schedule = cadence.schedule;
  if (cadence.recurrence) params.recurrence = cadence.recurrence;
  if (cadence.timezone) params.timezone = cadence.timezone;
  if (policy.missedPolicy) params.missedPolicy = policy.missedPolicy;
  return { ok: true, params };
}

/**
 * Validate params for an edit_schedule proposal. The patch is whitelisted
 * field-by-field (`enabled`/`version` keys are rejected); the cadence pair is
 * checked loosely — a patch may replace only one side and let the other fall
 * back to the stored value, so exactly-one is the service's merge decision.
 */
export function validateEditScheduleParams(
  raw: Record<string, unknown>
): { ok: true; params: EditScheduleParams } | { ok: false; reason: string } {
  const scheduleId = sanitizeText(raw.scheduleId, WORKFLOW_TOKEN_MAX);
  if (!scheduleId) {
    return { ok: false, reason: "no scheduled task was specified" };
  }
  const version = expectedVersion(raw.expectedVersion);
  if (version === null) {
    return {
      ok: false,
      reason:
        "expectedVersion must be a positive integer — bind the edit to the version you reviewed",
    };
  }
  const patchRaw = raw.patch;
  if (!patchRaw || typeof patchRaw !== "object" || Array.isArray(patchRaw)) {
    return { ok: false, reason: "the edit needs a patch object" };
  }
  const p = patchRaw as Record<string, unknown>;
  if (Object.hasOwn(p, "enabled") || Object.hasOwn(p, "version")) {
    return {
      ok: false,
      reason:
        "the patch cannot set enabled or version — use resume_schedule to enable a task",
    };
  }

  const patch: EditSchedulePatch = {};
  if (p.name !== undefined) {
    const name = sanitizeText(p.name, SCHEDULE_NAME_MAX_CHARS);
    if (!name) {
      return { ok: false, reason: "patch.name must be a non-empty string" };
    }
    patch.name = name;
  }
  if (p.action !== undefined) {
    const action = validateScheduleTaskAction(p.action);
    if (!action.ok) return action;
    patch.action = action.action;
  }
  if (Object.hasOwn(p, "schedule")) {
    if (p.schedule === null) {
      patch.schedule = null;
    } else {
      const rule = validateScheduleRule(p.schedule, Date.now());
      if (!rule.ok) return { ok: false, reason: rule.error };
      patch.schedule = rule.rule;
    }
  }
  if (Object.hasOwn(p, "recurrence")) {
    if (p.recurrence === null) {
      patch.recurrence = null;
    } else if (isLegacyRecurrence(p.recurrence)) {
      patch.recurrence = p.recurrence;
    } else {
      return {
        ok: false,
        reason: 'patch.recurrence must be one of "hourly", "daily", "weekly"',
      };
    }
  }
  if (Object.hasOwn(p, "timezone")) {
    if (p.timezone === null) {
      patch.timezone = null;
    } else if (isValidTimeZone(p.timezone)) {
      patch.timezone = p.timezone;
    } else {
      return {
        ok: false,
        reason: "patch.timezone must be a valid IANA zone name",
      };
    }
  }
  if (p.missedPolicy !== undefined) {
    const policy = validateMissedPolicy(p.missedPolicy);
    if (!policy.ok) return policy;
    patch.missedPolicy = policy.missedPolicy;
  }
  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      reason: "the patch is empty — name at least one change",
    };
  }
  return { ok: true, params: { scheduleId, expectedVersion: version, patch } };
}

/**
 * Validate the shared pause/resume params: a bounded task id plus the
 * positive-integer version the confirmation is bound to.
 */
export function validateScheduleRefParams(
  raw: Record<string, unknown>
): { ok: true; params: ScheduleRefParams } | { ok: false; reason: string } {
  const scheduleId = sanitizeText(raw.scheduleId, WORKFLOW_TOKEN_MAX);
  if (!scheduleId) {
    return { ok: false, reason: "no scheduled task was specified" };
  }
  const version = expectedVersion(raw.expectedVersion);
  if (version === null) {
    return {
      ok: false,
      reason:
        "expectedVersion must be a positive integer — bind the action to the version you reviewed",
    };
  }
  return { ok: true, params: { scheduleId, expectedVersion: version } };
}

/**
 * Validate params for run_schedule_now: the id+version binding plus an
 * optional bounded idempotency key (a retried confirmation returns the same
 * occurrence).
 */
export function validateRunScheduleNowParams(
  raw: Record<string, unknown>
): { ok: true; params: RunScheduleNowParams } | { ok: false; reason: string } {
  const ref = validateScheduleRefParams(raw);
  if (!ref.ok) return ref;
  const params: RunScheduleNowParams = ref.params;
  const idempotencyKey = sanitizeText(raw.idempotencyKey, WORKFLOW_TOKEN_MAX);
  if (idempotencyKey) params.idempotencyKey = idempotencyKey;
  return { ok: true, params };
}

/**
 * Validate params for the read-only inspect action. The target must be one of
 * the known INSPECT_TARGETS (fail-closed) and the id a bounded non-empty string.
 */
export function validateInspectParams(
  raw: Record<string, unknown>
): { ok: true; params: InspectParams } | { ok: false; reason: string } {
  const target = raw.target;
  if (
    typeof target !== "string" ||
    !(INSPECT_TARGETS as readonly string[]).includes(target)
  ) {
    return {
      ok: false,
      reason: `"${String(target)}" is not an inspectable target (choose one of: ${INSPECT_TARGETS.join(", ")})`,
    };
  }
  const id = sanitizeText(raw.id, WORKFLOW_TOKEN_MAX);
  if (!id) {
    return { ok: false, reason: "no id was specified" };
  }
  return { ok: true, params: { target: target as InspectTarget, id } };
}

/**
 * Validate an arbitrary (agent- or client-supplied) value as a command proposal.
 * Fail-closed: the action must be exactly an allowlisted id, and its params must
 * pass that action's per-validator. Anything else returns { ok: false, reason }.
 */
export function validateProposal(raw: unknown): ProposalValidation {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "the proposal was not an object" };
  }
  const obj = raw as Record<string, unknown>;
  // Fail-closed against the allowlist const (so the validator and the id list can
  // never drift).
  if (
    typeof obj.action !== "string" ||
    !(COMMAND_ACTION_IDS as readonly string[]).includes(obj.action)
  ) {
    return {
      ok: false,
      reason: `"${String(obj.action)}" is not an action I can run`,
    };
  }
  const paramsRaw =
    obj.params && typeof obj.params === "object"
      ? (obj.params as Record<string, unknown>)
      : {};

  switch (obj.action) {
    case "create_session": {
      const res = validateCreateSessionParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "create_session", params: res.params },
      };
    }
    case "dispatch_issue": {
      const res = validateDispatchIssueParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "dispatch_issue", params: res.params },
      };
    }
    case "open_view": {
      const res = validateOpenViewParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "open_view", params: res.params },
      };
    }
    case "list_sessions": {
      const res = validateListSessionsParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "list_sessions", params: res.params },
      };
    }
    case "best_of_n": {
      const res = validateBestOfNParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "best_of_n", params: res.params },
      };
    }
    case "save_workflow_draft": {
      const res = validateSaveWorkflowDraftParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "save_workflow_draft", params: res.params },
      };
    }
    case "generate_workflow": {
      const res = validateGenerateWorkflowParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "generate_workflow", params: res.params },
      };
    }
    case "start_workflow": {
      const res = validateStartWorkflowParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "start_workflow", params: res.params },
      };
    }
    case "create_schedule": {
      const res = validateCreateScheduleParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "create_schedule", params: res.params },
      };
    }
    case "edit_schedule": {
      const res = validateEditScheduleParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "edit_schedule", params: res.params },
      };
    }
    case "pause_schedule": {
      const res = validateScheduleRefParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "pause_schedule", params: res.params },
      };
    }
    case "resume_schedule": {
      const res = validateScheduleRefParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "resume_schedule", params: res.params },
      };
    }
    case "run_schedule_now": {
      const res = validateRunScheduleNowParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "run_schedule_now", params: res.params },
      };
    }
    case "inspect": {
      const res = validateInspectParams(paramsRaw);
      if (!res.ok) return res;
      return {
        ok: true,
        proposal: { action: "inspect", params: res.params },
      };
    }
    default:
      return {
        ok: false,
        reason: `"${String(obj.action)}" is not an action I can run`,
      };
  }
}

// ─── Plan schema ──────────────────────────────────────────────────────────────

/** The result of executing one step in a plan. Defined here (pure, no server
 * deps) so client-side code can import the type without pulling in server-only
 * modules such as better-sqlite3 or lib/db. */
export interface StepResult {
  stepId: string;
  ok: boolean;
  summary: string;
  sessionId?: string;
  dispatchId?: string;
  error?: string;
}

/** The actions a plan step may perform (a strict subset of COMMAND_ACTION_IDS —
 * open_view and list_sessions produce no meaningful sequential work). */
export const PLAN_STEP_ACTION_IDS = [
  "create_session",
  "dispatch_issue",
] as const;
export type PlanStepActionId = (typeof PLAN_STEP_ACTION_IDS)[number];

/** One step in a multi-step plan proposed by the LLM. */
export interface PlanStep {
  /** Unique within the plan. Alphanum + hyphens only, max 32 chars. */
  stepId: string;
  /** Human-readable label shown in the plan card. Max 200 chars. */
  description: string;
  action: PlanStepActionId;
  params: CreateSessionParams | DispatchIssueParams;
}

/** A validated plan ready to present in the UI. */
export interface ExecutePlanParams {
  name: string;
  steps: PlanStep[];
}

export type PlanValidation =
  { ok: true; name: string; steps: PlanStep[] } | { ok: false; reason: string };

const PLAN_NAME_MAX = 120;
const PLAN_STEP_DESCRIPTION_MAX = 200;
const PLAN_STEP_ID_MAX = 32;
const PLAN_MIN_STEPS = 2;
const PLAN_MAX_STEPS = 10;

/** Valid step id: alphanum chars plus hyphens and underscores, non-empty. */
function isValidStepId(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value) && value.length <= PLAN_STEP_ID_MAX;
}

/**
 * Validate an LLM- or client-supplied plan. Fail-closed: every step must have a
 * known action and params that pass the per-action validator; any unknown field,
 * out-of-range count, or invalid stepId → { ok: false, reason }.
 *
 * Plans travel a PARALLEL path to single proposals: execute_plan is NOT on
 * COMMAND_ACTION_IDS, so this validator is called only when `kind === "plan"` is
 * detected. It reuses the existing per-action validators for each step's params,
 * keeping the validation contract identical.
 */
export function validatePlan(raw: unknown): PlanValidation {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "the plan was not an object" };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.kind !== "plan") {
    return { ok: false, reason: 'the plan object is missing "kind":"plan"' };
  }

  const name = sanitizeText(obj.name, PLAN_NAME_MAX);
  if (!name) {
    return { ok: false, reason: "the plan is missing a non-empty name" };
  }

  if (!Array.isArray(obj.steps)) {
    return { ok: false, reason: "steps must be an array" };
  }
  if (obj.steps.length < PLAN_MIN_STEPS) {
    return {
      ok: false,
      reason: `a plan needs at least ${PLAN_MIN_STEPS} steps (got ${obj.steps.length})`,
    };
  }
  if (obj.steps.length > PLAN_MAX_STEPS) {
    return {
      ok: false,
      reason: `a plan may have at most ${PLAN_MAX_STEPS} steps (got ${obj.steps.length})`,
    };
  }

  const steps: PlanStep[] = [];
  const seenStepIds = new Set<string>();
  for (let i = 0; i < obj.steps.length; i++) {
    const stepRaw = obj.steps[i];
    if (!stepRaw || typeof stepRaw !== "object") {
      return { ok: false, reason: `step ${i + 1} is not an object` };
    }
    const s = stepRaw as Record<string, unknown>;

    // stepId: alphanum+hyphens, non-empty, max 32 chars
    const stepId = typeof s.stepId === "string" ? s.stepId.trim() : "";
    if (!stepId) {
      return { ok: false, reason: `step ${i + 1} is missing a stepId` };
    }
    if (!isValidStepId(stepId)) {
      return {
        ok: false,
        reason: `step ${i + 1} has an invalid stepId "${stepId}" (only alphanum + hyphens/underscores, max ${PLAN_STEP_ID_MAX} chars)`,
      };
    }
    // Duplicate stepId would corrupt the client progress map — reject the whole plan.
    if (seenStepIds.has(stepId)) {
      return {
        ok: false,
        reason: `duplicate stepId "${stepId}" at step ${i + 1} — stepIds must be unique within the plan`,
      };
    }
    seenStepIds.add(stepId);

    const description = sanitizeText(s.description, PLAN_STEP_DESCRIPTION_MAX);
    if (!description) {
      return {
        ok: false,
        reason: `step ${i + 1} (${stepId}) is missing a non-empty description`,
      };
    }

    // action: only the plan-step allowlist (not the full COMMAND_ACTION_IDS)
    if (
      typeof s.action !== "string" ||
      !(PLAN_STEP_ACTION_IDS as readonly string[]).includes(s.action)
    ) {
      return {
        ok: false,
        reason: `step ${i + 1} (${stepId}) has an unsupported action "${String(s.action)}" — only ${PLAN_STEP_ACTION_IDS.join(", ")} are allowed in a plan`,
      };
    }
    const action = s.action as PlanStepActionId;

    const paramsRaw =
      s.params && typeof s.params === "object"
        ? (s.params as Record<string, unknown>)
        : {};

    if (action === "create_session") {
      const res = validateCreateSessionParams(paramsRaw);
      if (!res.ok) {
        return {
          ok: false,
          reason: `step ${i + 1} (${stepId}) create_session params invalid: ${res.reason}`,
        };
      }
      steps.push({ stepId, description, action, params: res.params });
    } else {
      // dispatch_issue
      const res = validateDispatchIssueParams(paramsRaw);
      if (!res.ok) {
        return {
          ok: false,
          reason: `step ${i + 1} (${stepId}) dispatch_issue params invalid: ${res.reason}`,
        };
      }
      steps.push({ stepId, description, action, params: res.params });
    }
  }

  return { ok: true, name, steps };
}

/**
 * A human-readable summary of what a plan will do, for display in history or
 * audit logs. Lists each step on its own line.
 */
export function describePlan(
  name: string,
  steps: PlanStep[],
  /** Optional map of projectId → projectName for create_session steps. */
  projectNames?: Record<string, string>
): string {
  const header = `Plan: "${name}" — ${steps.length} step${steps.length === 1 ? "" : "s"}`;
  const lines = steps.map((step, i) => {
    let where = "";
    if (step.action === "create_session") {
      const p = step.params as CreateSessionParams;
      const projName = projectNames?.[p.projectId];
      where = projName ? ` in ${projName}` : "";
    }
    return `  ${i + 1}. [${step.action}] ${step.description}${where}`;
  });
  return [header, ...lines].join("\n");
}

// Caps for generated-step free text (control bytes stripped, length-bounded so a
// crafted reply can't bloat the canvas/DB row). Tasks are multi-line prompts.
const TASK_MAX = 6000;
const EXIT_CRITERIA_MAX = 2000;
const WORKFLOW_NAME_MAX = 120;
const STEP_ID_MAX = 120;

/** A bounded quote of a hostile field value for an error message. */
function boundValue(value: unknown): string {
  return String(value).slice(0, 80);
}

/** At most this many per-step field errors are returned for an invalid
 * generation output (the 422 body stays bounded). */
export const MAX_GENERATION_FIELD_ERRORS = 20;

export interface WorkflowProposalOptions {
  projectId: string;
  projectDir: string;
  /** Required exact node count (WF-029); the 40-node ceiling still applies. */
  agentCount: number;
  /** The TRUSTED worker profile applied to every node after structure passes
   * (WF-014) — the design's role text never selects the executable agent. */
  workerProfile: ExecutionProfile;
}

/** A generated workflow design: either a laid-out BuilderDoc ready to load into
 * the canvas, or the reason + bounded per-step fields it was rejected with. */
export type WorkflowValidation =
  | { ok: true; doc: BuilderDoc }
  | { ok: false; reason: string; fields: WorkflowFieldError[] };

/**
 * Validate an LLM-generated workflow design into a laid-out BuilderDoc. This is
 * the generator's fail-closed gate. It NEVER executes anything: it produces a
 * draft document the user reviews and (separately, explicitly) chooses to run.
 *
 * Validation is two-step (WF-025/WF-027/WF-014):
 *  1. STRUCTURAL — object shape, EXACTLY `agentCount` nodes (≤ 40), unique ids,
 *     valid backward dependencies, no cycles/self-dependencies, bounded text,
 *     output references confined to the dependency closure, safe output paths.
 *     Failures come back as bounded field errors (stepId + message).
 *  2. TRUSTED PROFILES — every node's agent/model comes from `workerProfile`;
 *     any agent/model/workingDirectory/worktreePolicy the model emitted is
 *     DROPPED (whitelisted field-by-field), so the design's role text is a
 *     structural hint that never selects the executable agent.
 *
 * Posture (mirrors parseBuilderDoc + validateCreateSessionParams):
 *  - each step's fields are whitelisted one-by-one — the raw object is never
 *    spread, so junk/hostile fields can't ride into the doc;
 *  - the working directory is set SERVER-SIDE from the resolved project (the
 *    agent never supplies a path);
 *  - the assembled spec must pass the SAME validateSpec gate hand-built specs
 *    pass, so a near-miss DAG is rejected here rather than producing a broken
 *    canvas.
 */
export function validateWorkflowProposal(
  raw: unknown,
  opts: WorkflowProposalOptions
): WorkflowValidation {
  const invalid = (reason: string, fields: WorkflowFieldError[] = []) =>
    ({
      ok: false,
      reason,
      fields: fields.slice(0, MAX_GENERATION_FIELD_ERRORS),
    }) as WorkflowValidation;

  if (!raw || typeof raw !== "object") {
    return invalid("the workflow design was not an object");
  }
  const specRaw = (raw as Record<string, unknown>).spec;
  if (!specRaw || typeof specRaw !== "object") {
    return invalid("the design has no spec object");
  }
  const s = specRaw as Record<string, unknown>;
  if (!Array.isArray(s.steps) || s.steps.length === 0) {
    return invalid("the design has no steps");
  }
  if (s.steps.length > MAX_GENERATED_STEPS) {
    return invalid(
      `the design has too many steps (${s.steps.length} > ${MAX_GENERATED_STEPS})`,
      [
        {
          stepId: null,
          message: `too many steps: ${s.steps.length} > ${MAX_GENERATED_STEPS}`,
        },
      ]
    );
  }
  if (s.steps.length !== opts.agentCount) {
    const message = `expected exactly ${opts.agentCount} steps, got ${s.steps.length}`;
    return invalid(
      `the design must have exactly ${opts.agentCount} steps (got ${s.steps.length})`,
      [{ stepId: null, message }]
    );
  }

  const name = sanitizeText(s.name, WORKFLOW_NAME_MAX) ?? "Generated workflow";

  const fields: WorkflowFieldError[] = [];
  const steps: PipelineStep[] = [];
  for (const stepRaw of s.steps) {
    if (!stepRaw || typeof stepRaw !== "object") {
      fields.push({ stepId: null, message: "a step was not an object" });
      continue;
    }
    const r = stepRaw as Record<string, unknown>;
    // role stays the structural vocabulary gate — a hint only. The executable
    // agent comes from the trusted worker profile below, not from the role.
    if (!isWorkflowRole(r.role)) {
      fields.push({
        stepId:
          typeof r.id === "string"
            ? r.id.trim().slice(0, STEP_ID_MAX) || null
            : null,
        message: `unknown role "${boundValue(r.role)}"`,
      });
      continue;
    }
    const id = typeof r.id === "string" ? r.id.trim() : "";
    if (!id) {
      fields.push({ stepId: null, message: "a step is missing its id" });
      continue;
    }
    if (id.length > STEP_ID_MAX) {
      fields.push({
        stepId: id.slice(0, STEP_ID_MAX),
        message: `step id exceeds ${STEP_ID_MAX} characters`,
      });
      continue;
    }
    const task = sanitizeText(r.task, TASK_MAX);
    if (!task) {
      fields.push({
        stepId: id,
        message: `step "${id}" must have a non-empty task`,
      });
      continue;
    }
    const step: PipelineStep = {
      id,
      // Trusted worker profile (WF-014) — any LLM-supplied agent/model was
      // never read, so nothing hostile can ride into a launch. The profile came
      // from the trusted catalogs (resolveExecutionProfile), so its agent is a
      // real provider id, not raw LLM text.
      agent: opts.workerProfile.agent as PipelineStep["agent"],
      task,
      ...(opts.workerProfile.model ? { model: opts.workerProfile.model } : {}),
    };
    const stepName = sanitizeText(r.name, NAME_MAX);
    if (stepName) step.name = stepName;
    // dependsOn: only a clean string[] (trimmed to match the step ids); a
    // malformed value is dropped (the step becomes a root) — same as parseBuilderDoc.
    if (
      Array.isArray(r.dependsOn) &&
      r.dependsOn.every((d) => typeof d === "string")
    ) {
      step.dependsOn = (r.dependsOn as string[]).map((d) => d.trim());
    }
    if (typeof r.outputFile === "string" && r.outputFile.trim()) {
      step.outputFile = r.outputFile.trim();
    }
    const exit = sanitizeText(r.exitCriteria, EXIT_CRITERIA_MAX);
    if (exit) step.exitCriteria = exit;
    steps.push(step);
  }
  if (fields.length > 0) {
    return invalid("the design has invalid steps", fields);
  }

  const spec: PipelineSpec = {
    name,
    workingDirectory: opts.projectDir,
    steps,
  };
  const validation = validateSpec(spec);
  if (!validation.valid) {
    return invalid("the design failed graph validation", validation.errors);
  }
  // Lay it out and stamp the resolved project so the canvas opens grounded.
  return { ok: true, doc: { ...docFromSpec(spec), projectId: opts.projectId } };
}

/**
 * A human one-line description of what a proposal will do, for the confirm card.
 * For create_session, the projectName is resolved by the caller (from the DB) —
 * never the raw id. The model is surfaced (when set) so the operator confirms
 * exactly what will run.
 */
export function describeProposal(
  proposal: CommandProposal,
  /** The resolved project name (for create_session / dispatch_issue) or repo name
   * (for dispatch_issue). Pass an empty string for actions that don't need it. */
  contextName: string
): string {
  if (proposal.action === "create_session") {
    const p = proposal.params;
    const agentLabel = getProviderDefinition(p.agentType).name;
    const named = p.name ? ` named "${p.name}"` : "";
    const onModel = p.model ? ` on ${p.model}` : "";
    const withPrompt = p.initialPrompt
      ? ` with initial prompt "${p.initialPrompt.slice(0, 60)}${p.initialPrompt.length > 60 ? "..." : ""}"`
      : "";
    return `Create a new ${agentLabel} session${named}${onModel}${withPrompt} in ${contextName}.`;
  }
  if (proposal.action === "dispatch_issue") {
    const p = proposal.params;
    const inRepo = contextName ? ` in ${contextName}` : "";
    return `Create a local dispatch task: "${p.title.slice(0, 60)}${p.title.length > 60 ? "..." : ""}"${inRepo}.`;
  }
  if (proposal.action === "open_view") {
    return `Navigate to the ${proposal.params.view} view.`;
  }
  if (proposal.action === "list_sessions") {
    const { status } = proposal.params;
    return status
      ? `List all ${status} sessions.`
      : "List all current sessions.";
  }
  if (proposal.action === "best_of_n") {
    const { n, task } = proposal.params;
    const truncated = task.length > 60 ? `${task.slice(0, 60)}...` : task;
    const inProject = contextName ? ` in ${contextName}` : "";
    return `Run ${n} parallel sessions on: "${truncated}"${inProject} and compare their results.`;
  }
  if (proposal.action === "save_workflow_draft") {
    const p = proposal.params;
    const inProject = contextName ? ` in ${contextName}` : "";
    return p.workflowId !== undefined
      ? `Revise the saved workflow draft "${p.name}" to revision ${p.expectedRevision}${inProject}.`
      : `Save a new workflow draft "${p.name}"${inProject}. Nothing runs until you start it.`;
  }
  if (proposal.action === "generate_workflow") {
    const p = proposal.params;
    const inProject = contextName ? ` in ${contextName}` : "";
    return `Generate a workflow design from ${p.source.path}${inProject}. Nothing runs until you review and start it.`;
  }
  if (proposal.action === "start_workflow") {
    const at = contextName ? ` "${contextName}"` : "";
    const key = proposal.params.idempotencyKey
      ? " (a retried start returns the same run)"
      : "";
    return `Start the saved workflow${at} at revision ${proposal.params.revision}${key}. Its agents will run.`;
  }
  if (proposal.action === "create_schedule") {
    return `Create the scheduled task "${proposal.params.name}" — it stays paused until you review and enable it.`;
  }
  if (
    proposal.action === "edit_schedule" ||
    proposal.action === "pause_schedule" ||
    proposal.action === "resume_schedule" ||
    proposal.action === "run_schedule_now"
  ) {
    const at = ` "${contextName || proposal.params.scheduleId}"`;
    if (proposal.action === "edit_schedule") {
      return `Edit the scheduled task${at} (bound to its version ${proposal.params.expectedVersion}).`;
    }
    if (proposal.action === "pause_schedule") {
      return `Pause the scheduled task${at}.`;
    }
    if (proposal.action === "resume_schedule") {
      return `Enable the scheduled task${at} at version ${proposal.params.expectedVersion} — it will run unattended on its schedule.`;
    }
    return `Run the scheduled task${at} once now.`;
  }
  if (proposal.action === "inspect") {
    const p = proposal.params;
    return `Look up the ${p.target} "${p.id}" (read-only).`;
  }
  return "Run action.";
}
