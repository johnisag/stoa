/**
 * Focused acceptance coverage for docs/acceptance.md line 52 (box 52 recovery)
 * and line 164 named gaps, plus genuine line 47 schedule-rule boundary gaps:
 *  - zero dispatches on subsequent ticks / startScheduler boot after
 *    RECOVERY_BLOCKED, and re-running recovery never touches terminal rows;
 *  - exact catchup_once instants 40 / 25 / 10 minutes old -> only the 10-minute
 *    instant runs once plus one coalesced missed row;
 *  - catchup_once when ALL missed instants are >15 min old -> zero runs, one
 *    bounded missed row, future cursor that later fires only future cadence;
 *  - skip over exactly 5 missed instants -> one missed row + future cursor;
 *  - box 47: local hour/minute preserved on non-transition days across DST,
 *    once future-instant and IANA-timezone enforcement at write validation.
 *
 * Uses the worker-pinned throwaway DB (test/setup.ts) with injected now/deps
 * spies; never spawns sessions, PTYs, or agent processes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { db } from "@/lib/db";
import { createTask } from "@/lib/schedule-service";
import { recoverSchedulesAtStartup } from "@/lib/schedule-recovery";
import {
  runSchedulerTick,
  type ScheduleDispatchDeps,
} from "@/lib/schedule-tick";
import {
  SCHEDULER_TICK_INTERVAL_MS,
  startScheduler,
  type SchedulerHandle,
} from "@/lib/schedule-lifecycle";
import { listTaskOccurrences } from "@/lib/schedule-manual";
import { elapsedInstants } from "@/lib/schedule-definition";
import { clearQueue } from "@/lib/prompt-queue";
import { ScheduleValidationError } from "@/lib/schedule-errors";
import { nextRunAt, type StoaSchedule } from "@/lib/schedule-rules";
import { parseTaskCreate } from "@/lib/schedule-validation";

const elapsedInstantsOverride = vi.hoisted(() => ({
  value: null as null | {
    latestMs: number | null;
    older: number;
    truncated: boolean;
  },
}));

vi.mock("@/lib/schedule-definition", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/schedule-definition")>();
  return {
    ...actual,
    elapsedInstants: (
      ...args: Parameters<typeof actual.elapsedInstants>
    ): ReturnType<typeof actual.elapsedInstants> =>
      elapsedInstantsOverride.value ?? actual.elapsedInstants(...args),
  };
});

const NOW = Date.parse("2026-06-10T12:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const tempDirs: string[] = [];
const sessionIds = new Set<string>();
const handles: SchedulerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedSession(id: string): string {
  db.prepare(
    `INSERT INTO sessions (id, name, status, working_directory, agent_type, auto_approve, approval_mode)
     VALUES (?, ?, 'idle', ?, 'claude', 0, 'prompt')`
  ).run(id, `Session ${id}`, makeTempDir("stoa-sr-acc-sess-"));
  sessionIds.add(id);
  return id;
}

function seedProject(id: string): string {
  const dir = makeTempDir("stoa-sr-acc-proj-");
  db.prepare(`INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)`).run(
    id,
    `Project ${id}`,
    dir
  );
  return id;
}

function insertInFlight(taskId: string, occId: string, atMs: number): void {
  const t = iso(atMs);
  db.prepare(
    `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, session_id, actor, created_at, started_at)
     VALUES (?, ?, 1, ?, ?, 'dispatching', NULL, 'scheduler', ?, ?)`
  ).run(occId, taskId, t, occId, t, t);
}

function setCursor(taskId: string, nextRunAtIso: string): void {
  db.prepare(`UPDATE tasks SET next_run_at = ? WHERE id = ?`).run(
    nextRunAtIso,
    taskId
  );
}

function rawTask(taskId: string): {
  enabled: number;
  next_run_at: string | null;
  last_error: string | null;
} {
  return db
    .prepare(`SELECT enabled, next_run_at, last_error FROM tasks WHERE id = ?`)
    .get(taskId) as {
    enabled: number;
    next_run_at: string | null;
    last_error: string | null;
  };
}

function occSnapshot(taskId: string) {
  return listTaskOccurrences(taskId, 100)
    .occurrences.slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((o) => ({
      id: o.id,
      status: o.status,
      scheduledFor: o.scheduledFor,
      sessionId: o.sessionId,
      failureCode: o.failureCode,
      errorSummary: o.errorSummary,
      actor: o.actor,
      startedAt: o.startedAt,
      endedAt: o.endedAt,
    }));
}

function makeDeps(getNow: () => number) {
  const enqueuePrompt = vi.fn<(sessionId: string, prompt: string) => void>();
  const createTaskSession = vi.fn<
    NonNullable<ScheduleDispatchDeps["createTaskSession"]>
  >(() => {
    throw new Error("unexpected createTaskSession during recovery test");
  });
  const deps: ScheduleDispatchDeps = {
    enqueuePrompt,
    isQueued: () => false,
    now: getNow,
    createTaskSession,
  };
  return { deps, enqueuePrompt, createTaskSession };
}

function cleanAll(): void {
  for (const id of sessionIds) clearQueue(id);
  sessionIds.clear();
  db.exec(
    `DELETE FROM task_occurrences; DELETE FROM tasks; DELETE FROM sessions;
     DELETE FROM worktrees; DELETE FROM projects;`
  );
}

beforeEach(() => {
  cleanAll();
});

afterEach(() => {
  elapsedInstantsOverride.value = null;
  for (const h of handles.splice(0)) h.stop();
  vi.useRealTimers();
  cleanAll();
});

afterAll(() => {
  cleanAll();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe("box 52 recovery: zero dispatch after RECOVERY_BLOCKED", () => {
  it("pauses ambiguous create_session, dispatches zero on overdue cursor during tick, and re-run recovery changes zero terminal rows (control task still runs)", async () => {
    const projectId = seedProject("p-sr-blocked");
    const controlSessionId = seedSession("s-sr-control");
    const blocked = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "blocked canary prompt",
        },
        schedule: { kind: "once", runAt: iso(NOW + 60 * MIN) },
      },
      NOW
    );
    insertInFlight(blocked.id, "occ-sr-blocked-1", NOW - 1000);
    // Overdue cursor: only enabled = 0 prevents this task from firing on tick.
    const overdueIso = iso(NOW - 5 * MIN);
    setCursor(blocked.id, overdueIso);

    const control = createTask(
      {
        action: {
          kind: "queue_prompt",
          sessionId: controlSessionId,
          prompt: "control prompt should run",
        },
        schedule: { kind: "once", runAt: iso(NOW + 60 * MIN) },
      },
      NOW
    );

    const { deps, enqueuePrompt, createTaskSession } = makeDeps(() => NOW);
    const res = await recoverSchedulesAtStartup(deps);
    expect(res).toEqual({
      resolved: 0,
      quarantined: 1,
      missed: 0,
      caughtUp: 0,
    });
    expect(createTaskSession).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();

    expect(rawTask(blocked.id).enabled).toBe(0);
    // Raw cursor is untouched (not advanced to a fake future), yet paused.
    expect(rawTask(blocked.id).next_run_at).toBe(overdueIso);
    expect(rawTask(blocked.id).last_error).toBeTruthy();
    expect(occSnapshot(blocked.id)).toHaveLength(1);
    const settled = occSnapshot(blocked.id)[0];
    expect(settled).toMatchObject({
      id: "occ-sr-blocked-1",
      status: "failed",
      failureCode: "RECOVERY_BLOCKED",
      endedAt: iso(NOW),
    });
    expect(settled.errorSummary!.length).toBeLessThanOrEqual(200);
    const afterRecoverySnapshot = occSnapshot(blocked.id);

    // Make the healthy control task due at the same instant and run the tick.
    setCursor(control.id, iso(NOW));
    const tick = await runSchedulerTick(deps);
    expect(tick.dueCount).toBe(1);
    expect(tick.dispatched).toBe(1);
    expect(tick.failures).toBe(0);
    expect(tick.blocked).toBe(0);
    expect(enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(enqueuePrompt).toHaveBeenCalledWith(
      controlSessionId,
      "control prompt should run"
    );
    expect(createTaskSession).not.toHaveBeenCalled();
    expect(occSnapshot(blocked.id)).toEqual(afterRecoverySnapshot);
    expect(rawTask(blocked.id).enabled).toBe(0);

    // Re-running recovery leaves terminal rows byte-identical and retries nothing.
    const res2 = await recoverSchedulesAtStartup(deps);
    expect(res2).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 0,
      caughtUp: 0,
    });
    expect(occSnapshot(blocked.id)).toEqual(afterRecoverySnapshot);
    expect(createTaskSession).not.toHaveBeenCalled();
  });

  it("startScheduler boot recovery + repeated timer ticks never dispatch a RECOVERY_BLOCKED create_session task", async () => {
    vi.useFakeTimers();
    const projectId = seedProject("p-sr-boot-blocked");
    let clockNow = NOW;
    const blocked = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "never launch after quarantine",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: iso(NOW - 60 * MIN),
        },
        missedPolicy: "catchup_once",
      },
      NOW - 60 * MIN
    );
    insertInFlight(blocked.id, "occ-sr-boot-blocked", NOW - 2000);
    // Due cursor + catchup_once would fire on tick/recovery if left enabled.
    setCursor(blocked.id, iso(NOW - 10 * MIN));

    const controlSessionId = seedSession("s-sr-boot-control");
    createTask(
      {
        action: {
          kind: "queue_prompt",
          sessionId: controlSessionId,
          prompt: "boot control tick",
        },
        schedule: { kind: "once", runAt: iso(NOW + 1000) },
      },
      NOW
    );

    const { deps, enqueuePrompt, createTaskSession } = makeDeps(() => clockNow);
    const handle = startScheduler(deps);
    handles.push(handle);

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(createTaskSession).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();
    expect(listTaskOccurrences(blocked.id).occurrences).toHaveLength(1);
    expect(rawTask(blocked.id).enabled).toBe(0);

    for (let i = 0; i < 3; i++) {
      clockNow += SCHEDULER_TICK_INTERVAL_MS;
      await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_INTERVAL_MS);
    }

    // Scheduler did tick (healthy control task fired once), blocked task never.
    expect(enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(enqueuePrompt).toHaveBeenCalledWith(
      controlSessionId,
      "boot control tick"
    );
    expect(createTaskSession).not.toHaveBeenCalled();
    const occs = listTaskOccurrences(blocked.id).occurrences;
    expect(occs).toHaveLength(1);
    expect(occs[0].status).toBe("failed");
    expect(occs[0].failureCode).toBe("RECOVERY_BLOCKED");
    expect(rawTask(blocked.id).enabled).toBe(0);
  });
});

describe("box 52 / line 164 recovery: exact missed-policy instants", () => {
  it("catchup_once with missed instants exactly 40, 25, and 10 minutes old runs ONLY the 10-minute instant once and coalesces the two older into one missed row", async () => {
    const sessionId = seedSession("s-sr-40-25-10");
    const anchorIso = iso(NOW - 40 * MIN); // 11:20; grid: -40, -25, -10, +5
    const task = createTask(
      {
        action: {
          kind: "queue_prompt",
          sessionId,
          prompt: "catchup 40/25/10 once",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 15,
          anchorAt: anchorIso,
        },
        missedPolicy: "catchup_once",
      },
      NOW - 40 * MIN
    );
    setCursor(task.id, anchorIso);

    const { deps, enqueuePrompt, createTaskSession } = makeDeps(() => NOW);
    const res = await recoverSchedulesAtStartup(deps);
    expect(res).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 1,
      caughtUp: 1,
    });
    expect(enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(enqueuePrompt).toHaveBeenCalledWith(
      sessionId,
      "catchup 40/25/10 once"
    );
    expect(createTaskSession).not.toHaveBeenCalled();

    const occs = listTaskOccurrences(task.id).occurrences;
    expect(occs).toHaveLength(2);
    const delivered = occs.filter((o) => o.status === "delivered");
    const missed = occs.filter((o) => o.status === "missed");
    expect(delivered).toHaveLength(1);
    expect(missed).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      scheduledFor: iso(NOW - 10 * MIN), // 11:50 — the 10-minute-old instant
      actor: "recovery",
      sessionId,
      failureCode: null,
    });
    expect(delivered[0].endedAt).not.toBeNull();
    expect(missed[0]).toMatchObject({
      scheduledFor: anchorIso,
      actor: "recovery",
      failureCode: null,
    });
    expect(missed[0].errorSummary).toContain("missed 2 older");
    expect(missed[0].errorSummary!.length).toBeLessThanOrEqual(200);
    // Never a run/row at the 25-minute-old instant (11:35).
    expect(occs.some((o) => o.scheduledFor === iso(NOW - 25 * MIN))).toBe(
      false
    );
    // Cursor jumped past the backlog to the next future grid instant (12:05).
    expect(rawTask(task.id).next_run_at).toBe(iso(NOW + 5 * MIN));
    expect(Date.parse(rawTask(task.id).next_run_at!)).toBeGreaterThan(NOW);

    // Neither a second recovery pass nor a tick re-runs the caught-up instant.
    expect(await recoverSchedulesAtStartup(deps)).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 0,
      caughtUp: 0,
    });
    expect((await runSchedulerTick(deps)).dispatched).toBe(0);
    expect(enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(listTaskOccurrences(task.id).occurrences).toHaveLength(2);
  });

  it("catchup_once when ALL missed instants are >15 min old runs zero times, writes one bounded missed row, and sets a future cursor", async () => {
    const sessionId = seedSession("s-sr-all-stale");
    const anchorIso = iso(NOW - 150 * MIN); // 09:30; grid: -150, -90, -30, +30
    const task = createTask(
      {
        action: {
          kind: "queue_prompt",
          sessionId,
          prompt: "all stale must not run",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 60,
          anchorAt: anchorIso,
        },
        missedPolicy: "catchup_once",
      },
      NOW - 150 * MIN
    );
    setCursor(task.id, anchorIso);

    const { deps, enqueuePrompt, createTaskSession } = makeDeps(() => NOW);
    const res = await recoverSchedulesAtStartup(deps);
    expect(res).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 1,
      caughtUp: 0,
    });
    expect(enqueuePrompt).not.toHaveBeenCalled();
    expect(createTaskSession).not.toHaveBeenCalled();

    const occs = listTaskOccurrences(task.id).occurrences;
    expect(occs).toHaveLength(1);
    expect(occs[0]).toMatchObject({
      status: "missed",
      actor: "recovery",
      scheduledFor: iso(NOW - 30 * MIN), // latest elapsed instant 11:30 (30m old)
      failureCode: null,
    });
    expect(occs[0].errorSummary).toContain("missed 2 older");
    expect(occs[0].errorSummary!.length).toBeLessThanOrEqual(200);
    expect(occs[0].endedAt).not.toBeNull();

    const futureIso = rawTask(task.id).next_run_at;
    expect(futureIso).not.toBeNull();
    expect(Date.parse(futureIso!)).toBeGreaterThan(NOW);
    expect(futureIso).toBe(iso(NOW + 30 * MIN)); // 12:30

    // Re-running recovery at the same instant is a no-op (no extra missed rows).
    expect(await recoverSchedulesAtStartup(deps)).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 0,
      caughtUp: 0,
    });
    expect(listTaskOccurrences(task.id).occurrences).toHaveLength(1);

    // Advancing to the future cursor fires ONLY that future instant, not backlog.
    const futureMs = Date.parse(futureIso!);
    const later = makeDeps(() => futureMs);
    const tick = await runSchedulerTick(later.deps);
    expect(tick.dispatched).toBe(1);
    expect(later.enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(later.enqueuePrompt).toHaveBeenCalledWith(
      sessionId,
      "all stale must not run"
    );
    expect(
      listTaskOccurrences(task.id).occurrences.filter(
        (o) => o.status === "delivered"
      )
    ).toHaveLength(1);
    expect(Date.parse(rawTask(task.id).next_run_at!)).toBeGreaterThan(futureMs);
  });

  it("skip over exactly 5 missed instants writes exactly one missed row, enqueues nothing, and jumps to a future cursor", async () => {
    const sessionId = seedSession("s-sr-skip-5");
    // Grid every 10m from 11:15: 11:15, 11:25, 11:35, 11:45, 11:55 are <= 12:00
    // (exactly 5 missed instants); next future grid point is 12:05.
    const anchorIso = iso(NOW - 45 * MIN);
    const task = createTask(
      {
        action: {
          kind: "queue_prompt",
          sessionId,
          prompt: "skip 5 backlog",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: anchorIso,
        },
        missedPolicy: "skip",
      },
      NOW - 45 * MIN
    );
    setCursor(task.id, anchorIso);

    const { deps, enqueuePrompt, createTaskSession } = makeDeps(() => NOW);
    const res = await recoverSchedulesAtStartup(deps);
    expect(res).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 1,
      caughtUp: 0,
    });
    expect(enqueuePrompt).not.toHaveBeenCalled();
    expect(createTaskSession).not.toHaveBeenCalled();

    const occs = listTaskOccurrences(task.id).occurrences;
    expect(occs).toHaveLength(1);
    expect(occs[0]).toMatchObject({
      status: "missed",
      actor: "recovery",
      scheduledFor: iso(NOW - 5 * MIN), // latest of the 5 instants (11:55)
      failureCode: null,
    });
    expect(occs[0].errorSummary).toContain("missed 4 older");
    expect(occs[0].errorSummary!.length).toBeLessThanOrEqual(200);

    const nextRunAt = rawTask(task.id).next_run_at;
    expect(nextRunAt).toBe(iso(NOW + 5 * MIN)); // 12:05
    expect(Date.parse(nextRunAt!)).toBeGreaterThan(NOW);

    expect(await recoverSchedulesAtStartup(deps)).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 0,
      caughtUp: 0,
    });
    expect(listTaskOccurrences(task.id).occurrences).toHaveLength(1);
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  it("catchup_once at the 200-instant probe cap (truncated) never dispatches, writes one bounded 199+ missed row, and jumps the cursor past all backlog", async () => {
    const sessionId = seedSession("s-sr-cap-200");
    const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
    const schedule: StoaSchedule = { kind: "daily", hour: 11, minute: 50 };
    // 201 daily instants from 2026-06-03 11:50 through today 11:50 (10m before
    // now): the probe walks 200 instants (older=199) and stops with the 201st
    // instant still <= nowMs (truncated).
    const firstMissedIso = "2026-06-03T11:50:00.000Z";
    const probedLatestIso = "2026-12-19T11:50:00.000Z"; // 200th instant
    const nextFutureIso = "2026-12-21T11:50:00.000Z"; // next grid point after now

    // Pure probe-cap contract: bounded 200-step walk, exact coalescing count.
    const probed = elapsedInstants(schedule, "UTC", firstMissedIso, nowMs, 200);
    expect(probed).toEqual({
      latestMs: Date.parse(probedLatestIso),
      older: 199,
      truncated: true,
    });
    // Unprobed backlog remains past the 200th probed instant (at 11:50 today).
    expect(nextRunAt(schedule, "UTC", probed.latestMs!)).toBe(nowMs - 10 * MIN);

    const task = createTask(
      {
        action: {
          kind: "queue_prompt",
          sessionId,
          prompt: "never run truncated backlog",
        },
        schedule,
        timezone: "UTC",
        missedPolicy: "catchup_once",
      },
      Date.parse("2026-06-01T00:00:00.000Z")
    );
    setCursor(task.id, firstMissedIso);

    const { deps, enqueuePrompt, createTaskSession } = makeDeps(() => nowMs);

    // 1) Real end-to-end truncation path: a real missed instant is 10m old
    //    (within 15m), yet recovery dispatches nothing and coalesces once.
    const res = await recoverSchedulesAtStartup(deps);
    expect(res).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 1,
      caughtUp: 0,
    });
    expect(enqueuePrompt).not.toHaveBeenCalled();
    expect(createTaskSession).not.toHaveBeenCalled();

    const occs = listTaskOccurrences(task.id).occurrences;
    expect(occs).toHaveLength(1);
    expect(occs[0]).toMatchObject({
      status: "missed",
      actor: "recovery",
      scheduledFor: probedLatestIso,
      failureCode: null,
      endedAt: iso(nowMs),
      errorSummary: "missed 199+ older elapsed instant(s) during downtime",
    });
    expect(occs[0].errorSummary!.length).toBeLessThanOrEqual(200);

    // Cursor advances relative to nowMs (not the stale 200th instant), leaving
    // zero overdue instants behind the cursor after one bounded pass.
    expect(rawTask(task.id).next_run_at).toBe(nextFutureIso);
    expect(Date.parse(rawTask(task.id).next_run_at!)).toBeGreaterThan(nowMs);

    // Re-running recovery and ticking at the same fake clock replay no backlog.
    expect(await recoverSchedulesAtStartup(deps)).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 0,
      caughtUp: 0,
    });
    const tick = await runSchedulerTick(deps);
    expect(tick.dueCount).toBe(0);
    expect(tick.dispatched).toBe(0);
    expect(listTaskOccurrences(task.id).occurrences).toHaveLength(1);
    expect(enqueuePrompt).not.toHaveBeenCalled();

    // 2) Direct `!truncated` guard pin: even if a truncated probe reported a
    //    fresh `latestMs` within 15m, catch-up must still be refused.
    const task2 = createTask(
      {
        action: {
          kind: "queue_prompt",
          sessionId,
          prompt: "fresh-looking truncated latest must not run",
        },
        schedule,
        timezone: "UTC",
        missedPolicy: "catchup_once",
      },
      Date.parse("2026-06-01T00:00:00.000Z")
    );
    setCursor(task2.id, "2026-12-19T11:50:00.000Z");
    elapsedInstantsOverride.value = {
      latestMs: nowMs - 10 * MIN, // 10m old — passes the 15m age bound alone
      older: 199,
      truncated: true, // probe cap hit -> must still never dispatch
    };
    try {
      expect(await recoverSchedulesAtStartup(deps)).toEqual({
        resolved: 0,
        quarantined: 0,
        missed: 1,
        caughtUp: 0,
      });
    } finally {
      elapsedInstantsOverride.value = null;
    }
    expect(enqueuePrompt).not.toHaveBeenCalled();
    expect(createTaskSession).not.toHaveBeenCalled();

    const occs2 = listTaskOccurrences(task2.id).occurrences;
    expect(occs2).toHaveLength(1);
    expect(occs2[0]).toMatchObject({
      status: "missed",
      actor: "recovery",
      scheduledFor: iso(nowMs - 10 * MIN),
      errorSummary: "missed 199+ older elapsed instant(s) during downtime",
    });
    expect(occs2[0].errorSummary!.length).toBeLessThanOrEqual(200);
    expect(rawTask(task2.id).next_run_at).toBe(nextFutureIso);
    expect(Date.parse(rawTask(task2.id).next_run_at!)).toBeGreaterThan(nowMs);
  });
});

/** Independent Intl oracle for local calendar date, wall clock and ISO weekday. */
function zoneWallParts(timeZone: string, ms: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(ms));
  const num = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value);
  const year = num("year");
  const month = num("month");
  const day = num("day");
  const isoWeekday =
    ((new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7) + 1;
  return {
    date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    hour: num("hour"),
    minute: num("minute"),
    isoWeekday,
  };
}

