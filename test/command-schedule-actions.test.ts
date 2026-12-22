/**
 * Command Stoa scheduled-task actions (MY-020/MY-021/MY-024): the fail-closed
 * validator matrix, the executors' service contracts (the two schedule service
 * modules are mock-WRAPPED — by default the real implementation runs, so the
 * route round trip lands real paused rows), the server-built previews, the
 * digest-bound execute round trip, the propose context catalogs and the
 * prompt lock. In-memory SQLite; no agent CLI, no network.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { NextRequest } from "next/server";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

// The ask spine is mocked only for the propose-path group; every runtime
// export is provided because assistant/turns imports AskCanceledError at load.
const ask = vi.hoisted(() => ({
  runAsk: vi.fn(),
  gatherStoaContext: vi.fn(async () => "FLEET_CTX_MARKER"),
}));
vi.mock("@/lib/ask", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ask")>("@/lib/ask");
  return {
    parseHermesLauncherPython: actual.parseHermesLauncherPython,
    buildAskArgs: actual.buildAskArgs,
    gatherStoaContext: ask.gatherStoaContext,
    AskCanceledError: actual.AskCanceledError,
    runAsk: ask.runAsk,
  };
});

// Mock-WRAPPED schedule services: flag off → the real service (route round
// trip); flag on → the spies (executor-contract assertions).
const svc = vi.hoisted(() => ({
  useMocks: false,
  createScheduledTask: vi.fn(),
  updateScheduledTask: vi.fn(),
  getScheduleTask: vi.fn(),
}));
vi.mock("@/lib/schedule-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/schedule-service")>();
  return {
    ...actual,
    createScheduledTask: (
      body: Parameters<typeof actual.createScheduledTask>[0],
      nowMs: number,
      opts: Parameters<typeof actual.createScheduledTask>[2]
    ) =>
      svc.useMocks
        ? svc.createScheduledTask(body, nowMs, opts)
        : actual.createScheduledTask(body, nowMs, opts),
    updateScheduledTask: (
      id: Parameters<typeof actual.updateScheduledTask>[0],
      body: Parameters<typeof actual.updateScheduledTask>[1],
      nowMs: number
    ) =>
      svc.useMocks
        ? svc.updateScheduledTask(id, body, nowMs)
        : actual.updateScheduledTask(id, body, nowMs),
    getScheduleTask: (id: string) =>
      svc.useMocks ? svc.getScheduleTask(id) : actual.getScheduleTask(id),
  };
});

const manual = vi.hoisted(() => ({
  useMocks: false,
  runScheduledTaskNow: vi.fn(),
  realScheduleDeps: vi.fn(),
}));
vi.mock("@/lib/schedule-manual", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/schedule-manual")>();
  return {
    ...actual,
    runScheduledTaskNow: (
      id: string,
      opts: Parameters<typeof actual.runScheduledTaskNow>[1]
    ) =>
      manual.useMocks
        ? manual.runScheduledTaskNow(id, opts)
        : actual.runScheduledTaskNow(id, opts),
    realScheduleDeps: () =>
      manual.useMocks ? manual.realScheduleDeps() : actual.realScheduleDeps(),
  };
});

import { queries } from "@/lib/db";
import {
  validateProposal,
  describeProposal,
  type CommandProposal,
} from "@/lib/command/actions";
import { resolveProposalPreview } from "@/lib/command/preview-resolve";
import { executeScheduleAction } from "@/lib/command/schedule-actions";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { buildCommandPrompt } from "@/lib/command/plan";
import { runPropose } from "@/lib/assistant/propose";
import { createScheduledTask } from "@/lib/schedule-service";
import { archiveScheduledTask } from "@/lib/schedule-manual";
import {
  ScheduleConflictError,
  ScheduleValidationError,
} from "@/lib/schedule-errors";
import { SCHEDULE_PROMPT_MAX_CHARS } from "@/lib/schedule-contract";
import { createSavedWorkflow } from "@/lib/saved-workflows";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import { POST as previewPOST } from "@/app/api/command/preview/route";
import { POST as executePOST } from "@/app/api/command/execute/route";

function db() {
  return state.db as InstanceType<typeof Database>;
}

function scheduleCount(): number {
  return (
    db().prepare("SELECT COUNT(*) AS n FROM schedules").get() as { n: number }
  ).n;
}

const HOUR = 3_600_000;
function futureIso(): string {
  return new Date(Date.now() + HOUR).toISOString();
}

const PROJECT = {
  id: "proj_test",
  name: "the-grid",
  working_directory: "~/work/the-grid",
  default_model: "sonnet" as string | null,
};

function seedProject(): void {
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
}

function seedSession(id = "sess-1"): void {
  queries
    .createSession(db())
    .run(
      id,
      "Fix bug",
      `claude-${id}`,
      "~/work/the-grid",
      null,
      "opus",
      null,
      "sessions",
      "codex",
      0,
      PROJECT.id
    );
}

function seedWorkflow(name = "Ship it"): { id: string; revision: number } {
  const doc: BuilderDoc = {
    name,
    workingDirectory: "~/work/the-grid",
    projectId: PROJECT.id,
    nodes: [{ step: { id: "a", agent: "codex", task: "do a" }, x: 16, y: 16 }],
    notes: [],
  };
  const wf = createSavedWorkflow({ name, doc });
  return { id: wf.id, revision: wf.revision };
}

/** A real PAUSED task (assistant_proposal actor) or, with operator, enabled. */
function seedTask(
  over: Record<string, unknown> = {},
  actor: "assistant_proposal" | "operator" = "assistant_proposal"
): { id: string; version: number; name: string } {
  const task = createScheduledTask(
    {
      name: "Nightly tests",
      action: { kind: "send_prompt", sessionId: "sess-1", prompt: "run tests" },
      schedule: { kind: "once", runAt: futureIso() },
      ...over,
    },
    Date.now(),
    { actor }
  );
  return { id: task.id, version: task.version, name: task.name };
}

