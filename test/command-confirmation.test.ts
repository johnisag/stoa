/**
 * V3-07 — POST /api/command/execute: the confirmation boundary.
 *
 * Confirmation is bound to the digest (MY-021): the route recomputes the
 * digest from the re-validated action and refuses a mismatch; a persisted
 * proposal (actionId) is confirmed exactly ONCE — the approval row is written
 * before the action runs, inside one transaction — and an archived
 * conversation cannot confirm. No code path reaches an executor without the
 * digest check (MY-022). Route-level tests over the route module: every
 * executor is mocked (no spawn, no agent CLI) and the DB is a real in-memory
 * SQLite with the real schema + migrations.
 */
import { NextRequest } from "next/server";
import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  afterEach,
} from "vitest";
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

// Every executor behind the route is a mock — the tests assert WHO was called
// and, more importantly, who was NOT. Default (happy) implementations are
// re-armed in beforeEach after mockReset, so a throwing test can't leak.
const exec = vi.hoisted(() => ({
  createSession: vi.fn(),
  dispatchIssue: vi.fn(),
  listSessions: vi.fn(),
  bestOfN: vi.fn(),
  plan: vi.fn(),
  saveDraft: vi.fn(),
  generate: vi.fn(),
  startWorkflow: vi.fn(),
  inspect: vi.fn(),
}));

vi.mock("@/lib/command/create-session", () => ({
  executeCreateSession: exec.createSession,
}));
vi.mock("@/lib/command/dispatch-issue", () => ({
  executeDispatchIssue: exec.dispatchIssue,
}));
vi.mock("@/lib/command/list-sessions", () => ({
  executeListSessions: exec.listSessions,
}));
vi.mock("@/lib/command/best-of-n-action", () => ({
  executeBestOfN: exec.bestOfN,
}));
vi.mock("@/lib/command/execute-plan", () => ({
  executePlan: exec.plan,
}));
vi.mock("@/lib/command/save-workflow-draft", () => ({
  executeSaveWorkflowDraft: exec.saveDraft,
}));
vi.mock("@/lib/command/generate-workflow-action", () => ({
  executeGenerateWorkflow: exec.generate,
}));
vi.mock("@/lib/command/start-workflow", () => ({
  executeStartWorkflow: exec.startWorkflow,
}));
vi.mock("@/lib/command/inspect", () => ({
  executeInspect: exec.inspect,
}));

import { POST } from "@/app/api/command/execute/route";
import { queries, type SessionEvent } from "@/lib/db";
import { COMMAND_AUDIT_KEY } from "@/lib/command/audit";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { planDigest } from "@/lib/command/approval";
import { validatePlan } from "@/lib/command/actions";
import { registerEventBroadcaster } from "@/lib/server-events";

function db() {
  return state.db as InstanceType<typeof Database>;
}

const PROJECT = {
  id: "proj_test",
  name: "the-grid",
  working_directory: "~/work/the-grid",
  default_model: "sonnet" as string | null,
};

const PARAMS = { projectId: PROJECT.id, agentType: "claude" };
// The digest over the VALIDATED + normalized params (what the server recomputes).
const DIGEST = proposalDigest("create_session", PARAMS);

/** The /ws/events broadcaster spy, registered fresh in beforeEach. */
let broadcasterSpy: ReturnType<typeof vi.fn>;

const PLAN = {
  kind: "plan",
  name: "Two steps",
  steps: [
    {
      stepId: "step-1",
      description: "Research",
      action: "create_session",
      params: PARAMS,
    },
    {
      stepId: "step-2",
      description: "Follow-up",
      action: "create_session",
      params: { projectId: PROJECT.id, agentType: "codex" },
    },
  ],
};
const PLAN_DIGEST = (() => {
  const v = validatePlan(PLAN);
  if (!v.ok) throw new Error("plan fixture invalid");
  return planDigest(v.name, v.steps);
})();

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  state.db = memory;
});

function request(body: unknown, scope = "admin"): NextRequest {
  return new NextRequest("http://local/api/command/execute", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stoa-scope": scope },
    body: JSON.stringify(body),
  });
}

function auditEvents(): SessionEvent[] {
  return queries
    .getSessionEvents(db())
    .all(COMMAND_AUDIT_KEY) as SessionEvent[];
}

function auditReasons(type: string): string[] {
  return auditEvents()
    .filter((e) => e.event_type === type)
    .map((e) => {
      const payload = JSON.parse((e.payload as string) ?? "{}");
      return String(payload.reason ?? "");
    });
}

