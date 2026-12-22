/**
 * Scheduler v2 startup recovery (SCH-030…034) over a real in-memory SQLite
 * (the `db` proxy mocked) with a fake clock and fake targets: crash before
 * launch, crash during the prompt enqueue, the interrupted status, one-jump
 * skip, the 15-minute catch-up window, the multi-month missed-backlog cap,
 * hash tampering, pause, and the one-timer lifecycle.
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

import { createSchedule } from "@/lib/scheduler";
import { createScheduledTask, getScheduleTask } from "@/lib/schedule-service";
import {
  dispatchInstant,
  runSchedulerTick,
  type ScheduleDispatchDeps,
} from "@/lib/schedule-tick";
import { recoverSchedulesAtStartup } from "@/lib/schedule-recovery";
import {
  SCHEDULER_TICK_INTERVAL_MS,
  startScheduler,
} from "@/lib/schedule-lifecycle";
import type { ScheduleRow, ScheduleRunRow } from "@/lib/db/types";
import type { ScheduleAction } from "@/lib/schedule-contract";
import { internalSessionProfile } from "./internal-session-fixture";

function db() {
  return state.db as InstanceType<typeof Database>;
}

const HOUR = 3_600_000;
const T0 = Date.parse("2026-06-27T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let nowMs = T0;
let enqueueCalls: { sessionId: string; prompt: string }[] = [];

const deps: ScheduleDispatchDeps = {
  enqueuePrompt: (sessionId, prompt) => {
    enqueueCalls.push({ sessionId, prompt });
  },
  isQueued: () => false,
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

const SEND: ScheduleAction = {
  kind: "send_prompt",
  sessionId: "sess-1",
  prompt: "run tests",
};

/** An interval task anchored at T0 (first due T0+1h). */
function intervalTask(everyMinutes = 60, missedPolicy?: string) {
  return createScheduledTask(
    {
      name: "t",
      action: SEND,
      schedule: { kind: "interval", everyMinutes, anchorAt: iso(T0) },
      missedPolicy,
    },
    T0
  );
}

/** Simulate a crash mid-dispatch: an occurrence leased by a DEAD process. */
function crashMidDispatch(
  scheduleId: string,
  dueMs: number,
  lease: { owner: string; expiresAt: string }
): void {
  db()
    .prepare(
      `INSERT INTO schedule_runs
        (id, schedule_id, schedule_version, definition_snapshot, scheduled_for,
         idempotency_key, status, dispatch_lease_json, actor, created_at, started_at)
       VALUES ('occ-crash', ?, 1, '{}', ?, ?, 'dispatching', ?, 'scheduler', ?, ?)`
    )
    .run(
      scheduleId,
      iso(dueMs),
      iso(dueMs),
      JSON.stringify(lease),
      iso(dueMs),
      iso(dueMs)
    );
}

function allRuns(scheduleId: string): ScheduleRunRow[] {
  return db()
    .prepare(
      `SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY created_at, id`
    )
    .all(scheduleId) as ScheduleRunRow[];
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
  addSession("sess-1");
  nowMs = T0;
  enqueueCalls = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("in-flight reconciliation (SCH-030/033)", () => {
  it("a crash before launch becomes interrupted — never delivered, never re-fired", async () => {
    const s = intervalTask();
    crashMidDispatch(s.id, T0 + HOUR, {
      owner: "scheduler-999999",
      expiresAt: iso(T0 + 30 * 60_000), // stale: expired before the restart
    });
    nowMs = T0 + HOUR + 60_000;
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.resolved).toBe(1);
    expect(enqueueCalls).toHaveLength(0);
    const run = allRuns(s.id)[0];
    expect(run.status).toBe("interrupted");
    expect(run.failure_code).toBe("INTERRUPTED");
    expect(run.dispatch_lease_json).toBeNull();
    expect(run.ended_at).not.toBeNull();

    // The tick cannot re-fire the interrupted instant: recovery's missed pass
    // saw the existing occurrence key and consumed the instant (advanced).
    const stats = await runSchedulerTick(deps);
    expect(stats.dispatched).toBe(0);
    expect(stats.dueCount).toBe(0);
    expect(enqueueCalls).toHaveLength(0);
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 2 * HOUR));
  });

  it("a throw during the prompt enqueue records interrupted and never duplicates", async () => {
    const s = intervalTask();
    let attempts = 0;
    const throwing: ScheduleDispatchDeps = {
      ...deps,
      enqueuePrompt: () => {
        attempts++;
        throw new Error("pane died mid-tick");
      },
    };
    nowMs = T0 + HOUR;
    await dispatchInstant(
      getScheduleTask(s.id)! as unknown as ScheduleRow,
      T0 + HOUR,
      "scheduler",
      throwing,
      nowMs
    );
    expect(attempts).toBe(1);
    const run = allRuns(s.id)[0];
    expect(run.status).toBe("interrupted");
    expect(run.failure_code).toBe("EXECUTOR_FAILED");
    // The cadence already advanced, so a later tick cannot blindly re-fire.
    const stats = await runSchedulerTick(deps);
    expect(stats.dispatched).toBe(0);
    expect(enqueueCalls).toHaveLength(0);
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 2 * HOUR));
  });
});

