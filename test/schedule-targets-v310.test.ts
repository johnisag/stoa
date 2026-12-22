/**
 * V3-10 targets + occurrence semantics over a real in-memory SQLite (schema +
 * migrations, the `db` proxy mocked), a fake clock and injected canonical
 * services: assistant_turn / create_session / start_workflow success, failure
 * and ambiguous recovery; hash/target/revision drift; follow_latest on a
 * valid, invalid and deleted definition; Run now overlap + idempotency;
 * per-target cancel; archive vs physical delete; the long-running progression
 * mapping every run/turn state to the right occurrence state; assistant
 * proposals starting paused; notifications only for the four attention
 * statuses; events carrying ids only.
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

const notifyMock = vi.hoisted(() => vi.fn(async (_payload: unknown) => {}));
vi.mock("@/lib/push", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/push")>();
  return {
    ...actual,
    sendPushToAll: notifyMock,
  };
});

const events: unknown[] = [];
vi.mock("@/lib/server-events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server-events")>();
  return {
    ...actual,
    broadcastServerEvent: (event: unknown) => {
      events.push(event);
    },
  };
});

import {
  createSchedule,
  setScheduleEnabled,
  deleteSchedule,
} from "@/lib/scheduler";
import {
  createScheduledTask,
  getScheduleTask,
  updateScheduledTask,
  listScheduleTasks,
} from "@/lib/schedule-service";
import { dispatchInstant, runSchedulerTick } from "@/lib/schedule-tick";
import {
  expireStaleDispatchLeases,
  recoverSchedulesAtStartup,
} from "@/lib/schedule-recovery";
import {
  archiveScheduledTask,
  cancelScheduleOccurrence,
  listScheduleOccurrences,
  runScheduledTaskNow,
  ScheduleOverlapError,
} from "@/lib/schedule-manual";
import { reconcileLongRunningOccurrences } from "@/lib/schedule-progression";
import { ScheduleValidationError } from "@/lib/schedule-errors";
import { AssistantError } from "@/lib/assistant/errors";
import type { ScheduleDispatchDeps } from "@/lib/schedule-tick";
import type { ScheduleAction } from "@/lib/schedule-contract";
import type { ScheduleRow, ScheduleRunRow } from "@/lib/db/types";
import { enqueuePrompt, listQueue, clearQueue } from "@/lib/prompt-queue";
import { internalSessionProfile } from "./internal-session-fixture";

function db() {
  return state.db as InstanceType<typeof Database>;
}

const HOUR = 3_600_000;
const T0 = Date.parse("2026-06-27T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let nowMs = T0;

function addSession(id: string, role = "interactive") {
  const profile = role === "interactive" ? null : internalSessionProfile(role);
  db()
    .prepare(
      `INSERT INTO sessions
       (id, name, session_role, launch_profile_json, launch_profile_hash)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      id,
      id,
      role,
      profile?.profileJson ?? null,
      profile?.profileHash ?? null
    );
}

function addProject(id: string) {
  db()
    .prepare(
      `INSERT INTO projects (id, name, working_directory) VALUES (?, ?, ?)`
    )
    .run(id, id, "/tmp/proj");
}

function addConversation(id: string, opts: { archived?: boolean } = {}) {
  db()
    .prepare(
      `INSERT INTO assistant_conversations
       (id, title, default_provider, status, revision, archived_at)
       VALUES (?, ?, 'claude', 'active', 3, ?)`
    )
    .run(id, id, opts.archived ? iso(T0) : null);
}

function addSavedWorkflow(id: string, revision: number) {
  db()
    .prepare(
      `INSERT INTO saved_workflows (id, name, builder_doc, revision)
       VALUES (?, ?, '{}', ?)`
    )
    .run(id, id, revision);
}

function addConversationWithTurn(
  conversationId: string,
  turnId: string,
  idempotencyKey: string
) {
  addConversation(conversationId);
  db()
    .prepare(
      `INSERT INTO assistant_messages
       (id, conversation_id, sequence, turn_id, role, kind, body, idempotency_key)
       VALUES ('m1', ?, 1, ?, 'user', 'text', '{}', ?)`
    )
    .run(conversationId, turnId, idempotencyKey);
}

// ── injected canonical services (fakes) ──────────────────────────────────────

const CTX = {
  attachments: [],
  historyMessages: 0,
  historyBytes: 0,
  olderMessagesOmitted: 0,
};

let turnId = "turn-1";
let turnStatus = "generating";
const sendCalls: unknown[] = [];
const cancelTurnCalls: string[] = [];
const createdSessions: { id: string; name: string; initialPrompt?: string }[] =
  [];
let workflowRevision = 3;
/** A minimal VALID BuilderDoc: parseBuilderDoc + validateSpec must accept it. */
let workflowDoc: unknown = {
  name: "wf",
  workingDirectory: "/tmp/wf",
  nodes: [
    {
      id: "n1",
      x: 0,
      y: 0,
      step: { id: "step-1", agent: "claude", task: "do it" },
    },
  ],
  notes: [],
};
const startCalls: unknown[] = [];
let runView: { id: string; status: string } | null = null;
const cancelRunCalls: string[] = [];
let foundTurn: { id: string; status: string } | null | undefined;
let foundRunRow: { id: string; status: string } | null | undefined;