function validated(
  action: string,
  params: Record<string, unknown>
): CommandProposal {
  const res = validateProposal({ action, params });
  if (!res.ok) throw new Error(`fixture invalid: ${res.reason}`);
  return res.proposal;
}

const CREATE_BASE: Record<string, unknown> = {
  name: "Nightly tests",
  action: { kind: "send_prompt", sessionId: "sess-1", prompt: "run tests" },
  schedule: { kind: "once", runAt: futureIso() },
};

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  state.db = memory;
});

beforeEach(() => {
  db().exec(
    "DELETE FROM schedule_runs; DELETE FROM schedules; DELETE FROM saved_workflows; DELETE FROM dispatch_repos; DELETE FROM sessions; DELETE FROM projects; DELETE FROM session_events;"
  );
  seedProject();
  seedSession();
});

// ─── validator matrix (pure) ──────────────────────────────────────────────────

describe("validateProposal — scheduled-task matrix", () => {
  it("accepts the minimal valid shape of each action", () => {
    expect(
      validateProposal({ action: "create_schedule", params: CREATE_BASE }).ok
    ).toBe(true);
    expect(
      validateProposal({
        action: "edit_schedule",
        params: {
          scheduleId: "t-1",
          expectedVersion: 2,
          patch: { name: "Renamed" },
        },
      }).ok
    ).toBe(true);
    for (const action of ["pause_schedule", "resume_schedule"]) {
      expect(
        validateProposal({
          action,
          params: { scheduleId: "t-1", expectedVersion: 1 },
        }).ok
      ).toBe(true);
    }
    expect(
      validateProposal({
        action: "run_schedule_now",
        params: { scheduleId: "t-1", expectedVersion: 1, idempotencyKey: "k" },
      }).ok
    ).toBe(true);
    expect(
      validateProposal({
        action: "run_schedule_now",
        params: { scheduleId: "t-1", expectedVersion: 1 },
      }).ok
    ).toBe(true);
    // The legacy recurrence keyword replaces the rule.
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, schedule: undefined, recurrence: "daily" },
      }).ok
    ).toBe(true);
  });

  it("accepts tasks as an open_view target and still rejects unknown views", () => {
    const res = validateProposal({
      action: "open_view",
      params: { view: "tasks" },
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.proposal.action === "open_view") {
      expect(res.proposal.params.view).toBe("tasks");
    }
    expect(
      validateProposal({ action: "open_view", params: { view: "nope" } }).ok
    ).toBe(false);
  });

  it("rejects an enabled key on create and inside a patch (MY-024)", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, enabled: true },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "edit_schedule",
        params: {
          scheduleId: "t-1",
          expectedVersion: 1,
          patch: { name: "x", enabled: true },
        },
      }).ok
    ).toBe(false);
    // And a version key never rides in a patch (MY-021).
    expect(
      validateProposal({
        action: "edit_schedule",
        params: {
          scheduleId: "t-1",
          expectedVersion: 1,
          patch: { name: "x", version: 9 },
        },
      }).ok
    ).toBe(false);
  });

  it("rejects a non-integer or sub-1 expectedVersion on every id-bound action", () => {
    const actions = [
      ["edit_schedule", { scheduleId: "t", patch: { name: "x" } }],
      ["pause_schedule", {}],
      ["resume_schedule", {}],
      ["run_schedule_now", {}],
    ] as const;
    for (const [action, extra] of actions) {
      for (const expectedVersion of [0, -1, 1.5, "2", null, undefined]) {
        expect(
          validateProposal({
            action,
            params: { scheduleId: "t", expectedVersion, ...extra },
          }).ok
        ).toBe(false);
      }
    }
  });

  it("rejects an empty patch and a missing patch object", () => {
    expect(
      validateProposal({
        action: "edit_schedule",
        params: { scheduleId: "t", expectedVersion: 1, patch: {} },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "edit_schedule",
        params: { scheduleId: "t", expectedVersion: 1 },
      }).ok
    ).toBe(false);
  });

  it("rejects a bad task action kind and its bad fields", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, action: { kind: "delete_session" } },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, action: "send_prompt" },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          action: { kind: "send_prompt", sessionId: "s", prompt: "  " },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          action: {
            kind: "start_workflow",
            workflowId: "wf",
            revision: "latest",
          },
        },
      }).ok
    ).toBe(false);
  });

  it("rejects a bad rule shape, a past runAt, and a daily rule without a zone", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, schedule: { kind: "yearly" } },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          schedule: { kind: "daily", hour: 24, minute: 0 },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          schedule: {
            kind: "once",
            runAt: new Date(Date.now() - HOUR).toISOString(),
          },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          schedule: { kind: "daily", hour: 9, minute: 0 },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          schedule: { kind: "daily", hour: 9, minute: 0 },
          timezone: "Europe/Athens",
        },
      }).ok
    ).toBe(true);
  });

  it("demands exactly one of schedule or recurrence, with a known keyword", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { name: "t", action: CREATE_BASE.action },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          recurrence: "hourly",
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, schedule: undefined, recurrence: "minutely" },
      }).ok
    ).toBe(false);
  });

  it("rejects an oversized prompt but keeps one at the cap", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          action: {
            kind: "send_prompt",
            sessionId: "s",
            prompt: "x".repeat(SCHEDULE_PROMPT_MAX_CHARS + 1),
          },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          action: {
            kind: "send_prompt",
            sessionId: "s",
            prompt: "x".repeat(SCHEDULE_PROMPT_MAX_CHARS),
          },
        },
      }).ok
    ).toBe(true);
  });

  it("strips control bytes from free text and rejects empty-after-strip text", () => {
    const NUL = String.fromCharCode(0);
    const stripped = validateProposal({
      action: "create_schedule",
      params: { ...CREATE_BASE, name: `Night${NUL}ly` },
    });
    expect(stripped.ok).toBe(true);
    if (stripped.ok && stripped.proposal.action === "create_schedule") {
      expect(stripped.proposal.params.name).toBe("Nightly");
    }
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, name: `${NUL} ${NUL}` },
      }).ok
    ).toBe(false);
    const prompt = validateProposal({
      action: "create_schedule",
      params: {
        ...CREATE_BASE,
        action: {
          kind: "send_prompt",
          sessionId: "s",
          prompt: `run${NUL}tests`,
        },
      },
    });
    expect(prompt.ok).toBe(true);
    if (prompt.ok && prompt.proposal.action === "create_schedule") {
      const action = prompt.proposal.params.action;
      if (action.kind === "send_prompt") expect(action.prompt).toBe("runtests");
    }
  });

  it("clamps a task create_session model to the static catalog", () => {
    const res = validateProposal({
      action: "create_schedule",
      params: {
        ...CREATE_BASE,
        action: {
          kind: "create_session",
          projectId: PROJECT.id,
          agentType: "claude",
          model: "not-a-real-model",
          name: "x",
          prompt: "go",
        },
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.proposal.action === "create_schedule") {
      const action = res.proposal.params.action;
      if (action.kind === "create_session") expect(action.model).toBeNull();
    }
  });

  it("rejects a bad missedPolicy and an unknown task id shape", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, missedPolicy: "retry_all" },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, missedPolicy: "catchup_once" },
      }).ok
    ).toBe(true);
    for (const params of [
      { scheduleId: "  ", expectedVersion: 1 },
      { expectedVersion: 1 },
    ]) {
      expect(validateProposal({ action: "pause_schedule", params }).ok).toBe(
        false
      );
    }
  });

  it("describes each action naming the task", () => {
    const create = describeProposal(
      validated("create_schedule", CREATE_BASE),
      ""
    );
    expect(create).toContain("Nightly tests");
    expect(create).toContain("paused");
    const edit = describeProposal(
      validated("edit_schedule", {
        scheduleId: "t-1",
        expectedVersion: 2,
        patch: { name: "x" },
      }),
      "Nightly tests"
    );
    expect(edit).toContain("Nightly tests");
    expect(edit).toContain("2");
    const resume = describeProposal(
      validated("resume_schedule", { scheduleId: "t-1", expectedVersion: 3 }),
      "Nightly tests"
    );
    expect(resume).toContain("Enable");
    expect(resume).toContain("3");
    expect(
      describeProposal(
        validated("pause_schedule", { scheduleId: "t-1", expectedVersion: 1 }),
        "Nightly tests"
      )
    ).toContain("Pause");
    expect(
      describeProposal(
        validated("run_schedule_now", {
          scheduleId: "t-1",
          expectedVersion: 1,
        }),
        "Nightly tests"
      )
    ).toContain("once now");
  });
});

