/**
 * Scheduler v2 (V3-09) — the definition model and the dispatch engine over a
 * real in-memory SQLite (schema + migrations + queries, the `db` proxy mocked)
 * with a fake clock and fake targets. Locks: v2 body validation (bounded
 * 404/422s), version + action-hash on every material edit, the
 * DB-before-side-effect ordering, duplicate ticks (one occurrence, at most one
 * side effect), the 50-per-tick and 4-concurrent bounds, skipped_overlap,
 * pause, hash tamper, and the legacy rows staying on their legacy math.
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

import { createSchedule, setScheduleEnabled } from "@/lib/scheduler";
import {
  createScheduledTask,
  getScheduleTask,
  listScheduleTasks,
  updateScheduledTask,
} from "@/lib/schedule-service";
import {
  computeActionHash,
  nextRunAfterInstant,
  parseScheduleWriteBody,
} from "@/lib/schedule-definition";
import { runSchedulerTick, dispatchInstant } from "@/lib/schedule-tick";
import { ScheduleValidationError } from "@/lib/schedule-errors";
import { ScheduleConflictError } from "@/lib/schedule-errors";
import {
  SCHEDULE_RUN_STATUSES,
  SCHEDULE_TICK_MAX_DISPATCHES,
  type ScheduleAction,
} from "@/lib/schedule-contract";
import type { ScheduleRow, ScheduleRunRow } from "@/lib/db/types";
import type { ScheduleDispatchDeps } from "@/lib/schedule-tick";
import { internalSessionProfile } from "./internal-session-fixture";

function db() {
  return state.db as InstanceType<typeof Database>;
}

const HOUR = 3_600_000;
const T0 = Date.parse("2026-06-27T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let nowMs = T0;
let enqueueCalls: { sessionId: string; prompt: string }[] = [];
let queued: { sessionId: string; prompt: string }[] = [];

const deps: ScheduleDispatchDeps = {
  enqueuePrompt: (sessionId, prompt) => {
    enqueueCalls.push({ sessionId, prompt });
    queued.push({ sessionId, prompt });
  },
  isQueued: (sessionId, prompt) =>
    queued.some((q) => q.sessionId === sessionId && q.prompt === prompt),
  now: () => nowMs,
};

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

/** A due send_prompt task: interval anchored at T0 (first due T0+1h). */
function dueIntervalTask(prompt = "run tests", missedPolicy?: string) {
  return createScheduledTask(
    {
      name: "t",
      action: { kind: "send_prompt", sessionId: "sess-1", prompt },
      schedule: { kind: "interval", everyMinutes: 60, anchorAt: iso(T0) },
      missedPolicy,
    },
    T0
  );
}

function allRuns(scheduleId: string): ScheduleRunRow[] {
  return db()
    .prepare(
      `SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY created_at, id`
    )
    .all(scheduleId) as ScheduleRunRow[];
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

const SEND: ScheduleAction = {
  kind: "send_prompt",
  sessionId: "sess-1",
  prompt: "run tests",
};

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
  addSession("sess-1");
  nowMs = T0;
  enqueueCalls = [];
  queued = [];
});