function fakeServices() {
  return {
    sendAssistantTurn: (async (input: {
      conversationId: string;
      idempotencyKey?: unknown;
      revision?: unknown;
    }) => {
      sendCalls.push(input);
      return {
        conversation: {},
        turn: { id: turnId, status: "generating", context: CTX, messages: [] },
        completion: Promise.resolve(),
      };
    }) as never,
    cancelAssistantTurn: ((conversationId: string) => {
      cancelTurnCalls.push(conversationId);
      return { ok: true, conversationId };
    }) as never,
    getAssistantTurn: (() => {
      if (foundTurn !== undefined) {
        return foundTurn === null
          ? null
          : { id: turnId, status: turnStatus, context: CTX, messages: [] };
      }
      return { id: turnId, status: turnStatus, context: CTX, messages: [] };
    }) as never,
    findAssistantTurn: (() => {
      if (foundTurn === null) return null;
      return {
        id: turnId,
        status: turnStatus,
        context: CTX,
        messages: [],
      };
    }) as never,
    createSession: ((params: unknown, project: unknown) => {
      const created = {
        id: `sess-new-${createdSessions.length + 1}`,
        name: "New Session",
        initialPrompt: `seed:${JSON.stringify(params)}:${(project as { id: string }).id}`,
      };
      createdSessions.push(created);
      return created;
    }) as never,
    getSavedWorkflow: (() => ({
      id: "wf-1",
      name: "wf",
      doc: workflowDoc,
      history: [],
      revision: workflowRevision,
      executionDefaults: {
        agentCount: 2,
        sameProfileForAll: true,
        conductor: {},
        worker: {},
      },
      createdAt: iso(T0),
      updatedAt: iso(T0),
      sourceManifest: null,
    })) as never,
    startWorkflowRun: ((input: unknown) => {
      startCalls.push(input);
      return {
        run: { id: "run-1", status: "pending", steps: {} },
        created: true,
      };
    }) as never,
    cancelWorkflowRun: (async (id: string) => {
      cancelRunCalls.push(id);
      return { id, status: "canceled", steps: {} };
    }) as never,
    getWorkflowRunView: (() =>
      runView ? { ...runView, steps: {} } : null) as never,
    findWorkflowRunByKey: (() => {
      if (foundRunRow === undefined) return null;
      return foundRunRow === null ? null : { id: "run-1", status: "succeeded" };
    }) as never,
  };
}

function makeDeps(): ScheduleDispatchDeps {
  return {
    enqueuePrompt: (sessionId, prompt) => {
      enqueuePrompt(sessionId, prompt);
    },
    isQueued: (sessionId, prompt) => listQueue(sessionId).includes(prompt),
    now: () => nowMs,
    services: fakeServices(),
  };
}

function allRuns(scheduleId: string): ScheduleRunRow[] {
  return db()
    .prepare(
      `SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY created_at, id`
    )
    .all(scheduleId) as ScheduleRunRow[];
}

function singleRun(scheduleId: string): ScheduleRunRow {
  const runs = allRuns(scheduleId);
  expect(runs).toHaveLength(1);
  return runs[0];
}

function statusOf(fn: () => unknown): number {
  try {
    fn();
  } catch (err) {
    if (err instanceof ScheduleValidationError) return err.status;
    throw err;
  }
  return 200;
}

async function statusOfAsync(fn: () => Promise<unknown>): Promise<number> {
  try {
    await fn();
    return 200;
  } catch (err) {
    if (err instanceof ScheduleValidationError) return err.status;
    throw err;
  }
}

function lastEvent(): Record<string, unknown> | undefined {
  return events[events.length - 1] as Record<string, unknown> | undefined;
}

const ASSISTANT_TURN: ScheduleAction = {
  kind: "assistant_turn",
  conversationId: "conv-1",
  prompt: "summarize",
};
const CREATE_SESSION: ScheduleAction = {
  kind: "create_session",
  projectId: "proj-1",
  agentType: "claude",
  model: null,
  name: "scheduled worker",
  prompt: "do the work",
};
const START_WORKFLOW: ScheduleAction = {
  kind: "start_workflow",
  workflowId: "wf-1",
  revision: 3,
};

function dueOnceTask(action: ScheduleAction) {
  return createScheduledTask(
    {
      name: "t",
      action,
      schedule: { kind: "interval", everyMinutes: 60, anchorAt: iso(T0) },
    },
    T0
  );
}

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().prepare("DELETE FROM schedule_runs").run();
  db().prepare("DELETE FROM schedules").run();
  db().prepare("DELETE FROM sessions").run();
  db().prepare("DELETE FROM assistant_conversations").run();
  db().prepare("DELETE FROM assistant_messages").run();
  db().prepare("DELETE FROM saved_workflows").run();
  db().prepare("DELETE FROM projects").run();
  addSession("sess-1");
  addProject("proj-1");
  addConversation("conv-1");
  addSavedWorkflow("wf-1", 3);
  nowMs = T0;
  turnId = "turn-1";
  turnStatus = "generating";
  sendCalls.length = 0;
  cancelTurnCalls.length = 0;
  createdSessions.length = 0;
  startCalls.length = 0;
  cancelRunCalls.length = 0;
  runView = null;
  foundTurn = undefined;
  foundRunRow = undefined;
  workflowRevision = 3;
  workflowDoc = {
    name: "wf",
    workingDirectory: "/tmp/wf",
    nodes: [
      {
        id: "n1",
        x: 0,
        y: 0,
        step: { id: "step-1", agent: "claude", task: "do it" },
      },
    ],
    notes: [],
  };
  events.length = 0;
  notifyMock.mockClear();
  clearQueue("sess-1");
  clearQueue("sess-new-1");
});

