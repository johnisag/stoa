import type { ReactNode } from "react";
import type { StepStatus } from "@/lib/pipeline/types";
import type { WorkflowRunStatus } from "@/lib/pipeline/run-contract";
import { cn } from "@/lib/utils";

/** Compact "2h ago" from epoch-ms; "" when null. (Pipeline timestamps are ms,
 * unlike Dispatch's ISO strings — hence a local variant of DispatchView's timeAgo.) */
export function timeAgoMs(ms: number | null | undefined): string {
  if (ms == null) return "";
  const sec = Math.round((Date.now() - ms) / 1000);
  if (sec < 60) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  return `${day}d ago`;
}

/** Compact "2h ago" from a stored ISO timestamp; "" when unparseable. */
export function timeAgoIso(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : timeAgoMs(t);
}

/** "1m 20s" elapsed from `start` to `end` (end defaults to now). "" when no start. */
export function formatDuration(
  start: number | null,
  end: number | null
): string {
  if (start == null) return "";
  const ms = (end ?? Date.now()) - start;
  if (ms < 0) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem ? `${min}m ${rem}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

// Same agent palette the session list + Dispatch board use, so a worker's
// provider reads identically across the app.
export const AGENT_BADGE: Record<string, string> = {
  claude: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  codex: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  hermes: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  qwen: "bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-400",
  shell: "bg-slate-500/15 text-slate-600 dark:text-slate-400",
};

// `dot` is the bg-* class for an HTML dot; `swatch` is its fill-* twin for an SVG
// node (PipelineGraph) — same palette, one source of truth, so the graph node and
// the list row below it can't drift apart on a theme change.
export const STEP_STATUS_META: Record<
  StepStatus,
  { label: string; badge: string; dot: string; swatch: string }
> = {
  pending: {
    label: "Pending",
    badge: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground/40",
    swatch: "fill-muted-foreground/40",
  },
  running: {
    label: "Running",
    badge: "bg-blue-500/15 text-blue-600 dark:text-blue-400",
    dot: "bg-blue-500",
    swatch: "fill-blue-500",
  },
  succeeded: {
    label: "Succeeded",
    badge: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
    dot: "bg-emerald-500",
    swatch: "fill-emerald-500",
  },
  failed: {
    label: "Failed",
    badge: "bg-red-500/15 text-red-600 dark:text-red-400",
    dot: "bg-red-500",
    swatch: "fill-red-500",
  },
  skipped: {
    label: "Skipped",
    badge: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground/30",
    swatch: "fill-muted-foreground/30",
  },
  canceled: {
    label: "Canceled",
    badge: "bg-slate-500/15 text-slate-600 dark:text-slate-400",
    dot: "bg-slate-500",
    swatch: "fill-slate-500",
  },
};

/** A step status this build does not know (a newer server wrote it) renders in
 * the pending colors under its own word — never a crashed run detail. Own
 * properties only: a status such as "constructor" must not resolve to an
 * inherited object. */
export function stepStatusMeta(status: string | null | undefined): {
  label: string;
  badge: string;
  dot: string;
  swatch: string;
} {
  if (!status) return STEP_STATUS_META.pending;
  if (Object.hasOwn(STEP_STATUS_META, status)) {
    return STEP_STATUS_META[status as StepStatus];
  }
  return { ...STEP_STATUS_META.pending, label: status };
}

// Runs settle in two extra durable ways: `canceled` (an operator pressed
// Cancel) and `interrupted` (Stoa stopped while the run was active — never
// resumed or replayed).
export const RUN_STATUS_META: Record<
  WorkflowRunStatus,
  { label: string; badge: string }
> = {
  pending: { label: "Pending", badge: "bg-muted text-muted-foreground" },
  running: {
    label: "Running",
    badge: "bg-blue-500/15 text-blue-600 dark:text-blue-400",
  },
  succeeded: {
    label: "Succeeded",
    badge: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  },
  failed: {
    label: "Failed",
    badge: "bg-red-500/15 text-red-600 dark:text-red-400",
  },
  partial: {
    label: "Partial",
    badge: "bg-yellow-500/15 text-yellow-600 dark:text-yellow-400",
  },
  canceled: {
    label: "Canceled",
    badge: "bg-slate-500/15 text-slate-600 dark:text-slate-400",
  },
  interrupted: {
    label: "Interrupted",
    badge: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  },
};

/** A run status this build does not know (a newer server wrote it) still
 * renders — as its own word in the neutral badge, never a crashed list. Own
 * properties only: a status such as "constructor" must not resolve to an
 * inherited function. */
export function runStatusMeta(status: string): {
  label: string;
  badge: string;
} {
  const meta = Object.hasOwn(RUN_STATUS_META, status)
    ? RUN_STATUS_META[status as WorkflowRunStatus]
    : null;
  return (
    meta ?? {
      label: status,
      badge: "bg-muted text-muted-foreground",
    }
  );
}

/** Shared loading / empty / error placeholder (centred muted text). */
export function Centered({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "text-muted-foreground flex items-center justify-center gap-2 py-10 text-center text-sm",
        className
      )}
    >
      {children}
    </div>
  );
}