describe("createScheduledTask (definition validation)", () => {
  it("creates a v2 once task: version 1, canonical hash, normalized rule", () => {
    const runAt = iso(T0 + HOUR);
    const s = createScheduledTask(
      {
        name: "nightly",
        enabled: true,
        action: SEND,
        schedule: { kind: "once", runAt },
      },
      T0
    );
    expect(s.version).toBe(1);
    expect(s.enabled).toBe(1);
    expect(s.action_kind).toBe("send_prompt");
    expect(s.action_hash).toBe(computeActionHash(SEND));
    expect(JSON.parse(s.schedule_json ?? "")).toEqual({ kind: "once", runAt });
    expect(s.next_run_at).toBe(runAt);
    expect(s.session_id).toBe("sess-1");
    expect(s.missed_policy).toBe("skip");
    expect(s.actor).toBe("operator");
    expect(s.timezone).toBeNull();
    expect(s.action).toEqual(SEND);
    expect(s.nextRunAt).toBe(runAt);
  });

  it("includes the persisted last outcome in list and detail reads", () => {
    const s = dueIntervalTask();
    db()
      .prepare(
        `INSERT INTO schedule_runs
          (id, schedule_id, schedule_version, definition_snapshot, scheduled_for,
           idempotency_key, status, created_at)
         VALUES ('occ-last', ?, 1, '{}', ?, ?, 'failed', ?)`
      )
      .run(s.id, iso(T0 + HOUR), iso(T0 + HOUR), iso(T0 + HOUR));
    db()
      .prepare(
        "UPDATE schedules SET last_occurrence_id = 'occ-last' WHERE id = ?"
      )
      .run(s.id);

    expect(
      listScheduleTasks().schedules.find((task) => task.id === s.id)
        ?.lastOccurrenceStatus
    ).toBe("failed");
    expect(getScheduleTask(s.id)?.lastOccurrenceStatus).toBe("failed");
  });

  it("enforces the 8 KiB UTF-8 target JSON bound before target dispatch", () => {
    expect(() =>
      parseScheduleWriteBody(
        {
          action: {
            kind: "create_session",
            projectId: "proj-1",
            agentType: "claude",
            model: null,
            name: "",
            prompt: "😀".repeat(3000),
          },
          schedule: { kind: "once", runAt: iso(T0 + HOUR) },
        },
        T0
      )
    ).toThrow(/8 KiB UTF-8/);
  });

  it("validates fields with bounded 422s and unknown targets with 404", () => {
    const daily = { kind: "daily", hour: 9, minute: 0 };
    expect(
      statusOf(() => createScheduledTask({ action: SEND, schedule: daily }, T0))
    ).toBe(422); // daily without a timezone
    expect(
      statusOf(() =>
        createScheduledTask(
          { action: SEND, schedule: daily, timezone: "Not/AZone" },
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
              conversationId: "c",
              prompt: "p",
            },
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
          },
          T0
        )
      )
    ).toBe(422); // assistant_turn is retired — un-creatable whatever the target
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: { ...SEND, sessionId: "ghost" },
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
          },
          T0
        )
      )
    ).toBe(404);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: { ...SEND, prompt: "x".repeat(20_001) },
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
          },
          T0
        )
      )
    ).toBe(422);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: SEND,
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
            missedPolicy: "replay",
          },
          T0
        )
      )
    ).toBe(422);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: SEND,
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
            recurrence: "hourly",
          },
          T0
        )
      )
    ).toBe(422); // both cadence shapes
    expect(statusOf(() => createScheduledTask({ action: SEND }, T0))).toBe(422); // neither
    expect(
      statusOf(() =>
        createScheduledTask({ action: SEND, recurrence: "minutely" }, T0)
      )
    ).toBe(422);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            name: "x".repeat(257),
            action: SEND,
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
          },
          T0
        )
      )
    ).toBe(422);
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            enabled: "yes",
            action: SEND,
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
          },
          T0
        )
      )
    ).toBe(422);
  });

  it("hides internal targets behind the same 404", () => {
    addSession("internal", "fleet_supervisor");
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: { ...SEND, sessionId: "internal" },
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
          },
          T0
        )
      )
    ).toBe(404);
  });

  it("enforces the per-session cap", () => {
    for (let i = 0; i < 100; i++) {
      createSchedule({ sessionId: "sess-1", prompt: `p${i}`, nowMs: T0 });
    }
    expect(
      statusOf(() =>
        createScheduledTask(
          {
            action: SEND,
            schedule: { kind: "once", runAt: iso(T0 + HOUR) },
          },
          T0
        )
      )
    ).toBe(422);
  });

  it("creates a wall-clock daily task anchored to its timezone", () => {
    const s = createScheduledTask(
      {
        action: SEND,
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "America/New_York",
      },
      T0
    );
    // 09:00 EDT on 2026-06-27 = 13:00Z — still ahead of T0=12:00Z.
    expect(s.next_run_at).toBe("2026-06-27T13:00:00.000Z");
    expect(s.timezone).toBe("America/New_York");
  });
});

