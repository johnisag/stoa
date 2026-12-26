/**
 * Conservative startup recovery, missed policies, and startScheduler lifecycle
 * for Durable Tasks (clean schema, single process, no lease framework).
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
import { startScheduler } from "@/lib/scheduler";
import { SCHEDULER_TICK_INTERVAL_MS } from "@/lib/schedule-lifecycle";
import { listTaskOccurrences } from "@/lib/schedule-manual";
import { clearQueue, listQueue } from "@/lib/prompt-queue";

const tempDirs: string[] = [];
const sessionIds = new Set<string>();

function seedSession(id: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-rec-sess-"));
  tempDirs.push(dir);
  db.prepare(
    `INSERT INTO sessions (id, name, status, working_directory, agent_type, auto_approve, approval_mode)
     VALUES (?, ?, 'idle', ?, 'claude', 0, 'prompt')`
  ).run(id, `Session ${id}`, dir);
  sessionIds.add(id);
  return id;
}

function seedProject(id: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-rec-proj-"));
  tempDirs.push(dir);
  db.prepare(`INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)`).run(
    id,
    `Project ${id}`,
    dir
  );
  return id;
}

function insertInFlight(taskId: string, occId: string, atMs: number): void {
  const t = new Date(atMs).toISOString();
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

function spyDeps(nowMs: number) {
  const sent: Array<{ sessionId: string; prompt: string }> = [];
  return {
    sent,
    deps: {
      enqueuePrompt: (sessionId: string, prompt: string) => {
        sent.push({ sessionId, prompt });
      },
      isQueued: () => false,
      now: () => nowMs,
    },
  };
}

function cleanAll(): void {
  for (const id of sessionIds) clearQueue(id);
  sessionIds.clear();
  db.exec(
    `DELETE FROM task_occurrences; DELETE FROM tasks; DELETE FROM sessions; DELETE FROM worktrees; DELETE FROM projects;`
  );
}

beforeEach(() => {
  cleanAll();
});
afterEach(() => {
  vi.useRealTimers();
  cleanAll();
});
afterAll(() => {
  cleanAll();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe("recoverSchedulesAtStartup: conservative in-flight recovery", () => {
  it("queue_prompt in-flight -> interrupted (never re-sent, task not paused); terminal rows untouched", async () => {
    const sessionId = seedSession("s-rec-qp");
    const now = Date.parse("2026-06-10T12:00:00.000Z");
    const future = new Date(now + 60 * 60_000).toISOString();
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "never resend me" },
        schedule: { kind: "once", runAt: future },
      },
      now
    );
    insertInFlight(task.id, "occ-qp-inflight", now - 5000);
    const { deps, sent } = spyDeps(now);

    const res = await recoverSchedulesAtStartup(deps);
    expect(res.resolved).toBe(1);
    expect(res.quarantined).toBe(0);
    expect(sent).toEqual([]);

    const occs = listTaskOccurrences(task.id).occurrences;
    const settled = occs.find((o) => o.id === "occ-qp-inflight")!;
    expect(settled.status).toBe("interrupted");
    expect(settled.failureCode).toBe("INTERRUPTED");
    expect(settled.endedAt).not.toBeNull();
    // Task is NOT paused by an interrupted queue_prompt; its cursor is intact.
    const t = db
      .prepare(`SELECT enabled, next_run_at FROM tasks WHERE id = ?`)
      .get(task.id) as { enabled: number; next_run_at: string };
    expect(t.enabled).toBe(1);
    expect(t.next_run_at).toBe(future);
    expect(listQueue(sessionId)).toEqual([]);

    // Second pass is a no-op on already-settled rows (CAS only touches dispatching).
    const res2 = await recoverSchedulesAtStartup(deps);
    expect(res2).toEqual({
      resolved: 0,
      quarantined: 0,
      missed: 0,
      caughtUp: 0,
    });
  });

  it("create_session in-flight without provenance -> failed/RECOVERY_BLOCKED + task paused; with exact provenance -> delivered without re-creating or pausing", async () => {
    const projectId = seedProject("p-rec-cs");
    const now = Date.parse("2026-06-10T12:00:00.000Z");
    const future = new Date(now + 60 * 60_000).toISOString();

    const ambiguous = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "ambig",
        },
        schedule: { kind: "once", runAt: future },
      },
      now
    );
    insertInFlight(ambiguous.id, "occ-cs-ambig", now - 1000);

    const proven = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "proven",
        },
        schedule: { kind: "once", runAt: future },
      },
      now
    );
    insertInFlight(proven.id, "occ-cs-proven", now - 1000);
    // Exact occurrence provenance proves the session exists (auto-approve off).
    db.prepare(
      `INSERT INTO sessions (id, name, status, working_directory, project_id, agent_type, auto_approve, approval_mode, task_occurrence_id)
       VALUES ('sess-proven', 'Proven session', 'idle', ?, ?, 'claude', 0, 'prompt', 'occ-cs-proven')`
    ).run(
      (
        db
          .prepare(`SELECT directory FROM projects WHERE id = ?`)
          .get(projectId) as { directory: string }
      ).directory,
      projectId
    );
    sessionIds.add("sess-proven");

    const { deps, sent } = spyDeps(now);
    const createSpy = vi.fn();
    const res = await recoverSchedulesAtStartup({
      ...deps,
      createTaskSession: createSpy,
    });

    expect(res.quarantined).toBe(1);
    expect(res.resolved).toBe(1);
    expect(sent).toEqual([]);
    expect(createSpy).not.toHaveBeenCalled();

    const aOcc = listTaskOccurrences(ambiguous.id).occurrences.find(
      (o) => o.id === "occ-cs-ambig"
    )!;
    expect(aOcc.status).toBe("failed");
    expect(aOcc.failureCode).toBe("RECOVERY_BLOCKED");
    expect(
      (
        db
          .prepare(`SELECT enabled FROM tasks WHERE id = ?`)
          .get(ambiguous.id) as {
          enabled: number;
        }
      ).enabled
    ).toBe(0);

    const pOcc = listTaskOccurrences(proven.id).occurrences.find(
      (o) => o.id === "occ-cs-proven"
    )!;
    expect(pOcc.status).toBe("delivered");
    expect(pOcc.sessionId).toBe("sess-proven");
    expect(
      (
        db.prepare(`SELECT enabled FROM tasks WHERE id = ?`).get(proven.id) as {
          enabled: number;
        }
      ).enabled
    ).toBe(1);
    expect(listQueue("sess-proven")).toEqual([]);
  });
});

describe("recoverSchedulesAtStartup: missed policies (skip / catchup_once)", () => {
  it("skip records ONE bounded missed row, jumps past backlog, and enqueues nothing", async () => {
    const sessionId = seedSession("s-rec-skip");
    const now = Date.parse("2026-06-10T12:00:00.000Z");
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "skip me" },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(now - 2 * 3_600_000).toISOString(),
        },
        missedPolicy: "skip",
      },
      now - 2 * 3_600_000
    );
    // Force cursor to an overdue instant (12 intervals elapsed during downtime).
    const overdueIso = new Date(now - 120 * 60_000).toISOString();
    setCursor(task.id, overdueIso);

    const { deps, sent } = spyDeps(now);
    const res = await recoverSchedulesAtStartup(deps);
    expect(res.missed).toBe(1);
    expect(res.caughtUp).toBe(0);
    expect(sent).toEqual([]);

    const occs = listTaskOccurrences(task.id).occurrences;
    expect(occs).toHaveLength(1);
    expect(occs[0].status).toBe("missed");
    expect(occs[0].actor).toBe("recovery");
    const after = db
      .prepare(`SELECT next_run_at FROM tasks WHERE id = ?`)
      .get(task.id) as { next_run_at: string };
    expect(Date.parse(after.next_run_at)).toBeGreaterThan(now);
  });

  it("catchup_once within 15 minutes coalesces older instants into one missed row and dispatches ONLY the latest once", async () => {
    const sessionId = seedSession("s-rec-catch");
    const now = Date.parse("2026-06-10T12:00:00.000Z");
    const anchor = new Date(now - 12 * 60_000).toISOString();
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "catch up once" },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: anchor,
        },
        missedPolicy: "catchup_once",
      },
      Date.parse(anchor)
    );
    setCursor(task.id, anchor); // instants at -12, -7, -2 min: older=2, latest=-2 (<=15m)

    const { deps, sent } = spyDeps(now);
    const res = await recoverSchedulesAtStartup(deps);
    expect(res.caughtUp).toBe(1);
    expect(res.missed).toBe(1);
    expect(sent).toEqual([{ sessionId, prompt: "catch up once" }]);

    const occs = listTaskOccurrences(task.id).occurrences;
    expect(occs).toHaveLength(2);
    const missed = occs.find((o) => o.status === "missed")!;
    expect(missed.errorSummary).toMatch(/missed 2 older elapsed instant/);
    const after = db
      .prepare(`SELECT next_run_at FROM tasks WHERE id = ?`)
      .get(task.id) as { next_run_at: string };
    expect(Date.parse(after.next_run_at)).toBeGreaterThan(now);
  });

  it("catchup_once older than 15 minutes skips catch-up and records missed", async () => {
    const sessionId = seedSession("s-rec-stale");
    const now = Date.parse("2026-06-10T12:00:00.000Z");
    const anchor = new Date(now - 50 * 60_000).toISOString();
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "too old" },
        schedule: {
          kind: "interval",
          everyMinutes: 60,
          anchorAt: anchor,
        },
        missedPolicy: "catchup_once",
      },
      Date.parse(anchor)
    );
    setCursor(task.id, anchor);

    const { deps, sent } = spyDeps(now);
    const res = await recoverSchedulesAtStartup(deps);
    expect(res.caughtUp).toBe(0);
    expect(res.missed).toBe(1);
    expect(sent).toEqual([]);
    expect(listTaskOccurrences(task.id).occurrences[0].status).toBe("missed");
  });
});

describe("startScheduler lifecycle contract (for server.ts)", () => {
  it("returns { stop() }, completes startup recovery BEFORE first tick, and stops cleanly without lease timers", async () => {
    vi.useFakeTimers();
    const sessionId = seedSession("s-lifecycle");
    const bootNow = Date.parse("2026-06-10T12:00:00.000Z");
    let clockNow = bootNow;

    // In-flight from prior process must be settled before any dispatch runs.
    const inflightTask = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "inflight old" },
        schedule: {
          kind: "once",
          runAt: new Date(bootNow + 3_600_000).toISOString(),
        },
      },
      bootNow
    );
    insertInFlight(inflightTask.id, "occ-boot-inflight", bootNow - 1000);

    // Due 1s AFTER boot: recovery leaves it alone, then the timer tick fires it once.
    const dueAfterBoot = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "fire on timer" },
        schedule: {
          kind: "once",
          runAt: new Date(bootNow + 1000).toISOString(),
        },
      },
      bootNow
    );
    setCursor(dueAfterBoot.id, new Date(bootNow + 1000).toISOString());

    const sent: string[] = [];
    const handle = startScheduler({
      enqueuePrompt: (sid, prompt) => {
        sent.push(`${sid}:${prompt}`);
      },
      isQueued: () => false,
      now: () => clockNow,
    });
    expect(typeof handle.stop).toBe("function");

    await vi.advanceTimersByTimeAsync(0);
    const settled = listTaskOccurrences(inflightTask.id).occurrences.find(
      (o) => o.id === "occ-boot-inflight"
    )!;
    expect(settled.status).toBe("interrupted");
    expect(sent).toEqual([]); // first immediate tick saw nothing due

    clockNow = bootNow + SCHEDULER_TICK_INTERVAL_MS;
    await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_INTERVAL_MS);
    expect(sent).toEqual([`${sessionId}:fire on timer`]);

    // Stopping the handle halts future timer fires.
    handle.stop();
    clockNow += 5 * SCHEDULER_TICK_INTERVAL_MS;
    await vi.advanceTimersByTimeAsync(5 * SCHEDULER_TICK_INTERVAL_MS);
    expect(sent).toEqual([`${sessionId}:fire on timer`]);
    expect(listQueue(sessionId)).toEqual([]);
  });
});