function seedProposal(
  actionId: string,
  digest: string,
  opts: {
    status?: string;
    archived?: boolean;
    action?: string;
    params?: Record<string, unknown>;
  } = {}
): void {
  const nowIso = new Date().toISOString();
  db()
    .prepare(
      `INSERT INTO assistant_conversations
         (id, title, project_id, default_provider, default_model, attachments_json,
          active_turn_id, status, revision, archived_at, created_at, updated_at, last_message_at)
       VALUES ('conv-1', 't', NULL, 'claude', NULL, '[]', NULL, ?, 1, ?, ?, ?, ?)`
    )
    .run(
      opts.status ?? "needs_approval",
      opts.archived ? nowIso : null,
      nowIso,
      nowIso,
      nowIso
    );
  db()
    .prepare(
      `INSERT INTO assistant_messages
         (id, conversation_id, sequence, turn_id, role, kind, body, search_text,
          provider, model, idempotency_key, action_id, created_at)
       VALUES ('msg-1', 'conv-1', 1, 'turn-1', 'assistant', 'proposal', ?, '', NULL, NULL, NULL, ?, ?)`
    )
    .run(
      JSON.stringify({
        action: opts.action ?? "create_session",
        params: opts.params ?? PARAMS,
        digest,
        actionId,
        preview: {},
      }),
      actionId,
      nowIso
    );
}

function conversationStatus(): string | undefined {
  return (
    db()
      .prepare("SELECT status FROM assistant_conversations WHERE id = 'conv-1'")
      .get() as { status: string } | undefined
  )?.status;
}

interface LedgerRow {
  body: Record<string, unknown>;
  actionId: string;
}

function messagesByKind(): Record<string, LedgerRow[]> {
  const rows = db()
    .prepare(
      "SELECT kind, body, action_id FROM assistant_messages WHERE conversation_id = 'conv-1' ORDER BY sequence"
    )
    .all() as Array<{ kind: string; body: string; action_id: string }>;
  const out: Record<string, LedgerRow[]> = {};
  for (const r of rows) {
    (out[r.kind] ??= []).push({
      body: JSON.parse(r.body) as Record<string, unknown>,
      actionId: r.action_id,
    });
  }
  return out;
}

