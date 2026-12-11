/**
 * Pure helpers for the one-line session row in the sidebar
 * (components/SessionCard.tsx). The row shows a status dot, the name and one
 * quiet detail. Everything else a session can report (verify, budget, rate
 * limit, shared checkout, PR, fork, mute) folds into one signal icon whose
 * lines are built here, most severe first; the same lines head the row's menu.
 */

export type RowSignalTone = "danger" | "warn" | "info";

export interface RowSignal {
  id: string;
  tone: RowSignalTone;
  text: string;
  /** Shown under the line in the tooltip (the failing verify output). */
  detail?: string;
}

export interface RowSignalInput {
  verifyStatus?: string | null;
  verifyOutput?: string | null;
  /** Not part of any line: the card adds the time to the verify line itself. */
  verifyRanAt?: string | null;
  budgetStage?: string;
  budgetParked?: boolean;
  rateLimited?: boolean;
  rateLimitResetAt?: number | null;
  conflictCount?: number;
  prNumber?: number | null;
  prStatus?: string | null;
  isFork?: boolean;
  muted?: boolean;
}

/** Every signal that applies, most severe first (danger, then warn, then info). */
export function rowSignals(input: RowSignalInput, now: number): RowSignal[] {
  const {
    verifyStatus,
    verifyOutput,
    budgetStage,
    rateLimitResetAt,
    conflictCount,
    prNumber,
    prStatus,
  } = input;
  const verifyDetail = verifyOutput ? { detail: verifyOutput } : {};
  const signals: RowSignal[] = [];

  if (verifyStatus === "fail") {
    signals.push({
      id: "verify",
      tone: "danger",
      text: "Verify failed",
      ...verifyDetail,
    });
  }
  if (budgetStage === "cap") {
    signals.push({
      id: "budget",
      tone: "danger",
      text: input.budgetParked
        ? "Budget cap hit, parked (no new work is fed; you can still type)"
        : "Budget cap hit",
    });
  }
  if (verifyStatus === "error") {
    signals.push({
      id: "verify",
      tone: "warn",
      text: "Verify could not run",
      ...verifyDetail,
    });
  }
  if (budgetStage === "warn80") {
    signals.push({
      id: "budget",
      tone: "warn",
      text: "At 80% of this session's budget",
    });
  }
  if (input.rateLimited) {
    const minutes =
      rateLimitResetAt != null && rateLimitResetAt > now
        ? Math.max(1, Math.round((rateLimitResetAt - now) / 60000))
        : null;
    signals.push({
      id: "rate-limit",
      tone: "warn",
      text:
        minutes == null
          ? "Rate limited"
          : `Rate limited, resets in about ${minutes}m`,
    });
  }
  if (conflictCount != null && conflictCount >= 2) {
    signals.push({
      id: "shared-checkout",
      tone: "warn",
      text: `${conflictCount} sessions share this working directory; their edits can overwrite each other. Run agents in separate git worktrees to isolate them`,
    });
  }
  if (verifyStatus === "pass") {
    signals.push({ id: "verify", tone: "info", text: "Verify passed" });
  }
  if (verifyStatus === "running") {
    signals.push({ id: "verify", tone: "info", text: "Verifying" });
  }
  if (prStatus) {
    signals.push({
      id: "pr",
      tone: "info",
      text:
        prNumber == null
          ? `Pull request: ${prStatus}`
          : `Pull request #${prNumber}: ${prStatus}`,
    });
  }
  if (input.isFork) {
    signals.push({ id: "fork", tone: "info", text: "Forked session" });
  }
  if (input.muted) {
    signals.push({ id: "muted", tone: "info", text: "Notifications muted" });
  }
  return signals;
}

/** Tone of the first signal (rowSignals puts the most severe first), or null. */
export function worstTone(signals: readonly RowSignal[]): RowSignalTone | null {
  return signals[0]?.tone ?? null;
}

export type RowStatus = "idle" | "running" | "waiting" | "error" | "dead";

/** "needs you" for waiting, "failed" for error, null otherwise (the row then shows the time). */
export function rowDetailLabel(
  status: RowStatus
): "needs you" | "failed" | null {
  if (status === "waiting") return "needs you";
  if (status === "error") return "failed";
  return null;
}

/**
 * "now" under 1 min, then "Nm", "Nh", "Nd" (under 7 days), else a local date.
 * `updatedAt` is SQLite's naive UTC "YYYY-MM-DD HH:MM:SS"; it is read as UTC.
 * The space becomes a "T" so the value is ISO 8601, which every browser parses
 * (the space form is not guaranteed to parse, and this label is always visible).
 * A value that already carries a zone (toISOString) is parsed as it is, as in
 * QuickSwitcher's parseDbTimestamp: a second "Z" would make it Invalid Date.
 */
export function formatRowTime(updatedAt: string, now: number): string {
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(updatedAt);
  const date = new Date(
    hasZone ? updatedAt : updatedAt.replace(" ", "T") + "Z"
  );
  const diffMins = Math.floor((now - date.getTime()) / 60000);

  // Compact single-token labels: the row is narrow, so dropping " ago" hands
  // those pixels back to the session name.
  if (diffMins < 1) return "now";
  if (diffMins < 60) return `${diffMins}m`;

  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h`;

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d`;

  return date.toLocaleDateString();
}

/** Words for the status, used in the row's title and accessible name. */
export function statusWords(status: RowStatus): string {
  switch (status) {
    case "running":
      return "running";
    case "waiting":
      return "needs you";
    case "error":
      return "failed";
    case "idle":
      return "idle";
    default:
      // dead, and anything unknown (the status dot draws both as stopped)
      return "stopped";
  }
}