describe("missed policies (SCH-031/032)", () => {
  it("skip keeps the one-jump behavior: one missed record + bounded count", async () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "p",
      recurrence: "hourly",
      runAt: iso(T0),
      nowMs: T0,
    });
    nowMs = T0 + 72 * HOUR + 30 * 60_000; // a 3-day outage
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.missed).toBe(1);
    expect(enqueueCalls).toHaveLength(0);
    const runs = allRuns(s.id);
    expect(runs).toHaveLength(1); // no backlog replay
    expect(runs[0].status).toBe("missed");
    expect(runs[0].idempotency_key).toBe(iso(T0 + 72 * HOUR)); // latest elapsed
    expect(runs[0].error_summary).toContain("71 older");
    // One jump to the next FUTURE instant.
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 73 * HOUR));
    expect(getScheduleTask(s.id)!.enabled).toBe(1);
  });

  it("catchup_once dispatches the latest instant within 15 minutes", async () => {
    const s = intervalTask(60, "catchup_once");
    nowMs = T0 + 3 * HOUR + 5 * 60_000; // latest missed instant is 5 min old
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.caughtUp).toBe(1);
    expect(result.missed).toBe(1); // the 2 older instants coalesce into one
    expect(enqueueCalls).toEqual([
      { sessionId: "sess-1", prompt: SEND.prompt },
    ]);
    const runs = allRuns(s.id);
    const delivered = runs.find((r) => r.status === "delivered")!;
    expect(delivered.idempotency_key).toBe(iso(T0 + 3 * HOUR));
    expect(delivered.actor).toBe("recovery");
    const missedRun = runs.find((r) => r.status === "missed")!;
    expect(missedRun.idempotency_key).toBe(iso(T0 + HOUR));
    expect(missedRun.error_summary).toContain("2 older");
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 4 * HOUR));
  });

  it("catchup_once outside the window coalesces into missed without dispatch", async () => {
    const s = intervalTask(120, "catchup_once"); // first due T0+2h
    nowMs = T0 + 9 * HOUR; // latest elapsed T0+8h, one hour old
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.caughtUp).toBe(0);
    expect(result.missed).toBe(1);
    expect(enqueueCalls).toHaveLength(0);
    const missedRun = allRuns(s.id)[0];
    expect(missedRun.status).toBe("missed");
    expect(missedRun.idempotency_key).toBe(iso(T0 + 8 * HOUR));
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 10 * HOUR));
    expect(getScheduleTask(s.id)!.enabled).toBe(1);
  });

  it("a one-time catchup task outside the window becomes missed and stops", async () => {
    const s = createScheduledTask(
      {
        name: "t",
        action: SEND,
        schedule: { kind: "once", runAt: iso(T0 + HOUR) },
        missedPolicy: "catchup_once",
      },
      T0
    );
    nowMs = T0 + 2 * HOUR;
    await recoverSchedulesAtStartup(deps);
    expect(enqueueCalls).toHaveLength(0);
    const runs = allRuns(s.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("missed");
    const after = getScheduleTask(s.id)!;
    expect(after.enabled).toBe(0); // spent one-shot
    expect(after.next_run_at).toBe(iso(T0 + HOUR));
  });

  it("a multi-month outage creates ONE bounded missed record, not a backlog", async () => {
    const s = intervalTask(5); // every 5 minutes
    nowMs = T0 + 92 * 24 * HOUR; // ~3 months ≈ 26k elapsed instants
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.missed).toBe(1);
    const runs = allRuns(s.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("missed");
    expect(runs[0].error_summary).toMatch(/missed \d+ older elapsed instant/);
    const next = getScheduleTask(s.id)!.next_run_at!;
    expect(Date.parse(next)).toBeGreaterThan(nowMs); // advanced to the future
    expect(enqueueCalls).toHaveLength(0);
  });

  it("daily wall-clock probing is capped on a huge outage", async () => {
    const s = createScheduledTask(
      {
        name: "t",
        action: SEND,
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "America/New_York",
      },
      T0
    );
    nowMs = T0 + 400 * 24 * HOUR; // ~13 months of daily instants
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.missed).toBe(1);
    const runs = allRuns(s.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].error_summary).toContain("199+"); // probe cap, bounded
    const next = getScheduleTask(s.id)!.next_run_at!;
    expect(Date.parse(next)).toBeGreaterThan(nowMs);
  });

  it("a paused task recovers no policy and dispatches nothing", async () => {
    const s = intervalTask();
    db().prepare("UPDATE schedules SET enabled = 0 WHERE id = ?").run(s.id);
    nowMs = T0 + 5 * HOUR;
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.missed).toBe(0);
    expect(enqueueCalls).toHaveLength(0);
    expect(allRuns(s.id)).toHaveLength(0);
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + HOUR));
  });
});

