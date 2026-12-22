/**
 * Shared fixtures for the Workflows UI tests (persistence, start intent, runs
 * view) — a saved row carrying the durable identity (revision + execution
 * defaults) that Start pins and every update sends.
 */
import {
  docFromSpec,
  type BuilderDoc,
  type SavedWorkflow,
} from "@/lib/pipeline/builder-model";
import type { PipelineSpec, PipelineStep } from "@/lib/pipeline/types";
import {
  DEFAULT_EXECUTION_DEFAULTS,
  withAgentCount,
  type WorkflowExecutionDefaults,
} from "@/lib/pipeline/run-contract";

/** The default profiles with the given agent count. */
export function defaults(
  agentCount = DEFAULT_EXECUTION_DEFAULTS.agentCount
): WorkflowExecutionDefaults {
  return withAgentCount(DEFAULT_EXECUTION_DEFAULTS, agentCount);
}

export function step(id: string, dependsOn?: string[]): PipelineStep {
  return {
    id,
    agent: "claude",
    task: `do ${id}`,
    ...(dependsOn ? { dependsOn } : {}),
  };
}

export function docWith(...steps: PipelineStep[]): BuilderDoc {
  return docFromSpec({
    name: "wf",
    workingDirectory: "/repo",
    steps,
  } as PipelineSpec);
}

export function savedRow(over: Partial<SavedWorkflow> = {}): SavedWorkflow {
  return {
    id: "saved-1",
    name: "wf",
    doc: docWith(step("a")),
    history: [],
    revision: 1,
    executionDefaults: defaults(),
    sourceManifest: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}
