/**
 * Pure, I/O-free helpers for the visual workflow builder (WorkflowBuilder).
 *
 * Extracted verbatim from WorkflowBuilder.tsx so the builder shell stays small
 * and these small functions are unit-testable in isolation. NO behavior change —
 * every function is identical to its former inline definition.
 */
import {
  addStep,
  nextAutoPosition,
  serializeBuilderDoc,
  type BuilderDoc,
} from "@/lib/pipeline/builder-model";
import type { PipelineStep } from "@/lib/pipeline/types";
import type { StoaWorktree } from "@/data/worktrees/queries";

const EMPTY_DOC: BuilderDoc = {
  name: "My workflow",
  workingDirectory: "~/my-project",
  nodes: [],
  notes: [],
};

/** A new blank canvas: exactly one empty agent node at the first grid slot —
 * no sample role, no prewritten prompt. */
export function blankCanvasDoc(): BuilderDoc {
  const { x, y } = nextAutoPosition(EMPTY_DOC);
  return addStep(EMPTY_DOC, x, y);
}

/** Format a stored ISO timestamp for display, falling back to the raw string
 * (rather than "Invalid Date") if a hand-edited/legacy row holds garbage. */
export function formatSnapshotTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function worktreeBaseName(p: string) {
  return p.split(/[/\\]/).filter(Boolean).pop() || p;
}

export function worktreeLabel(w: StoaWorktree) {
  return `${w.branch || worktreeBaseName(w.path)}${w.attached ? " (in use)" : ""}`;
}

export function availableWorktrees(
  doc: BuilderDoc,
  worktrees: StoaWorktree[],
  projectDir?: string
): StoaWorktree[] {
  // When a project is selected, only show worktrees that belong to the same repo.
  if (!doc.projectId) return worktrees;
  const base = projectDir || doc.workingDirectory;
  return worktrees.filter((w) => w.projectId === base);
}

export type PastePreview =
  | { ok: null; count: number; name: string }
  | { ok: false; count: number; name: string }
  | { ok: true; count: number; name: string };

/** Aggregate a doc's steps into "2 × claude, 1 × codex (model)" worker-profile
 * groups for the Start review (per-node model overrides read inline). Pure. */
export function summarizeWorkerProfiles(doc: BuilderDoc): string {
  const counts = new Map<string, number>();
  for (const n of doc.nodes) {
    const key = n.step.model
      ? `${n.step.agent} (${n.step.model})`
      : n.step.agent;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.size === 0) return "No steps yet.";
  return [...counts.entries()].map(([k, c]) => `${c} × ${k}`).join(", ");
}

/** The Start review's base/worktree behavior line: the runtime default (new
 * worktrees off base branch "main") plus any shared-policy nodes. Pure. */
export function worktreeBehaviorText(doc: BuilderDoc): string {
  const shared = doc.nodes.filter(
    (n) => n.step.worktreePolicy === "shared"
  ).length;
  const base = "New worktrees branch off the base branch (main).";
  if (shared === 0) return `${base} Every step gets its own worktree.`;
  return `${base} ${shared} step${shared === 1 ? "" : "s"} share one workflow worktree and run one at a time.`;
}

/**
 * Nodes carrying a per-node launch override against the shared worker profile:
 * an explicit model, or a harness different from the profile's (WF-013 — the
 * same-for-all confirmation lists exactly these). Pure.
 */
export function nodesWithWorkerOverrides(
  doc: BuilderDoc,
  workerAgent: string
): BuilderDoc["nodes"] {
  return doc.nodes.filter(
    (n) => !!n.step.model || n.step.agent !== workerAgent
  );
}

/** Reset the given nodes to the shared worker profile (model dropped). Pure. */
export function clearWorkerOverrides(
  doc: BuilderDoc,
  ids: readonly string[],
  workerAgent: string
): BuilderDoc {
  const idsSet = new Set(ids);
  const agent = workerAgent as PipelineStep["agent"];
  return {
    ...doc,
    nodes: doc.nodes.map((n) =>
      idsSet.has(n.step.id)
        ? { ...n, step: { ...n.step, agent, model: undefined } }
        : n
    ),
  };
}

/** WF-028's canvas fingerprint: the committed source plus the saved revision. */
export function canvasFingerprint(
  committedDoc: BuilderDoc,
  savedRevision: number | null
): string {
  return `${savedRevision ?? "draft"}:${serializeBuilderDoc(committedDoc)}`;
}

/** "64 KB" style sizes for the manifest preview (round, human). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