describe("tamper and lifecycle", () => {
  it("a tampered hash cannot catch up: bounded failure, no dispatch", async () => {
    const s = intervalTask(60, "catchup_once");
    db()
      .prepare("UPDATE schedules SET action_hash = 'deadbeef' WHERE id = ?")
      .run(s.id);
    nowMs = T0 + HOUR + 5 * 60_000; // within the catch-up window
    const result = await recoverSchedulesAtStartup(deps);
    expect(result.caughtUp).toBe(0);
    expect(enqueueCalls).toHaveLength(0);
    const run = allRuns(s.id)[0];
    expect(run.status).toBe("failed");
    expect(run.failure_code).toBe("ACTION_HASH_MISMATCH");
    expect(getScheduleTask(s.id)!.next_run_at).toBe(iso(T0 + 2 * HOUR));
    expect(getScheduleTask(s.id)!.last_error).toContain("hash");
  });

  it("startScheduler arms exactly one timer, recovers first, stop is idempotent", async () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "p",
      recurrence: "hourly",
      runAt: iso(T0),
      nowMs: T0,
    });
    nowMs = T0 + 5 * HOUR; // overdue at boot
    const setIntervalSpy = vi.spyOn(global, "setInterval");
    const clearIntervalSpy = vi.spyOn(global, "clearInterval");
    const handle = startScheduler(deps);
    try {
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      // Recovery ran without any timer advance: the missed record exists.
      await vi.waitFor(() => {
        const runs = allRuns(s.id);
        expect(runs).toHaveLength(1);
        expect(runs[0].status).toBe("missed");
      });
      expect(enqueueCalls).toHaveLength(0);
      const timer = setIntervalSpy.mock.results[0].value;
      handle.stop();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy.mock.calls[0][0]).toBe(timer);
      handle.stop();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  it("the armed tick fires due tasks, and nothing fires after stop", async () => {
    vi.useFakeTimers();
    const handle = startScheduler(deps); // recovery: nothing in the DB yet
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "tick",
      recurrence: "hourly",
      runAt: iso(T0),
      nowMs: T0 - 1,
    });
    nowMs = T0; // due right now
    try {
      await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_INTERVAL_MS);
      expect(enqueueCalls).toEqual([{ sessionId: "sess-1", prompt: "tick" }]);
      handle.stop();
      nowMs = T0 + 3 * HOUR;
      await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_INTERVAL_MS * 3);
      expect(enqueueCalls).toHaveLength(1); // no dispatch after stop
      void s;
    } finally {
      vi.useRealTimers();
    }
  });
});