// ── assistant_turn ────────────────────────────────────────────────────────────

describe("assistant_turn target", () => {
  it("validates fields with 422s and a missing/archived conversation with 404", () => {
    const once = { kind: "once" as const, runAt: iso(T0 + HOUR) };
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: { kind: "assistant_turn", prompt: "p" },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(422);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: { kind: "assistant_turn", conversationId: "conv-1" },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(422);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: {
              kind: "assistant_turn",
              conversationId: "ghost",
              prompt: "p",
            },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(404);
    addConversation("conv-arch", { archived: true });
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: {
              kind: "assistant_turn",
              conversationId: "conv-arch",
              prompt: "p",
            },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(404);
    const ok = createScheduledTask(
      { action: ASSISTANT_TURN, schedule: once },
      T0
    );
    expect(ok.action).toEqual(ASSISTANT_TURN);
    expect(ok.actor).toBe("operator");
  });

  it("dispatches through sendAssistantMessage and stays running with the turn id", async () => {
    const s = dueOnceTask(ASSISTANT_TURN);
    nowMs = T0 + HOUR;
    const outcome = await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      makeDeps(),
      nowMs
    );
    expect(outcome).toBe("dispatched");
    expect(sendCalls).toHaveLength(1);
    const run = singleRun(s.id);
    expect(run.status).toBe("running");
    expect(run.turn_id).toBe("turn-1");
    // The occurrence id is the send's idempotency key; the conversation's own
    // revision is passed through.
    expect(sendCalls[0]).toMatchObject({
      conversationId: "conv-1",
      text: "summarize",
      revision: 3,
    });
    expect((sendCalls[0] as { idempotencyKey: string }).idempotencyKey).toBe(
      run.id
    );
    expect(lastEvent()).toMatchObject({
      type: "schedule_changed",
      scheduleId: s.id,
      occurrenceId: run.id,
    });
  });

  it("an active conversation turn skips the occurrence (one-active-turn rule)", async () => {
    const s = dueOnceTask(ASSISTANT_TURN);
    const deps = makeDeps();
    deps.services!.sendAssistantTurn = (async () => {
      throw new AssistantError("TURN_ACTIVE", 409, "already generating", {
        activeTurnId: "turn-ui",
      });
    }) as never;
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    expect(run.status).toBe("skipped_overlap");
    expect(run.error_summary).toContain("active turn");
  });

  it("progression maps the turn states to the right occurrence states", async () => {
    const s = dueOnceTask(ASSISTANT_TURN);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    expect(run.status).toBe("running");

    turnStatus = "completed";
    expect(await reconcileLongRunningOccurrences(deps)).toBe(1);
    expect(singleRun(s.id).status).toBe("completed");
    expect(notifyMock).not.toHaveBeenCalled(); // completion is quiet

    // waiting_approval → attention push
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    turnStatus = "needs_approval";
    notifyMock.mockClear();
    expect(await reconcileLongRunningOccurrences(deps)).toBe(1);
    expect(singleRun(s.id).status).toBe("waiting_approval");
    expect(notifyMock).toHaveBeenCalledTimes(1);
    expect(notifyMock.mock.calls[0][0]).toMatchObject({
      kind: "schedule",
      url: expect.stringContaining(encodeURIComponent(run.id)),
    });

    // The operator's decision moves the SAME waiting_approval occurrence to a
    // terminal state; it must not remain active and skip every later instant.
    turnStatus = "completed";
    notifyMock.mockClear();
    expect(await reconcileLongRunningOccurrences(deps)).toBe(1);
    expect(singleRun(s.id).status).toBe("completed");
    expect(notifyMock).not.toHaveBeenCalled();

    // failed → attention push
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    turnStatus = "failed";
    notifyMock.mockClear();
    await reconcileLongRunningOccurrences(deps);
    expect(singleRun(s.id).status).toBe("failed");
    expect(notifyMock).toHaveBeenCalledTimes(1);

    // canceled → quiet terminal
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    turnStatus = "canceled";
    notifyMock.mockClear();
    await reconcileLongRunningOccurrences(deps);
    expect(singleRun(s.id).status).toBe("canceled");
    expect(notifyMock).not.toHaveBeenCalled();

    // still generating → untouched
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    turnStatus = "generating";
    expect(await reconcileLongRunningOccurrences(deps)).toBe(0);
    expect(singleRun(s.id).status).toBe("running");
  });

  it("recovers by the idempotency key: settled turn resolves, missing turn interrupts", async () => {
    const s = dueOnceTask(ASSISTANT_TURN);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);

    // Simulate the restart: the occurrence is in flight again.
    db()
      .prepare(
        `UPDATE schedule_runs SET status = 'running', dispatch_lease_json = ? WHERE id = ?`
      )
      .run(
        JSON.stringify({ owner: "scheduler-1", expiresAt: iso(T0) }),
        run.id
      );
    foundTurn = null; // the send never persisted → interrupted, no duplicate
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.resolved).toBe(1);
    expect(singleRun(s.id).status).toBe("interrupted");
    expect(sendCalls).toHaveLength(1); // never re-sent

    // A settled turn resolves from its durable state.
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    foundTurn = undefined;
    turnStatus = "needs_approval";
    const second = await recoverSchedulesAtStartup(deps);
    expect(second.resolved).toBe(1);
    expect(singleRun(s.id).status).toBe("waiting_approval");
  });
});

