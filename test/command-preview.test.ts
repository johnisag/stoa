/**
 * V3-07 — POST /api/command/preview: the server-built confirmation card
 * (MY-020/MY-021). Validates exactly like execute, resolves every target
 * server-side, returns the digest execute will require, and executes NOTHING
 * (the executor modules behind the route are unreachable — asserted via the
 * pipeline-start and generation-service spies). In-memory SQLite; no agent
 * CLI, no network.
 */
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

// The start seam must stay untouched by a preview, and the read it performs
// for `inspect run` is stubbed.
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

import { POST } from "@/app/api/command/preview/route";
import { queries } from "@/lib/db";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { planDigest } from "@/lib/command/approval";
import { validatePlan, validateProposal } from "@/lib/command/actions";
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

const DESIGN = {
  spec: {
    name: "d",
    steps: [
      { id: "a", role: "researcher", task: "look" },
      { id: "b", role: "tester", task: "verify", dependsOn: ["a"] },
    ],
  },
};
const DEFAULTS = {
  agentCount: 2,
  sameProfileForAll: true,
  conductor: { agent: "claude", model: null },
  worker: { agent: "claude", model: null },
};

function request(body: unknown, scope = "admin"): NextRequest {
  return new NextRequest("http://local/api/command/preview", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stoa-scope": scope },
    body: JSON.stringify(body),
  });
}

function seedWorkflow(name = "Ship it"): { id: string; revision: number } {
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

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  state.db = memory;
});

