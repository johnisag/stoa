import type { ProviderId } from "@/lib/providers/registry";

// Single agent badge palette shared by workers, Dispatch, Fleet and Workflows so
// a provider's tint reads identically across surfaces. Exhaustive over
// PROVIDER_IDS (shell included) so a new provider fails typecheck until tinted.
const PROVIDER_AGENT_BADGE: Record<ProviderId, string> = {
  claude: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  codex: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  hermes: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  kilo: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  kimi: "bg-rose-500/15 text-rose-600 dark:text-rose-400",
  prime: "bg-cyan-500/15 text-cyan-600 dark:text-cyan-400",
  opencode: "bg-teal-500/15 text-teal-600 dark:text-teal-400",
  freehand: "bg-indigo-500/15 text-indigo-600 dark:text-indigo-400",
  qwen: "bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-400",
  shell: "bg-slate-500/15 text-slate-600 dark:text-slate-400",
};

/** Badge classes by provider id, widened to plain-string keys for callers. */
export const AGENT_BADGE: Record<string, string> = PROVIDER_AGENT_BADGE;

export const LENS_BADGE: Record<string, string> = {
  correctness: "bg-red-500/15 text-red-600 dark:text-red-400",
  conventions: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  simplicity: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
};

// Review verdict colors shared by the Dispatch board and the Verdict Inbox:
// approved=emerald, changes requested=amber. Callers keep their own labels.
export const VERDICT_BADGE: Record<string, string> = {
  APPROVED: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  CHANGES_REQUESTED: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
};
