/**
 * Harness/model rules for execution profiles (WF-011…WF-014). Pure — no node
 * builtins — so the designer and the server share one source of truth: a
 * profile the form can produce is exactly what the route accepts, and a model
 * proposed by specification text or conductor output never enters here.
 */
import {
  ASK_PROVIDERS,
  getAskModelOptions,
  isAskModel,
  type AskProvider,
} from "../ask-provider";
import {
  getModelOptions,
  picksModelInSession,
  resolveExactModelForAgent,
  type ModelOption,
} from "../model-catalog";
import {
  PROVIDER_IDS,
  getProviderDefinition,
  type ProviderId,
} from "../providers/registry";
import type { ExecutionProfile } from "./generation-contract";

export type ProfileRole = "conductor" | "worker";

/** Harnesses a pipeline worker can launch: every provider except the bare shell. */
export const WORKER_AGENTS: readonly ProviderId[] = PROVIDER_IDS.filter(
  (id) => id !== "shell"
);

/** Harnesses the one-shot generator (the conductor) can run. */
export const CONDUCTOR_AGENTS: readonly AskProvider[] = ASK_PROVIDERS;

/**
 * Same-for-all offers only harnesses valid for BOTH the generator and an
 * unattended worker launch: a one-shot Ask harness that can also spawn as a
 * pipeline worker and carries an auto-approve flag. Without that flag a worker
 * would prompt mid-run, so it is selectable only for interactive design.
 */
export const SAME_FOR_ALL_AGENTS: readonly AskProvider[] = ASK_PROVIDERS.filter(
  (id) => Boolean(getProviderDefinition(id).autoApproveFlag)
);

export const DEFAULT_EXECUTION_PROFILE: ExecutionProfile = Object.freeze({
  agent: "claude",
  model: null,
});

export type ProfileResolution =
  { ok: true; profile: ExecutionProfile } | { ok: false; error: string };

function agentsFor(role: ProfileRole): readonly string[] {
  return role === "conductor" ? CONDUCTOR_AGENTS : WORKER_AGENTS;
}

/** Model choices a profile form offers: the generator's trusted Ask set for a
 * conductor (empty for a worker that picks its model inside the session). */
export function profileModelOptions(
  agent: string,
  role: ProfileRole
): ModelOption[] {
  return role === "conductor"
    ? getAskModelOptions(agent as AskProvider)
    : getModelOptions(agent as ProviderId);
}

/** A worker harness with no launch model flag; a conductor always has one. */
export function profileHidesModel(agent: string, role: ProfileRole): boolean {
  return role === "worker" && picksModelInSession(agent as ProviderId);
}

/**
 * Normalize a client-supplied profile against the trusted catalogs. A blank
 * model keeps the harness default; an explicit one must belong to the harness
 * (static catalogs are clamped, dynamic ones follow the free-text rules), so a
 * foreign or unsafe token is refused rather than swapped.
 */
export function resolveExecutionProfile(
  raw: unknown,
  role: ProfileRole
): ProfileResolution {
  const label = role === "conductor" ? "conductor" : "worker";
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: `the ${label} profile is required` };
  }
  const { agent, model } = raw as Record<string, unknown>;
  if (typeof agent !== "string" || !agentsFor(role).includes(agent)) {
    return { ok: false, error: `unknown ${label} harness` };
  }
  if (model !== undefined && model !== null && typeof model !== "string") {
    return { ok: false, error: `the ${label} model must be a string` };
  }
  const typed = typeof model === "string" ? model.trim() : "";
  if (!typed) {
    return { ok: true, profile: { agent, model: null } };
  }
  if (role === "conductor") {
    if (!isAskModel(agent as AskProvider, typed)) {
      return {
        ok: false,
        error: `model is not a trusted ${agent} model for the generator`,
      };
    }
    return { ok: true, profile: { agent, model: typed } };
  }
  const resolved = resolveExactModelForAgent(agent as ProviderId, typed);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }
  return { ok: true, profile: { agent, model: resolved.model } };
}