describe("updates: version, hash, next-run recompute", () => {
  it("bumps version + hash on a prompt edit and keeps the cadence", () => {
    const s = dueIntervalTask("a");
    const updated = updateScheduledTask(
      s.id,
      { action: { ...SEND, prompt: "b" } },
      T0 + 1000
    );
    expect(updated.version).toBe(2);
    expect(updated.prompt).toBe("b");
    expect(updated.action_hash).not.toBe(s.action_hash);
    expect(updated.next_run_at).toBe(s.next_run_at); // cadence untouched
  });

  it("recomputes nextRunAt and bumps the version when the rule changes", () => {
    const s = dueIntervalTask();
    const updated = updateScheduledTask(
      s.id,
      {
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "America/New_York",
        recurrence: null,
      },
      T0 + 1000
    );
    expect(updated.version).toBe(2);
    expect(updated.next_run_at).toBe("2026-06-27T13:00:00.000Z");
    expect(updated.timezone).toBe("America/New_York");
    expect(JSON.parse(updated.schedule_json ?? "")).toEqual({
      kind: "daily",
      hour: 9,
      minute: 0,
    });
  });

  it("bumps the version on a timezone-only change and recomputes the wall clock", () => {
    const s = createScheduledTask(
      {
        action: SEND,
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "America/New_York",
      },
      T0
    );
    const updated = updateScheduledTask(
      s.id,
      { timezone: "Asia/Tokyo" },
      T0 + 1000
    );
    expect(updated.version).toBe(2);
    // 09:00 JST on 2026-06-28 = 2026-06-28T00:00:00Z.
    expect(updated.next_run_at).toBe("2026-06-28T00:00:00.000Z");
  });

  it("name and missedPolicy edits never bump the version", () => {
    const s = dueIntervalTask();
    const renamed = updateScheduledTask(
      s.id,
      { name: "renamed", missedPolicy: "catchup_once" },
      T0 + 1000
    );
    expect(renamed.version).toBe(1);
    expect(renamed.name).toBe("renamed");
    expect(renamed.missed_policy).toBe("catchup_once");
    expect(renamed.next_run_at).toBe(s.next_run_at);
  });

  it("pausing keeps the version and reports nextRunAt null", () => {
    const s = dueIntervalTask();
    const paused = updateScheduledTask(s.id, { enabled: false }, T0 + 1000);
    expect(paused.version).toBe(1);
    expect(paused.enabled).toBe(0);
    expect(paused.nextRunAt).toBeNull();
    expect(paused.next_run_at).toBe(s.next_run_at); // stored value kept
    const resumed = updateScheduledTask(
      paused.id,
      { enabled: true },
      T0 + 2000
    );
    expect(resumed.nextRunAt).toBe(s.next_run_at);
  });

  it("a stale revision is a 409 conflict carrying the current version", () => {
    const s = dueIntervalTask();
    expect(() =>
      updateScheduledTask(s.id, { name: "x", version: 99 }, T0)
    ).toThrow(ScheduleConflictError);
    try {
      updateScheduledTask(s.id, { name: "x", version: 99 }, T0);
    } catch (err) {
      expect((err as ScheduleConflictError).currentVersion).toBe(1);
    }
    // The matching version applies cleanly.
    expect(updateScheduledTask(s.id, { name: "x", version: 1 }, T0).name).toBe(
      "x"
    );
  });
});

describe("legacy rows stay on legacy math", () => {
  it("a legacy row reads v2 defaults and dispatches through the ledger", async () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "p",
      recurrence: "hourly",
      nowMs: T0,
    });
    const task = getScheduleTask(s.id)!;
    expect(task.action_hash).toBeNull();
    expect(task.schedule_json).toBeNull();
    expect(task.version).toBe(1);
    expect(task.missed_policy).toBe("skip");
    expect(task.action).toEqual({
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "p",
    });

    nowMs = T0 + HOUR;
    const stats = await runSchedulerTick(deps);
    expect(stats.dispatched).toBe(1);
    expect(enqueueCalls).toEqual([{ sessionId: "sess-1", prompt: "p" }]);
    // The cadence advanced with the LEGACY math (anchored to the old instant).
    const after = getScheduleTask(s.id)!;
    expect(after.next_run_at).toBe(iso(T0 + 2 * HOUR));
    expect(after.enabled).toBe(1);
    // The occurrence landed in the ledger as delivered.
    const runs = allRuns(s.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("delivered");
    expect(runs[0].idempotency_key).toBe(iso(T0 + HOUR));
    expect(runs[0].session_id).toBe("sess-1");
    expect(runs[0].dispatch_lease_json).toBeNull();
    expect(runs[0].definition_snapshot).toContain("hourly");
  });

  it("pauses and re-enables a legacy one-shot without touching its cadence", () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "p",
      runAt: iso(T0 + HOUR),
      nowMs: T0,
    });
    const paused = updateScheduledTask(
      s.id,
      { enabled: false, version: 1 },
      T0 + 1
    );
    expect(paused.enabled).toBe(0);
    expect(paused.next_run_at).toBe(iso(T0 + HOUR));
    expect(updateScheduledTask(s.id, { enabled: true }, T0 + 2).enabled).toBe(
      1
    );
    expect(
      statusOf(() => updateScheduledTask(s.id, { schedule: null }, T0 + 3))
    ).toBe(422);
  });
});

