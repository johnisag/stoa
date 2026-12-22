/**
 * Command Stoa — the inspect executor: READ-ONLY (MY-023, MY-005).
 *
 * Returns a small, bounded summary of one existing record from the canonical
 * read services: a session ROW with its stored status (never a transcript), a
 * workflow run's state with per-step statuses (never a worker log), or a saved
 * workflow's identity (name, revision, node count). Changes nothing; an
 * unknown id is NOT_FOUND. No filesystem, diff, or secret surface is added.
 */

import { getDb, queries, type Session } from "@/lib/db";
import { getSavedWorkflow } from "@/lib/saved-workflows";
import { getWorkflowRunView } from "@/lib/pipeline/start";
import type { StepStatus } from "@/lib/pipeline/types";
import type { InspectParams, InspectTarget } from "./actions";

export interface InspectedSession {
  id: string;
  name: string;
  /** The STORED status — an idle terminal is not proof of success (MY-005). */
  status: string;
  agentType: string;
  projectId: string | null;
  updatedAt: string;
}

export interface InspectedRun {
  id: string;
  name: string;
  status: string;
  definitionId: string | null;
  definitionRevision: number | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  /** Bounded step id → terminal/live status map (graphs are capped at 40). */
  steps: Record<string, StepStatus>;
}

export interface InspectedWorkflow {
  id: string;
  name: string;
  revision: number;
  nodeCount: number;
  updatedAt: string;
}

export type InspectResult =
  | {
      ok: true;
      target: InspectTarget;
      id: string;
      session?: InspectedSession;
      run?: InspectedRun;
      workflow?: InspectedWorkflow;
    }
  | { ok: false; code: "NOT_FOUND"; message: string };

/** Read-only bounded summary of one existing session/run/workflow. */
export function executeInspect(params: InspectParams): InspectResult {
  if (params.target === "session") {
    const row = queries.getSession(getDb()).get(params.id) as
      Session | undefined;
    if (!row) {
      return { ok: false, code: "NOT_FOUND", message: "no such session" };
    }
    return {
      ok: true,
      target: params.target,
      id: params.id,
      session: {
        id: row.id,
        name: row.name,
        status: row.status,
        agentType: row.agent_type,
        projectId: row.project_id ?? null,
        updatedAt: row.updated_at,
      },
    };
  }

  if (params.target === "run") {
    const view = getWorkflowRunView(params.id);
    if (!view) {
      return { ok: false, code: "NOT_FOUND", message: "no such run" };
    }
    const steps: Record<string, StepStatus> = {};
    for (const [stepId, state] of Object.entries(view.steps)) {
      steps[stepId] = state.status;
    }
    return {
      ok: true,
      target: params.target,
      id: params.id,
      run: {
        id: view.id,
        name: view.spec.name ?? "unknown run",
        status: view.status,
        definitionId: view.definitionId,
        definitionRevision: view.definitionRevision,
        createdAt: view.createdAtIso,
        updatedAt: view.updatedAtIso,
        endedAt: view.endedAtIso,
        steps,
      },
    };
  }

  const workflow = getSavedWorkflow(params.id);
  if (!workflow) {
    return { ok: false, code: "NOT_FOUND", message: "no such workflow" };
  }
  return {
    ok: true,
    target: params.target,
    id: params.id,
    workflow: {
      id: workflow.id,
      name: workflow.name,
      revision: workflow.revision,
      nodeCount: workflow.doc.nodes.length,
      updatedAt: workflow.updatedAt,
    },
  };
}
