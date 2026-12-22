/**
 * Workflow-run worker sessions — exact server-owned launch identity (V3-05).
 *
 * A workflow worker is an internal session with role `workflow_worker` and a
 * canonical, hashed launch profile that pins it to ONE workflow run + step.
 * It never references an interactive conductor (`conductor_session_id` NULL).
 * Termination rebuilds the canonical profile from the row's immutable launch
 * fields and compares JSON + SHA-256 (mirroring lib/fleet/session-profile.ts),
 * so cleanup/cancel acts only on the exact session its run spawned.
 */

import { createHash } from "node:crypto";
import type { Session } from "@/lib/db";
import { isValidProviderId, sessionKey } from "@/lib/providers/registry";

export const WORKFLOW_SESSION_ROLE = "workflow_worker";

/** The run + step a workflow worker was spawned for. */
export interface WorkflowWorkerOwner {
  runId: string;
  stepId: string;
}

interface WorkflowSessionProfileInput extends WorkflowWorkerOwner {
  sessionId: string;
  backendKey: string | null;
  provider: string;
  model: string | null;
  approvalMode: string | null;
  workingDirectory: string;
  worktreePath: string | null;
  branchName: string | null;
  baseBranch: string | null;
  workerTask: string | null;
}

export interface WorkflowSessionProfileBinding {
  role: typeof WORKFLOW_SESSION_ROLE;
  profileJson: string;
  profileHash: string;
}

/**
 * Build the durable, run-specific profile for a workflow worker session. Only
 * launch identity is captured (the prompt is hashed); the canonical JSON and
 * its SHA-256 are what termination re-verifies.
 */
export function workflowWorkerProfile(
  input: WorkflowSessionProfileInput
): WorkflowSessionProfileBinding {
  const profileJson = JSON.stringify({
    version: 1,
    role: WORKFLOW_SESSION_ROLE,
    workflowRunId: input.runId,
    stepId: input.stepId,
    sessionId: input.sessionId,
    backendKey: input.backendKey,
    provider: input.provider,
    model: input.model,
    approvalMode: input.approvalMode,
    workingDirectory: input.workingDirectory,
    worktreePath: input.worktreePath,
    branchName: input.branchName,
    baseBranch: input.baseBranch,
    workerTaskHash:
      input.workerTask == null
        ? null
        : createHash("sha256").update(input.workerTask, "utf8").digest("hex"),
  });
  return {
    role: WORKFLOW_SESSION_ROLE,
    profileJson,
    profileHash: createHash("sha256").update(profileJson, "utf8").digest("hex"),
  };
}

function parseStoredWorkflowProfile(
  raw: string | null | undefined
): { stepId: unknown; workflowRunId: unknown } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as { stepId: unknown; workflowRunId: unknown };
  } catch {
    return null;
  }
}

/**
 * Validate the complete immutable identity of one server-owned workflow worker
 * for `expected.runId`. The caller supplies the run id (from the durable run
 * row) and the session id; the step id comes from the stored profile and is
 * re-bound into the rebuilt canonical JSON, so the SHA-256 over the whole
 * profile proves the row's launch fields, role, and run binding were not
 * altered after spawn. Any mismatch — or a session that is not a workflow
 * worker of this run — is an error string and the caller must NOT touch the
 * backend.
 */
export function workflowWorkerProfileError(
  session: Session | null | undefined,
  expected: { runId: string; sessionId: string }
): string | null {
  if (!session || session.id !== expected.sessionId) {
    return "Workflow worker session is missing";
  }
  if (session.session_role !== WORKFLOW_SESSION_ROLE) {
    return "Session is not a workflow worker";
  }
  if (
    !isValidProviderId(session.agent_type) ||
    session.agent_type === "shell"
  ) {
    return "Workflow session launch provider is invalid";
  }
  const stored = parseStoredWorkflowProfile(session.launch_profile_json);
  if (!stored) return "Workflow session launch profile is missing or malformed";
  const { stepId, workflowRunId } = stored;
  if (workflowRunId !== expected.runId) {
    return "Workflow session belongs to a different run";
  }
  if (typeof stepId !== "string" || !stepId) {
    return "Workflow session launch profile has no step id";
  }
  const backendKey = sessionKey({
    kind: "agent",
    provider: session.agent_type,
    id: session.id,
  });
  const binding = workflowWorkerProfile({
    runId: expected.runId,
    stepId,
    sessionId: session.id,
    backendKey,
    provider: session.agent_type,
    model: session.model?.trim() || null,
    approvalMode: session.approval_mode ?? null,
    workingDirectory: session.working_directory,
    worktreePath: session.worktree_path ?? null,
    branchName: session.branch_name ?? null,
    baseBranch: session.base_branch ?? null,
    workerTask: session.worker_task ?? null,
  });
  const matches =
    session.tmux_name === backendKey &&
    session.launch_profile_json === binding.profileJson &&
    session.launch_profile_hash === binding.profileHash;
  if (!matches) {
    return "Workflow session immutable launch profile does not match its owner";
  }
  return null;
}
