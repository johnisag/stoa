/**
 * Durable Tasks scheduler/service integration tests on the clean schema
 * (`tasks` + `task_occurrences` + clean `sessions`/`projects`).
 * Uses the worker-pinned throwaway SQLite handle from lib/db (never a live DB)
 * and real temp project folders on disk for canonical createTaskSession.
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
import {
  createTask,
  deleteTask,
  deleteTasksForSession,
  getTask,
  listTasks,
  pauseTask,
  resumeTask,
  updateTask,
} from "@/lib/schedule-service";
import { runTaskNow, listTaskOccurrences } from "@/lib/schedule-manual";
import {
  dispatchInstant,
  executePlanned,
  runSchedulerTick,
} from "@/lib/schedule-tick";
import { getTaskTargetHandler } from "@/lib/schedule-targets";
import {
  ScheduleConflictError,
  ScheduleOverlapError,
  ScheduleValidationError,
  scheduleErrorResponse,
} from "@/lib/schedule-errors";
import {
  actionFromTaskRecord,
  type TaskRecord,
} from "@/lib/schedule-definition";
import { clearQueue, enqueuePrompt, listQueue } from "@/lib/prompt-queue";
import { createTaskSession, SessionCreateError } from "@/lib/session-service";
import * as schedulerFacade from "@/lib/scheduler";

const tempDirs: string[] = [];
const touchedSessionIds = new Set<string>();

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProject(id: string, dir = makeTempDir("stoa-task-proj-")): string {
  db.prepare(`INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)`).run(
    id,
    `Project ${id}`,
    dir
  );
  return dir;
}

function seedSession(id: string, projectId: string | null = null): string {
  const directory = projectId
    ? (
        db
          .prepare(`SELECT directory FROM projects WHERE id = ?`)
          .get(projectId) as { directory: string }
      ).directory
    : makeTempDir("stoa-task-sess-");
  db.prepare(
    `INSERT INTO sessions (id, name, status, working_directory, project_id, agent_type, auto_approve, approval_mode)
     VALUES (?, ?, 'idle', ?, ?, 'claude', 0, 'prompt')`
  ).run(id, `Session ${id}`, directory, projectId);
  touchedSessionIds.add(id);
  return id;
}

function deps(nowMs: number, overrides: Record<string, unknown> = {}) {
  return {
    enqueuePrompt: (sessionId: string, prompt: string) => {
      // Mirror server wiring into the in-memory idle-boundary queue.
      enqueuePrompt(sessionId, prompt);
      touchedSessionIds.add(sessionId);
    },
    isQueued: (sessionId: string, prompt: string) =>
      listQueue(sessionId).includes(prompt),
    now: () => nowMs,
    ...overrides,
  };
}

function occCount(taskId: string): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM task_occurrences WHERE task_id = ?`)
      .get(taskId) as { n: number }
  ).n;
}

function cleanAll(): void {
  for (const id of touchedSessionIds) clearQueue(id);
  touchedSessionIds.clear();
  db.exec(
    `DELETE FROM task_occurrences; DELETE FROM tasks; DELETE FROM sessions; DELETE FROM worktrees; DELETE FROM projects;`
  );
}

beforeEach(cleanAll);
afterEach(cleanAll);
afterAll(() => {
  cleanAll();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe("task service over clean schema", () => {
  it("supports exactly two action kinds and four schedule kinds", () => {
    const sessionId = seedSession("s1");
    const projectId = "p1";
    seedProject(projectId);
    const now = Date.parse("2026-06-10T12:00:00.000Z");

    const schedules = [
      {
        rule: { kind: "once", runAt: "2026-06-11T09:00:00.000Z" },
        tz: undefined,
      },
      {
        rule: {
          kind: "interval",
          everyMinutes: 15,
          anchorAt: "2026-06-10T12:00:00.000Z",
        },
        tz: undefined,
      },
      { rule: { kind: "daily", hour: 9, minute: 30 }, tz: "Europe/Athens" },
      {
        rule: { kind: "weekly", weekdays: [1, 3, 5], hour: 8, minute: 0 },
        tz: "America/New_York",
      },
    ] as const;

    for (const { rule, tz } of schedules) {
      const t = createTask(
        {
          name: `Task ${rule.kind}`,
          action: { kind: "queue_prompt", sessionId, prompt: "hello" },
          schedule: rule,
          ...(tz ? { timezone: tz } : {}),
        },
        now
      );
      expect(t.enabled).toBe(true);
      expect(t.schedule.kind).toBe(rule.kind);
      expect(t.nextRunAt).not.toBeNull();
      expect(Date.parse(t.nextRunAt!)).toBeGreaterThan(now);
      expect(t.actionHash).toMatch(/^[0-9a-f]{64}$/);
    }

    const cs = createTask(
      {
        name: "Create",
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "Nightly worker",
          prompt: "do work",
        },
        schedule: { kind: "daily", hour: 7, minute: 0 },
        timezone: "UTC",
      },
      now
    );
    expect(cs.action.kind).toBe("create_session");
    expect(listTasks().tasks).toHaveLength(5);

    for (const badKind of ["send_prompt", "assistant_turn", "start_workflow"]) {
      expect(() =>
        createTask(
          {
            action: { kind: badKind, sessionId, prompt: "hi" },
            schedule: { kind: "daily", hour: 9, minute: 0 },
            timezone: "UTC",
          },
          now
        )
      ).toThrow(ScheduleValidationError);
    }
    expect(() =>
      createTask(
        {
          recurrence: "hourly",
          action: { kind: "queue_prompt", sessionId, prompt: "hi" },
          schedule: { kind: "daily", hour: 9, minute: 0 },
          timezone: "UTC",
        },
        now
      )
    ).toThrow(/recurrence/i);
    expect(() =>
      createTask(
        {
          action: { kind: "queue_prompt", sessionId, prompt: "hi" },
          schedule: { kind: "hourly" },
          timezone: "UTC",
        },
        now
      )
    ).toThrow();
    // Auto-approve flags are rejected, never silently honored.
    for (const extra of [
      { autoApprove: true },
      { approvalMode: "full-bypass" },
    ]) {
      expect(() =>
        createTask(
          {
            action: {
              kind: "create_session",
              projectId,
              agentType: "claude",
              prompt: "x",
              ...extra,
            },
            schedule: { kind: "daily", hour: 9, minute: 0 },
            timezone: "UTC",
          },
          now
        )
      ).toThrow(ScheduleValidationError);
    }
    expect(() =>
      createTask(
        {
          action: {
            kind: "create_session",
            projectId,
            agentType: "shell",
            prompt: "x",
          },
          schedule: { kind: "daily", hour: 9, minute: 0 },
          timezone: "UTC",
        },
        now
      )
    ).toThrow(/agent/i);
    expect(() =>
      createTask(
        {
          action: { kind: "queue_prompt", sessionId: "missing", prompt: "hi" },
          schedule: {
            kind: "interval",
            everyMinutes: 30,
            anchorAt: new Date(now).toISOString(),
          },
        },
        now
      )
    ).toThrow(ScheduleValidationError);
    expect(() =>
      createTask(
        {
          action: { kind: "queue_prompt", sessionId, prompt: "hi" },
          schedule: { kind: "daily", hour: 9, minute: 0 },
          timezone: "Not/AZone",
        },
        now
      )
    ).toThrow(/timezone/i);
  });

  it("pause/resume controls timer cadence; version conflicts map to 409", () => {
    const sessionId = seedSession("s-pause");
    const now = Date.parse("2026-06-10T12:00:00.000Z");
    const t = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "ping" },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(now).toISOString(),
        },
      },
      now
    );

    const paused = pauseTask(t.id, now + 1000, t.version);
    expect(paused.enabled).toBe(false);
    expect(paused.nextRunAt).toBeNull();

    try {
      updateTask(
        t.id,
        { name: "stale edit", version: t.version + 1 },
        now + 2000
      );
      throw new Error("expected conflict");
    } catch (err) {
      expect(err).toBeInstanceOf(ScheduleConflictError);
      const res = scheduleErrorResponse(err);
      expect(res?.status).toBe(409);
    }

    const later = now + 60 * 60_000;
    const resumed = resumeTask(t.id, later);
    expect(resumed.enabled).toBe(true);
    expect(Date.parse(resumed.nextRunAt!)).toBeGreaterThan(later);

    const renamed = updateTask(t.id, { name: "Renamed" }, later);
    expect(renamed.version).toBe(t.version);
    expect(renamed.name).toBe("Renamed");
    const edited = updateTask(
      t.id,
      { action: { kind: "queue_prompt", sessionId, prompt: "changed" } },
      later
    );
    expect(edited.version).toBe(t.version + 1);
  });

  it("exposes deleteTasksForSession and NOT deleteSchedulesForSession, cascading occurrences only", async () => {
    expect("deleteSchedulesForSession" in schedulerFacade).toBe(false);
    expect(typeof schedulerFacade.deleteTasksForSession).toBe("function");
    expect("createSchedule" in schedulerFacade).toBe(false);

    const s1 = seedSession("s-orphan-1");
    const s2 = seedSession("s-orphan-2");
    const now = Date.now();
    const a = createTask(
      {
        action: { kind: "queue_prompt", sessionId: s1, prompt: "a" },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(now).toISOString(),
        },
      },
      now
    );
    const b = createTask(
      {
        action: { kind: "queue_prompt", sessionId: s2, prompt: "b" },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(now).toISOString(),
        },
      },
      now
    );
    await runTaskNow(a.id, { idempotencyKey: "k1", nowMs: now });
    await runTaskNow(b.id, { idempotencyKey: "k2", nowMs: now });
    expect(occCount(a.id)).toBe(1);
    expect(occCount(b.id)).toBe(1);

    expect(deleteTasksForSession(s1)).toBe(1);
    expect(getTask(a.id)).toBeNull();
    expect(occCount(a.id)).toBe(0);
    expect(getTask(b.id)).not.toBeNull();
    expect(
      db.prepare(`SELECT id FROM sessions WHERE id = ?`).get(s1)
    ).toBeTruthy();
  });
});

describe("dispatch engine: two actions, cursor advance, overlap, hash/action safety", () => {
  it("queue_prompt tick delivers once and advances next_run_at; concurrent duplicate instant never double-fires", async () => {
    const sessionId = seedSession("s-tick");
    const base = Date.parse("2026-06-10T12:00:00.000Z");
    const t = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "scheduled prompt" },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const firstDue = Date.parse(t.nextRunAt!);
    const sent: string[] = [];
    const d = deps(firstDue + 10, {
      enqueuePrompt: (sid: string, text: string) => {
        sent.push(`${sid}:${text}`);
      },
    });

    const res1 = await runSchedulerTick(d);
    expect(res1.dispatched).toBe(1);
    expect(sent).toEqual([`${sessionId}:scheduled prompt`]);
    const after1 = getTask(t.id)!;
    expect(after1.nextRunAt).not.toBe(t.nextRunAt);
    expect(Date.parse(after1.nextRunAt!)).toBeGreaterThan(firstDue);
    expect(after1.lastOccurrenceStatus).toBe("delivered");

    const res2 = await runSchedulerTick(d);
    expect(res2.dispatched).toBe(0);
    expect(sent).toHaveLength(1);
    expect(listTaskOccurrences(t.id).occurrences).toHaveLength(1);

    // Concurrent dispatchInstant calls for the same due instant never double-fire.
    const nextIso = after1.nextRunAt!;
    const now2 = Date.parse(nextIso) + 5;
    const row = db
      .prepare(
        `SELECT version, next_run_at AS nextRunAt FROM tasks WHERE id = ?`
      )
      .get(t.id) as { version: number; nextRunAt: string };
    const mapped = { ...after1, ...row } as unknown as TaskRecord;
    const records = await Promise.all([
      dispatchInstant(mapped, now2 - 10, "scheduler", d, now2),
      dispatchInstant(mapped, now2 - 10, "scheduler", d, now2),
    ]);
    expect(records.filter((r) => r === "dispatched")).toHaveLength(1);
    expect(sent).toHaveLength(2);
  });

  it("enforces partial unique overlap at DB level, skipped_overlap on timer overlap, and run-now 409 without writing rows", async () => {
    const sessionId = seedSession("s-overlap");
    const base = Date.parse("2026-06-10T12:00:00.000Z");
    const t = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "work" },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manualPromise = runTaskNow(t.id, {
      idempotencyKey: "hold-open",
      nowMs: base,
      deps: {
        enqueuePrompt: async () => {
          await gate;
        },
      },
    });
    await vi.waitFor(() => {
      expect(
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM task_occurrences WHERE task_id = ? AND status = 'dispatching'`
          )
          .get(t.id)
      ).toEqual({ n: 1 });
    });
    const activeRow = db
      .prepare(
        `SELECT id FROM task_occurrences WHERE task_id = ? AND status = 'dispatching'`
      )
      .get(t.id) as { id: string };

    expect(() =>
      db
        .prepare(
          `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, created_at)
           VALUES ('extra-active', ?, 1, ?, 'extra-active', 'dispatching', ?)`
        )
        .run(
          t.id,
          new Date(base + 50).toISOString(),
          new Date(base).toISOString()
        )
    ).toThrow();

    const before = occCount(t.id);
    try {
      await runTaskNow(t.id, {
        idempotencyKey: "blocked",
        nowMs: base + 100,
      });
      throw new Error("expected overlap error");
    } catch (err) {
      expect(err).toBeInstanceOf(ScheduleOverlapError);
      const res = scheduleErrorResponse(err)!;
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe("OVERLAP_CONFLICT");
      expect(body.activeOccurrenceId).toBe(activeRow.id);
    }
    expect(occCount(t.id)).toBe(before);

    release();
    const held = await manualPromise;
    expect(held.occurrence.status).toBe("delivered");
    expect(held.occurrence.actor).toBe("operator");

    const afterManual = getTask(t.id)!;
    expect(afterManual.nextRunAt).toBe(t.nextRunAt);
    expect(afterManual.enabled).toBe(true);

    const now2 = Date.parse(t.nextRunAt!) + 10;
    db.prepare(
      `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, created_at, started_at)
       VALUES ('inflight-2', ?, 1, ?, 'inflight-2', 'dispatching', ?, ?)`
    ).run(
      t.id,
      new Date(now2 - 60_000).toISOString(),
      new Date(now2 - 60_000).toISOString(),
      new Date(now2 - 60_000).toISOString()
    );
    const stats = await runSchedulerTick(deps(now2));
    expect(stats.overlaps).toBe(1);
    const history = listTaskOccurrences(t.id).occurrences;
    expect(history.some((o) => o.status === "skipped_overlap")).toBe(true);
    expect(Date.parse(getTask(t.id)!.nextRunAt!)).toBeGreaterThan(now2);
  });

  it("run-now works while paused without changing enabled/nextRunAt/version, is idempotent, and delete cascades occurrences", async () => {
    const sessionId = seedSession("s-manual");
    const runAt = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const now = Date.now();
    const t = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "manual prompt" },
        schedule: { kind: "once", runAt },
      },
      now
    );
    const paused = pauseTask(t.id);
    expect(paused.enabled).toBe(false);

    const r1 = await runTaskNow(t.id, {
      idempotencyKey: "replay-1",
      nowMs: now,
    });
    expect(r1.created).toBe(true);
    expect(r1.occurrence.status).toBe("delivered");
    expect(listQueue(sessionId)).toEqual(["manual prompt"]);

    const r2 = await runTaskNow(t.id, { idempotencyKey: "replay-1" });
    expect(r2.created).toBe(false);
    expect(r2.occurrence.id).toBe(r1.occurrence.id);
    expect(listQueue(sessionId)).toEqual(["manual prompt"]);

    const after = getTask(t.id)!;
    expect(after.enabled).toBe(false);
    expect(after.version).toBe(paused.version);
    expect(after.nextRunAt).toBeNull();
    expect(occCount(t.id)).toBe(1);

    expect(deleteTask(t.id)).toBe(true);
    expect(deleteTask(t.id)).toBe(false);
    expect(occCount(t.id)).toBe(0);
    expect(getTask(t.id)).toBeNull();
  });

  it("create_session uses canonical createTaskSession with auto_approve=0, approval_mode='prompt', provenance, and prompt once", async () => {
    const projectId = "proj-create";
    seedProject(projectId);
    const base = Date.parse("2026-06-10T12:00:00.000Z");
    const t = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "Task agent",
          prompt: "initial task prompt",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );

    const { occurrence } = await runTaskNow(t.id, { nowMs: base });
    expect(occurrence.status).toBe("delivered");
    expect(occurrence.kind).toBe("create_session");
    const sid = occurrence.sessionId!;
    touchedSessionIds.add(sid);

    const row = db
      .prepare(
        `SELECT auto_approve, approval_mode, task_occurrence_id, agent_type, project_id
         FROM sessions WHERE id = ?`
      )
      .get(sid) as Record<string, unknown>;
    expect(row.auto_approve).toBe(0);
    expect(row.approval_mode).toBe("prompt");
    expect(row.task_occurrence_id).toBe(occurrence.id);
    expect(row.agent_type).toBe("claude");
    expect(row.project_id).toBe(projectId);
    expect(listQueue(sid)).toEqual(["initial task prompt"]);

    const again = createTaskSession({
      projectId,
      agentType: "claude",
      model: null,
      prompt: "initial task prompt",
      occurrenceId: occurrence.id,
    });
    expect(again.id).toBe(sid);
    expect(listQueue(sid)).toEqual(["initial task prompt"]);

    // DB triggers enforce auto_approve OFF / prompt mode for task sessions.
    expect(() =>
      db.prepare(`UPDATE sessions SET auto_approve = 1 WHERE id = ?`).run(sid)
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `UPDATE sessions SET approval_mode = 'full-bypass' WHERE id = ?`
        )
        .run(sid)
    ).toThrow();

    deleteTask(t.id);
    expect(
      db.prepare(`SELECT id FROM sessions WHERE id = ?`).get(sid)
    ).toBeTruthy();
  });

  it("create_session tick and failure modes: pre-insert SessionCreateError, ambiguous block+pause, provenance rescue", async () => {
    const projectId = "proj-create-2";
    seedProject(projectId);
    const base = Date.parse("2026-06-10T12:00:00.000Z");

    const tReal = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "codex",
          model: null,
          name: "",
          prompt: "codex task prompt",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 30,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const dueMs = Date.parse(tReal.nextRunAt!);
    const tickRes = await runSchedulerTick(deps(dueMs + 5));
    expect(tickRes.dispatched).toBe(1);
    const realOcc = listTaskOccurrences(tReal.id).occurrences[0];
    expect(realOcc.status).toBe("delivered");
    const createdRow = db
      .prepare(
        `SELECT auto_approve, approval_mode, task_occurrence_id FROM sessions WHERE id = ?`
      )
      .get(realOcc.sessionId!) as Record<string, unknown>;
    expect(createdRow.auto_approve).toBe(0);
    expect(createdRow.approval_mode).toBe("prompt");
    expect(createdRow.task_occurrence_id).toBe(realOcc.id);
    touchedSessionIds.add(realOcc.sessionId!);
    expect(listQueue(realOcc.sessionId!)).toEqual(["codex task prompt"]);
    expect(Date.parse(getTask(tReal.id)!.nextRunAt!)).toBeGreaterThan(dueMs);

    const tAmbig = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "ambiguous",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const ambigRun = await runTaskNow(tAmbig.id, {
      deps: {
        createTaskSession: () => {
          throw new Error("connection dropped mid-create");
        },
      },
    });
    expect(ambigRun.occurrence.status).toBe("failed");
    expect(ambigRun.occurrence.failureCode).toBe("RECOVERY_BLOCKED");
    expect(getTask(tAmbig.id)!.enabled).toBe(false);

    const tVal = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "invalid preflight",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const valRun = await runTaskNow(tVal.id, {
      deps: {
        createTaskSession: () => {
          throw new SessionCreateError("Project folder does not exist", 400);
        },
      },
    });
    expect(valRun.occurrence.status).toBe("failed");
    expect(valRun.occurrence.failureCode).toBe("EXECUTOR_FAILED");
    expect(getTask(tVal.id)!.enabled).toBe(true);

    const tProv2 = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "post-create throw",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const provRun2 = await runTaskNow(tProv2.id, {
      deps: {
        createTaskSession: (input) => {
          createTaskSession(input);
          throw new Error("post-insert hook failed");
        },
      },
    });
    expect(provRun2.occurrence.status).toBe("delivered");
    expect(provRun2.occurrence.sessionId).toBeTruthy();
    expect(getTask(tProv2.id)!.enabled).toBe(true);
    touchedSessionIds.add(provRun2.occurrence.sessionId!);
  });

  it("tampered action_hash or invalid stored action fails closed, never falling back to queue_prompt", async () => {
    const sessionId = seedSession("s-hash");
    const base = Date.parse("2026-06-10T12:00:00.000Z");
    const t = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "original" },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "queue_prompt",
        sessionId,
        prompt: "tampered prompt",
      }),
      t.id
    );
    const sent: string[] = [];
    const dueMs = Date.parse(t.nextRunAt!);
    const stats = await runSchedulerTick(
      deps(dueMs + 1, {
        enqueuePrompt: (_s: string, text: string) => {
          sent.push(text);
        },
      })
    );
    expect(stats.hashMismatches).toBe(1);
    expect(sent).toEqual([]);
    expect(listTaskOccurrences(t.id).occurrences[0].failureCode).toBe(
      "ACTION_HASH_MISMATCH"
    );

    const t2 = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "good" },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const due2 = Date.parse(
      (
        db.prepare(`SELECT next_run_at FROM tasks WHERE id = ?`).get(t2.id) as {
          next_run_at: string;
        }
      ).next_run_at
    );
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({ kind: "queue_prompt", sessionId, prompt: "   " }),
      t2.id
    );
    const stats2 = await runSchedulerTick(deps(due2 + 1000));
    expect(stats2.failures).toBe(1);
    const occ2 = listTaskOccurrences(t2.id).occurrences[0];
    expect(occ2.status).toBe("failed");
    expect(occ2.failureCode).toBe("INVALID_ACTION");
    expect(
      (
        db.prepare(`SELECT enabled FROM tasks WHERE id = ?`).get(t2.id) as {
          enabled: number;
        }
      ).enabled
    ).toBe(0);

    expect(getTaskTargetHandler("send_prompt")).toBeNull();
    expect(getTaskTargetHandler("assistant_turn")).toBeNull();
    expect(getTaskTargetHandler("start_workflow")).toBeNull();
    expect(
      actionFromTaskRecord({
        actionKind: "send_prompt",
        targetJson: JSON.stringify({
          kind: "send_prompt",
          sessionId,
          prompt: "p",
        }),
      } as TaskRecord)
    ).toBeNull();

    const t3 = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "never sent" },
        schedule: {
          kind: "once",
          runAt: new Date(base + 3600_000).toISOString(),
        },
      },
      base
    );
    const row3 = db
      .prepare(
        `SELECT id, version, next_run_at AS nextRunAt, action_hash AS actionHash FROM tasks WHERE id = ?`
      )
      .get(t3.id) as Record<string, unknown>;
    const outcome = await executePlanned(
      row3 as never,
      {
        occurrenceId: "missing-occ",
        action: { kind: "send_prompt", sessionId, prompt: "evil" } as never,
        scheduledFor: new Date(base).toISOString(),
      },
      deps(base)
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.failureCode).toBe("INVALID_ACTION");
    expect(listQueue(sessionId)).toEqual([]);
  });
});