// ─── executor / service contract (services mocked) ───────────────────────────

describe("executeScheduleAction — the service contract", () => {
  beforeEach(() => {
    svc.useMocks = true;
    manual.useMocks = true;
    svc.createScheduledTask.mockReset();
    svc.updateScheduledTask.mockReset();
    svc.getScheduleTask.mockReset();
    manual.runScheduledTaskNow.mockReset();
    manual.realScheduleDeps.mockReset();
  });
  afterEach(() => {
    svc.useMocks = false;
    manual.useMocks = false;
  });

  it("create passes actor assistant_proposal and NEVER an enabled field", async () => {
    svc.createScheduledTask.mockReturnValue({
      id: "t-1",
      name: "Nightly tests",
      version: 1,
      enabled: 0,
    });
    const outcome = await executeScheduleAction(
      validated("create_schedule", CREATE_BASE) as Extract<
        CommandProposal,
        { action: "create_schedule" }
      >
    );
    expect(outcome.ok).toBe(true);
    expect(svc.createScheduledTask).toHaveBeenCalledTimes(1);
    const [body, , opts] = svc.createScheduledTask.mock.calls[0];
    expect(Object.hasOwn(body as object, "enabled")).toBe(false);
    expect(opts).toEqual({ actor: "assistant_proposal" });
    if (outcome.ok) {
      expect(outcome.payload).toEqual({
        ok: true,
        scheduleId: "t-1",
        name: "Nightly tests",
        version: 1,
        enabled: false,
      });
    }
  });

  it("edit passes version: expectedVersion and exactly the patched fields", async () => {
    svc.updateScheduledTask.mockReturnValue({
      id: "t-1",
      name: "Renamed",
      version: 1,
      enabled: 1,
    });
    const outcome = await executeScheduleAction(
      validated("edit_schedule", {
        scheduleId: "t-1",
        expectedVersion: 1,
        patch: { name: "Renamed" },
      }) as Extract<CommandProposal, { action: "edit_schedule" }>
    );
    expect(outcome.ok).toBe(true);
    expect(svc.updateScheduledTask).toHaveBeenCalledWith(
      "t-1",
      { name: "Renamed", version: 1 },
      expect.any(Number)
    );
    if (outcome.ok) {
      expect(outcome.payload).toEqual({
        ok: true,
        scheduleId: "t-1",
        version: 1,
        name: "Renamed",
        enabled: true,
      });
    }
  });

  it("pause and resume pass exactly the stated enabled value", async () => {
    svc.updateScheduledTask.mockReturnValue({
      id: "t-1",
      name: "Nightly tests",
      version: 3,
      enabled: 0,
      nextRunAt: null,
    });
    const paused = await executeScheduleAction(
      validated("pause_schedule", {
        scheduleId: "t-1",
        expectedVersion: 3,
      }) as Extract<CommandProposal, { action: "pause_schedule" }>
    );
    expect(svc.updateScheduledTask).toHaveBeenCalledWith(
      "t-1",
      { enabled: false, version: 3 },
      expect.any(Number)
    );
    expect(paused.ok && paused.payload.enabled).toBe(false);

    svc.updateScheduledTask.mockReturnValue({
      id: "t-1",
      name: "Nightly tests",
      version: 3,
      enabled: 1,
      nextRunAt: "2027-01-01T09:00:00.000Z",
    });
    const resumed = await executeScheduleAction(
      validated("resume_schedule", {
        scheduleId: "t-1",
        expectedVersion: 3,
      }) as Extract<CommandProposal, { action: "resume_schedule" }>
    );
    expect(svc.updateScheduledTask).toHaveBeenLastCalledWith(
      "t-1",
      { enabled: true, version: 3 },
      expect.any(Number)
    );
    expect(resumed.ok && resumed.payload).toEqual({
      ok: true,
      scheduleId: "t-1",
      version: 3,
      enabled: true,
      nextRunAt: "2027-01-01T09:00:00.000Z",
    });
  });

  it("run_now refuses a missing task with 404 before any dispatch", async () => {
    svc.getScheduleTask.mockReturnValue(null);
    const outcome = await executeScheduleAction(
      validated("run_schedule_now", {
        scheduleId: "ghost",
        expectedVersion: 1,
      }) as Extract<CommandProposal, { action: "run_schedule_now" }>
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(404);
      expect(outcome.body.code).toBe("NOT_FOUND");
    }
    expect(manual.runScheduledTaskNow).not.toHaveBeenCalled();
  });

  it("run_now refuses a stale version with 409 REVISION_CONFLICT", async () => {
    svc.getScheduleTask.mockReturnValue({
      id: "t-1",
      version: 5,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const outcome = await executeScheduleAction(
      validated("run_schedule_now", {
        scheduleId: "t-1",
        expectedVersion: 2,
      }) as Extract<CommandProposal, { action: "run_schedule_now" }>
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(409);
      expect(outcome.body.code).toBe("REVISION_CONFLICT");
      expect(outcome.body.current).toEqual({
        version: 5,
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
    }
    expect(manual.runScheduledTaskNow).not.toHaveBeenCalled();
  });

  it("run_now dispatches once through realScheduleDeps at the bound version", async () => {
    svc.getScheduleTask.mockReturnValue({
      id: "t-1",
      version: 3,
      updatedAt: "u",
    });
    manual.realScheduleDeps.mockReturnValue({ marker: "deps" });
    manual.runScheduledTaskNow.mockResolvedValue({
      created: true,
      occurrence: { id: "occ-1", status: "dispatching" },
    });
    const outcome = await executeScheduleAction(
      validated("run_schedule_now", {
        scheduleId: "t-1",
        expectedVersion: 3,
        idempotencyKey: "retry-1",
      }) as Extract<CommandProposal, { action: "run_schedule_now" }>
    );
    expect(outcome.ok).toBe(true);
    expect(manual.runScheduledTaskNow).toHaveBeenCalledTimes(1);
    expect(manual.runScheduledTaskNow).toHaveBeenCalledWith("t-1", {
      idempotencyKey: "retry-1",
      deps: { marker: "deps" },
    });
    if (outcome.ok) {
      expect(outcome.payload).toEqual({
        ok: true,
        occurrenceId: "occ-1",
        status: "dispatching",
        created: true,
      });
    }
  });

  it("maps ScheduleConflictError to 409 + REVISION_CONFLICT with the current version", async () => {
    svc.updateScheduledTask.mockImplementation(() => {
      throw new ScheduleConflictError(
        "stale revision",
        4,
        "2026-02-02T00:00:00.000Z"
      );
    });
    const outcome = await executeScheduleAction(
      validated("edit_schedule", {
        scheduleId: "t-1",
        expectedVersion: 2,
        patch: { name: "x" },
      }) as Extract<CommandProposal, { action: "edit_schedule" }>
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(409);
      expect(outcome.body.code).toBe("REVISION_CONFLICT");
      expect(outcome.body.current).toEqual({
        version: 4,
        updatedAt: "2026-02-02T00:00:00.000Z",
      });
    }
  });

  it("maps ScheduleValidationError to its status + code, and rethrows other faults", async () => {
    svc.updateScheduledTask.mockImplementation(() => {
      throw new ScheduleValidationError(
        "name exceeds 256 characters",
        422,
        "INVALID_SCHEDULE"
      );
    });
    const refused = await executeScheduleAction(
      validated("edit_schedule", {
        scheduleId: "t-1",
        expectedVersion: 1,
        patch: { name: "x" },
      }) as Extract<CommandProposal, { action: "edit_schedule" }>
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.status).toBe(422);
      expect(refused.body.code).toBe("INVALID_SCHEDULE");
    }

    svc.updateScheduledTask.mockImplementation(() => {
      throw new Error("db gone");
    });
    await expect(
      executeScheduleAction(
        validated("edit_schedule", {
          scheduleId: "t-1",
          expectedVersion: 1,
          patch: { name: "x" },
        }) as Extract<CommandProposal, { action: "edit_schedule" }>
      )
    ).rejects.toThrow("db gone");
  });
});

// ─── previews (real services; nothing written) ───────────────────────────────

describe("resolveProposalPreview — scheduled tasks", () => {
  it("create previews paused with revision null and writes nothing", () => {
    const before = scheduleCount();
    const res = resolveProposalPreview(
      validated("create_schedule", CREATE_BASE) as Extract<
        CommandProposal,
        { action: "create_schedule" }
      >
    );
    expect(res.ok).toBe(true);
    expect(scheduleCount()).toBe(before);
    if (!res.ok) return;
    expect(res.preview.revision).toBeNull();
    expect(res.preview.target).toBe("Nightly tests");
    // The target session's harness facts, resolved server-side.
    expect(res.preview.provider).toBe("codex");
    expect(res.preview.model).toBe("opus");
    expect(res.preview.workingDirectory).toContain("the-grid");
    expect(res.preview.unattended).toEqual([
      "The task is saved paused — nothing runs until you enable it (Resume) after reviewing it.",
    ]);
  });

  it("create with a workflow target previews the saved worker harness", () => {
    const wf = createSavedWorkflow({
      name: "Ship it",
      doc: {
        name: "Ship it",
        workingDirectory: "~/work/the-grid",
        projectId: PROJECT.id,
        nodes: [
          { step: { id: "a", agent: "codex", task: "do a" }, x: 16, y: 16 },
        ],
        notes: [],
      },
      executionDefaults: {
        agentCount: 1,
        sameProfileForAll: true,
        conductor: { agent: "claude", model: null },
        worker: { agent: "codex", model: null },
      },
    });
    const res = resolveProposalPreview(
      validated("create_schedule", {
        name: "Weekly ship",
        action: {
          kind: "start_workflow",
          workflowId: wf.id,
          revision: "follow_latest",
        },
        recurrence: "weekly",
      }) as Extract<CommandProposal, { action: "create_schedule" }>
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.preview.provider).toBe("codex");
    expect(res.preview.revision).toBeNull();
  });

  it("edit previews the version pin and the exact unattended facts", () => {
    const task = seedTask();
    const paused = resolveProposalPreview(
      validated("edit_schedule", {
        scheduleId: task.id,
        expectedVersion: task.version,
        patch: { name: "Renamed" },
      }) as Extract<CommandProposal, { action: "edit_schedule" }>
    );
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;
    expect(paused.preview.revision).toEqual({
      kind: "schedule",
      id: task.id,
      value: task.version,
    });
    expect(paused.preview.target).toBe("Nightly tests");
    expect(paused.preview.unattended).toEqual([
      "Editing never enables or pauses the task — that stays exactly as it is now.",
    ]);

    // An ENABLED task says so explicitly, in one line.
    const enabledTask = seedTask({}, "operator");
    const enabled = resolveProposalPreview(
      validated("edit_schedule", {
        scheduleId: enabledTask.id,
        expectedVersion: enabledTask.version,
        patch: { name: "Renamed" },
      }) as Extract<CommandProposal, { action: "edit_schedule" }>
    );
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    expect(enabled.preview.unattended).toEqual([
      "Editing never enables or pauses the task — that stays exactly as it is now.",
      "The task is currently enabled — this edit leaves it running on its schedule.",
    ]);
  });

  it("resume previews the MY-024 lines bound to the exact version", () => {
    const task = seedTask();
    const res = resolveProposalPreview(
      validated("resume_schedule", {
        scheduleId: task.id,
        expectedVersion: task.version,
      }) as Extract<CommandProposal, { action: "resume_schedule" }>
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.preview.unattended).toEqual([
      `Enables version ${task.version}: Stoa dispatches this exact task definition unattended on its schedule.`,
      "It does not approve permission prompts, auto-merge, or a later edited version.",
    ]);
  });

  it("pause previews no consequences; run_now previews the manual-run lines", () => {
    const task = seedTask();
    const pause = resolveProposalPreview(
      validated("pause_schedule", {
        scheduleId: task.id,
        expectedVersion: task.version,
      }) as Extract<CommandProposal, { action: "pause_schedule" }>
    );
    expect(pause.ok && pause.preview.unattended).toEqual([]);

    const run = resolveProposalPreview(
      validated("run_schedule_now", {
        scheduleId: task.id,
        expectedVersion: task.version,
      }) as Extract<CommandProposal, { action: "run_schedule_now" }>
    );
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.preview.revision).toEqual({
      kind: "schedule",
      id: task.id,
      value: task.version,
    });
    expect(run.preview.unattended).toEqual([
      "Runs the task once now, unattended, under its own harness approval rules.",
      "A manual run leaves the schedule untouched.",
    ]);
  });

  it("refuses an unknown id (404), a stale version (409), and an archived task (409)", () => {
    const missing = resolveProposalPreview(
      validated("pause_schedule", {
        scheduleId: "ghost",
        expectedVersion: 1,
      }) as Extract<CommandProposal, { action: "pause_schedule" }>
    );
    expect(missing).toMatchObject({ ok: false, status: 404 });

    const task = seedTask();
    const stale = resolveProposalPreview(
      validated("resume_schedule", {
        scheduleId: task.id,
        expectedVersion: task.version + 3,
      }) as Extract<CommandProposal, { action: "resume_schedule" }>
    );
    expect(stale).toMatchObject({
      ok: false,
      status: 409,
      extra: {
        code: "REVISION_CONFLICT",
        current: { version: task.version },
      },
    });

    archiveScheduledTask(task.id);
    const archived = resolveProposalPreview(
      validated("run_schedule_now", {
        scheduleId: task.id,
        expectedVersion: task.version,
      }) as Extract<CommandProposal, { action: "run_schedule_now" }>
    );
    expect(archived).toMatchObject({
      ok: false,
      status: 409,
      extra: { code: "ARCHIVED" },
    });
  });

  it("create with an invalid definition is refused without writing", () => {
    const before = scheduleCount();
    // The shape validator already rejects a past runAt, so this branch is the
    // resolver's safety net for a proposal that only the service can refuse —
    // hand-built here to exercise the exact mapping.
    const res = resolveProposalPreview({
      action: "create_schedule",
      params: {
        ...CREATE_BASE,
        schedule: { kind: "once", runAt: "2020-01-01T00:00:00.000Z" },
      },
    } as Extract<CommandProposal, { action: "create_schedule" }>);
    expect(res).toMatchObject({ ok: false, status: 422 });
    expect(scheduleCount()).toBe(before);
  });
});

// ─── the real route round trip (digest gate → paused row) ────────────────────

function request(url: string, body: unknown, scope = "admin"): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-stoa-scope": scope },
    body: JSON.stringify(body),
  });
}

