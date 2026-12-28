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
import { TASK_MAX_PER_SESSION } from "@/lib/schedule-contract";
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
import {
  boundedSummary,
  executorErrorSummary,
} from "@/lib/schedule-progression";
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

  it("resume enforces the enabled queue_prompt session cap with 422 and zero mutation at cap, allowing below cap", () => {
    const sessionId = seedSession("s-resume-cap");
    const now = Date.parse("2026-06-10T12:00:00.000Z");
    const schedule = {
      kind: "interval" as const,
      everyMinutes: 15,
      anchorAt: new Date(now).toISOString(),
    };
    const enabledCount = () =>
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM tasks
             WHERE enabled = 1 AND target_kind = 'queue_prompt'
               AND json_extract(target_json, '$.sessionId') = ?`
          )
          .get(sessionId) as { n: number }
      ).n;
    const rawRow = (id: string) =>
      db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id);

    for (let i = 0; i < TASK_MAX_PER_SESSION - 1; i++) {
      createTask(
        {
          action: { kind: "queue_prompt", sessionId, prompt: `seed ${i}` },
          schedule,
          enabled: true,
        },
        now
      );
    }
    expect(enabledCount()).toBe(TASK_MAX_PER_SESSION - 1);

    const first = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "first disabled" },
        schedule,
        enabled: false,
      },
      now
    );
    const second = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "second disabled" },
        schedule,
        enabled: false,
      },
      now
    );

    // Below cap: resume reaches exactly 100 enabled prompts.
    const resumedFirst = resumeTask(first.id, now + 1000);
    expect(resumedFirst.enabled).toBe(true);
    expect(enabledCount()).toBe(TASK_MAX_PER_SESSION);

    // At cap: resuming the second disabled prompt fails 422 with zero mutation.
    const beforeRaw = rawRow(second.id);
    const beforeTask = getTask(second.id);
    let thrown: unknown;
    try {
      resumeTask(second.id, now + 2000, second.version);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ScheduleValidationError);
    expect((thrown as ScheduleValidationError).status).toBe(422);
    const mapped = scheduleErrorResponse(thrown)!;
    expect(mapped.status).toBe(422);
    expect(rawRow(second.id)).toEqual(beforeRaw);
    expect(getTask(second.id)).toEqual(beforeTask);
    expect(enabledCount()).toBe(TASK_MAX_PER_SESSION);

    // Direct create-disabled at cap then resume is refused too; an already-enabled
    // task resuming at cap is not rejected by counting itself.
    expect(() =>
      resumeTask(first.id, now + 3000, resumedFirst.version)
    ).not.toThrow();
    expect(enabledCount()).toBe(TASK_MAX_PER_SESSION);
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

describe("timer hash validation before target preflight", () => {
  it("missing-target tamper records one ACTION_HASH_MISMATCH occurrence with zero effects and keeps idempotency", async () => {
    const sessionId = seedSession("s-timer-tamper-live");
    const projectId = "p-timer-tamper-live";
    seedProject(projectId);
    const base = Date.parse("2026-06-10T12:00:00.000Z");
    const schedule = {
      kind: "interval" as const,
      everyMinutes: 5,
      anchorAt: new Date(base).toISOString(),
    };

    const tq = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "clean prompt" },
        schedule,
        enabled: true,
      },
      base
    );
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "queue_prompt",
        sessionId: "s-timer-tamper-missing",
        prompt: "clean prompt",
      }),
      tq.id
    );

    const tc = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          prompt: "clean create",
        },
        schedule,
        enabled: true,
      },
      base
    );
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "create_session",
        projectId: "p-timer-tamper-missing",
        agentType: "claude",
        model: null,
        prompt: "clean create",
      }),
      tc.id
    );

    const dueIso = getTask(tq.id)!.nextRunAt!;
    const dueMs = Date.parse(dueIso);
    expect(getTask(tc.id)!.nextRunAt).toBe(dueIso);

    const sent: string[] = [];
    let createCalls = 0;
    const sessionTotal = () =>
      (db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number })
        .n;
    const sessionsBefore = sessionTotal();
    const makeDeps = (nowMs: number) =>
      deps(nowMs, {
        enqueuePrompt: (sid: string, text: string) => {
          sent.push(`${sid}:${text}`);
        },
        createTaskSession: async () => {
          createCalls++;
          throw new Error("must not create session");
        },
      });

    const stats = await runSchedulerTick(makeDeps(dueMs + 10));
    expect(stats).toMatchObject({
      dueCount: 2,
      dispatched: 0,
      hashMismatches: 2,
      targetGone: 0,
      failures: 0,
    });
    expect(sent).toEqual([]);
    expect(createCalls).toBe(0);
    expect(sessionTotal()).toBe(sessionsBefore);

    for (const id of [tq.id, tc.id]) {
      const occs = listTaskOccurrences(id).occurrences;
      expect(occs).toHaveLength(1);
      expect(occs[0].status).toBe("failed");
      expect(occs[0].failureCode).toBe("ACTION_HASH_MISMATCH");
      expect(occs[0].errorSummary).toBe(
        "stored action hash does not match the definition"
      );
      expect(occs[0].errorSummary!.length).toBeLessThanOrEqual(200);
      const after = getTask(id)!;
      expect(after.enabled).toBe(true);
      expect(after.lastError).toBe("action hash mismatch — dispatch blocked");
      expect(Date.parse(after.nextRunAt!)).toBeGreaterThan(dueMs);
    }

    // Replay of the already-recorded instant (cursor forced back to dueIso) must
    // neither duplicate rows nor disable the task for its missing tampered target.
    db.prepare(`UPDATE tasks SET next_run_at = ? WHERE id IN (?, ?)`).run(
      dueIso,
      tq.id,
      tc.id
    );
    const replayStats = await runSchedulerTick(makeDeps(dueMs + 20));
    expect(replayStats).toMatchObject({
      dueCount: 2,
      duplicates: 2,
      hashMismatches: 0,
      targetGone: 0,
      failures: 0,
    });
    expect(occCount(tq.id)).toBe(1);
    expect(occCount(tc.id)).toBe(1);
    expect(getTask(tq.id)!.enabled).toBe(true);
    expect(getTask(tc.id)!.enabled).toBe(true);
    expect(sent).toEqual([]);
    expect(createCalls).toBe(0);
  });

  it("control: unchanged-action missing timer target still disables without occurrence rows or side effects", async () => {
    const sessionId = seedSession("s-timer-target-gone");
    const base = Date.parse("2026-06-10T12:00:00.000Z");
    const t = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "never delivered" },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
        enabled: true,
      },
      base
    );
    const dueMs = Date.parse(t.nextRunAt!);
    db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId);

    const sent: string[] = [];
    const stats = await runSchedulerTick(
      deps(dueMs + 10, {
        enqueuePrompt: (sid: string, text: string) => {
          sent.push(`${sid}:${text}`);
        },
      })
    );
    expect(stats).toMatchObject({
      dueCount: 1,
      dispatched: 0,
      hashMismatches: 0,
      targetGone: 1,
      failures: 0,
    });
    expect(sent).toEqual([]);
    expect(occCount(t.id)).toBe(0);
    const after = getTask(t.id)!;
    expect(after.enabled).toBe(false);
    expect(after.nextRunAt).toBeNull();
    expect(after.lastError).toBe(
      `target session ${sessionId} missing`.slice(0, 200)
    );
    expect(after.lastError!.length).toBeLessThanOrEqual(200);
  });
});

describe("manual run-now hash integrity and executor error-summary redaction", () => {
  function rawTaskRow(taskId: string) {
    return db
      .prepare(
        `SELECT enabled, next_run_at AS nextRunAt, last_error AS lastError
         FROM tasks WHERE id = ?`
      )
      .get(taskId) as {
      enabled: number;
      nextRunAt: string | null;
      lastError: string | null;
    };
  }

  function rawOccSummaries(taskId: string) {
    return db
      .prepare(
        `SELECT error_summary AS errorSummary, failure_code AS failureCode
         FROM task_occurrences WHERE task_id = ?`
      )
      .all(taskId) as Array<{
      errorSummary: string | null;
      failureCode: string | null;
    }>;
  }

  it("manual run-now hash mismatch fails closed for both action kinds, keeping idempotent replay and overlap", async () => {
    const sessionId = seedSession("s-manual-hash");
    const projectId = "p-manual-hash";
    seedProject(projectId);
    const base = Date.parse("2026-06-10T12:00:00.000Z");

    const t1 = createTask(
      {
        action: {
          kind: "queue_prompt",
          sessionId,
          prompt: "original queue prompt",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "queue_prompt",
        sessionId,
        prompt: "tampered prompt SECRET_PROMPT_CANARY",
      }),
      t1.id
    );
    const cursorBefore = rawTaskRow(t1.id).nextRunAt;
    const enqueueSpy = vi.fn();

    const r1 = await runTaskNow(t1.id, {
      idempotencyKey: "hm-key-qp",
      nowMs: base,
      deps: { enqueuePrompt: enqueueSpy },
    });
    expect(r1.created).toBe(true);
    expect(r1.occurrence.status).toBe("failed");
    expect(r1.occurrence.failureCode).toBe("ACTION_HASH_MISMATCH");
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(listQueue(sessionId)).toEqual([]);
    expect(rawTaskRow(t1.id).nextRunAt).toBe(cursorBefore);
    expect(rawTaskRow(t1.id).enabled).toBe(1);
    expect(occCount(t1.id)).toBe(1);

    // Same idempotencyKey replay returns the stored row without adding one or firing.
    const replay = await runTaskNow(t1.id, {
      idempotencyKey: "hm-key-qp",
      nowMs: base + 50,
      deps: { enqueuePrompt: enqueueSpy },
    });
    expect(replay.created).toBe(false);
    expect(replay.occurrence.id).toBe(r1.occurrence.id);
    expect(occCount(t1.id)).toBe(1);
    expect(enqueueSpy).not.toHaveBeenCalled();

    // An already-active dispatching row still wins overlap (409, zero new rows).
    const tAt = new Date(base).toISOString();
    db.prepare(
      `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, created_at, started_at)
       VALUES ('hm-active-qp', ?, 1, ?, 'hm-active-qp', 'dispatching', ?, ?)`
    ).run(t1.id, tAt, tAt, tAt);
    const beforeOverlap = occCount(t1.id);
    let overlapErr: unknown;
    try {
      await runTaskNow(t1.id, {
        idempotencyKey: "hm-other-key",
        nowMs: base + 100,
      });
    } catch (err) {
      overlapErr = err;
    }
    expect(overlapErr).toBeInstanceOf(ScheduleOverlapError);
    expect(occCount(t1.id)).toBe(beforeOverlap);

    // create_session manual run never creates a session or enqueues a prompt.
    const t2 = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "original create prompt",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 15,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "create_session",
        projectId,
        agentType: "claude",
        model: null,
        name: "",
        prompt: "tampered create prompt",
      }),
      t2.id
    );
    const sessionCountBefore = (
      db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }
    ).n;
    const createSpy = vi.fn(() => {
      throw new Error("createTaskSession must not be called");
    });
    const r2 = await runTaskNow(t2.id, {
      idempotencyKey: "hm-key-cs",
      nowMs: base,
      deps: { createTaskSession: createSpy, enqueuePrompt: enqueueSpy },
    });
    expect(r2.created).toBe(true);
    expect(r2.occurrence.status).toBe("failed");
    expect(r2.occurrence.failureCode).toBe("ACTION_HASH_MISMATCH");
    expect(r2.occurrence.sessionId).toBeNull();
    expect(createSpy).not.toHaveBeenCalled();
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number })
        .n
    ).toBe(sessionCountBefore);

    const replay2 = await runTaskNow(t2.id, {
      idempotencyKey: "hm-key-cs",
      nowMs: base + 20,
    });
    expect(replay2.created).toBe(false);
    expect(replay2.occurrence.id).toBe(r2.occurrence.id);
    expect(occCount(t2.id)).toBe(1);
  });

  it("SECRET_PROMPT_CANARY never leaks into errorSummary, failure_code, or tasks.last_error when executor errors echo prompt", async () => {
    const sessionId = seedSession("s-canary");
    const projectId = "p-canary";
    seedProject(projectId);
    const base = Date.parse("2026-06-10T12:00:00.000Z");
    const canary = "SECRET_PROMPT_CANARY";
    const prompt = `deploy using ${canary} with secret args`;

    // (1) queue_prompt manual: enqueue throws error containing full prompt + padding.
    const t1 = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const r1 = await runTaskNow(t1.id, {
      idempotencyKey: "canary-manual-qp",
      nowMs: base,
      deps: {
        enqueuePrompt: () => {
          throw new Error(
            `enqueue failed for prompt "${prompt}" ${"z".repeat(400)}`
          );
        },
      },
    });
    expect(r1.occurrence.status).toBe("interrupted");
    expect(r1.occurrence.failureCode).toBe("EXECUTOR_FAILED");
    expect(r1.occurrence.errorSummary).toBe("prompt enqueue failed");
    expect(r1.occurrence.errorSummary!.length).toBeLessThanOrEqual(200);
    expect(r1.occurrence.errorSummary).not.toContain(canary);
    expect(rawTaskRow(t1.id).lastError).toBe("prompt enqueue failed");
    expect(rawTaskRow(t1.id).lastError!.length).toBeLessThanOrEqual(200);
    for (const row of rawOccSummaries(t1.id)) {
      expect(row.failureCode).not.toContain(canary);
      expect((row.errorSummary ?? "").length).toBeLessThanOrEqual(200);
      expect(row.errorSummary).not.toContain(canary);
    }

    // (2) queue_prompt timer tick: error message IS the entire prompt.
    const t2 = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const due2 = Date.parse(getTask(t2.id)!.nextRunAt!);
    await runSchedulerTick(
      deps(due2 + 1, {
        enqueuePrompt: () => {
          throw new Error(prompt);
        },
      })
    );
    const occ2 = listTaskOccurrences(t2.id).occurrences[0];
    expect(occ2.status).toBe("interrupted");
    expect(occ2.errorSummary).toBe("prompt enqueue failed");
    expect(occ2.errorSummary!.length).toBeLessThanOrEqual(200);
    expect(occ2.errorSummary).not.toContain(canary);
    expect(occ2.errorSummary).not.toContain(prompt);
    expect(rawTaskRow(t2.id).lastError).toBe("prompt enqueue failed");

    // (3) create_session manual ambiguous error echoing prompt -> RECOVERY_BLOCKED.
    const t3 = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt,
        },
        schedule: {
          kind: "interval",
          everyMinutes: 15,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const r3 = await runTaskNow(t3.id, {
      idempotencyKey: "canary-manual-cs-ambig",
      nowMs: base,
      deps: {
        createTaskSession: () => {
          throw new Error(`connection dropped while creating ${prompt}`);
        },
      },
    });
    const ambigStatic =
      "a session may have been created; no exact occurrence provenance — blocked for inspection";
    expect(r3.occurrence.status).toBe("failed");
    expect(r3.occurrence.failureCode).toBe("RECOVERY_BLOCKED");
    expect(r3.occurrence.errorSummary).toBe(ambigStatic);
    expect(r3.occurrence.errorSummary!.length).toBeLessThanOrEqual(200);
    expect(r3.occurrence.errorSummary).not.toContain(canary);
    expect(rawTaskRow(t3.id).lastError).toBe(ambigStatic);
    expect(rawTaskRow(t3.id).lastError!.length).toBeLessThanOrEqual(200);
    expect(rawTaskRow(t3.id).enabled).toBe(0);

    // (4) create_session SessionCreateError message echoing prompt -> EXECUTOR_FAILED.
    const t4 = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt,
        },
        schedule: {
          kind: "interval",
          everyMinutes: 15,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const r4 = await runTaskNow(t4.id, {
      idempotencyKey: "canary-manual-cs-val",
      nowMs: base,
      deps: {
        createTaskSession: () => {
          throw new SessionCreateError(`invalid task input ${prompt}`, 400);
        },
      },
    });
    expect(r4.occurrence.status).toBe("failed");
    expect(r4.occurrence.failureCode).toBe("EXECUTOR_FAILED");
    expect(r4.occurrence.errorSummary).toBe("session creation refused");
    expect(r4.occurrence.errorSummary!.length).toBeLessThanOrEqual(200);
    expect(r4.occurrence.errorSummary).not.toContain(canary);
    expect(rawTaskRow(t4.id).lastError).toBe("session creation refused");
    for (const row of rawOccSummaries(t4.id)) {
      expect(row.errorSummary).not.toContain(canary);
    }
    // Real zero-side-effect checks (never a vacuous sessionId ?? "" membership test).
    expect(r3.occurrence.sessionId).toBeNull();
    expect(r4.occurrence.sessionId).toBeNull();
    for (const occId of [r3.occurrence.id, r4.occurrence.id]) {
      expect(
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM sessions WHERE task_occurrence_id = ?`
          )
          .get(occId)
      ).toEqual({ n: 0 });
      expect(
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM task_occurrences WHERE id = ? AND session_id IS NOT NULL`
          )
          .get(occId)
      ).toEqual({ n: 0 });
    }
  });

  it("executorErrorSummary returns bounded static fallback text and boundedSummary stays unchanged", () => {
    expect(executorErrorSummary("prompt enqueue failed")).toBe(
      "prompt enqueue failed"
    );
    expect(executorErrorSummary("session creation failed")).toBe(
      "session creation failed"
    );
    expect(executorErrorSummary("x".repeat(300))).toBe("x".repeat(200));
    expect(executorErrorSummary("  spaced\n\nout\tlabel  ")).toBe(
      "spaced out label"
    );
    expect(executorErrorSummary("x".repeat(300)).length).toBeLessThanOrEqual(
      200
    );
    // boundedSummary keeps its prior normalization/truncation for other callers.
    expect(boundedSummary(new Error("  a\n\nb\tc  "))).toBe("a b c");
    expect(boundedSummary("y".repeat(250))).toHaveLength(200);
    expect(boundedSummary(null)).toBe("");
  });

  it("executor failures persist identical static errorSummary and last_error for raw, multiline, JSON-escaped, partial, and long-prompt errors", async () => {
    const sessionId = seedSession("s-static-summary");
    const projectId = "p-static-summary";
    seedProject(projectId);
    const base = Date.parse("2026-06-10T12:00:00.000Z");
    const canary = "SECRET_PROMPT_CANARY";
    const prompt = `first line\n\tindented ${canary}\r\nthird line end`;
    const canaryIdx = prompt.indexOf(canary);

    const errorCases: Array<{
      label: string;
      queueError: () => unknown;
      sessionError: () => unknown;
      isValidationError?: boolean;
    }> = [
      {
        label: "raw prompt",
        queueError: () => {
          throw new Error(prompt);
        },
        sessionError: () => {
          throw new Error(prompt);
        },
      },
      {
        label: "multiline normalized echo",
        queueError: () => {
          throw new Error(`boom ${prompt.replace(/\s+/g, " ")} tail`);
        },
        sessionError: () => {
          throw new Error(`boom ${prompt.replace(/\s+/g, " ")} tail`);
        },
      },
      {
        label: "JSON-escaped prompt",
        queueError: () => {
          throw new Error(`json=${JSON.stringify(prompt)}`);
        },
        sessionError: () => {
          throw new Error(`json=${JSON.stringify(prompt)}`);
        },
      },
      {
        label: "partial prompt slice with canary",
        queueError: () => {
          throw new Error(`slice=${prompt.slice(canaryIdx, canaryIdx + 25)}`);
        },
        sessionError: () => {
          throw new Error(`slice=${prompt.slice(canaryIdx, canaryIdx + 25)}`);
        },
      },
      {
        label: "long prompt >20k echoed",
        queueError: () => {
          throw new Error(prompt.repeat(1_500));
        },
        sessionError: () => {
          throw new Error(prompt.repeat(1_500));
        },
      },
      {
        label: "non-Error object thrown",
        queueError: () => {
          throw { detail: prompt, json: JSON.stringify(prompt) };
        },
        sessionError: () => {
          throw { detail: prompt, json: JSON.stringify(prompt) };
        },
      },
      {
        label: "SessionCreateError with full prompt",
        queueError: () => {
          throw new Error(prompt);
        },
        sessionError: () => {
          throw new SessionCreateError(`bad input ${prompt}`, 400);
        },
        isValidationError: true,
      },
    ];

    const ambigStatic =
      "a session may have been created; no exact occurrence provenance — blocked for inspection";

    for (let i = 0; i < errorCases.length; i++) {
      const c = errorCases[i];
      const tq = createTask(
        {
          action: { kind: "queue_prompt", sessionId, prompt },
          schedule: {
            kind: "interval",
            everyMinutes: 10,
            anchorAt: new Date(base + i * 10_000).toISOString(),
          },
        },
        base
      );
      const rq = await runTaskNow(tq.id, {
        idempotencyKey: `static-qp-${i}`,
        nowMs: base,
        deps: {
          enqueuePrompt: () => {
            c.queueError();
          },
        },
      });
      expect(rq.occurrence.status, c.label).toBe("interrupted");
      expect(rq.occurrence.failureCode, c.label).toBe("EXECUTOR_FAILED");
      expect(rq.occurrence.errorSummary, c.label).toBe("prompt enqueue failed");
      expect(rawTaskRow(tq.id).lastError, c.label).toBe(
        "prompt enqueue failed"
      );
      expect(rq.occurrence.errorSummary!.length).toBeLessThanOrEqual(200);
      expect(rawTaskRow(tq.id).lastError!.length).toBeLessThanOrEqual(200);
      for (const row of rawOccSummaries(tq.id)) {
        expect(row.errorSummary, c.label).toBe("prompt enqueue failed");
        expect(row.failureCode).toBe("EXECUTOR_FAILED");
      }

      const tc = createTask(
        {
          action: {
            kind: "create_session",
            projectId,
            agentType: "claude",
            model: null,
            name: "",
            prompt,
          },
          schedule: {
            kind: "interval",
            everyMinutes: 15,
            anchorAt: new Date(base + i * 10_000).toISOString(),
          },
        },
        base
      );
      const expectedCs = c.isValidationError
        ? "session creation refused"
        : ambigStatic;
      const rc = await runTaskNow(tc.id, {
        idempotencyKey: `static-cs-${i}`,
        nowMs: base,
        deps: {
          createTaskSession: (input) => {
            c.sessionError();
            return createTaskSession(input); // unreachable after throw
          },
        },
      });
      expect(rc.occurrence.status, c.label).toBe("failed");
      expect(rc.occurrence.errorSummary, c.label).toBe(expectedCs);
      expect(rawTaskRow(tc.id).lastError, c.label).toBe(expectedCs);
      expect(rc.occurrence.errorSummary!.length).toBeLessThanOrEqual(200);
      expect(rc.occurrence.sessionId).toBeNull();
      for (const row of rawOccSummaries(tc.id)) {
        expect(row.errorSummary, c.label).toBe(expectedCs);
        expect(row.failureCode).not.toContain(canary);
      }
    }

    // Timer tick path uses the same static summary boundary.
    const tTimer = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(base).toISOString(),
        },
      },
      base
    );
    const dueTimer = Date.parse(rawTaskRow(tTimer.id).nextRunAt!);
    await runSchedulerTick(
      deps(dueTimer + 1, {
        enqueuePrompt: () => {
          throw new Error(JSON.stringify({ prompt }));
        },
      })
    );
    const timerOcc = listTaskOccurrences(tTimer.id).occurrences[0];
    expect(timerOcc.errorSummary).toBe("prompt enqueue failed");
    expect(rawTaskRow(tTimer.id).lastError).toBe("prompt enqueue failed");
    expect(listQueue(sessionId)).toEqual([]);
  });
});