// ── create_session ────────────────────────────────────────────────────────────

describe("create_session target", () => {
  it("validates through the Command parameter subset", () => {
    const once = { kind: "once" as const, runAt: iso(T0 + HOUR) };
    expect(
      statusOf(() =>
        createScheduledTask(
          { action: { kind: "create_session", prompt: "p" }, schedule: once },
          T0
        )
      )
    ).toBe(422); // no project
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: {
              kind: "create_session",
              projectId: "proj-1",
              agentType: "shell",
              prompt: "p",
            },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(422); // agent outside the session catalog
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: { kind: "create_session", projectId: "proj-1", prompt: "" },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(422); // empty prompt
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: {
              kind: "create_session",
              projectId: "ghost",
              agentType: "claude",
              prompt: "p",
            },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(404); // unknown project
    // An unknown model is CLAMPED to the static catalog (dropped to null), not
    // echoed into the stored definition.
    const ok = createScheduledTask(
      {
        action: {
          kind: "create_session",
          projectId: "proj-1",
          agentType: "claude",
          model: "junk-model",
          prompt: "p",
        },
        schedule: once,
      },
      T0
    );
    expect(ok.action).toMatchObject({
      kind: "create_session",
      projectId: "proj-1",
      agentType: "claude",
      model: null,
    });
  });

  it("executes through the Command boundary and ends delivered with the session id", async () => {
    const s = dueOnceTask(CREATE_SESSION);
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      makeDeps(),
      nowMs
    );
    expect(createdSessions).toHaveLength(1);
    const run = singleRun(s.id);
    expect(run.status).toBe("delivered"); // the session exists — not "success"
    expect(run.session_id).toBe(createdSessions[0].id);
    expect(run.run_id).toBeNull();
    // The seed prompt rides the same queue path a typed-ahead prompt does.
    expect(listQueue(createdSessions[0].id)).toEqual([
      createdSessions[0].initialPrompt,
    ]);
  });

  it("canceling a delivered create_session occurrence is refused with 409", async () => {
    const s = dueOnceTask(CREATE_SESSION);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    try {
      await cancelScheduleOccurrence(s.id, run.id, { deps });
      throw new Error("should have refused");
    } catch (err) {
      expect(err).toBeInstanceOf(ScheduleValidationError);
      expect((err as ScheduleValidationError).status).toBe(409);
      expect((err as ScheduleValidationError).code).toBe("CANCEL_CONFLICT");
    }
    expect(run.status).toBe("delivered"); // unchanged
  });

  it("an ambiguous create_session launch blocks the task for inspection", async () => {
    const s = dueOnceTask(CREATE_SESSION);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    db()
      .prepare(`UPDATE schedule_runs SET status = 'dispatching' WHERE id = ?`)
      .run(run.id);
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.quarantined).toBe(1);
    const after = singleRun(s.id);
    expect(after.status).toBe("failed");
    expect(after.failure_code).toBe("RECOVERY_BLOCKED");
    expect(getScheduleTask(s.id)!.enabled).toBe(0);
    expect(getScheduleTask(s.id)!.last_error).toContain("inspection");
  });

  it("expires an ambiguous live dispatch without retrying or allowing more occurrences", async () => {
    const s = dueOnceTask(CREATE_SESSION);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    db()
      .prepare(
        "UPDATE schedule_runs SET status = 'dispatching', dispatch_lease_json = ? WHERE id = ?"
      )
      .run(
        JSON.stringify({ owner: "scheduler-live", expiresAt: iso(nowMs - 1) }),
        run.id
      );

    expect(expireStaleDispatchLeases(nowMs, deps)).toBe(1);
    expect(singleRun(s.id).status).toBe("failed");
    expect(singleRun(s.id).failure_code).toBe("RECOVERY_BLOCKED");
    expect(getScheduleTask(s.id)!.enabled).toBe(0);
    expect(createdSessions).toHaveLength(1); // no blind second launch
    expect(expireStaleDispatchLeases(nowMs, deps)).toBe(0);
  });

  it("leaves an unexpired live dispatch lease untouched", async () => {
    const s = dueOnceTask(CREATE_SESSION);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    db()
      .prepare(
        "UPDATE schedule_runs SET status = 'dispatching', dispatch_lease_json = ? WHERE id = ?"
      )
      .run(
        JSON.stringify({
          owner: "scheduler-live",
          expiresAt: iso(nowMs + 1000),
        }),
        run.id
      );

    expect(expireStaleDispatchLeases(nowMs, deps)).toBe(0);
    expect(singleRun(s.id).status).toBe("dispatching");
    expect(getScheduleTask(s.id)!.enabled).toBe(1);
  });
});

