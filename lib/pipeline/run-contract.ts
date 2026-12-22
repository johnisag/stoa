/**
 * Durable workflow runs — the contract shared by the server run store, its
 * routes (API/MCP) and the designer UI. Pure types and tiny helpers only: no
 * node builtins, so client hooks can import it.
 */
import {
  SAME_FOR_ALL_DEFAULT,
  type ExecutionProfile,
} from "./generation-contract";
import { DEFAULT_EXECUTION_PROFILE } from "./generation-profiles";
import type { PipelineRun, RunStatus, StepStatus } from "./types";

/** `canceled` settles by an operator; `interrupted` by a restart reconciliation. */
export type WorkflowRunStatus = RunStatus | "canceled" | "interrupted";

export const WORKFLOW_RUN_TERMINAL_STATUSES: readonly WorkflowRunStatus[] = [
  "succeeded",
  "failed",
  "partial",
  "canceled",
  "interrupted",
];

export function isWorkflowRunTerminal(status: WorkflowRunStatus): boolean {
  return WORKFLOW_RUN_TERMINAL_STATUSES.includes(status);
}

export const WORKFLOW_STEP_STATUSES: readonly StepStatus[] = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "canceled",
] as const;

export type WorkflowStepCounts = Record<StepStatus, number>;

export function countWorkflowSteps(
  steps: Record<string, { status: StepStatus }>
): WorkflowStepCounts {
  const counts = Object.fromEntries(
    WORKFLOW_STEP_STATUSES.map((status) => [status, 0])
  ) as WorkflowStepCounts;
  for (const state of Object.values(steps)) {
    if (state.status in counts) counts[state.status] += 1;
  }
  return counts;
}

/**
 * One persisted run as the API returns it: the executor snapshot (so existing
 * `run.id` / `run.steps` consumers keep working) plus its lineage and the UTC
 * ISO storage timestamps.
 */
export interface WorkflowRunView extends PipelineRun {
  definitionId: string | null;
  definitionRevision: number | null;
  createdAtIso: string;
  updatedAtIso: string;
  endedAtIso: string | null;
}

/** List rows carry no snapshot, so a long history stays a bounded response. */
export interface WorkflowRunSummary {
  id: string;
  definitionId: string | null;
  definitionRevision: number | null;
  name: string;
  status: WorkflowRunStatus;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  steps: WorkflowStepCounts;
}

export const RUN_LIST_DEFAULT_LIMIT = 50;
export const RUN_LIST_MAX_LIMIT = 100;

export interface WorkflowRunListResponse {
  runs: WorkflowRunSummary[];
  /** Offset of the next page, or null when this page is the last one. */
  nextOffset: number | null;
}

/** Execution defaults saved with a definition. */
export interface WorkflowExecutionDefaults {
  /** Generation target and maximum concurrent workers. */
  agentCount: number;
  /** One harness/model selection populates both profiles (WF-010). */
  sameProfileForAll: boolean;
  conductor: ExecutionProfile;
  worker: ExecutionProfile;
}

export const AGENT_COUNT_MIN = 1;
export const AGENT_COUNT_MAX = 40;
export const AGENT_COUNT_DEFAULT = 4;

/** An integer in [AGENT_COUNT_MIN, AGENT_COUNT_MAX], else null. */
export function parseAgentCount(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return null;
  return raw >= AGENT_COUNT_MIN && raw <= AGENT_COUNT_MAX ? raw : null;
}

/** What a definition without stored defaults uses. */
export const DEFAULT_EXECUTION_DEFAULTS: WorkflowExecutionDefaults =
  Object.freeze({
    agentCount: AGENT_COUNT_DEFAULT,
    sameProfileForAll: SAME_FOR_ALL_DEFAULT,
    conductor: DEFAULT_EXECUTION_PROFILE,
    worker: DEFAULT_EXECUTION_PROFILE,
  });

/** The profile half of the defaults, with `agentCount` replaced. */
export function withAgentCount(
  defaults: WorkflowExecutionDefaults,
  agentCount: number
): WorkflowExecutionDefaults {
  return {
    agentCount,
    sameProfileForAll: defaults.sameProfileForAll,
    conductor: { ...defaults.conductor },
    worker: { ...defaults.worker },
  };
}

export const WORKFLOW_ERROR_CODES = [
  "INVALID_WORKFLOW",
  "REVISION_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
] as const;
export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

export interface WorkflowFieldError {
  stepId: string | null;
  message: string;
}
