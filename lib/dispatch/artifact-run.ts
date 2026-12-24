/**
 * Shared runtime state machine for worktree-artifact runs (planner + survey).
 *
 * Both kinds spawn one worker in a throwaway worktree and poll a JSON-marked
 * artifact file from disk (no DB table — transient, in-memory). Records live in
 * separate per-kind maps so a plan run and a survey run can NEVER collide, block,
 * or clean each other up — even if they somehow shared an id. Prompts, parsers,
 * artifact names and spawn-failure policies stay in the planner/maintainer
 * adapters; only the run registry, poller and cleanup live here.
 */

import { readFile } from "fs/promises";
import { join } from "path";
import { getDb, queries, type Session } from "../db";
import { getSessionBackend } from "../session-backend";
import { deleteWorktree } from "../worktrees";

export type ArtifactRunKind = "plan" | "survey";

export interface ArtifactRunRecord {
  repoId: string;
  sessionName: string;
  sessionId: string | null;
  worktreePath: string;
  projectPath: string;
  /** Artifact filename inside worktreePath ("PLAN.md" or a per-run SURVEY-<id>.md). */
  artifactName: string;
  /** Set to a terminal failure reason when a planner worker failed to spawn (the
   * worktree is already reclaimed). Makes the poller report "failed" before
   * liveness instead of spinning forever on a null sessionId. */
  failed?: string;
}

// Partitioned by kind: every operation touches only its kind's map.
const runs: Record<ArtifactRunKind, Map<string, ArtifactRunRecord>> = {
  plan: new Map(),
  survey: new Map(),
};

export function getArtifactRun(
  kind: ArtifactRunKind,
  id: string
): ArtifactRunRecord | undefined {
  return runs[kind].get(id);
}

export function putArtifactRun(
  kind: ArtifactRunKind,
  id: string,
  run: ArtifactRunRecord
): void {
  runs[kind].set(id, run);
}

/** Drop a record WITHOUT killing its session or deleting its worktree. */
export function removeArtifactRun(kind: ArtifactRunKind, id: string): void {
  runs[kind].delete(id);
}

export function listArtifactRuns(kind: ArtifactRunKind): ArtifactRunRecord[] {
  return [...runs[kind].values()];
}

export function hasArtifactRunForRepo(
  kind: ArtifactRunKind,
  repoId: string
): boolean {
  for (const run of runs[kind].values()) {
    if (run.repoId === repoId) return true;
  }
  return false;
}

export function trackedArtifactIds(kind: ArtifactRunKind): string[] {
  return [...runs[kind].keys()];
}

export type ArtifactParseResult<T> =
  { ok: true; tasks: T[] } | { ok: false; error: string };

export type ArtifactPollResult<T> =
  | { status: "unknown" }
  | { status: "running" }
  | { status: "ready"; repoId: string; tasks: T[] }
  | { status: "failed"; repoId: string; error: string };

/** Liveness via the session's BACKEND key (`tmux_name`), NOT the human display
 * name (`sessionName`), which `backend.list()` never returns. Pure. */
export function isArtifactSessionAlive(
  backendNames: Set<string>,
  session: Session | undefined
): boolean {
  return !!session && backendNames.has(session.tmux_name);
}

/** Poll an artifact run: terminal planner failure wins; otherwise read artifact →
 * parse → ready; liveness via backend tmux_name + DB session row (list() errors
 * mean "running"); one final artifact re-read after dead-session detection. */
export async function pollArtifactRun<T>(
  kind: ArtifactRunKind,
  id: string,
  parse: (text: string) => ArtifactParseResult<T>
): Promise<ArtifactPollResult<T>> {
  const run = runs[kind].get(id);
  if (!run) return { status: "unknown" };

  if (run.failed) {
    return { status: "failed", repoId: run.repoId, error: run.failed };
  }

  const readParsed = async (): Promise<ArtifactParseResult<T>> => {
    let text = "";
    try {
      text = await readFile(join(run.worktreePath, run.artifactName), "utf-8");
    } catch {
      text = "";
    }
    return text ? parse(text) : { ok: false, error: "" };
  };

  const parsed = await readParsed();
  if (parsed.ok) {
    return { status: "ready", repoId: run.repoId, tasks: parsed.tasks };
  }

  if (!run.sessionId) return { status: "running" }; // mid-spawn (id not recorded yet)
  let alive: boolean;
  try {
    const names = new Set(await getSessionBackend().list());
    const session = queries.getSession(getDb()).get(run.sessionId) as
      Session | undefined;
    alive = isArtifactSessionAlive(names, session);
  } catch {
    return { status: "running" }; // can't enumerate → never risk a false reap
  }
  if (alive) return { status: "running" };

  // Dead session with no valid artifact — re-read once in case it wrote-then-exited
  // between our read and this check (TOCTOU); otherwise give up.
  const final = await readParsed();
  return final.ok
    ? { status: "ready", repoId: run.repoId, tasks: final.tasks }
    : {
        status: "failed",
        repoId: run.repoId,
        error:
          final.error ||
          parsed.error ||
          "the planner finished without writing a valid plan",
      };
}

/** Reclaim a run's worktree + kill its session, and drop it. Idempotent. Deletes
 * the record from its kind's map FIRST, then kills the session (by tmux_name),
 * then deletes the worktree — all best effort after the map delete. */
export async function cleanupArtifactRun(
  kind: ArtifactRunKind,
  id: string
): Promise<void> {
  const run = runs[kind].get(id);
  if (!run) return;
  runs[kind].delete(id);
  try {
    if (run.sessionId) {
      const s = queries.getSession(getDb()).get(run.sessionId) as
        Session | undefined;
      if (s) await getSessionBackend().kill(s.tmux_name);
    }
  } catch {
    // best effort
  }
  try {
    await deleteWorktree(run.worktreePath, run.projectPath, true);
  } catch {
    // best effort — a leaked worktree is recoverable, a crash here isn't worth it
  }
}