// ── start_workflow ────────────────────────────────────────────────────────────

describe("start_workflow target", () => {
  it("validates the revision and refuses unknown or drifted targets with 404", () => {
    const once = { kind: "once" as const, runAt: iso(T0 + HOUR) };
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: { kind: "start_workflow", workflowId: "wf-1", revision: 0 },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(422);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: {
              kind: "start_workflow",
              workflowId: "wf-1",
              revision: "latest",
            },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(422);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: {
              kind: "start_workflow",
              workflowId: "ghost",
              revision: 1,
            },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(404);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: { kind: "start_workflow", workflowId: "wf-1", revision: 4 },
            schedule: once,
          },
          T0
        )
      )
    ).toBe(404); // the workflow is at revision 3 — a stale pin is refused
    const ok = createScheduledTask(
      { action: START_WORKFLOW, schedule: once },
      T0
    );
    expect(ok.action).toEqual(START_WORKFLOW);
    const follow = createScheduledTask(
      {
        action: {
          kind: "start_workflow",
          workflowId: "wf-1",
          revision: "follow_latest",
        },
        schedule: once,
      },
      T0
    );
    expect(follow.action).toEqual({
      kind: "start_workflow",
      workflowId: "wf-1",
      revision: "follow_latest",
    });
  });

  it("starts the pinned revision with the occurrence id as the idempotency key", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      makeDeps(),
      nowMs
    );
    const run = singleRun(s.id);
    expect(run.status).toBe("running");
    expect(run.run_id).toBe("run-1");
    expect(startCalls).toHaveLength(1);
    const call = startCalls[0] as {
      definition: { id: string; revision: number };
      idempotencyKey: string;
      maxParallelism: number;
    };
    expect(call.definition).toEqual({ id: "wf-1", revision: 3 });
    expect(call.maxParallelism).toBe(2);
    expect(call.idempotencyKey).toBe(run.id);
  });

  it("follow_latest resolves the CURRENT revision at dispatch", async () => {
    const s = dueOnceTask({
      kind: "start_workflow",
      workflowId: "wf-1",
      revision: "follow_latest",
    });
    workflowRevision = 5;
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      makeDeps(),
      nowMs
    );
    expect(startCalls).toHaveLength(1);
    expect(
      (startCalls[0] as { definition: { revision: number } }).definition
        .revision
    ).toBe(5);
    expect(singleRun(s.id).status).toBe("running");
  });

  it("a drifted pin or a deleted definition disables the task before any occurrence", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    db()
      .prepare(`UPDATE saved_workflows SET revision = 4 WHERE id = 'wf-1'`)
      .run();
    workflowRevision = 4;
    nowMs = T0 + HOUR;
    const outcome = await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      makeDeps(),
      nowMs
    );
    expect(outcome).toBe("target-gone");
    expect(startCalls).toHaveLength(0);
    expect(allRuns(s.id)).toHaveLength(0);
    const after = getScheduleTask(s.id)!;
    expect(after.enabled).toBe(0);
    expect(after.last_error).toContain("pinned revision 3");

    // A deleted definition never returns either.
    db()
      .prepare(`UPDATE saved_workflows SET revision = 3 WHERE id = 'wf-1'`)
      .run();
    db()
      .prepare(
        `UPDATE schedules SET enabled = 1, last_error = NULL WHERE id = ?`
      )
      .run(s.id);
    db().prepare(`DELETE FROM saved_workflows WHERE id = 'wf-1'`).run();
    const outcome2 = await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      makeDeps(),
      nowMs
    );
    expect(outcome2).toBe("target-gone");
    expect(getScheduleTask(s.id)!.last_error).toContain("wf-1");
  });

  it("an invalid or malformed definition fails visibly and pauses the task", async () => {
    const s = dueOnceTask({
      kind: "start_workflow",
      workflowId: "wf-1",
      revision: "follow_latest",
    });
    const deps = makeDeps();
    // An unparseable doc (the definition is invalid as saved).
    workflowDoc = { nodes: "not-a-list" };
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    expect(run.status).toBe("failed");
    expect(startCalls).toHaveLength(0);
    const after = getScheduleTask(s.id)!;
    expect(after.enabled).toBe(0); // paused with a bounded last error
    expect(after.last_error).toContain("malformed");
  });

  it("progression succeeds only from the run's own succeeded status", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    expect(run.status).toBe("running");
    // Launched, not finished: a still-running occurrence has no end time.
    expect(run.ended_at).toBeNull();

    // pending/running → untouched
    runView = { id: "run-1", status: "running" };
    expect(await reconcileLongRunningOccurrences(deps)).toBe(0);
    expect(singleRun(s.id).status).toBe("running");
    expect(singleRun(s.id).ended_at).toBeNull();

    // succeeded is the ONLY accepted success
    runView = { id: "run-1", status: "succeeded" };
    expect(await reconcileLongRunningOccurrences(deps)).toBe(1);
    expect(singleRun(s.id).status).toBe("succeeded");
    expect(singleRun(s.id).ended_at).not.toBeNull();
    expect(notifyMock).not.toHaveBeenCalled();

    // partial is NOT success — it is a failure
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    runView = { id: "run-1", status: "partial" };
    notifyMock.mockClear();
    await reconcileLongRunningOccurrences(deps);
    expect(singleRun(s.id).status).toBe("failed");
    expect(notifyMock).toHaveBeenCalledTimes(1);
    expect(notifyMock.mock.calls[0][0]).toMatchObject({ kind: "schedule" });

    // interrupted run → failed occurrence with the run id in the summary
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    runView = { id: "run-1", status: "interrupted" };
    await reconcileLongRunningOccurrences(deps);
    const settled = singleRun(s.id);
    expect(settled.status).toBe("failed");
    expect(settled.error_summary).toContain("run-1");
  });

  it("recovers a run by its idempotency key and never replays a launch", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    foundRunRow = { id: "run-1", status: "succeeded" };
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.resolved).toBe(1);
    expect(singleRun(s.id).status).toBe("succeeded");
    expect(startCalls).toHaveLength(1);

    // No run row: the launch never persisted → interrupted, no second start.
    db()
      .prepare(`UPDATE schedule_runs SET status = 'running' WHERE id = ?`)
      .run(run.id);
    foundRunRow = null;
    await recoverSchedulesAtStartup(deps);
    expect(singleRun(s.id).status).toBe("interrupted");
    expect(startCalls).toHaveLength(1);
  });

  it("canceling a running workflow occurrence cancels the run through the cancel service", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    const occurrence = await cancelScheduleOccurrence(s.id, run.id, { deps });
    expect(cancelRunCalls).toEqual(["run-1"]);
    expect(occurrence.status).toBe("canceled");
    expect(singleRun(s.id).status).toBe("canceled");
    // canceled is quiet
    expect(notifyMock).not.toHaveBeenCalled();
  });
});

