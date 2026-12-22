/**
 * The extracted propose service (V3-07): lib/assistant/propose.ts holds the
 * logic that used to live inline in /api/command/propose/route.ts. Locks the
 * reply shapes, the audit events, the fail-closed degradations, and the
 * provider-failure error so the legacy route and the My Stoa turn share ONE
 * parser and ONE allowlist gate. runAsk/gatherStoaContext are mocked; the DB
 * is a real in-memory SQLite so the audit rows actually land.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";

const state = vi.hoisted(() => ({
  db: null as unknown,
  runAsk: vi.fn(),
  gatherStoaContext: vi.fn(async () => "FLEET_CTX_MARKER"),
}));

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
vi.mock("@/lib/ask", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ask")>();
  return {
    ...actual,
    runAsk: state.runAsk,
    gatherStoaContext: state.gatherStoaContext,
  };
});

import {
  ProposeProviderError,
  runPropose,
  sanitizeProposeHistory,
  type ProposeInput,
} from "@/lib/assistant/propose";
import { AskCanceledError } from "@/lib/ask";
import { COMMAND_AUDIT_KEY } from "@/lib/command/audit";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { createSavedWorkflow } from "@/lib/saved-workflows";
import {
  DEFAULT_EXECUTION_DEFAULTS,
  withAgentCount,
} from "@/lib/pipeline/run-contract";
import { queries } from "@/lib/db";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

function db() {
  return state.db as InstanceType<typeof Database>;
}

function auditRows(type: string): Array<Record<string, unknown>> {
  return (
    db()
      .prepare(
        "SELECT payload FROM session_events WHERE session_key = ? AND event_type = ? ORDER BY id"
      )
      .all(COMMAND_AUDIT_KEY, type) as Array<{ payload: string }>
  ).map((row) => JSON.parse(row.payload));
}

function input(over: Partial<ProposeInput> = {}): ProposeInput {
  return {
    message: "hello",
    history: [],
    provider: "claude",
    ...over,
  };
}

const PROPOSAL_JSON = (params: string) =>
  `{"kind":"proposal","action":"create_session","params":${params}}`;

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  state.runAsk.mockReset();
  db().exec("DELETE FROM projects;");
  db()
    .prepare(
      "INSERT INTO projects (id, name, working_directory, agent_type) VALUES (?, ?, ?, ?)"
    )
    .run("proj_1", "Alpha", "/repo-a", "claude");
  db()
    .prepare(
      "INSERT INTO projects (id, name, working_directory, agent_type) VALUES (?, ?, ?, ?)"
    )
    .run("proj_2", "Beta", "/repo-b", "codex");
  db().exec("DELETE FROM dispatch_repos;");
  db().exec("DELETE FROM session_events WHERE session_key = 'stoa:command';");
});

describe("answer path", () => {
  it("returns prose verbatim and builds the grounded prompt", async () => {
    state.runAsk.mockResolvedValue("You ran 3 sessions today.");
    const reply = await runPropose(
      input({ message: "how many sessions ran?" })
    );
    expect(reply).toEqual({
      kind: "answer",
      text: "You ran 3 sessions today.",
    });

    const [provider, prompt, opts] = state.runAsk.mock.calls[0];
    expect(provider).toBe("claude");
    expect(prompt).toContain("FLEET_CTX_MARKER");
    expect(prompt).toContain("proj_1");
    expect(prompt).toContain("proj_2");
    expect(prompt).toContain("how many sessions ran?");
    expect(opts.model).toBeUndefined();
  });

  it("renders prior turns and threads a catalog model + extra context", async () => {
    state.runAsk.mockResolvedValue("ok");
    await runPropose(
      input({
        message: "next",
        history: [
          { role: "user", content: "first" },
          { role: "assistant", content: "reply" },
        ],
        model: "opus",
        extraContext: "ATTACHED_MARKER",
      })
    );
    const prompt = state.runAsk.mock.calls[0][1] as string;
    expect(prompt).toContain("User: first");
    expect(prompt).toContain("Assistant: reply");
    expect(prompt).toContain("ATTACHED_MARKER");
    expect(state.runAsk.mock.calls[0][2]).toEqual({ model: "opus" });
  });

  it("filters the route's raw history shape", () => {
    expect(
      sanitizeProposeHistory([
        { role: "user", content: "keep" },
        { role: "system", content: "drop" },
        { role: "assistant" },
        "drop",
        null,
        { role: "assistant", content: 42 },
      ])
    ).toEqual([{ role: "user", content: "keep" }]);
    expect(sanitizeProposeHistory(undefined)).toEqual([]);
  });
});

describe("proposal path", () => {
  it("returns a validated create_session card with the resolved project", async () => {
    state.runAsk.mockResolvedValue(
      PROPOSAL_JSON('{"projectId":"proj_2","agentType":"codex"}')
    );
    const reply = await runPropose(
      input({ message: "start a session in beta" })
    );
    expect(reply).toMatchObject({
      kind: "proposal",
      action: "create_session",
      params: { projectId: "proj_2", agentType: "codex" },
      project: { id: "proj_2", name: "Beta" },
    });
    expect((reply as { summary: string }).summary).toContain("Beta");
    // The execute boundary requires the digest of the EXACT validated params.
    expect((reply as { digest: string }).digest).toBe(
      proposalDigest("create_session", {
        projectId: "proj_2",
        agentType: "codex",
      })
    );
    expect(auditRows("command_proposed")).toHaveLength(1);
    expect(auditRows("command_rejected")).toHaveLength(0);
  });

  it("digests every material field: a changed param changes the digest", async () => {
    state.runAsk.mockResolvedValue(PROPOSAL_JSON('{"projectId":"proj_1"}'));
    const a = await runPropose(input({ message: "start one in alpha" }));
    state.runAsk.mockResolvedValue(PROPOSAL_JSON('{"projectId":"proj_2"}'));
    const b = await runPropose(input({ message: "start one in beta" }));
    expect((a as { digest: string }).digest).not.toBe(
      (b as { digest: string }).digest
    );
  });

  it("degrades an unknown project to an answer + command_rejected", async () => {
    state.runAsk.mockResolvedValue(PROPOSAL_JSON('{"projectId":"ghost"}'));
    const reply = await runPropose(input({ message: "start one there" }));
    expect(reply).toMatchObject({ kind: "answer" });
    expect((reply as { text: string }).text).toContain("couldn't match");
    expect(auditRows("command_rejected")).toHaveLength(1);
    expect(auditRows("command_rejected")[0]).toMatchObject({
      reason: "unknown project",
    });
  });

  it("degrades a failed allowlist validation to an answer + command_rejected", async () => {
    state.runAsk.mockResolvedValue(
      '{"kind":"proposal","action":"delete_everything"}'
    );
    const reply = await runPropose(input({ message: "delete it all" }));
    expect((reply as { text: string }).text).toContain(
      "small set of safe actions"
    );
    expect(auditRows("command_rejected")).toHaveLength(1);
  });

  it("keeps the open_view sentinel project shape", async () => {
    state.runAsk.mockResolvedValue(
      '{"kind":"proposal","action":"open_view","params":{"view":"analytics"}}'
    );
    const reply = await runPropose(input({ message: "show analytics" }));
    expect(reply).toEqual({
      kind: "proposal",
      action: "open_view",
      params: { view: "analytics" },
      summary: "Navigate to the analytics view.",
      digest: proposalDigest("open_view", { view: "analytics" }),
      preview: {
        action: "open_view",
        summary: "Navigate to the analytics view.",
        target: "analytics",
        workingDirectory: null,
        provider: null,
        model: null,
        revision: null,
        unattended: [],
      },
      project: { id: "", name: "" },
    });
    expect(auditRows("command_proposed")).toHaveLength(1);
  });

  it("checks the dispatch repo against the DB", async () => {
    queries
      .createDispatchRepo(db())
      .run(
        "repo_1",
        "/r",
        "owner/repo",
        "claude",
        0,
        1,
        null,
        "main",
        "review",
        1,
        0,
        0,
        0,
        0,
        null,
        null
      );
    state.runAsk.mockResolvedValue(
      '{"kind":"proposal","action":"dispatch_issue","params":{"repoId":"repo_1","title":"Fix it"}}'
    );
    const reply = await runPropose(input({ message: "file a task" }));
    expect(reply).toMatchObject({
      kind: "proposal",
      action: "dispatch_issue",
      project: { id: "repo_1", name: "owner/repo" },
    });

    state.runAsk.mockResolvedValue(
      '{"kind":"proposal","action":"dispatch_issue","params":{"repoId":"ghost","title":"Fix it"}}'
    );
    const miss = await runPropose(input({ message: "file it there" }));
    expect((miss as { text: string }).text).toContain("dispatch repo");
    expect(auditRows("command_rejected")).toHaveLength(1);
  });

  it("carries its server-built preview: the card is what the resolver resolved", async () => {
    state.runAsk.mockResolvedValue(PROPOSAL_JSON('{"projectId":"proj_1"}'));
    const reply = await runPropose(input({ message: "start one in alpha" }));
    expect((reply as { preview: unknown }).preview).toEqual({
      action: "create_session",
      summary: "Create a new Claude Code session in Alpha.",
      target: "Alpha",
      workingDirectory: "/repo-a",
      provider: "claude",
      model: null,
      revision: null,
      unattended: [
        "The session starts with auto-approve off — permission prompts wait for you.",
      ],
    });
  });

  it("resolves every allowlisted action, not only the prompted ones", async () => {
    state.runAsk.mockResolvedValue(
      '{"kind":"proposal","action":"best_of_n","params":{"task":"x","n":2,"projectId":"proj_1","conductorSessionId":"s1"}}'
    );
    const reply = await runPropose(input({ message: "best of 2" }));
    expect(reply).toMatchObject({
      kind: "proposal",
      action: "best_of_n",
      project: { id: "", name: "" },
      preview: {
        target: "Alpha",
        unattended: [
          "Starts 2 agent sessions in parallel without supervision.",
        ],
      },
    });
    expect(auditRows("command_rejected")).toHaveLength(0);
  });
});

// The workflow actions joined the allowlist in V3-06. A proposal used to fall
// through to "I'm not sure how to handle that action." — the prompt offered
// them, so the assistant could never card what it proposed.
describe("workflow actions share the preview route's resolver", () => {
  function seedWorkflow(name = "Ship it"): { id: string; revision: number } {
    const wf = createSavedWorkflow({
      name,
      doc: {
        name,
        workingDirectory: "~/work/the-grid",
        projectId: "proj_1",
        nodes: [
          { step: { id: "a", agent: "claude", task: "do a" }, x: 16, y: 16 },
          {
            step: { id: "b", agent: "codex", task: "do b", dependsOn: ["a"] },
            x: 226,
            y: 16,
          },
        ],
        notes: [],
      },
      executionDefaults: withAgentCount(DEFAULT_EXECUTION_DEFAULTS, 2),
    });
    return { id: wf.id, revision: wf.revision };
  }

  beforeEach(() => {
    db().exec("DELETE FROM saved_workflows;");
  });

  it("cards a start_workflow proposal pinned to the saved revision", async () => {
    const wf = seedWorkflow();
    state.runAsk.mockResolvedValue(
      `{"kind":"proposal","action":"start_workflow","params":{"workflowId":"${wf.id}","revision":${wf.revision}}}`
    );
    const reply = await runPropose(input({ message: "run ship it" }));
    expect(reply).toMatchObject({
      kind: "proposal",
      action: "start_workflow",
      digest: proposalDigest("start_workflow", {
        workflowId: wf.id,
        revision: wf.revision,
      }),
      preview: {
        target: "Ship it",
        revision: { kind: "workflow", id: wf.id, value: wf.revision },
      },
      project: { id: "", name: "" },
    });
    const preview = (reply as { preview: { unattended: string[] } }).preview;
    expect(preview.unattended.join(" ")).toContain("unattended");
    expect(auditRows("command_proposed")).toHaveLength(1);
    expect(auditRows("command_rejected")).toHaveLength(0);
  });

  it("answers, never cards, a start whose workflow or revision is gone", async () => {
    const wf = seedWorkflow();
    for (const params of [
      '{"workflowId":"missing","revision":1}',
      `{"workflowId":"${wf.id}","revision":${wf.revision + 1}}`,
    ]) {
      state.runAsk.mockResolvedValue(
        `{"kind":"proposal","action":"start_workflow","params":${params}}`
      );
      const reply = await runPropose(input({ message: "run it" }));
      expect(reply).toMatchObject({ kind: "answer" });
      expect((reply as { text: string }).text).toContain(
        "I couldn't prepare that action"
      );
    }
    expect(auditRows("command_proposed")).toHaveLength(0);
    expect(auditRows("command_rejected")).toHaveLength(2);
  });
});

describe("plan path", () => {
  const PLAN = JSON.stringify({
    kind: "plan",
    name: "Research then build",
    steps: [
      {
        stepId: "step-1",
        description: "Research",
        action: "create_session",
        params: { projectId: "proj_1" },
      },
      {
        stepId: "step-2",
        description: "Build",
        action: "create_session",
        params: { projectId: "proj_1" },
      },
    ],
  });

  it("returns a validated plan with resolved project names", async () => {
    state.runAsk.mockResolvedValue(PLAN);
    const reply = await runPropose(input({ message: "do it in sequence" }));
    expect(reply).toMatchObject({
      kind: "plan",
      name: "Research then build",
      projectNames: { proj_1: "Alpha" },
    });
    expect((reply as { steps: unknown[] }).steps).toHaveLength(2);
    // The digest binds the execute confirmation to the exact resolved steps.
    const steps = (reply as { steps: unknown[] }).steps;
    expect((reply as { digest: string }).digest).toBe(
      proposalDigest("execute_plan", { name: "Research then build", steps })
    );
    expect(auditRows("command_proposed")).toHaveLength(1);
    expect(auditRows("command_proposed")[0]).toMatchObject({
      action: "execute_plan",
    });
  });

  it("degrades an invalid plan to an answer + command_rejected", async () => {
    state.runAsk.mockResolvedValue(
      '{"kind":"plan","name":"solo","steps":[{"stepId":"a","description":"d","action":"create_session","params":{"projectId":"proj_1"}}]}'
    );
    const reply = await runPropose(input({ message: "one step plan" }));
    expect((reply as { text: string }).text).toContain(
      "couldn't form a valid plan"
    );
    expect(auditRows("command_rejected")).toHaveLength(1);
  });

  it("degrades when a step references an unknown project", async () => {
    state.runAsk.mockResolvedValue(
      '{"kind":"plan","name":"p","steps":[{"stepId":"a","description":"d","action":"create_session","params":{"projectId":"ghost"}},{"stepId":"b","description":"d","action":"create_session","params":{"projectId":"ghost"}}]}'
    );
    const reply = await runPropose(input({ message: "plan into the void" }));
    expect((reply as { text: string }).text).toContain("unknown project");
    expect(auditRows("command_rejected")).toHaveLength(1);
  });
});

describe("provider failure", () => {
  it("throws ProposeProviderError when runAsk fails", async () => {
    state.runAsk.mockRejectedValue(new Error("exited 1"));
    await expect(
      runPropose(input({ provider: "codex" }))
    ).rejects.toBeInstanceOf(ProposeProviderError);
  });

  it("preserves AskCanceledError for the turn's clean-cancel settlement", async () => {
    const canceled = new AskCanceledError(true);
    state.runAsk.mockRejectedValue(canceled);
    await expect(runPropose(input())).rejects.toBe(canceled);
  });
});