describe("the dispatch transaction (DB before side effects)", () => {
  it("commits the occurrence and the cadence BEFORE the enqueue runs", async () => {
    const s = dueIntervalTask();
    nowMs = T0 + HOUR;
    const row = getScheduleTask(s.id)! as ScheduleRow;
    const seen: { nextRunAt?: string; dispatchingRows?: number } = {};
    const probe: ScheduleDispatchDeps = {
      ...deps,
      enqueuePrompt: (sessionId, prompt) => {
        const after = getScheduleTask(s.id)!;
        seen.nextRunAt = after.next_run_at;
        seen.dispatchingRows = allRuns(s.id).filter(
          (r) => r.status === "dispatching"
        ).length;
        deps.enqueuePrompt(sessionId, prompt);
      },
    };
    const outcome = await dispatchInstant(
      row,
      T0 + HOUR,
      "scheduler",
      probe,
      nowMs
    );
    expect(outcome).toBe("dispatched");
    expect(seen.nextRunAt).toBe(iso(T0 + 2 * HOUR)); // already advanced
    expect(seen.dispatchingRows).toBe(1); // occurrence already committed
    expect(allRuns(s.id)[0].status).toBe("delivered");
  });

  it("coalesces a still-queued identical prompt (skipped, but advanced)", async () => {
    const s = dueIntervalTask("same");
    queued = [{ sessionId: "sess-1", prompt: "same" }];
    nowMs = T0 + HOUR;
    const outcome = await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(outcome).toBe("dispatched"); // planned + executed (coalesced inside)
    expect(enqueueCalls).toHaveLength(0);
    const run = allRuns(s.id)[0];
    expect(run.status).toBe("skipped_overlap");
    expect(run.error_summary).toContain("queued");
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 2 * HOUR));
  });

  it("disables a schedule whose target session is gone, with no occurrence", async () => {
    const s = dueIntervalTask();
    db().prepare("DELETE FROM sessions WHERE id = ?").run("sess-1");
    nowMs = T0 + HOUR;
    const outcome = await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(outcome).toBe("target-gone");
    expect(enqueueCalls).toHaveLength(0);
    expect(allRuns(s.id)).toHaveLength(0);
    const after = getScheduleTask(s.id)!;
    expect(after.enabled).toBe(0);
    expect(after.last_error).toContain("sess-1");
  });
});

describe("idempotency and bounds", () => {
  it("a repeated tick does not fire twice", async () => {
    const s = dueIntervalTask();
    nowMs = T0 + HOUR;
    await runSchedulerTick(deps);
    const second = await runSchedulerTick(deps);
    expect(second.dispatched).toBe(0);
    expect(enqueueCalls).toHaveLength(1);
    expect(allRuns(s.id)).toHaveLength(1);
    // The spent instant is consumed, not left churning.
    expect(second.duplicates + second.blocked).toBe(0);
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 2 * HOUR));
  });

  it("a duplicate occurrence advance preserves the latest occurrence link", async () => {
    const s = dueIntervalTask();
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    const occurrence = allRuns(s.id)[0];
    // Simulate a stale scheduler snapshot discovering the already-persisted
    // occurrence while the definition still points at the same due instant.
    db()
      .prepare(
        "UPDATE schedules SET next_run_at = ?, last_occurrence_id = NULL WHERE id = ?"
      )
      .run(iso(T0 + HOUR), s.id);

    const outcome = await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(outcome).toBe("duplicate");
    expect(getScheduleTask(s.id)!.last_occurrence_id).toBe(occurrence.id);
  });

  it("processes at most 50 due dispatches per tick", async () => {
    for (let i = 0; i < 60; i++) {
      createSchedule({
        sessionId: "sess-1",
        prompt: `p${i}`,
        runAt: iso(T0),
        nowMs: T0 - 1,
      });
    }
    const stats = await runSchedulerTick(deps);
    expect(stats.dueCount).toBe(SCHEDULE_TICK_MAX_DISPATCHES);
    expect(enqueueCalls).toHaveLength(SCHEDULE_TICK_MAX_DISPATCHES);
    const next = await runSchedulerTick(deps);
    expect(next.dispatched).toBe(10);
    expect(enqueueCalls).toHaveLength(60);
  });

  it("runs at most 4 concurrent target calls", async () => {
    for (let i = 0; i < 20; i++) {
      createSchedule({
        sessionId: "sess-1",
        prompt: `p${i}`,
        runAt: iso(T0),
        nowMs: T0 - 1,
      });
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const slow: ScheduleDispatchDeps = {
      ...deps,
      enqueuePrompt: async (sessionId, prompt) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
        deps.enqueuePrompt(sessionId, prompt);
      },
    };
    await runSchedulerTick(slow);
    expect(enqueueCalls).toHaveLength(20);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1); // parallelism actually happened
  });
});