// ── Run now, overlap, cancel, archive, delete ────────────────────────────────

describe("Run now (SCH-021)", () => {
  it("creates a manual occurrence at the current version and executes it", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    const deps = makeDeps();
    const { created, occurrence } = await runScheduledTaskNow(s.id, {
      deps,
      nowMs: T0 + 1,
    });
    expect(created).toBe(true);
    expect(occurrence.status).toBe("running");
    expect(occurrence.actor).toBe("operator");
    expect(occurrence.scheduleVersion).toBe(1);
    expect(startCalls).toHaveLength(1);
    // The cadence is untouched.
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + HOUR));
    expect(getScheduleTask(s.id)!.last_occurrence_id).toBe(occurrence.id);
  });

  it("is idempotent by key: a retry returns the SAME occurrence", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    const deps = makeDeps();
    const first = await runScheduledTaskNow(s.id, {
      deps,
      idempotencyKey: "client-key-1",
      nowMs: T0 + 1,
    });
    const retry = await runScheduledTaskNow(s.id, {
      deps,
      idempotencyKey: "client-key-1",
      nowMs: T0 + 2,
    });
    expect(retry.created).toBe(false);
    expect(retry.occurrence.id).toBe(first.occurrence.id);
    expect(startCalls).toHaveLength(1);
  });

  it("returns 409 with a link while an occurrence is active", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    const deps = makeDeps();
    const first = await runScheduledTaskNow(s.id, { deps, nowMs: T0 + 1 });
    expect(first.occurrence.status).toBe("running"); // long-running → active
    try {
      await runScheduledTaskNow(s.id, { deps, nowMs: T0 + 2 });
      throw new Error("should have conflicted");
    } catch (err) {
      expect(err).toBeInstanceOf(ScheduleOverlapError);
      expect((err as ScheduleOverlapError).activeOccurrenceId).toBe(
        first.occurrence.id
      );
      expect((err as ScheduleOverlapError).status).toBe(409);
    }
    expect(startCalls).toHaveLength(1);
  });

  it("refuses an archived or unknown task and an unavailable target", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    archiveScheduledTask(s.id, T0 + 1);
    expect(
      await statusOfAsync(() =>
        runScheduledTaskNow(s.id, { deps: makeDeps(), nowMs: T0 + 2 })
      )
    ).toBe(409);
    expect(
      await statusOfAsync(() =>
        runScheduledTaskNow("ghost", { deps: makeDeps() })
      )
    ).toBe(404);
    // Target gone (workflow deleted after create): 404, no dispatch, no disable.
    const s2 = dueOnceTask(START_WORKFLOW);
    db().prepare(`DELETE FROM saved_workflows WHERE id = 'wf-1'`).run();
    expect(
      await statusOfAsync(() =>
        runScheduledTaskNow(s2.id, { deps: makeDeps(), nowMs: T0 + 3 })
      )
    ).toBe(404);
    expect(startCalls).toHaveLength(0);
    expect(getScheduleTask(s2.id)!.enabled).toBe(1);
  });

  it("runs a paused task (pause stops the scheduler, not the operator)", async () => {
    const s = dueOnceTask(START_WORKFLOW);
    setScheduleEnabled(s.id, false);
    const deps = makeDeps();
    const { created, occurrence } = await runScheduledTaskNow(s.id, {
      deps,
      nowMs: T0 + 1,
    });
    expect(created).toBe(true);
    expect(occurrence.status).toBe("running");
  });
});