function stepNextRuns(
  rule: StoaSchedule,
  timeZone: string,
  afterMs: number,
  count: number
): number[] {
  const out: number[] = [];
  let cursor = afterMs;
  for (let i = 0; i < count; i++) {
    const next = nextRunAt(rule, timeZone, cursor);
    expect(next).not.toBeNull();
    out.push(next!);
    cursor = next!;
  }
  return out;
}

describe("box 47 schedule-rule boundary gaps (audit additions only)", () => {
  it("daily preserves local 09:17 on non-transition days across NY spring-forward and fall-back with no fixed UTC offset", () => {
    const tz = "America/New_York";
    const rule: StoaSchedule = { kind: "daily", hour: 9, minute: 17 };

    const spring = stepNextRuns(
      rule,
      tz,
      Date.parse("2027-03-12T00:00:00.000Z"),
      4
    );
    expect(spring.map(iso)).toEqual([
      "2027-03-12T14:17:00.000Z", // EST (UTC-5)
      "2027-03-13T14:17:00.000Z", // EST (UTC-5)
      "2027-03-14T13:17:00.000Z", // EDT (UTC-4) after 02:00 -> 03:00 gap
      "2027-03-15T13:17:00.000Z", // EDT (UTC-4)
    ]);
    expect(spring[1] - spring[0]).toBe(24 * 3_600_000);
    expect(spring[2] - spring[1]).toBe(23 * 3_600_000);
    expect(spring[3] - spring[2]).toBe(24 * 3_600_000);
    for (const ms of spring) {
      expect(zoneWallParts(tz, ms)).toMatchObject({
        hour: 9,
        minute: 17,
      });
    }

    const fall = stepNextRuns(
      rule,
      tz,
      Date.parse("2027-11-05T00:00:00.000Z"),
      4
    );
    expect(fall.map(iso)).toEqual([
      "2027-11-05T13:17:00.000Z", // EDT (UTC-4)
      "2027-11-06T13:17:00.000Z", // EDT (UTC-4)
      "2027-11-07T14:17:00.000Z", // EST (UTC-5) after 02:00 -> 01:00 overlap
      "2027-11-08T14:17:00.000Z", // EST (UTC-5)
    ]);
    expect(fall[1] - fall[0]).toBe(24 * 3_600_000);
    expect(fall[2] - fall[1]).toBe(25 * 3_600_000);
    expect(fall[3] - fall[2]).toBe(24 * 3_600_000);
    for (const ms of fall) {
      expect(zoneWallParts(tz, ms)).toMatchObject({
        hour: 9,
        minute: 17,
      });
    }
  });

  it("weekly Mon/Wed/Fri in Europe/Athens preserves 09:17 and weekday set on non-transition days across both DST transitions", () => {
    const tz = "Europe/Athens";
    const rule: StoaSchedule = {
      kind: "weekly",
      weekdays: [1, 3, 5],
      hour: 9,
      minute: 17,
    };

    const spring = stepNextRuns(
      rule,
      tz,
      Date.parse("2027-03-22T00:00:00.000Z"),
      5
    );
    expect(spring.map(iso)).toEqual([
      "2027-03-22T07:17:00.000Z", // Mon, EET (UTC+2)
      "2027-03-24T07:17:00.000Z", // Wed, EET
      "2027-03-26T07:17:00.000Z", // Fri, EET
      "2027-03-29T06:17:00.000Z", // Mon, EEST (UTC+3) — skips Sun Mar 28 transition
      "2027-03-31T06:17:00.000Z", // Wed, EEST
    ]);
    const springWall = spring.map((ms) => zoneWallParts(tz, ms));
    expect(springWall.map((p) => p.date)).toEqual([
      "2027-03-22",
      "2027-03-24",
      "2027-03-26",
      "2027-03-29",
      "2027-03-31",
    ]);
    for (const p of springWall) {
      expect(p).toMatchObject({ hour: 9, minute: 17 });
      expect([1, 3, 5]).toContain(p.isoWeekday);
    }

    const fall = stepNextRuns(
      rule,
      tz,
      Date.parse("2027-10-29T00:00:00.000Z"),
      3
    );
    expect(fall.map(iso)).toEqual([
      "2027-10-29T06:17:00.000Z", // Fri, EEST (UTC+3)
      "2027-11-01T07:17:00.000Z", // Mon, EET (UTC+2) — skips Sun Oct 31 transition
      "2027-11-03T07:17:00.000Z", // Wed, EET
    ]);
    const fallWall = fall.map((ms) => zoneWallParts(tz, ms));
    expect(fallWall.map((p) => p.date)).toEqual([
      "2027-10-29",
      "2027-11-01",
      "2027-11-03",
    ]);
    for (const p of fallWall) {
      expect(p).toMatchObject({ hour: 9, minute: 17 });
      expect([1, 3, 5]).toContain(p.isoWeekday);
    }
  });

  it("write validation rejects non-future or offset-less once runAt without inserting rows", () => {
    const sessionId = seedSession("s-sr-once-write");
    const baseAction = {
      kind: "queue_prompt" as const,
      sessionId,
      prompt: "once write validation",
    };
    const badRunAts = [
      iso(NOW), // exactly now is not future
      iso(NOW - 1), // 1 ms in the past
      "2026-06-10T13:00:00", // offset-less date-time is host-local, refused
    ];
    for (const runAt of badRunAts) {
      const body = {
        action: baseAction,
        schedule: { kind: "once", runAt },
      };
      const parsed = parseTaskCreate(body, NOW);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("runAt");

      let caught: unknown;
      try {
        createTask(body, NOW);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ScheduleValidationError);
      expect((caught as ScheduleValidationError).status).toBe(422);
      expect((caught as ScheduleValidationError).code).toBe("INVALID_SCHEDULE");
    }
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM tasks`).get() as {
      n: number;
    };
    expect(n).toBe(0);
  });

  it("write validation requires an IANA timezone name (present, not offset alias) for daily and weekly rules", () => {
    const sessionId = seedSession("s-sr-tz-write");
    const baseAction = {
      kind: "queue_prompt" as const,
      sessionId,
      prompt: "tz write validation",
    };
    const schedules: StoaSchedule[] = [
      { kind: "daily", hour: 9, minute: 0 },
      { kind: "weekly", weekdays: [1], hour: 9, minute: 0 },
    ];
    for (const schedule of schedules) {
      for (const timezone of [undefined, null, "", "UTC+2", "+02:00"]) {
        const body: Record<string, unknown> = { action: baseAction, schedule };
        if (timezone !== undefined) body.timezone = timezone;
        const parsed = parseTaskCreate(body, NOW);
        expect(parsed.ok).toBe(false);
        if (!parsed.ok) expect(parsed.error).toContain("timezone");
      }
    }
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM tasks`).get() as {
      n: number;
    };
    expect(n).toBe(0);
  });
});