beforeEach(() => {
  db().exec(
    "DELETE FROM sessions; DELETE FROM saved_workflows; DELETE FROM projects; DELETE FROM dispatch_repos;"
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
  queries
    .createDispatchRepo(db())
    .run(
      "repo_test",
      "~/repos/test-repo",
      "owner/test-repo",
      "claude",
      5,
      2,
      null,
      "main",
      "auto",
      1,
      0,
      0,
      0,
      0,
      null,
      null
    );
  startState.startPipeline.mockReset();
  startState.getWorkflowRunView.mockReset();
  genState.generateWorkflow.mockReset();
});

describe("preview — the mutation actions", () => {
  it("create_session: resolves the project, harness, model, and a digest", async () => {
    const res = await POST(
      request({
        action: "create_session",
        params: { projectId: PROJECT.id, agentType: "codex", model: null },
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      action: string;
      params: Record<string, unknown>;
      digest: string;
      preview: Record<string, unknown>;
    };
    expect(body.action).toBe("create_session");
    expect(body.preview.target).toBe(PROJECT.name);
    expect(String(body.preview.workingDirectory)).toContain("the-grid");
    expect(body.preview.provider).toBe("codex");
    expect(body.preview.revision).toBeNull();
    expect((body.preview.unattended as string[]).length).toBeGreaterThan(0);
    // The digest is the one execute recomputes from these params.
    expect(body.digest).toBe(proposalDigest(body.action, body.params));
  });

  it("dispatch_issue: resolves the repo slug and path", async () => {
    const res = await POST(
      request({
        action: "dispatch_issue",
        params: { repoId: "repo_test", title: "Fix the login bug" },
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      preview: Record<string, unknown>;
    };
    expect(body.preview.target).toBe("owner/test-repo");
    expect(String(body.preview.workingDirectory)).toContain("test-repo");
  });

  it("open_view and list_sessions preview without any side effect", async () => {
    const view = await POST(
      request({ action: "open_view", params: { view: "analytics" } })
    );
    expect(view.status).toBe(200);
    const viewBody = (await view.json()) as { preview: { target: string } };
    expect(viewBody.preview.target).toBe("analytics");

    const list = await POST(
      request({ action: "list_sessions", params: { status: "idle" } })
    );
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { preview: { target: string } };
    expect(listBody.preview.target).toContain("idle");
  });

  it("best_of_n: names the project and the parallel consequence", async () => {
    const res = await POST(
      request({
        action: "best_of_n",
        params: {
          task: "Ship the fix",
          n: 3,
          projectId: PROJECT.id,
          conductorSessionId: "s-1",
        },
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { preview: Record<string, unknown> };
    expect(body.preview.target).toBe(PROJECT.name);
    expect(JSON.stringify(body.preview.unattended)).toContain("3");
  });

  it("save_workflow_draft (create): trusted worker profile, no revision pin", async () => {
    const validated = validateProposal({
      action: "save_workflow_draft",
      params: {
        name: "Draft",
        projectId: PROJECT.id,
        design: DESIGN,
        executionDefaults: DEFAULTS,
      },
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const res = await POST(
      request({
        action: validated.proposal.action,
        params: validated.proposal.params,
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      digest: string;
      params: Record<string, unknown>;
      preview: Record<string, unknown>;
    };
    expect(body.preview.provider).toBe("claude"); // trusted worker harness
    expect(body.preview.revision).toBeNull();
    expect(body.digest).toBe(
      proposalDigest("save_workflow_draft", body.params)
    );
    // Nothing persisted: a preview create leaves no saved workflow behind.
    const count = db()
      .prepare("SELECT COUNT(*) AS n FROM saved_workflows")
      .all() as Array<{ n: number }>;
    expect(count[0].n).toBe(0);
  });

  it("save_workflow_draft (revise): pins the current revision, 409 on a stale one", async () => {
    const wf = seedWorkflow();
    const ok = await POST(
      request({
        action: "save_workflow_draft",
        params: {
          name: "Draft",
          projectId: PROJECT.id,
          design: DESIGN,
          executionDefaults: DEFAULTS,
          workflowId: wf.id,
          expectedRevision: wf.revision,
        },
      })
    );
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as {
      preview: { revision: { kind: string; id: string; value: number } | null };
    };
    expect(okBody.preview.revision).toEqual({
      kind: "workflow",
      id: wf.id,
      value: wf.revision,
    });

    const stale = await POST(
      request({
        action: "save_workflow_draft",
        params: {
          name: "Draft",
          projectId: PROJECT.id,
          design: DESIGN,
          executionDefaults: DEFAULTS,
          workflowId: wf.id,
          expectedRevision: wf.revision + 3,
        },
      })
    );
    expect(stale.status).toBe(409);
    const staleBody = (await stale.json()) as {
      code?: string;
      current?: { revision: number };
    };
    expect(staleBody.code).toBe("REVISION_CONFLICT");
    expect(staleBody.current?.revision).toBe(wf.revision);
  });

  it("save_workflow_draft: an invalid design or untrusted defaults are refused", async () => {
    const badDesign = await POST(
      request({
        action: "save_workflow_draft",
        params: {
          name: "Draft",
          projectId: PROJECT.id,
          design: DESIGN,
          // The design has 2 steps; this count demands 3.
          executionDefaults: { ...DEFAULTS, agentCount: 3 },
        },
      })
    );
    expect(badDesign.status).toBe(400);
    const badDefaults = await POST(
      request({
        action: "save_workflow_draft",
        params: {
          name: "Draft",
          projectId: PROJECT.id,
          design: DESIGN,
          executionDefaults: {
            ...DEFAULTS,
            worker: { agent: "not-a-harness", model: null },
          },
        },
      })
    );
    expect(badDefaults.status).toBe(400);
  });

  it("generate_workflow: resolves the conductor but never runs it", async () => {
    const validated = validateProposal({
      action: "generate_workflow",
      params: {
        projectId: PROJECT.id,
        source: { kind: "file", path: "specs.md" },
        agentCount: 2,
        sameProfileForAll: true,
        conductor: { agent: "claude", model: null },
        worker: { agent: "claude", model: null },
        draftId: "draft-12345678",
        generationId: "gen-12345678",
      },
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const res = await POST(
      request({
        action: validated.proposal.action,
        params: validated.proposal.params,
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { preview: Record<string, unknown> };
    expect(body.preview.target).toBe("specs.md");
    expect(body.preview.provider).toBe("claude");
    expect(genState.generateWorkflow).not.toHaveBeenCalled();
    expect(startState.startPipeline).not.toHaveBeenCalled();

    // A non-Ask harness can never conduct the generation — refused before any
    // card is built.
    const foreign = await POST(
      request({
        action: "generate_workflow",
        params: {
          projectId: PROJECT.id,
          source: { kind: "file", path: "specs.md" },
          agentCount: 2,
          sameProfileForAll: true,
          conductor: { agent: "shell", model: null },
          worker: { agent: "shell", model: null },
          draftId: "draft-12345678",
          generationId: "gen-12345678",
        },
      })
    );
    expect(foreign.status).toBe(400);
  });

  it("start_workflow: pins the revision, refuses stale/unknown, and starts nothing", async () => {
    const wf = seedWorkflow();
    const res = await POST(
      request({
        action: "start_workflow",
        params: { workflowId: wf.id, revision: wf.revision },
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      digest: string;
      preview: Record<string, unknown>;
    };
    expect(body.preview.target).toBe("Ship it");
    expect(body.preview.revision).toEqual({
      kind: "workflow",
      id: wf.id,
      value: wf.revision,
    });
    expect(JSON.stringify(body.preview.unattended)).toContain("unattended");
    expect(startState.startPipeline).not.toHaveBeenCalled();

    const stale = await POST(
      request({
        action: "start_workflow",
        params: { workflowId: wf.id, revision: wf.revision + 1 },
      })
    );
    expect(stale.status).toBe(409);
    const missing = await POST(
      request({
        action: "start_workflow",
        params: { workflowId: "missing", revision: 1 },
      })
    );
    expect(missing.status).toBe(404);
    expect(startState.startPipeline).not.toHaveBeenCalled();
  });

  it("an invalid action is refused", async () => {
    const res = await POST(
      request({ action: "delete_session", params: { id: "s" } })
    );
    expect(res.status).toBe(400);
    const badShape = await POST(
      request({ action: "create_session", params: {} })
    );
    expect(badShape.status).toBe(400);
  });

  it("an observer is refused", async () => {
    const res = await POST(
      request(
        {
          action: "create_session",
          params: { projectId: PROJECT.id, agentType: "claude" },
        },
        "observer"
      )
    );
    expect(res.status).toBe(403);
  });
});

describe("preview — inspect and plan", () => {
  it("inspect resolves the subject and stays read-only", async () => {
    queries
      .createSession(db())
      .run(
        "s-1",
        "Fix bug",
        "claude-s-1",
        "~/work/the-grid",
        null,
        null,
        null,
        "sessions",
        "claude",
        0,
        PROJECT.id
      );
    const res = await POST(
      request({ action: "inspect", params: { target: "session", id: "s-1" } })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { preview: { target: string } };
    expect(body.preview.target).toBe("Fix bug");

    const missing = await POST(
      request({ action: "inspect", params: { target: "session", id: "gone" } })
    );
    expect(missing.status).toBe(404);
  });

  it("a plan preview carries the digest execute accepts", async () => {
    const plan = {
      kind: "plan",
      name: "Two steps",
      steps: [
        {
          stepId: "step-1",
          description: "Research",
          action: "create_session",
          params: { projectId: PROJECT.id, agentType: "claude" },
        },
        {
          stepId: "step-2",
          description: "Follow-up",
          action: "create_session",
          params: { projectId: PROJECT.id, agentType: "codex" },
        },
      ],
    };
    const res = await POST(request(plan));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kind: string;
      name: string;
      steps: unknown[];
      digest: string;
    };
    expect(body.kind).toBe("plan");
    expect(body.steps).toHaveLength(2);
    const validated = validatePlan(plan);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(body.digest).toBe(planDigest(validated.name, validated.steps));

    const invalid = await POST(
      request({ kind: "plan", name: "One step", steps: [plan.steps[0]] })
    );
    expect(invalid.status).toBe(400);
  });
});