describe("overlap and pause", () => {
  it("persists skipped_overlap, links it and advances", async () => {
    const s = dueIntervalTask();
    const insert = db().prepare(
      `INSERT INTO schedule_runs
        (id, schedule_id, schedule_version, definition_snapshot, scheduled_for,
         idempotency_key, status, actor, created_at, started_at)
       VALUES ('occ-active', ?, 1, '{}', ?, ?, 'running', 'scheduler', ?, ?)`
    );
    insert.run(s.id, iso(T0), iso(T0), iso(T0), iso(T0));
    nowMs = T0 + HOUR;
    const outcome = await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(outcome).toBe("overlap");
    expect(enqueueCalls).toHaveLength(0);
    const runs = allRuns(s.id);
    expect(runs).toHaveLength(2);
    const skipped = runs.find((r) => r.status === "skipped_overlap")!;
    expect(skipped.idempotency_key).toBe(iso(T0 + HOUR));
    expect(skipped.error_summary).toContain("occ-active");
    const after = getScheduleTask(s.id)!;
    expect(after.last_occurrence_id).toBe(skipped.id);
    expect(after.next_run_at).toBe(iso(T0 + 2 * HOUR));
    expect(after.enabled).toBe(1);
  });

  it("a paused task is never dispatched", async () => {
    const s = dueIntervalTask();
    setScheduleEnabled(s.id, false);
    nowMs = T0 + HOUR;
    const stats = await runSchedulerTick(deps);
    expect(stats.dueCount).toBe(0);
    expect(enqueueCalls).toHaveLength(0);
  });

  it("an edit between the due read and the plan blocks the old definition", async () => {
    const s = dueIntervalTask("old");
    const stale = getScheduleTask(s.id)! as ScheduleRow;
    updateScheduledTask(s.id, { action: { ...SEND, prompt: "new" } }, T0 + 1);
    nowMs = T0 + HOUR;
    const outcome = await dispatchInstant(
      stale,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(outcome).toBe("blocked");
    expect(enqueueCalls).toHaveLength(0);
    // The NEW definition dispatches from a fresh snapshot.
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(enqueueCalls).toEqual([{ sessionId: "sess-1", prompt: "new" }]);
  });
});

describe("hash and status model", () => {
  it("a tampered action hash blocks dispatch and records a bounded failure", async () => {
    const s = dueIntervalTask();
    db()
      .prepare("UPDATE schedules SET action_hash = 'deadbeef' WHERE id = ?")
      .run(s.id);
    nowMs = T0 + HOUR;
    const outcome = await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(outcome).toBe("hash-mismatch");
    expect(enqueueCalls).toHaveLength(0);
    const run = allRuns(s.id)[0];
    expect(run.status).toBe("failed");
    expect(run.failure_code).toBe("ACTION_HASH_MISMATCH");
    const after = getScheduleTask(s.id)!;
    expect(after.last_error).toContain("hash");
    expect(after.enabled).toBe(1);
    expect(after.next_run_at).toBe(iso(T0 + 2 * HOUR)); // instant consumed
  });

  it("delivered, completed and succeeded stay distinct", async () => {
    expect(new Set(SCHEDULE_RUN_STATUSES).size).toBe(
      SCHEDULE_RUN_STATUSES.length
    );
    expect(SCHEDULE_RUN_STATUSES).toContain("delivered");
    expect(SCHEDULE_RUN_STATUSES).toContain("completed");
    expect(SCHEDULE_RUN_STATUSES).toContain("succeeded");
    // A send_prompt occurrence ends delivered — never completed/succeeded.
    const s = dueIntervalTask();
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      deps,
      nowMs
    );
    expect(allRuns(s.id)[0].status).toBe("delivered");
  });
});