describe("preview → execute round trip (MY-021/MY-024)", () => {
  it("a confirmed create lands a PAUSED row with actor assistant_proposal", async () => {
    const preview = await previewPOST(
      request("http://local/api/command/preview", {
        action: "create_schedule",
        params: CREATE_BASE,
      })
    );
    expect(preview.status).toBe(200);
    const card = (await preview.json()) as {
      action: string;
      params: Record<string, unknown>;
      digest: string;
    };

    const exec = await executePOST(
      request("http://local/api/command/execute", {
        action: card.action,
        params: card.params,
        digest: card.digest,
      })
    );
    expect(exec.status).toBe(200);
    const payload = (await exec.json()) as {
      ok: boolean;
      scheduleId: string;
      enabled: boolean;
    };
    expect(payload.ok).toBe(true);
    expect(payload.enabled).toBe(false);
    const row = db()
      .prepare("SELECT enabled, actor, version FROM schedules WHERE id = ?")
      .get(payload.scheduleId) as
      { enabled: number; actor: string; version: number } | undefined;
    expect(row).toBeTruthy();
    expect(row?.enabled).toBe(0);
    expect(row?.actor).toBe("assistant_proposal");
  });

  it("execute without a digest is 400 CONFIRMATION_REQUIRED", async () => {
    const res = await executePOST(
      request("http://local/api/command/execute", {
        action: "create_schedule",
        params: CREATE_BASE,
      })
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code?: string }).code).toBe(
      "CONFIRMATION_REQUIRED"
    );
  });

  it("a digest over different params is 409 CONFIRMATION_MISMATCH", async () => {
    const preview = await previewPOST(
      request("http://local/api/command/preview", {
        action: "create_schedule",
        params: CREATE_BASE,
      })
    );
    const card = (await preview.json()) as { digest: string };
    const res = await executePOST(
      request("http://local/api/command/execute", {
        action: "create_schedule",
        params: { ...CREATE_BASE, name: "Something else" },
        digest: card.digest,
      })
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe(
      "CONFIRMATION_MISMATCH"
    );
    expect(scheduleCount()).toBe(0);
  });
});