describe("cancel per target (SCH-014)", () => {
  it("removes a still-queued prompt and cancels the occurrence", async () => {
    const s = dueOnceTask({
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "queued work",
    });
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    expect(run.status).toBe("delivered");
    expect(listQueue("sess-1")).toEqual(["queued work"]);
    const occurrence = await cancelScheduleOccurrence(s.id, run.id, { deps });
    expect(occurrence.status).toBe("canceled");
    expect(listQueue("sess-1")).toEqual([]);
    expect(singleRun(s.id).status).toBe("canceled");
  });

  it("refuses canceling a prompt that already reached the terminal", async () => {
    const s = dueOnceTask({
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "p",
    });
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    clearQueue("sess-1"); // the terminal drained it
    try {
      await cancelScheduleOccurrence(s.id, run.id, { deps });
      throw new Error("should have refused");
    } catch (err) {
      expect((err as ScheduleValidationError).status).toBe(409);
      expect((err as ScheduleValidationError).code).toBe("CANCEL_CONFLICT");
    }
  });

  it("cancels an active assistant turn and reflects the settled state", async () => {
    const s = dueOnceTask(ASSISTANT_TURN);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    turnStatus = "canceled";
    const occurrence = await cancelScheduleOccurrence(s.id, run.id, { deps });
    expect(cancelTurnCalls).toEqual(["conv-1"]);
    expect(occurrence.status).toBe("canceled");
    expect(occurrence.turnId).toBe("turn-1");
  });

  it("cancels the occurrence's snapshotted conversation after a task edit", async () => {
    const s = dueOnceTask(ASSISTANT_TURN);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    const canonicalCancel = deps.services!.cancelAssistantTurn!;
    deps.services!.cancelAssistantTurn = ((
      conversationId: string,
      expectedTurnId?: string
    ) => {
      expect(expectedTurnId).toBe("turn-1");
      return canonicalCancel(conversationId, expectedTurnId);
    }) as never;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    addConversation("conv-2");
    updateScheduledTask(
      s.id,
      {
        version: 1,
        action: { ...ASSISTANT_TURN, conversationId: "conv-2" },
        schedule: { kind: "once", runAt: iso(T0 + 5 * HOUR) },
      },
      T0 + HOUR + 1
    );

    await cancelScheduleOccurrence(s.id, run.id, { deps });
    expect(cancelTurnCalls).toEqual(["conv-1"]);
  });

  it("refuses canceling a waiting_approval occurrence (cancel is not approval)", async () => {
    const s = dueOnceTask(ASSISTANT_TURN);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const run = singleRun(s.id);
    db()
      .prepare(
        `UPDATE schedule_runs SET status = 'waiting_approval' WHERE id = ?`
      )
      .run(run.id);
    try {
      await cancelScheduleOccurrence(s.id, run.id, { deps });
      throw new Error("should have refused");
    } catch (err) {
      expect((err as ScheduleValidationError).status).toBe(409);
    }
    expect(cancelTurnCalls).toHaveLength(0);
  });
});

describe("archive and physical delete (SCH-UI-004/005)", () => {
  it("archive hides, pauses and retains every occurrence; the list excludes it", async () => {
    const s = dueOnceTask({
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "p",
    });
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const wire = archiveScheduledTask(s.id, T0 + 2 * HOUR);
    expect(wire.archived_at).not.toBeNull();
    expect(wire.enabled).toBe(0);
    expect(allRuns(s.id)).toHaveLength(1); // history retained
    // Hidden from the default list, still readable by id.
    expect(listScheduleTasks(50, 0).schedules.map((t) => t.id)).not.toContain(
      s.id
    );
    expect(getScheduleTask(s.id)!.id).toBe(s.id);
    // A second archive is a no-op (idempotent).
    const again = archiveScheduledTask(s.id, T0 + 3 * HOUR);
    expect(again.archived_at).toBe(wire.archived_at);
    // Editing an archived task back to life is refused.
    expect(
      statusOf(() => updateScheduledTask(s.id, { enabled: true }, T0))
    ).toBe(409);
    // The tick never dispatches an archived task.
    const stats = await runSchedulerTick(deps);
    expect(stats.dueCount).toBe(0);
  });

  it("physical delete cascades the occurrence history (the separate confirmed op)", async () => {
    const s = dueOnceTask({
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "p",
    });
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      makeDeps(),
      nowMs
    );
    expect(allRuns(s.id)).toHaveLength(1);
    expect(deleteSchedule(s.id)).toBe(true);
    expect(allRuns(s.id)).toHaveLength(0);
    expect(getScheduleTask(s.id)).toBeNull();
  });
});

// ── occurrence pagination, assistant proposals, notifications ────────────────

describe("occurrence history page", () => {
  it("lists bounded occurrences newest first with nextOffset", async () => {
    const s = dueOnceTask({
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "p1",
    });
    const deps = makeDeps();
    for (let i = 1; i <= 3; i++) {
      nowMs = T0 + i * HOUR;
      await dispatchInstant(
        getScheduleTask(s.id)! as ScheduleRow,
        nowMs,
        "scheduler",
        deps,
        nowMs
      );
    }
    const page1 = listScheduleOccurrences(s.id, 2, 0);
    expect(page1.runs).toHaveLength(2);
    expect(page1.nextOffset).toBe(2);
    const page2 = listScheduleOccurrences(s.id, 2, 2);
    expect(page2.runs).toHaveLength(1);
    expect(page2.nextOffset).toBeNull();
    expect(statusOf(() => listScheduleOccurrences("ghost"))).toBe(404);
  });
});

