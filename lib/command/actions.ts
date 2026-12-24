/**
 * Surviving pure validators from the old Command Stoa allowlist (the chatbox and
 * proposal/plan routes were removed in #451):
 *   - `validateCreateSessionParams` — scheduled `create_session` target params
 *     (also the param type for `lib/command/create-session.ts`).
 *   - `validateWorkflowProposal` — fail-closed design validator for the
 *     generation-only `/api/command/generate-workflow` service.
 *
 * Pure by construction: no DB, no fs, no spawn — just shape validation against
 * known catalogs (providers, models). `projectId` existence and directory
 * resolution are left to the caller server-side.
 */

import { getModelOptions } from "@/lib/model-catalog";
import { validateSpec } from "@/lib/pipeline/engine";
import { docFromSpec, type BuilderDoc } from "@/lib/pipeline/builder-model";
import type { PipelineSpec, PipelineStep } from "@/lib/pipeline/types";
import type { ExecutionProfile } from "@/lib/pipeline/generation-contract";
import type { WorkflowFieldError } from "@/lib/pipeline/run-contract";
import {
  isWorkflowRole,
  MAX_GENERATED_STEPS,
} from "@/lib/command/workflow-roles";

/** Agents a scheduled create_session target (and create_session executor) may
 * run. A subset of PROVIDER_IDS — excludes "shell". */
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

/** The validated, normalized params for a create_session target. Every field is
 * either a known-safe token (agentType in catalog, model a STATIC catalog token)
 * or sanitized free text (name/initialPrompt: control bytes stripped,
 * length-capped). The directory is derived from projectId server-side by the
 * caller. */
export interface CreateSessionParams {
  projectId: string;
  agentType: SessionAgentId;
  model?: string;
  name?: string;
  /** Optional seed prompt — sent as the first keystroke to the session after it
   * starts. Control bytes stripped, length-capped at INITIAL_PROMPT_MAX. */
  initialPrompt?: string;
}

const NAME_MAX = 80;
const INITIAL_PROMPT_MAX = 4000;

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
 * Validate + normalize create_session params. Fail-closed on the
 * security-relevant fields (projectId required; agentType must be an allowed
 * agent), tolerant on the cosmetic ones (an unknown model is DROPPED to the
 * agent's default rather than rejecting the whole request; the name is
 * sanitized). projectId existence is the caller's job (needs the DB).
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
  // coercing it.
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
 *  - the working directory is set SERVER-SIDE from the resolved project;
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