// ─── the propose path (context catalogs + card) ──────────────────────────────

describe("runPropose — the id catalogs ride the context", () => {
  beforeEach(() => {
    ask.runAsk.mockReset();
    ask.gatherStoaContext.mockReset();
    ask.gatherStoaContext.mockResolvedValue("FLEET_CTX_MARKER");
  });

  it("renders the none sentinels when there is nothing saved", async () => {
    ask.runAsk.mockResolvedValue("You have nothing scheduled.");
    await runPropose({
      message: "what is scheduled?",
      history: [],
      provider: "claude",
    });
    const prompt = ask.runAsk.mock.calls[0][1] as string;
    expect(prompt).toContain("=== SAVED WORKFLOWS ===\n(none saved)");
    expect(prompt).toContain("=== SCHEDULED TASKS ===\n(none)");
  });

  it("lists the saved workflow and the task ids the actions need", async () => {
    const wf = seedWorkflow();
    const paused = seedTask();
    const enabled = seedTask(
      { name: "Hourly nudge", recurrence: "hourly", schedule: undefined },
      "operator"
    );
    ask.runAsk.mockResolvedValue("ok");
    await runPropose({
      message: "what can you target?",
      history: [],
      provider: "claude",
    });
    const prompt = ask.runAsk.mock.calls[0][1] as string;
    expect(prompt).toContain(
      `- id: ${wf.id} — name: Ship it — revision: ${wf.revision}`
    );
    expect(prompt).toContain(
      `- id: ${paused.id} — name: Nightly tests — paused — version: ${paused.version} — kind: send_prompt — next run: none`
    );
    expect(prompt).toContain(
      `- id: ${enabled.id} — name: Hourly nudge — enabled — version: ${enabled.version} — kind: send_prompt — next run: `
    );
  });

  it("appends the operator's extraContext AFTER the catalogs", async () => {
    seedTask();
    ask.runAsk.mockResolvedValue("ok");
    await runPropose({
      message: "m",
      history: [],
      provider: "claude",
      extraContext: "OPERATOR_MARKER_XYZ - attached session",
    });
    const prompt = ask.runAsk.mock.calls[0][1] as string;
    expect(prompt.indexOf("=== SCHEDULED TASKS ===")).toBeGreaterThan(0);
    expect(prompt.indexOf("OPERATOR_MARKER_XYZ")).toBeGreaterThan(
      prompt.indexOf("=== SCHEDULED TASKS ===")
    );
  });

  it("cards a create_schedule proposal with the resolver's preview", async () => {
    const params = {
      name: "Nightly tests",
      action: { kind: "send_prompt", sessionId: "sess-1", prompt: "run tests" },
      schedule: { kind: "once", runAt: futureIso() },
    };
    ask.runAsk.mockResolvedValue(
      `{"kind":"proposal","action":"create_schedule","params":${JSON.stringify(params)}}`
    );
    const reply = await runPropose({
      message: "schedule a nightly test run",
      history: [],
      provider: "claude",
    });
    expect(reply).toMatchObject({
      kind: "proposal",
      action: "create_schedule",
      project: { id: "", name: "" },
    });
    const proposal = validated("create_schedule", params);
    expect((reply as { digest: string }).digest).toBe(
      proposalDigest(proposal.action, proposal.params)
    );
    const preview = (reply as { preview: { unattended: string[] } }).preview;
    expect(preview.unattended).toEqual([
      "The task is saved paused — nothing runs until you enable it (Resume) after reviewing it.",
    ]);
    expect(scheduleCount()).toBe(0); // a card writes nothing
  });
});