describe("assistant-proposed tasks (MY-024)", () => {
  it("start paused whatever enabled the request carried, with the proposal actor", () => {
    const s = createScheduledTask(
      {
        name: "proposed",
        enabled: true,
        action: ASSISTANT_TURN,
        schedule: { kind: "once", runAt: iso(T0 + HOUR) },
      },
      T0,
      { actor: "assistant_proposal" }
    );
    expect(s.actor).toBe("assistant_proposal");
    expect(s.enabled).toBe(0);
    expect(s.nextRunAt).toBeNull(); // paused
    // Enabling later is the separate human confirmation — the plain route
    // keeps actor "operator".
    const resumed = updateScheduledTask(s.id, { enabled: true }, T0 + 1);
    expect(resumed.enabled).toBe(1);
    expect(resumed.actor).toBe("assistant_proposal");
    const operatorTask = createScheduledTask(
      {
        action: ASSISTANT_TURN,
        schedule: { kind: "once", runAt: iso(T0 + 5 * HOUR) },
      },
      T0
    );
    expect(operatorTask.actor).toBe("operator");
    expect(operatorTask.enabled).toBe(1);
  });

  it("MCP-proposed tasks also start paused despite an enabled request", () => {
    const s = createScheduledTask(
      {
        name: "from mcp",
        enabled: true,
        action: ASSISTANT_TURN,
        schedule: { kind: "once", runAt: iso(T0 + HOUR) },
      },
      T0,
      { actor: "mcp" }
    );
    expect(s.actor).toBe("mcp");
    expect(s.enabled).toBe(0);
    expect(s.nextRunAt).toBeNull();
  });
});

describe("notifications and events", () => {
  it("push only for failed/interrupted/missed/waiting_approval, quiet otherwise", async () => {
    // failed (hash mismatch)
    const s = dueOnceTask({
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "p",
    });
    db()
      .prepare(`UPDATE schedules SET action_hash = 'deadbeef' WHERE id = ?`)
      .run(s.id);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(notifyMock).toHaveBeenCalledTimes(1);
    expect(notifyMock.mock.calls[0][0]).toMatchObject({ kind: "schedule" });
    // Take the tampered task out of the missed-policy pass below.
    db().prepare(`UPDATE schedules SET enabled = 0 WHERE id = ?`).run(s.id);

    // missed (recovery; the attention push is fire-and-forget)
    notifyMock.mockClear();
    const s2 = createSchedule({
      sessionId: "sess-1",
      prompt: "p",
      recurrence: "hourly",
      runAt: iso(T0),
      nowMs: T0,
    });
    nowMs = T0 + 5 * HOUR;
    await recoverSchedulesAtStartup(deps);
    await vi.waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(1));
    expect(notifyMock.mock.calls[0][0]).toMatchObject({
      kind: "schedule",
      url: expect.stringContaining(encodeURIComponent(s2.id)),
    });

    // delivered is quiet (the successful dispatch above pushed only for the failure)
    notifyMock.mockClear();
    const s3 = dueOnceTask({
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "q",
    });
    nowMs = T0 + 7 * HOUR;
    await dispatchInstant(
      getScheduleTask(s3.id)! as ScheduleRow,
      nowMs,
      "scheduler",
      deps,
      nowMs
    );
    expect(notifyMock).not.toHaveBeenCalled();
    expect(singleRun(s3.id).status).toBe("delivered");
  });

  it("every broadcast carries ids only under the schedule_changed shape", async () => {
    const s = dueOnceTask(ASSISTANT_TURN);
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    await runScheduledTaskNow(s.id, { deps, nowMs });
    for (const event of events) {
      const e = event as Record<string, unknown>;
      expect(e.type).toBe("schedule_changed");
      expect(typeof e.scheduleId).toBe("string");
      // ids only — never a prompt body
      expect(
        Object.keys(e).every((k) =>
          ["type", "scheduleId", "occurrenceId"].includes(k)
        )
      ).toBe(true);
      expect(JSON.stringify(e)).not.toContain("summarize");
    }
    expect(events.length).toBeGreaterThan(0);
  });
});

// ── legacy semantics stay intact ──────────────────────────────────────────────

describe("legacy prompt semantics unchanged", () => {
  it("a legacy row still dispatches delivered and coalesces", async () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "legacy",
      recurrence: "hourly",
      runAt: iso(T0),
      nowMs: T0,
    });
    enqueuePrompt("sess-1", "legacy"); // still queued → coalesce
    nowMs = T0 + HOUR;
    const deps = makeDeps();
    const stats = await runSchedulerTick(deps);
    expect(stats.dispatched).toBe(1);
    expect(singleRun(s.id).status).toBe("skipped_overlap");
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 2 * HOUR));
  });

  it("a legacy enabled-only PATCH still works", () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "p",
      recurrence: "hourly",
      runAt: iso(T0 + HOUR),
      nowMs: T0,
    });
    expect(setScheduleEnabled(s.id, false)?.enabled).toBe(0);
  });
});
