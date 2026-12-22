/**
 * V3-07 command actions: the four new workflow actions' validators and
 * executors, plus the digest properties they are confirmed against (MY-021).
 *
 * Digest: equal for the same params in any key order; a material edit to ANY
 * field of ANY action changes it. Executors run against a real in-memory
 * SQLite (real schema + migrations + queries, getDb()/db mocked to point at
 * it); the generation service and the pipeline start are mocked — no agent
 * CLI, no network, no worker spawn.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => state.db,
    get db() {
      return state.db;
    },
  };
});

// projects.ts uses the module-level `db` singleton — redirect it too.
vi.mock("@/lib/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects")>();
  return {
    ...actual,
    getProject: (id: string) => {
      const db = state.db as InstanceType<typeof Database>;
      const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
        Record<string, unknown> | undefined;
      if (!row) return undefined;
      return {
        id: row.id as string,
        name: row.name as string,
        working_directory: row.working_directory as string,
        default_model: row.default_model as string | null,
        agent_type: row.agent_type as string,
      };
    },
    getAllProjects: () => {
      const db = state.db as InstanceType<typeof Database>;
      return db.prepare("SELECT * FROM projects").all() as Array<
        Record<string, unknown>
      >;
    },
  };
});

const startState = vi.hoisted(() => ({
  startPipeline: vi.fn(),
  getWorkflowRunView: vi.fn(),
}));
vi.mock("@/lib/pipeline/start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pipeline/start")>();
  return {
    ...actual,
    startPipeline: startState.startPipeline,
    getWorkflowRunView: startState.getWorkflowRunView,
  };
});

const genState = vi.hoisted(() => ({ generateWorkflow: vi.fn() }));
vi.mock("@/lib/command/generate-workflow", () => ({
  generateWorkflow: genState.generateWorkflow,
  GENERATION_TIMEOUT_MS: 120_000,
}));

import { queries } from "@/lib/db";
import {
  validateProposal,
  validatePlan,
  describeProposal,
  type SaveWorkflowDraftParams,
  type GenerateWorkflowParams,
  type StartWorkflowParams,
  type InspectParams,
} from "@/lib/command/actions";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { planDigest } from "@/lib/command/approval";
import { executeSaveWorkflowDraft } from "@/lib/command/save-workflow-draft";
import { executeGenerateWorkflow } from "@/lib/command/generate-workflow-action";
import { executeStartWorkflow } from "@/lib/command/start-workflow";
import { WorkflowConflictError } from "@/lib/pipeline/start";
import { executeInspect } from "@/lib/command/inspect";
import { createSavedWorkflow } from "@/lib/saved-workflows";
import {
  DEFAULT_EXECUTION_DEFAULTS,
  withAgentCount,
} from "@/lib/pipeline/run-contract";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";

function db() {
  return state.db as InstanceType<typeof Database>;
}

const PROJECT = {
  id: "proj_test",
  name: "the-grid",
  working_directory: "~/work/the-grid",
  default_model: "sonnet" as string | null,
};

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  state.db = memory;
});

beforeEach(() => {
  db().exec(
    "DELETE FROM sessions; DELETE FROM saved_workflows; DELETE FROM projects;"
  );
  queries
    .createProject(db())
    .run(
      PROJECT.id,
      PROJECT.name,
      PROJECT.working_directory,
      "claude",
      PROJECT.default_model,
      null,
      1
    );
  startState.startPipeline.mockReset();
  startState.getWorkflowRunView.mockReset();
  genState.generateWorkflow.mockReset();
});

// ─── digest properties (MY-021) ───────────────────────────────────────────────

function digestOf(action: string, raw: Record<string, unknown>): string {
  const res = validateProposal({ action, params: raw });
  if (!res.ok) throw new Error(`fixture invalid: ${res.reason}`);
  return proposalDigest(res.proposal.action, res.proposal.params);
}

const CREATE_BASE: Record<string, unknown> = {
  projectId: "p",
  agentType: "claude",
  model: "opus",
  name: "Fix bug",
  initialPrompt: "go",
};

const DESIGN = {
  spec: {
    name: "d",
    steps: [{ id: "a", role: "researcher", task: "look" }],
  },
};

const DEFAULTS = {
  agentCount: 1,
  sameProfileForAll: true,
  conductor: { agent: "claude", model: null },
  worker: { agent: "claude", model: null },
};

const SAVE_BASE: Record<string, unknown> = {
  name: "Draft",
  projectId: PROJECT.id,
  design: DESIGN,
  executionDefaults: DEFAULTS,
};

const GEN_BASE: Record<string, unknown> = {
  projectId: PROJECT.id,
  source: { kind: "file", path: "specs.md" },
  summary: "build it",
  agentCount: 1,
  sameProfileForAll: true,
  conductor: { agent: "claude", model: null },
  worker: { agent: "claude", model: null },
  draftId: "draft-12345678",
  generationId: "gen-12345678",
};

describe("proposalDigest — confirmation binding (MY-021)", () => {
  it("is equal for the same params in any key order", () => {
    const a = digestOf("create_session", {
      projectId: "p",
      agentType: "claude",
      name: "x",
    });
    const b = digestOf("create_session", {
      name: "x",
      agentType: "claude",
      projectId: "p",
    });
    expect(a).toBe(b);
  });

  const cases: Array<{
    action: string;
    base: Record<string, unknown>;
    edits: Record<string, unknown>[];
  }> = [
    {
      action: "create_session",
      base: CREATE_BASE,
      edits: [
        { ...CREATE_BASE, projectId: "p2" },
        { ...CREATE_BASE, agentType: "codex" },
        { ...CREATE_BASE, model: "sonnet" },
        { ...CREATE_BASE, name: "Other" },
        { ...CREATE_BASE, initialPrompt: "stop" },
      ],
    },
    {
      action: "dispatch_issue",
      base: { repoId: "r", title: "t", body: "b" },
      edits: [
        { repoId: "r2", title: "t", body: "b" },
        { repoId: "r", title: "other", body: "b" },
        { repoId: "r", title: "t", body: "changed" },
      ],
    },
    {
      action: "open_view",
      base: { view: "analytics" },
      edits: [{ view: "dispatch" }],
    },
    {
      action: "list_sessions",
      base: { status: "running" },
      edits: [{ status: "idle" }, {}],
    },
    {
      action: "best_of_n",
      base: { task: "t", n: 2, projectId: "p", conductorSessionId: "c" },
      edits: [
        { task: "changed", n: 2, projectId: "p", conductorSessionId: "c" },
        { task: "t", n: 3, projectId: "p", conductorSessionId: "c" },
        { task: "t", n: 2, projectId: "p2", conductorSessionId: "c" },
        { task: "t", n: 2, projectId: "p", conductorSessionId: "c2" },
      ],
    },
    {
      action: "save_workflow_draft",
      base: SAVE_BASE,
      edits: [
        { ...SAVE_BASE, name: "Draft 2" },
        {
          ...SAVE_BASE,
          design: {
            spec: {
              name: "d",
              steps: [{ id: "a", role: "researcher", task: "CHANGED" }],
            },
          },
        },
        { ...SAVE_BASE, projectId: "p2" },
        {
          ...SAVE_BASE,
          executionDefaults: { ...DEFAULTS, agentCount: 2 },
        },
        {
          ...SAVE_BASE,
          executionDefaults: { ...DEFAULTS, sameProfileForAll: false },
        },
        {
          ...SAVE_BASE,
          executionDefaults: {
            ...DEFAULTS,
            conductor: { agent: "claude", model: "opus" },
          },
        },
        {
          ...SAVE_BASE,
          executionDefaults: {
            ...DEFAULTS,
            worker: { agent: "codex", model: null },
          },
        },
        { ...SAVE_BASE, workflowId: "wf-1", expectedRevision: 1 },
      ],
    },
    {
      action: "generate_workflow",
      base: GEN_BASE,
      edits: [
        { ...GEN_BASE, projectId: "p2" },
        { ...GEN_BASE, source: { kind: "folder", path: "specs.md" } },
        { ...GEN_BASE, source: { kind: "file", path: "other.md" } },
        { ...GEN_BASE, summary: "changed" },
        { ...GEN_BASE, agentCount: 2 },
        { ...GEN_BASE, sameProfileForAll: false },
        { ...GEN_BASE, conductor: { agent: "codex", model: null } },
        { ...GEN_BASE, worker: { agent: "codex", model: null } },
        { ...GEN_BASE, draftId: "draft-99999999" },
        { ...GEN_BASE, generationId: "gen-99999999" },
      ],
    },
    {
      action: "start_workflow",
      base: { workflowId: "wf", revision: 3, idempotencyKey: "k" },
      edits: [
        { workflowId: "wf2", revision: 3, idempotencyKey: "k" },
        { workflowId: "wf", revision: 4, idempotencyKey: "k" },
        { workflowId: "wf", revision: 3 },
      ],
    },
    {
      action: "inspect",
      base: { target: "session", id: "s1" },
      edits: [
        { target: "run", id: "s1" },
        { target: "session", id: "s2" },
      ],
    },
  ];

  it("changes on every material edit (each field of each action)", () => {
    for (const { action, base, edits } of cases) {
      const baseDigest = digestOf(action, base);
      for (const edit of edits) {
        const edited = digestOf(action, edit);
        expect(
          edited,
          `${action} digest must change when ${JSON.stringify(
            diffKeys(base, edit)
          )} changes`
        ).not.toBe(baseDigest);
      }
    }
  });

  it("gives a plan its own digest over { name, steps } (order-insensitive)", () => {
    const plan = {
      kind: "plan",
      name: "P",
      steps: [
        {
          stepId: "s1",
          description: "a",
          action: "create_session",
          params: { projectId: "p", agentType: "claude" },
        },
        {
          stepId: "s2",
          description: "b",
          action: "dispatch_issue",
          params: { repoId: "r", title: "t" },
        },
      ],
    };
    const v1 = validatePlan(plan);
    const v2 = validatePlan({ ...plan, steps: [...plan.steps].reverse() });
    expect(v1.ok && v2.ok).toBe(true);
    if (!v1.ok || !v2.ok) return;
    // The plan's steps are ordered — a reordered plan is a DIFFERENT plan.
    expect(planDigest(v1.name, v1.steps)).not.toBe(
      planDigest(v2.name, v2.steps)
    );
    // But the same plan validates to the same digest every time.
    expect(planDigest(v1.name, v1.steps)).toBe(
      planDigest(
        v1.name,
        v1.steps.map((s) => ({ ...s }))
      )
    );
    // A renamed plan invalidates the confirmation.
    expect(planDigest("P2", v1.steps)).not.toBe(planDigest(v1.name, v1.steps));
  });
});

function diffKeys(
  a: Record<string, unknown>,
  b: Record<string, unknown>
): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

// ─── validator matrices for the new actions ──────────────────────────────────

describe("validateProposal — save_workflow_draft matrix", () => {
  it("accepts a create shape and a revision shape", () => {
    expect(
      validateProposal({ action: "save_workflow_draft", params: SAVE_BASE }).ok
    ).toBe(true);
    expect(
      validateProposal({
        action: "save_workflow_draft",
        params: { ...SAVE_BASE, workflowId: "wf-1", expectedRevision: 3 },
      }).ok
    ).toBe(true);
  });

  it("rejects a missing name, project, design, or defaults", () => {
    const bad: Record<string, unknown>[] = [
      { ...SAVE_BASE, name: "   " },
      { ...SAVE_BASE, projectId: "" },
      { ...SAVE_BASE, projectId: undefined },
      { ...SAVE_BASE, design: "nope" },
      { ...SAVE_BASE, design: [DESIGN] },
      { ...SAVE_BASE, design: null },
      { ...SAVE_BASE, executionDefaults: undefined },
      {
        ...SAVE_BASE,
        executionDefaults: { ...DEFAULTS, agentCount: 0 },
      },
      {
        ...SAVE_BASE,
        executionDefaults: { ...DEFAULTS, agentCount: 41 },
      },
      {
        ...SAVE_BASE,
        executionDefaults: { ...DEFAULTS, sameProfileForAll: "yes" },
      },
      {
        ...SAVE_BASE,
        executionDefaults: { ...DEFAULTS, conductor: { model: null } },
      },
    ];
    for (const params of bad) {
      expect(
        validateProposal({ action: "save_workflow_draft", params }).ok
      ).toBe(false);
    }
  });

  it("requires a positive expectedRevision whenever a workflowId is given", () => {
    expect(
      validateProposal({
        action: "save_workflow_draft",
        params: { ...SAVE_BASE, workflowId: "wf-1" },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "save_workflow_draft",
        params: { ...SAVE_BASE, workflowId: "wf-1", expectedRevision: 0 },
      }).ok
    ).toBe(false);
  });
});

describe("validateProposal — generate_workflow matrix", () => {
  it("accepts file and folder sources with a summary or without", () => {
    expect(
      validateProposal({ action: "generate_workflow", params: GEN_BASE }).ok
    ).toBe(true);
    const noSummary = { ...GEN_BASE };
    delete noSummary.summary;
    expect(
      validateProposal({ action: "generate_workflow", params: noSummary }).ok
    ).toBe(true);
    expect(
      validateProposal({
        action: "generate_workflow",
        params: { ...GEN_BASE, source: { kind: "folder", path: "docs/specs" } },
      }).ok
    ).toBe(true);
  });

  it("rejects bad ids, sources, and profiles", () => {
    const bad: Record<string, unknown>[] = [
      { ...GEN_BASE, draftId: "short" },
      { ...GEN_BASE, generationId: undefined },
      { ...GEN_BASE, source: { kind: "url", path: "x" } },
      { ...GEN_BASE, source: { kind: "file", path: "" } },
      { ...GEN_BASE, source: undefined },
      { ...GEN_BASE, agentCount: "2" },
      { ...GEN_BASE, conductor: { model: null } },
      { ...GEN_BASE, projectId: undefined },
    ];
    for (const params of bad) {
      expect(validateProposal({ action: "generate_workflow", params }).ok).toBe(
        false
      );
    }
  });
});

describe("validateProposal — start_workflow and inspect matrices", () => {
  it("start_workflow: accepts with/without an idempotency key", () => {
    const res = validateProposal({
      action: "start_workflow",
      params: { workflowId: "wf", revision: 2 },
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.proposal.action === "start_workflow") {
      expect(res.proposal.params.idempotencyKey).toBeUndefined();
    }
  });

  it("start_workflow: fails closed on a bad revision or workflow", () => {
    for (const params of [
      { workflowId: "wf", revision: 0 },
      { workflowId: "wf", revision: "2" },
      { workflowId: "", revision: 2 },
      { revision: 2 },
    ]) {
      expect(validateProposal({ action: "start_workflow", params }).ok).toBe(
        false
      );
    }
  });

  it("inspect: only the three known targets, and an id is required", () => {
    for (const target of ["session", "run", "workflow"]) {
      expect(
        validateProposal({ action: "inspect", params: { target, id: "x" } }).ok
      ).toBe(true);
    }
    for (const params of [
      { target: "transcript", id: "x" },
      { target: "session" },
      { target: "run", id: "  " },
    ]) {
      expect(validateProposal({ action: "inspect", params }).ok).toBe(false);
    }
  });

  it("still refuses anything off the allowlist", () => {
    expect(
      validateProposal({ action: "delete_session", params: { id: "s" } }).ok
    ).toBe(false);
  });
});

describe("describeProposal — the new actions", () => {
  it("describes save (create), revise, generate, start, and inspect", () => {
    const save = validateProposal({
      action: "save_workflow_draft",
      params: SAVE_BASE,
    });
    expect(save.ok && describeProposal(save.proposal, "the-grid")).toContain(
      "draft"
    );
    const revise = validateProposal({
      action: "save_workflow_draft",
      params: { ...SAVE_BASE, workflowId: "wf-1", expectedRevision: 2 },
    });
    const reviseText = revise.ok ? describeProposal(revise.proposal, "") : "";
    expect(reviseText).toContain("Revise");
    expect(reviseText).toContain("2");
    const gen = validateProposal({
      action: "generate_workflow",
      params: GEN_BASE,
    });
    expect(gen.ok && describeProposal(gen.proposal, "the-grid")).toContain(
      "specs.md"
    );
    const start = validateProposal({
      action: "start_workflow",
      params: { workflowId: "wf", revision: 4 },
    });
    const startText = start.ok
      ? describeProposal(start.proposal, "Ship it")
      : "";
    expect(startText).toContain("Start");
    expect(startText).toContain("4");
    const inspect = validateProposal({
      action: "inspect",
      params: { target: "session", id: "s-1" },
    });
    const inspectText = inspect.ok
      ? describeProposal(inspect.proposal, "")
      : "";
    expect(inspectText).toContain("read-only");
  });
});

// ─── save_workflow_draft executor ─────────────────────────────────────────────

describe("executeSaveWorkflowDraft", () => {
  const params = (): SaveWorkflowDraftParams => {
    const res = validateProposal({
      action: "save_workflow_draft",
      params: SAVE_BASE,
    });
    if (!res.ok || res.proposal.action !== "save_workflow_draft") {
      throw new Error("fixture invalid");
    }
    return res.proposal.params;
  };

  it("creates a draft with the trusted worker profile and the project dir", () => {
    const result = executeSaveWorkflowDraft(params());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.name).toBe("Draft");
    expect(result.revision).toBe(1);
    expect(result.nodeCount).toBe(1);
    expect(result.changeSummary).toContain("created");
    const saved = queries
      .getSavedWorkflow(db())
      .get(result.workflowId) as Record<string, unknown>;
    expect(saved).toBeTruthy();
    const doc = JSON.parse(saved.builder_doc as string) as BuilderDoc;
    expect(doc.workingDirectory).toContain("the-grid"); // server-resolved
    expect(doc.projectId).toBe(PROJECT.id);
    // The design's role never selects the agent: the trusted profile does.
    expect(doc.nodes[0].step.agent).toBe("claude");
  });

  it("revises with the expectedRevision and bumps on a material change", () => {
    const created = executeSaveWorkflowDraft(params());
    if (!created.ok) throw new Error("create failed");
    const revisedDesign = {
      spec: {
        name: "d",
        steps: [{ id: "a", role: "researcher", task: "look HARDER" }],
      },
    };
    const res = validateProposal({
      action: "save_workflow_draft",
      params: {
        ...SAVE_BASE,
        design: revisedDesign,
        workflowId: created.workflowId,
        expectedRevision: 1,
      },
    });
    if (!res.ok || res.proposal.action !== "save_workflow_draft") {
      throw new Error("fixture invalid");
    }
    const revised = executeSaveWorkflowDraft(res.proposal.params);
    expect(revised.ok).toBe(true);
    if (!revised.ok) return;
    expect(revised.revision).toBeGreaterThan(1);
    expect(revised.changeSummary).toContain("revised");
  });

  it("refuses a stale expectedRevision with 409 naming the current revision", () => {
    const created = executeSaveWorkflowDraft(params());
    if (!created.ok) throw new Error("create failed");
    const res = validateProposal({
      action: "save_workflow_draft",
      params: {
        ...SAVE_BASE,
        workflowId: created.workflowId,
        expectedRevision: 99,
      },
    });
    if (!res.ok || res.proposal.action !== "save_workflow_draft") {
      throw new Error("fixture invalid");
    }
    const result = executeSaveWorkflowDraft(res.proposal.params);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("REVISION_CONFLICT");
      expect(result.current?.revision).toBe(1);
    }
  });

  it("refuses an unknown workflowId, an invalid design, and untrusted defaults", () => {
    const res = validateProposal({
      action: "save_workflow_draft",
      params: { ...SAVE_BASE, workflowId: "nope", expectedRevision: 1 },
    });
    if (!res.ok || res.proposal.action !== "save_workflow_draft") {
      throw new Error("fixture invalid");
    }
    expect(executeSaveWorkflowDraft(res.proposal.params).ok).toBe(false);

    // Design with the wrong step count for the requested agentCount.
    const badDesign = validateProposal({
      action: "save_workflow_draft",
      params: {
        ...SAVE_BASE,
        executionDefaults: { ...DEFAULTS, agentCount: 3 },
      },
    });
    if (!badDesign.ok || badDesign.proposal.action !== "save_workflow_draft") {
      throw new Error("fixture invalid");
    }
    const bad = executeSaveWorkflowDraft(badDesign.proposal.params);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe("INVALID_DESIGN");

    // A foreign worker harness never becomes executable.
    const untrusted = validateProposal({
      action: "save_workflow_draft",
      params: {
        ...SAVE_BASE,
        executionDefaults: {
          ...DEFAULTS,
          worker: { agent: "not-a-harness", model: null },
        },
      },
    });
    if (!untrusted.ok || untrusted.proposal.action !== "save_workflow_draft") {
      throw new Error("fixture invalid");
    }
    const refused = executeSaveWorkflowDraft(untrusted.proposal.params);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("INVALID_DEFAULTS");
  });

  it("never starts a run (no pipeline start, no run id)", () => {
    const result = executeSaveWorkflowDraft(params());
    expect(result.ok).toBe(true);
    expect(startState.startPipeline).not.toHaveBeenCalled();
    if (result.ok) expect("runId" in result).toBe(false);
  });
});

// ─── generate_workflow executor ───────────────────────────────────────────────

describe("executeGenerateWorkflow", () => {
  const params = (): GenerateWorkflowParams => {
    const res = validateProposal({
      action: "generate_workflow",
      params: GEN_BASE,
    });
    if (!res.ok || res.proposal.action !== "generate_workflow") {
      throw new Error("fixture invalid");
    }
    return res.proposal.params;
  };

  it("returns the draft, defaults, manifest digest, and warnings — never a run id", async () => {
    genState.generateWorkflow.mockResolvedValue({
      ok: true,
      durationMs: 5,
      response: {
        doc: {
          name: "d",
          workingDirectory: "~/work/the-grid",
          projectId: PROJECT.id,
          nodes: [],
          notes: [],
        },
        executionDefaults: withAgentCount(DEFAULT_EXECUTION_DEFAULTS, 1),
        manifest: {
          digest: "a".repeat(64),
          files: [],
          totalBytes: 0,
          ignoredCount: 0,
        },
        generationId: "gen-12345678",
        warnings: ["ignored 1 file"],
      },
    });
    const result = await executeGenerateWorkflow(params());
    expect(result.ok).toBe(true);
    expect(startState.startPipeline).not.toHaveBeenCalled(); // starts nothing
    if (!result.ok) return;
    expect(result.manifestDigest).toBe("a".repeat(64));
    expect(result.generationId).toBe("gen-12345678");
    expect(result.warnings).toEqual(["ignored 1 file"]);
    expect("runId" in result).toBe(false);
    // The request reached the generation service with trusted profiles.
    expect(genState.generateWorkflow).toHaveBeenCalledTimes(1);
    const request = genState.generateWorkflow.mock.calls[0][0];
    expect(request.conductor).toEqual({ agent: "claude", model: null });
    expect(request.summary).toBe("build it");
  });

  it("refuses a foreign harness without calling the generation service", async () => {
    const res = validateProposal({
      action: "generate_workflow",
      params: {
        ...GEN_BASE,
        conductor: { agent: "not-a-harness", model: null },
      },
    });
    if (!res.ok || res.proposal.action !== "generate_workflow") {
      throw new Error("fixture invalid");
    }
    const result = await executeGenerateWorkflow(res.proposal.params);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("INVALID_REQUEST");
    expect(genState.generateWorkflow).not.toHaveBeenCalled();
    expect(startState.startPipeline).not.toHaveBeenCalled();
  });

  it("maps the generation service's typed failures through unchanged", async () => {
    genState.generateWorkflow.mockResolvedValue({
      ok: false,
      code: "INVALID_GENERATION_OUTPUT",
      message: "the conductor reply was not a workflow design",
      fields: [{ stepId: null, message: "bad" }],
    });
    const result = await executeGenerateWorkflow(params());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INVALID_GENERATION_OUTPUT");
      expect(result.fields).toHaveLength(1);
    }
    expect(startState.startPipeline).not.toHaveBeenCalled();
  });
});

// ─── start_workflow executor ──────────────────────────────────────────────────

describe("executeStartWorkflow", () => {
  function seedWorkflow(name = "Ship it"): {
    id: string;
    revision: number;
  } {
    const doc: BuilderDoc = {
      name,
      workingDirectory: "~/work/the-grid",
      projectId: PROJECT.id,
      nodes: [
        { step: { id: "a", agent: "claude", task: "do a" }, x: 16, y: 16 },
        {
          step: { id: "b", agent: "codex", task: "do b", dependsOn: ["a"] },
          x: 226,
          y: 16,
        },
      ],
      notes: [],
    };
    const wf = createSavedWorkflow({
      name,
      doc,
      executionDefaults: withAgentCount(DEFAULT_EXECUTION_DEFAULTS, 2),
    });
    return { id: wf.id, revision: wf.revision };
  }

  it("starts the pinned revision and returns the run id", () => {
    const wf = seedWorkflow();
    startState.startPipeline.mockReturnValue({
      run: { id: "run-1" },
      created: true,
    });
    const params: StartWorkflowParams = {
      workflowId: wf.id,
      revision: wf.revision,
      idempotencyKey: "idem-1",
    };
    const result = executeStartWorkflow(params);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.runId).toBe("run-1");
    expect(result.revision).toBe(wf.revision);
    expect(result.created).toBe(true);
    expect(startState.startPipeline).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "idem-1",
        definition: { id: wf.id, revision: wf.revision },
        maxParallelism: 2,
      })
    );
  });

  it("is idempotent by key: a replay returns the existing run (created: false)", () => {
    const wf = seedWorkflow();
    startState.startPipeline.mockReturnValue({
      run: { id: "run-1" },
      created: false,
    });
    const result = executeStartWorkflow({
      workflowId: wf.id,
      revision: wf.revision,
      idempotencyKey: "idem-1",
    });
    expect(result.ok && result.created).toBe(false);
    expect(result.ok && result.runId).toBe("run-1");
  });

  it("refuses a stale revision with the current one, and an unknown workflow", () => {
    const wf = seedWorkflow();
    const stale = executeStartWorkflow({
      workflowId: wf.id,
      revision: wf.revision + 5,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.code).toBe("REVISION_CONFLICT");
      expect(stale.current?.revision).toBe(wf.revision);
    }
    expect(startState.startPipeline).not.toHaveBeenCalled();
    const missing = executeStartWorkflow({
      workflowId: "no-such-workflow",
      revision: 1,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("WORKFLOW_NOT_FOUND");
  });

  it("maps an idempotency conflict to its typed code", () => {
    const wf = seedWorkflow();
    startState.startPipeline.mockImplementation(() => {
      throw new WorkflowConflictError(
        "IDEMPOTENCY_CONFLICT",
        "This idempotency key was already used for a different workflow target.",
        { revision: 1, updatedAt: "2026-01-01T00:00:00.000Z" }
      );
    });
    const result = executeStartWorkflow({
      workflowId: wf.id,
      revision: wf.revision,
      idempotencyKey: "other-target",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("IDEMPOTENCY_CONFLICT");
  });
});

// ─── inspect executor ─────────────────────────────────────────────────────────

describe("executeInspect", () => {
  it("returns a session row with its stored status — never a transcript", () => {
    queries
      .createSession(db())
      .run(
        "s-1",
        "Fix bug",
        "claude-s-1",
        "~/work/the-grid",
        null,
        "opus",
        null,
        "sessions",
        "claude",
        0,
        PROJECT.id
      );
    queries.updateSessionStatus(db()).run("running", "s-1");
    const params: InspectParams = { target: "session", id: "s-1" };
    const result = executeInspect(params);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.session) return;
    expect(result.session.status).toBe("running"); // stored status
    expect(result.session.name).toBe("Fix bug");
    expect(result.session.agentType).toBe("claude");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("transcript");
    expect(serialized).not.toContain("working_directory");
  });

  it("returns a run view with step statuses", () => {
    startState.getWorkflowRunView.mockReturnValue({
      id: "run-1",
      spec: { name: "Ship it" },
      status: "running",
      steps: { a: { status: "succeeded" }, b: { status: "pending" } },
      definitionId: "wf-1",
      definitionRevision: 3,
      createdAtIso: "2026-01-01T00:00:00.000Z",
      updatedAtIso: "2026-01-01T00:01:00.000Z",
      endedAtIso: null,
    });
    const result = executeInspect({ target: "run", id: "run-1" });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.run) return;
    expect(result.run.status).toBe("running");
    expect(result.run.steps).toEqual({ a: "succeeded", b: "pending" });
    expect(result.run.definitionRevision).toBe(3);
  });

  it("returns a saved workflow's name, revision, and node count", () => {
    const doc: BuilderDoc = {
      name: "Ship it",
      workingDirectory: "~/work/the-grid",
      nodes: [
        { step: { id: "a", agent: "claude", task: "t" }, x: 0, y: 0 },
        { step: { id: "b", agent: "claude", task: "u" }, x: 10, y: 0 },
      ],
      notes: [],
    };
    const wf = createSavedWorkflow({ name: "Ship it", doc });
    const result = executeInspect({ target: "workflow", id: wf.id });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.workflow) return;
    expect(result.workflow.name).toBe("Ship it");
    expect(result.workflow.revision).toBe(wf.revision);
    expect(result.workflow.nodeCount).toBe(2);
  });

  it("is NOT_FOUND for an unknown id, on every target", () => {
    for (const target of ["session", "run", "workflow"] as const) {
      const result = executeInspect({ target, id: "missing" });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("NOT_FOUND");
    }
    expect(startState.startPipeline).not.toHaveBeenCalled();
  });
});