beforeEach(() => {
  db().exec(
    `DELETE FROM assistant_messages; DELETE FROM assistant_conversations;
     DELETE FROM sessions; DELETE FROM session_events; DELETE FROM projects;
     DELETE FROM dispatch_repos; DELETE FROM issue_dispatches;`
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
  delete process.env.STOA_AUDIT;
  exec.createSession.mockReset().mockImplementation(() => ({
    id: "sess-1",
    name: "Created",
  }));
  exec.dispatchIssue.mockReset().mockImplementation(() => ({
    dispatchId: "d-1",
    title: "t",
    repoSlug: "owner/repo",
  }));
  exec.listSessions
    .mockReset()
    .mockImplementation(() => ({ sessions: [], total: 0 }));
  exec.bestOfN
    .mockReset()
    .mockImplementation(async () => ({ runId: "bon-1", n: 2 }));
  exec.plan
    .mockReset()
    .mockImplementation(async () => ({ ok: true, results: [] }));
  exec.saveDraft.mockReset().mockImplementation(() => ({
    ok: true,
    workflowId: "wf-1",
    revision: 1,
    name: "Draft",
    nodeCount: 2,
    changeSummary: "created with 2 nodes",
  }));
  exec.generate
    .mockReset()
    .mockImplementation(async () => ({ ok: true, generationId: "g-1" }));
  exec.startWorkflow.mockReset().mockImplementation(() => ({
    ok: true,
    runId: "run-1",
    revision: 1,
    created: true,
  }));
  exec.inspect.mockReset().mockImplementation(() => ({
    ok: true,
    target: "session",
    id: "s-1",
    session: { id: "s-1", name: "x", status: "idle" },
  }));
  broadcasterSpy = vi.fn();
  registerEventBroadcaster(
    broadcasterSpy as unknown as (event: unknown) => void
  );
});

afterEach(() => {
  registerEventBroadcaster(null);
  delete process.env.STOA_AUDIT;
});

describe("authority and the digest gate (MY-021/MY-022)", () => {
  it("refuses an observer with 403 — no executor is reached", async () => {
    const res = await POST(
      request(
        { action: "create_session", params: PARAMS, digest: DIGEST },
        "observer"
      )
    );
    expect(res.status).toBe(403);
    expect(exec.createSession).not.toHaveBeenCalled();
  });

  it("NEVER executes without a digest (regression over the route module)", async () => {
    // The exact body the legacy chatbox used to send.
    const res = await POST(
      request({ action: "create_session", params: PARAMS })
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("CONFIRMATION_REQUIRED");
    expect(exec.createSession).not.toHaveBeenCalled();
    expect(exec.plan).not.toHaveBeenCalled();
    // Every other executor is equally unreachable.
    expect(exec.dispatchIssue).not.toHaveBeenCalled();
    expect(exec.listSessions).not.toHaveBeenCalled();
    expect(exec.bestOfN).not.toHaveBeenCalled();
    expect(exec.saveDraft).not.toHaveBeenCalled();
    expect(exec.generate).not.toHaveBeenCalled();
    expect(exec.startWorkflow).not.toHaveBeenCalled();
    expect(exec.inspect).not.toHaveBeenCalled();
    expect(auditReasons("command_rejected")).toContain("digest_missing");
  });

  it("refuses a digest that does not match the validated params with 409", async () => {
    const res = await POST(
      request({
        action: "create_session",
        params: PARAMS,
        digest: "f".repeat(64),
      })
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("CONFIRMATION_MISMATCH");
    expect(exec.createSession).not.toHaveBeenCalled();
    expect(auditReasons("command_rejected")).toContain("digest_mismatch");
  });

  it("a material edit after confirmation voids the old digest", async () => {
    const res = await POST(
      request({
        action: "create_session",
        params: { ...PARAMS, name: "Edited after approval" },
        digest: DIGEST,
      })
    );
    expect(res.status).toBe(409);
    expect(exec.createSession).not.toHaveBeenCalled();
  });

  it("executes when the digest matches the validated params", async () => {
    const res = await POST(
      request({ action: "create_session", params: PARAMS, digest: DIGEST })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; sessionId: string };
    expect(body.ok).toBe(true);
    expect(exec.createSession).toHaveBeenCalledTimes(1);
    const [params, project] = exec.createSession.mock.calls[0];
    expect(params).toEqual(PARAMS); // normalized, unedited
    expect(project.id).toBe(PROJECT.id);
    expect(auditEvents().some((e) => e.event_type === "command_executed")).toBe(
      true
    );
  });

  it("still revalidates the action shape — unknown actions are refused", async () => {
    const digest = proposalDigest("delete_session", { id: "s-1" });
    const res = await POST(
      request({ action: "delete_session", params: { id: "s-1" }, digest })
    );
    expect(res.status).toBe(400);
    expect(exec.createSession).not.toHaveBeenCalled();
  });
});

describe("the plan digest gate", () => {
  it("executes a plan whose digest matches the validated steps", async () => {
    const res = await POST(request({ ...PLAN, digest: PLAN_DIGEST }));
    expect(res.status).toBe(200);
    expect(exec.plan).toHaveBeenCalledTimes(1);
  });

  it("refuses a plan without its digest and never calls the executor", async () => {
    const res = await POST(request(PLAN));
    expect(res.status).toBe(400);
    expect(exec.plan).not.toHaveBeenCalled();
    expect(auditReasons("command_rejected")).toContain("digest_missing");
  });

  it("refuses an edited plan with 409 CONFIRMATION_MISMATCH", async () => {
    const edited = {
      ...PLAN,
      steps: PLAN.steps.map((s) => ({
        ...s,
        params: { ...s.params, agentType: "codex" as const },
      })),
    };
    const res = await POST(request({ ...edited, digest: PLAN_DIGEST }));
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("CONFIRMATION_MISMATCH");
    expect(exec.plan).not.toHaveBeenCalled();
    expect(auditReasons("command_rejected")).toContain("digest_mismatch");
  });
});

describe("single-use approvals (actionId)", () => {
  it("404s an unknown actionId before any executor runs", async () => {
    const res = await POST(
      request({
        action: "create_session",
        params: PARAMS,
        digest: DIGEST,
        actionId: "act-missing",
      })
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("NOT_FOUND");
    expect(exec.createSession).not.toHaveBeenCalled();
  });

  it("409s when the stored proposal's digest differs from the confirmed one", async () => {
    seedProposal("act-1", "e".repeat(64));
    const res = await POST(
      request({
        action: "create_session",
        params: PARAMS,
        digest: DIGEST,
        actionId: "act-1",
      })
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("DIGEST_MISMATCH");
    expect(exec.createSession).not.toHaveBeenCalled();
  });

  it("refuses a proposal whose conversation is archived (409)", async () => {
    seedProposal("act-1", DIGEST, { archived: true, status: "archived" });
    const res = await POST(
      request({
        action: "create_session",
        params: PARAMS,
        digest: DIGEST,
        actionId: "act-1",
      })
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("CONVERSATION_ARCHIVED");
    expect(exec.createSession).not.toHaveBeenCalled();
  });

  it("writes the approval BEFORE running, then the result, and frees the conversation", async () => {
    seedProposal("act-1", DIGEST);
    let approvalsDuringAction = 0;
    exec.createSession.mockImplementation(() => {
      approvalsDuringAction = (
        db()
          .prepare(
            "SELECT COUNT(*) AS n FROM assistant_messages WHERE kind = 'approval'"
          )
          .all() as Array<{ n: number }>
      ).length;
      return { id: "sess-9", name: "Created" };
    });

    const res = await POST(
      request({
        action: "create_session",
        params: PARAMS,
        digest: DIGEST,
        actionId: "act-1",
      })
    );
    expect(res.status).toBe(200);
    expect(approvalsDuringAction).toBe(1); // approval precedes the side effect

    const byKind = messagesByKind();
    // The approval row links the same actionId and turn.
    const approval = byKind.approval?.[0];
    expect(approval?.actionId).toBe("act-1");
    expect(approval?.body.action).toBe("create_session");
    // The action_result records what actually happened (canonical ids).
    const resultRow = byKind.action_result?.[0];
    expect(resultRow?.actionId).toBe("act-1");
    expect(resultRow?.body.ok).toBe(true);
    expect(resultRow?.body.result).toEqual({
      sessionId: "sess-9",
      name: "Created",
      projectId: PROJECT.id,
    });
    // The conversation is no longer waiting on approval.
    expect(conversationStatus()).toBe("active");
    // The invalidation broadcast names the conversation (ids only).
    expect(broadcasterSpy).toHaveBeenCalledWith({
      type: "assistant",
      conversationIds: ["conv-1"],
    });
    // Deleting nothing: the session and the proposal row survive bookkeeping.
    expect(
      (
        db().prepare("SELECT COUNT(*) AS n FROM sessions").all() as Array<{
          n: number;
        }>
      )[0].n
    ).toBe(0);
  });

  it("a second execute for the same actionId is refused (CONFIRMATION_CONSUMED)", async () => {
    seedProposal("act-1", DIGEST);
    const first = await POST(
      request({
        action: "create_session",
        params: PARAMS,
        digest: DIGEST,
        actionId: "act-1",
      })
    );
    expect(first.status).toBe(200);
    const second = await POST(
      request({
        action: "create_session",
        params: PARAMS,
        digest: DIGEST,
        actionId: "act-1",
      })
    );
    expect(second.status).toBe(409);
    const body = (await second.json()) as { code?: string };
    expect(body.code).toBe("CONFIRMATION_CONSUMED");
    expect(exec.createSession).toHaveBeenCalledTimes(1);
    expect(auditReasons("command_rejected")).toContain("CONFIRMATION_CONSUMED");
  });

  it("records a FAILED action_result (ok: false) and still frees the conversation", async () => {
    seedProposal("act-1", DIGEST);
    exec.createSession.mockImplementation(() => {
      throw new Error("pty exploded");
    });
    const res = await POST(
      request({
        action: "create_session",
        params: PARAMS,
        digest: DIGEST,
        actionId: "act-1",
      })
    );
    expect(res.status).toBe(502);
    const byKind = messagesByKind();
    const resultRow = byKind.action_result?.[0];
    expect(resultRow?.body.ok).toBe(false);
    expect(String(resultRow?.body.error ?? "")).toContain("pty exploded");
    expect(conversationStatus()).toBe("active");
    expect(auditEvents().some((e) => e.event_type === "command_failed")).toBe(
      true
    );
  });

  it("settles a failed action_result when an executor throws unexpectedly", async () => {
    const params = { target: "session", id: "sess-1" };
    const digest = proposalDigest("inspect", params);
    seedProposal("act-inspect", digest, { action: "inspect", params });
    exec.inspect.mockImplementation(() => {
      throw new Error("inspection database failed");
    });

    const res = await POST(
      request({
        action: "inspect",
        params,
        digest,
        actionId: "act-inspect",
      })
    );

    expect(res.status).toBe(500);
    const resultRow = messagesByKind().action_result?.[0];
    expect(resultRow?.body.ok).toBe(false);
    expect(String(resultRow?.body.error ?? "")).toContain(
      "inspection database failed"
    );
    expect(conversationStatus()).toBe("active");
  });

  it("bookkeeping without an actionId skips the ledger entirely", async () => {
    const res = await POST(
      request({ action: "create_session", params: PARAMS, digest: DIGEST })
    );
    expect(res.status).toBe(200);
    const rows = db()
      .prepare("SELECT COUNT(*) AS n FROM assistant_messages")
      .all() as Array<{ n: number }>;
    expect(rows[0].n).toBe(0);
  });
});