// A stale due instant — a task resumed long after it was paused, or a host
// that slept across many instants — fires at most once and then jumps to the
// next FUTURE instant (SCH-031: no backlog replay). The v2 branch used to step
// one rule period past the DUE instant, so the row stayed due and every tick
// dispatched one more stale occurrence, each with a real side effect.
describe("a stale due instant never replays its backlog (SCH-031)", () => {
  const MINUTE = 60_000;

  function rowOf(id: string): ScheduleRow {
    return db()
      .prepare("SELECT * FROM schedules WHERE id = ?")
      .get(id) as ScheduleRow;
  }

  it("nextRunAfterInstant anchors a v2 rule on now, not on the due instant", () => {
    const s = createScheduledTask(
      {
        action: SEND,
        schedule: { kind: "interval", everyMinutes: 5, anchorAt: iso(T0) },
      },
      T0
    );
    const row = rowOf(s.id);
    // Normally late (25 s): the very next period, as before.
    expect(
      nextRunAfterInstant(row, T0 + 5 * MINUTE, T0 + 5 * MINUTE + 25_000)
    ).toBe(iso(T0 + 10 * MINUTE));
    // Eight hours late: the first instant after NOW — not five minutes past
    // the due one.
    expect(nextRunAfterInstant(row, T0 + 5 * MINUTE, T0 + 8 * HOUR)).toBe(
      iso(T0 + 8 * HOUR + 5 * MINUTE)
    );

    const daily = createScheduledTask(
      {
        action: SEND,
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "America/New_York",
      },
      T0
    );
    const due = Date.parse("2026-06-27T13:00:00.000Z"); // 09:00 EDT that day
    const late = Date.parse("2026-07-11T12:00:00.000Z"); // 08:00 EDT, 14 days on
    expect(nextRunAfterInstant(rowOf(daily.id), due, late)).toBe(
      "2026-07-11T13:00:00.000Z"
    );
  });

  it("a task resumed long after its pause dispatches once, then waits for a future instant", async () => {
    const s = dueIntervalTask(); // due T0+1h
    updateScheduledTask(s.id, { enabled: false }, T0 + 1000);
    // Ten hours later the operator resumes it; the stored instant is stale.
    nowMs = T0 + 11 * HOUR;
    updateScheduledTask(s.id, { enabled: true }, nowMs);
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + HOUR));

    const first = await runSchedulerTick(deps);
    expect(first.dispatched).toBe(1);
    // The one stale fire, then the NEXT FUTURE instant — not T0+2h.
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 12 * HOUR));

    const second = await runSchedulerTick(deps);
    expect(second.dispatched).toBe(0);
    expect(enqueueCalls).toHaveLength(1);
    expect(allRuns(s.id)).toHaveLength(1);
  });

  it("a host that slept across many instants fires once, not once per missed instant", async () => {
    const s = createScheduledTask(
      {
        action: SEND,
        schedule: { kind: "interval", everyMinutes: 5, anchorAt: iso(T0) },
      },
      T0
    );
    // The process stayed up but its timers paused for eight hours (96 instants).
    nowMs = T0 + 8 * HOUR;
    await runSchedulerTick(deps);
    nowMs += 30_000;
    await runSchedulerTick(deps);
    expect(enqueueCalls).toHaveLength(1);
    expect(allRuns(s.id)).toHaveLength(1);
    expect(Date.parse(getScheduleTask(s.id)!.next_run_at!)).toBeGreaterThan(
      nowMs
    );
  });

  it("a spent one-shot resumed late fires once and disables itself", async () => {
    const s = createScheduledTask(
      {
        action: SEND,
        schedule: { kind: "once", runAt: iso(T0 + HOUR) },
      },
      T0
    );
    updateScheduledTask(s.id, { enabled: false }, T0 + 1000);
    nowMs = T0 + 5 * HOUR;
    updateScheduledTask(s.id, { enabled: true }, nowMs);

    await runSchedulerTick(deps);
    expect(enqueueCalls).toHaveLength(1);
    const after = getScheduleTask(s.id)!;
    expect(after.enabled).toBe(0);
    expect(after.nextRunAt).toBeNull();
    expect(allRuns(s.id)).toHaveLength(1);
  });
});