// ─── the planner prompt lock ─────────────────────────────────────────────────

describe("buildCommandPrompt — the scheduled-task actions are taught", () => {
  it("names all five actions, the tasks view, and the id rules", () => {
    const prompt = buildCommandPrompt({
      context: "ctx",
      projects: [
        { id: "p1", name: "P", directory: "~/p", agentType: "claude" },
      ],
      message: "m",
    });
    for (const action of [
      "create_schedule",
      "edit_schedule",
      "pause_schedule",
      "resume_schedule",
      "run_schedule_now",
    ]) {
      expect(prompt).toContain(action);
    }
    expect(prompt).toContain('"tasks"');
    expect(prompt).toContain("SCHEDULED TASKS");
    expect(prompt).toContain("SAVED WORKFLOWS");
    expect(prompt).toContain("follow_latest");
    expect(prompt).toContain("starts paused");
    expect(prompt).toContain("never invent");
  });
});

// ─── the context-catalog import lock ─────────────────────────────────────────

describe("context-catalog import lock", () => {
  it("imports nothing that imports the assistant (no cycle through propose)", () => {
    const src = readFileSync(
      join(process.cwd(), "lib", "command", "context-catalog.ts"),
      "utf8"
    );
    expect(src).not.toMatch(/from "@\/lib\/assistant\//);
    expect(src).not.toMatch(/from "@\/lib\/schedule-service"/);
    expect(src).not.toMatch(/from "@\/lib\/schedule-targets"/);
    expect(src).not.toMatch(/from "\.\.\/assistant\//);
  });
});
