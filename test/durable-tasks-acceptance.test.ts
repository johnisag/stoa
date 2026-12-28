/**
 * Durable Tasks acceptance coverage (docs/acceptance.md boxes 47–51) over the
 * clean schema, complementing test/scheduler.test.ts and
 * test/schedules-route.test.ts. Pure rule boundaries, route validation/status
 * contracts, version/hash CAS & invariants, lifecycle raw-DB checks, session
 * deletion soft-link history, pagination bounds, timer hash-mismatch on
 * create_session, and manual run-now idempotent replay after target death.
 *
 * No real tmux, PTY, or agent CLI processes: session backend kill is spied.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const state = vi.hoisted(() => ({
  backendKill: vi.fn(async (_key: string) => {}),
}));

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ kill: state.backendKill }),
}));

import { db } from "@/lib/db";
import {
  createTask,
  pauseTask,
  resumeTask,
  updateTask,
} from "@/lib/schedule-service";
import { runTaskNow, listTaskOccurrences } from "@/lib/schedule-manual";
import { runSchedulerTick } from "@/lib/schedule-tick";
import { validateScheduleRule } from "@/lib/schedule-rules";
import { clearQueue, listQueue } from "@/lib/prompt-queue";
import {
  ScheduleConflictError,
  ScheduleValidationError,
  scheduleErrorResponse,
} from "@/lib/schedule-errors";
import { createTaskSession } from "@/lib/session-service";
import {
  GET as listTasksGet,
  POST as createTaskPost,
} from "@/app/api/tasks/route";
import { PATCH as patchTask } from "@/app/api/tasks/[id]/route";
import { POST as pausePost } from "@/app/api/tasks/[id]/pause/route";
import { POST as resumePost } from "@/app/api/tasks/[id]/resume/route";
import { POST as runPost } from "@/app/api/tasks/[id]/run/route";
import { GET as occurrencesGet } from "@/app/api/tasks/[id]/occurrences/route";
import { DELETE as deleteSessionRoute } from "@/app/api/sessions/[id]/route";

const tempDirs: string[] = [];
const sessionIds = new Set<string>();
const BASE = Date.parse("2026-06-10T12:00:00.000Z");

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProject(id: string): string {
  const dir = makeTempDir("stoa-dta-proj-");
  db.prepare(`INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)`).run(
    id,
    `Project ${id}`,
    dir
  );
  return dir;
}

function seedSession(id: string, status = "idle"): string {
  const dir = makeTempDir("stoa-dta-sess-");
  db.prepare(
    `INSERT INTO sessions (id, name, status, working_directory, agent_type, auto_approve, approval_mode)
     VALUES (?, ?, ?, ?, 'claude', 0, 'prompt')`
  ).run(id, `Session ${id}`, status, dir);
  sessionIds.add(id);
  return id;
}

function req(
  url: string,
  opts: { method?: string; body?: unknown; admin?: boolean } = {}
): NextRequest {
  const admin = opts.admin ?? true;
  return new NextRequest(`http://localhost${url}`, {
    method: opts.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(admin ? { "x-stoa-scope": "admin" } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

function paramsOf(id: string) {
  return { params: Promise.resolve({ id }) };
}

function taskCount(): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM tasks`).get() as { n: number })
    .n;
}

function occCount(taskId: string): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM task_occurrences WHERE task_id = ?`)
      .get(taskId) as { n: number }
  ).n;
}

function rawNextRunAt(taskId: string): string | null {
  return (
    db
      .prepare(`SELECT next_run_at AS n FROM tasks WHERE id = ?`)
      .get(taskId) as { n: string | null }
  ).n;
}

async function postTaskOk(body: Record<string, unknown>) {
  const res = await createTaskPost(req("/api/tasks", { method: "POST", body }));
  expect(res.status).toBe(201);
  return (await res.json()).task as {
    id: string;
    version: number;
    enabled: boolean;
    nextRunAt: string | null;
  };
}

function cleanAll(): void {
  for (const id of sessionIds) clearQueue(id);
  sessionIds.clear();
  db.exec(
    `DELETE FROM task_occurrences; DELETE FROM tasks; DELETE FROM sessions;
     DELETE FROM worktrees; DELETE FROM projects;
     DELETE FROM session_deletion_tombstones;`
  );
}

beforeEach(() => {
  cleanAll();
  state.backendKill.mockReset();
  state.backendKill.mockResolvedValue(undefined);
});

afterEach(cleanAll);

afterAll(() => {
  cleanAll();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe("boxes 47–48: schedule rule and action validation boundaries", () => {
  it("interval everyMinutes 5 is accepted in pure rule validation and via POST /api/tasks", async () => {
    const nowMs = Date.parse("2026-06-10T11:00:00.000Z");
    const anchor = new Date(nowMs).toISOString();
    const pure = validateScheduleRule(
      { kind: "interval", everyMinutes: 5, anchorAt: anchor },
      nowMs
    );
    expect(pure.ok).toBe(true);
    if (pure.ok) {
      expect(pure.rule).toEqual({
        kind: "interval",
        everyMinutes: 5,
        anchorAt: anchor,
      });
    }

    const sessionId = seedSession("s-five-min");
    const task = await postTaskOk({
      action: { kind: "queue_prompt", sessionId, prompt: "five minutes" },
      schedule: { kind: "interval", everyMinutes: 5, anchorAt: anchor },
    });
    expect(task.enabled).toBe(true);
    expect(task.nextRunAt).not.toBeNull();
  });

  it("POST /api/tasks rejects whitespace prompts, >20,000-char prompts, missing ids, and bypass fields with 422 and zero rows", async () => {
    const sessionId = seedSession("s-valid-1");
    const projectId = "p-valid-1";
    seedProject(projectId);
    const schedule = {
      kind: "interval",
      everyMinutes: 5,
      anchorAt: new Date(Date.now()).toISOString(),
    };

    const invalidBodies: unknown[] = [
      {
        action: { kind: "queue_prompt", sessionId, prompt: "   \n\t \r\n " },
        schedule,
      },
      {
        action: { kind: "create_session", projectId, prompt: "  \n " },
        schedule,
      },
      {
        action: { kind: "queue_prompt", sessionId, prompt: "q".repeat(20_001) },
        schedule,
      },
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          prompt: "q".repeat(20_001),
        },
        schedule,
      },
      { action: { kind: "queue_prompt", prompt: "missing sid" }, schedule },
      {
        action: { kind: "queue_prompt", sessionId: "   ", prompt: "blank sid" },
        schedule,
      },
      {
        action: {
          kind: "create_session",
          agentType: "claude",
          prompt: "missing pid",
        },
        schedule,
      },
      {
        action: { kind: "create_session", projectId: " ", prompt: "blank pid" },
        schedule,
      },
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          prompt: "extra autoApprove",
          autoApprove: true,
        },
        schedule,
      },
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          prompt: "extra approvalMode",
          approvalMode: "bypass",
        },
        schedule,
      },
      {
        autoApprove: true,
        action: { kind: "queue_prompt", sessionId, prompt: "top autoApprove" },
        schedule,
      },
    ];

    for (const body of invalidBodies) {
      const res = await createTaskPost(
        req("/api/tasks", { method: "POST", body })
      );
      expect(res.status, JSON.stringify(body).slice(0, 120)).toBe(422);
    }
    expect(taskCount()).toBe(0);
  });

  it("POST /api/tasks rejects dead session, unknown session, and unknown project with 404 TARGET_UNAVAILABLE even when enabled:false", async () => {
    seedSession("s-dead", "dead");
    seedProject("p-live-for-dead-check");

    for (const sessionId of ["s-dead", "s-completely-unknown"]) {
      for (const enabled of [true, false]) {
        const res = await createTaskPost(
          req("/api/tasks", {
            method: "POST",
            body: {
              enabled,
              action: { kind: "queue_prompt", sessionId, prompt: "hi" },
              schedule: { kind: "daily", hour: 9, minute: 0 },
              timezone: "UTC",
            },
          })
        );
        expect(res.status).toBe(404);
        expect((await res.json()).code).toBe("TARGET_UNAVAILABLE");
      }
    }

    for (const enabled of [true, false]) {
      const res = await createTaskPost(
        req("/api/tasks", {
          method: "POST",
          body: {
            enabled,
            action: {
              kind: "create_session",
              projectId: "p-unknown-project",
              agentType: "claude",
              prompt: "hi",
            },
            schedule: { kind: "daily", hour: 9, minute: 0 },
            timezone: "UTC",
          },
        })
      );
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("TARGET_UNAVAILABLE");
    }
    expect(taskCount()).toBe(0);
  });

  it("POST /api/tasks rejects string-alias kinds, shell agentType, and unsafe model with 422, and truncates/strips over-80 action.name", async () => {
    const sessionId = seedSession("s-aliases");
    const projectId = "p-aliases";
    seedProject(projectId);
    const schedule = { kind: "daily", hour: 9, minute: 0 };
    const baseCs = {
      kind: "create_session",
      projectId,
      agentType: "claude",
      prompt: "run it",
    };

    for (const alias of [
      "queuePrompt",
      "createSession",
      "sendPrompt",
      "send_prompt",
      "shell_command",
      "Queue_Prompt",
    ]) {
      const res = await createTaskPost(
        req("/api/tasks", {
          method: "POST",
          body: {
            action: { kind: alias, sessionId, prompt: "x" },
            schedule,
            timezone: "UTC",
          },
        })
      );
      expect(res.status, alias).toBe(422);
    }

    for (const badAction of [
      { ...baseCs, agentType: "shell" },
      { ...baseCs, model: "bad;model$(touch PWN)" },
      { ...baseCs, model: "m".repeat(201) },
    ]) {
      const res = await createTaskPost(
        req("/api/tasks", {
          method: "POST",
          body: { action: badAction, schedule, timezone: "UTC" },
        })
      );
      expect(res.status).toBe(422);
    }
    expect(taskCount()).toBe(0);

    const rawName = `\u0000\u0007${"N".repeat(95)}\u001f\u001b`;
    const okRes = await createTaskPost(
      req("/api/tasks", {
        method: "POST",
        body: {
          action: { ...baseCs, name: rawName },
          schedule,
          timezone: "UTC",
        },
      })
    );
    expect(okRes.status).toBe(201);
    const okBody = await okRes.json();
    expect(okBody.task.action.name).toBe("N".repeat(80));
    expect(okBody.task.action.name.length).toBe(80);
  });
});

describe("box 50: material PATCH version bumps and stale lifecycle revisions", () => {
  it("PATCH bumps version by 1 on action/schedule/timezone changes only, and stale 409 returns current.version with stored JSON unchanged", async () => {
    const sessionId = seedSession("s-ver");
    const task = await postTaskOk({
      name: "Versioned",
      action: { kind: "queue_prompt", sessionId, prompt: "v0" },
      schedule: { kind: "daily", hour: 9, minute: 0 },
      timezone: "America/New_York",
    });

    const renamed = updateTask(
      task.id,
      { name: "Only name changed" },
      BASE + 1000
    );
    expect(renamed.version).toBe(task.version);

    const resched = updateTask(
      task.id,
      { schedule: { kind: "daily", hour: 10, minute: 0 } },
      BASE + 2000
    );
    expect(resched.version).toBe(task.version + 1);

    const retz = updateTask(
      task.id,
      { timezone: "Europe/Athens" },
      BASE + 3000
    );
    expect(retz.version).toBe(task.version + 2);

    const reAction = updateTask(
      task.id,
      { action: { kind: "queue_prompt", sessionId, prompt: "v1" } },
      BASE + 4000
    );
    expect(reAction.version).toBe(task.version + 3);
    const currentVersion = reAction.version;

    const snapshotBefore = db
      .prepare(
        `SELECT name, target_json AS tj, schedule_json AS sj, version FROM tasks WHERE id = ?`
      )
      .get(task.id);

    const stalePatch = await patchTask(
      req(`/api/tasks/${task.id}`, {
        method: "PATCH",
        body: { name: "stale write", version: currentVersion + 10 },
      }),
      paramsOf(task.id)
    );
    expect(stalePatch.status).toBe(409);
    const staleBody = await stalePatch.json();
    expect(staleBody.code).toBe("REVISION_CONFLICT");
    expect(staleBody.current.version).toBe(currentVersion);

    const snapshotAfter = db
      .prepare(
        `SELECT name, target_json AS tj, schedule_json AS sj, version FROM tasks WHERE id = ?`
      )
      .get(task.id);
    expect(snapshotAfter).toEqual(snapshotBefore);

    // Stale version on pause, resume, and run lifecycle controls -> 409 current.version.
    for (const call of [
      () =>
        pausePost(
          req(`/api/tasks/${task.id}/pause`, {
            method: "POST",
            body: { version: 1 },
          }),
          paramsOf(task.id)
        ),
      () =>
        resumePost(
          req(`/api/tasks/${task.id}/resume`, {
            method: "POST",
            body: { version: 1 },
          }),
          paramsOf(task.id)
        ),
      () =>
        runPost(
          req(`/api/tasks/${task.id}/run`, {
            method: "POST",
            body: { version: 1, idempotencyKey: "stale-run-attempt" },
          }),
          paramsOf(task.id)
        ),
    ]) {
      const res = await call();
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe("REVISION_CONFLICT");
      expect(body.current.version).toBe(currentVersion);
    }
    expect(occCount(task.id)).toBe(0);
    expect(
      (
        db.prepare(`SELECT enabled FROM tasks WHERE id = ?`).get(task.id) as {
          enabled: number;
        }
      ).enabled
    ).toBe(1);

    // Pure-equivalent parseTaskPatch timezone check is exercised by updateTask above.
  });
});

describe("box 51: pause/resume/run-now lifecycle invariants", () => {
  it("pause keeps raw next_run_at and never kills backend or touches dispatching rows; resume creates zero missed rows with injected now", async () => {
    const sessionId = seedSession("s-pause-life");
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "keep me" },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(BASE).toISOString(),
        },
      },
      BASE
    );
    const cursorBefore = rawNextRunAt(task.id);
    expect(cursorBefore).not.toBeNull();
    const ts = new Date(BASE).toISOString();
    db.prepare(
      `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, created_at, started_at)
       VALUES ('pause-dispatching-1', ?, 1, ?, 'pause-dispatching-1', 'dispatching', ?, ?)`
    ).run(task.id, ts, ts, ts);

    const paused = await pausePost(
      req(`/api/tasks/${task.id}/pause`, { method: "POST", body: {} }),
      paramsOf(task.id)
    );
    expect(paused.status).toBe(200);
    expect((await paused.json()).task.nextRunAt).toBeNull();
    expect(rawNextRunAt(task.id)).toBe(cursorBefore);
    expect(state.backendKill).not.toHaveBeenCalled();
    expect(
      (
        db
          .prepare(
            `SELECT status FROM task_occurrences WHERE id = 'pause-dispatching-1'`
          )
          .get() as { status: string }
      ).status
    ).toBe("dispatching");

    // Move cursor into the past (simulating elapsed cadence while paused) and resume
    // at an injected future `now`: cursor jumps forward without writing missed rows.
    const overdueIso = new Date(BASE + 5 * 60_000).toISOString();
    db.prepare(`UPDATE tasks SET next_run_at = ? WHERE id = ?`).run(
      overdueIso,
      task.id
    );
    const laterNow = BASE + 60 * 60_000;
    const missedBefore = listTaskOccurrences(task.id).occurrences.filter(
      (o) => o.status === "missed"
    ).length;
    const resumed = resumeTask(task.id, laterNow);
    expect(resumed.enabled).toBe(true);
    expect(resumed.nextRunAt).not.toBeNull();
    expect(Date.parse(resumed.nextRunAt!)).toBeGreaterThan(laterNow);
    expect(rawNextRunAt(task.id)).toBe(resumed.nextRunAt);
    const afterOccs = listTaskOccurrences(task.id).occurrences;
    expect(afterOccs.filter((o) => o.status === "missed")).toHaveLength(
      missedBefore
    );
    expect(state.backendKill).not.toHaveBeenCalled();
  });

  it("spent once task resume leaves it disabled with wire and raw next_run_at null", async () => {
    const sessionId = seedSession("s-spent-once");
    const runAtIso = new Date(BASE + 30 * 60_000).toISOString();
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "one shot" },
        schedule: { kind: "once", runAt: runAtIso },
      },
      BASE
    );
    pauseTask(task.id, BASE + 1000);
    expect(rawNextRunAt(task.id)).toBe(runAtIso);

    const resumed = resumeTask(task.id, Date.parse(runAtIso) + 1000);
    expect(resumed.enabled).toBe(false);
    expect(resumed.nextRunAt).toBeNull();
    expect(rawNextRunAt(task.id)).toBeNull();
    expect(occCount(task.id)).toBe(0);
  });

  it("run now while paused preserves enabled and raw next_run_at, and same idempotencyKey replay adds no row", async () => {
    const sessionId = seedSession("s-run-paused");
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "manual once" },
        schedule: {
          kind: "interval",
          everyMinutes: 15,
          anchorAt: new Date(BASE).toISOString(),
        },
      },
      BASE
    );
    await pausePost(
      req(`/api/tasks/${task.id}/pause`, { method: "POST", body: {} }),
      paramsOf(task.id)
    );
    const rawCursor = rawNextRunAt(task.id);
    expect(rawCursor).not.toBeNull();

    const r1 = await runPost(
      req(`/api/tasks/${task.id}/run`, {
        method: "POST",
        body: { idempotencyKey: "paused-run-key" },
      }),
      paramsOf(task.id)
    );
    expect(r1.status).toBe(201);
    const b1 = await r1.json();
    expect(b1.created).toBe(true);
    expect(b1.occurrence.status).toBe("delivered");
    expect(rawNextRunAt(task.id)).toBe(rawCursor);

    const r2 = await runPost(
      req(`/api/tasks/${task.id}/run`, {
        method: "POST",
        body: { idempotencyKey: "paused-run-key" },
      }),
      paramsOf(task.id)
    );
    expect(r2.status).toBe(200);
    const b2 = await r2.json();
    expect(b2.created).toBe(false);
    expect(b2.occurrence.id).toBe(b1.occurrence.id);
    expect(occCount(task.id)).toBe(1);
    expect(rawNextRunAt(task.id)).toBe(rawCursor);
    expect(
      (
        db.prepare(`SELECT enabled FROM tasks WHERE id = ?`).get(task.id) as {
          enabled: number;
        }
      ).enabled
    ).toBe(0);
    expect(listQueue(sessionId)).toEqual(["manual once"]);
  });

  it("deleting a session via DELETE /api/sessions/[id] preserves its historical task_occurrences rows unchanged", async () => {
    const sessionId = seedSession("s-hist-target");
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "historic prompt" },
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "UTC",
      },
      BASE
    );
    const first = await runTaskNow(task.id, {
      idempotencyKey: "hist-1",
      nowMs: BASE,
    });
    expect(first.occurrence.sessionId).toBe(sessionId);

    const secondAt = new Date(BASE + 1000).toISOString();
    db.prepare(
      `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, session_id, failure_code, error_summary, actor, created_at, ended_at)
       VALUES ('hist-failed-2', ?, 1, ?, 'hist-failed-2', 'failed', ?, 'EXECUTOR_FAILED', 'old error', 'scheduler', ?, ?)`
    ).run(task.id, secondAt, sessionId, secondAt, secondAt);

    const historyBefore = db
      .prepare(
        `SELECT * FROM task_occurrences WHERE task_id = ? ORDER BY id ASC`
      )
      .all(task.id);

    const del = await deleteSessionRoute(
      req(`/api/sessions/${sessionId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ success: true });
    expect(state.backendKill).toHaveBeenCalledTimes(1);

    expect(
      db
        .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE id = ?`)
        .get(sessionId)
    ).toEqual({ n: 0 });
    const historyAfter = db
      .prepare(
        `SELECT * FROM task_occurrences WHERE task_id = ? ORDER BY id ASC`
      )
      .all(task.id);
    expect(historyAfter).toEqual(historyBefore);
    expect(
      (historyAfter as Array<{ session_id: string }>).map((r) => r.session_id)
    ).toEqual([sessionId, sessionId]);
  });
});

describe("box 51: pagination default 50, max 100 clamp, and disjoint nextOffset pages", () => {
  it("GET /api/tasks paginates with default 50 and max 100 clamp on disjoint pages", async () => {
    const sessionId = seedSession("s-page-tasks");
    const projectId = "p-page-tasks";
    seedProject(projectId);
    const targetJson = JSON.stringify({
      kind: "queue_prompt",
      sessionId,
      prompt: "page",
    });
    const scheduleJson = JSON.stringify({
      kind: "interval",
      everyMinutes: 5,
      anchorAt: new Date(BASE).toISOString(),
    });
    const ins = db.prepare(
      `INSERT INTO tasks (id, name, enabled, version, target_kind, target_json, action_hash, schedule_json, missed_policy, next_run_at, created_at, updated_at)
       VALUES (?, ?, 1, 1, 'queue_prompt', ?, ?, ?, 'skip', ?, ?, ?)`
    );
    for (let i = 0; i < 105; i++) {
      const iso = new Date(BASE + i * 60_000).toISOString();
      ins.run(
        `page-task-${String(i).padStart(3, "0")}`,
        `Task ${i}`,
        targetJson,
        "a".repeat(64),
        scheduleJson,
        iso,
        iso,
        iso
      );
    }

    const p1 = await listTasksGet(req("/api/tasks"));
    expect(p1.status).toBe(200);
    const b1 = await p1.json();
    expect(b1.tasks).toHaveLength(50);
    expect(b1.nextOffset).toBe(50);

    const p2 = await listTasksGet(req("/api/tasks?limit=50&offset=50"));
    const b2 = await p2.json();
    expect(b2.tasks).toHaveLength(50);
    expect(b2.nextOffset).toBe(100);

    const p3 = await listTasksGet(
      req(`/api/tasks?limit=50&offset=${b2.nextOffset}`)
    );
    const b3 = await p3.json();
    expect(b3.tasks).toHaveLength(5);
    expect(b3.nextOffset).toBeNull();

    const allIds = [...b1.tasks, ...b2.tasks, ...b3.tasks].map(
      (t: { id: string }) => t.id
    );
    expect(new Set(allIds).size).toBe(105);
    expect(allIds).toHaveLength(105);

    const clamped = await listTasksGet(req("/api/tasks?limit=500"));
    const clampBody = await clamped.json();
    expect(clampBody.tasks).toHaveLength(100);
    expect(clampBody.nextOffset).toBe(100);
  });

  it("GET /api/tasks/[id]/occurrences paginates with default 50 and max 100 clamp on disjoint pages", async () => {
    const sessionId = seedSession("s-page-occ");
    const task = await postTaskOk({
      action: { kind: "queue_prompt", sessionId, prompt: "occ page" },
      schedule: {
        kind: "interval",
        everyMinutes: 5,
        anchorAt: new Date(BASE).toISOString(),
      },
    });
    const ins = db.prepare(
      `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, session_id, actor, created_at, ended_at)
       VALUES (?, ?, 1, ?, ?, 'delivered', ?, 'scheduler', ?, ?)`
    );
    for (let i = 0; i < 105; i++) {
      const iso = new Date(BASE + i * 1000).toISOString();
      ins.run(
        `occ-row-${String(i).padStart(3, "0")}`,
        task.id,
        iso,
        `occ-key-${i}`,
        sessionId,
        iso,
        iso
      );
    }

    const p1 = await occurrencesGet(
      req(`/api/tasks/${task.id}/occurrences`),
      paramsOf(task.id)
    );
    expect(p1.status).toBe(200);
    const b1 = await p1.json();
    expect(b1.occurrences).toHaveLength(50);
    expect(b1.nextOffset).toBe(50);

    const p2 = await occurrencesGet(
      req(`/api/tasks/${task.id}/occurrences?limit=50&offset=${b1.nextOffset}`),
      paramsOf(task.id)
    );
    const b2 = await p2.json();
    expect(b2.occurrences).toHaveLength(50);
    expect(b2.nextOffset).toBe(100);

    const p3 = await occurrencesGet(
      req(`/api/tasks/${task.id}/occurrences?limit=50&offset=${b2.nextOffset}`),
      paramsOf(task.id)
    );
    const b3 = await p3.json();
    expect(b3.occurrences).toHaveLength(5);
    expect(b3.nextOffset).toBeNull();

    const ids = [...b1.occurrences, ...b2.occurrences, ...b3.occurrences].map(
      (o: { id: string }) => o.id
    );
    expect(ids).toHaveLength(105);
    expect(new Set(ids).size).toBe(105);

    const clamped = await occurrencesGet(
      req(`/api/tasks/${task.id}/occurrences?limit=1000`),
      paramsOf(task.id)
    );
    const clampBody = await clamped.json();
    expect(clampBody.occurrences).toHaveLength(100);
    expect(clampBody.nextOffset).toBe(100);
  });
});

describe("box 50: create_session timer hash mismatch has zero side effects", () => {
  it("timer dispatch on create_session with corrupted target_json records ACTION_HASH_MISMATCH without creating sessions or prompts", async () => {
    const projectId = "p-hash-cs";
    seedProject(projectId);
    const task = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "trusted prompt",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 5,
          anchorAt: new Date(BASE).toISOString(),
        },
      },
      BASE
    );
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "create_session",
        projectId,
        agentType: "claude",
        model: null,
        name: "",
        prompt: "tampered prompt must never run",
      }),
      task.id
    );

    const dueMs = Date.parse(rawNextRunAt(task.id)!);
    const enqueueSpy = vi.fn();
    const createSpy = vi.fn();
    const stats = await runSchedulerTick({
      now: () => dueMs + 10,
      enqueuePrompt: enqueueSpy,
      isQueued: () => false,
      createTaskSession: createSpy as unknown as typeof createTaskSession,
    });

    expect(stats.hashMismatches).toBe(1);
    expect(stats.dispatched).toBe(0);
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number })
        .n
    ).toBe(0);
    const occs = listTaskOccurrences(task.id).occurrences;
    expect(occs).toHaveLength(1);
    expect(occs[0].status).toBe("failed");
    expect(occs[0].failureCode).toBe("ACTION_HASH_MISMATCH");
    expect(occs[0].sessionId).toBeNull();
  });
});

describe("runTaskNow idempotent replay semantics after target death", () => {
  it("same task+idempotencyKey replay returns original occurrence when target died or was deleted; fresh keys still preflight 404 and stale version still 409s", async () => {
    const sessionId = seedSession("s-replay-target");
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "replay prompt" },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(BASE).toISOString(),
        },
      },
      BASE
    );

    const original = await runTaskNow(task.id, {
      idempotencyKey: "replay-dead-1",
      nowMs: BASE,
    });
    expect(original.created).toBe(true);
    expect(original.occurrence.status).toBe("delivered");
    expect(listQueue(sessionId)).toEqual(["replay prompt"]);
    const originalVersion = task.version;

    // (a) Target marked dead -> service and route replay still return original row.
    db.prepare(`UPDATE sessions SET status = 'dead' WHERE id = ?`).run(
      sessionId
    );
    const deadReplay = await runTaskNow(task.id, {
      idempotencyKey: "replay-dead-1",
      nowMs: BASE + 5_000,
    });
    expect(deadReplay.created).toBe(false);
    expect(deadReplay.occurrence.id).toBe(original.occurrence.id);
    expect(occCount(task.id)).toBe(1);
    expect(listQueue(sessionId)).toEqual(["replay prompt"]);

    const routeReplay = await runPost(
      req(`/api/tasks/${task.id}/run`, {
        method: "POST",
        body: { idempotencyKey: "replay-dead-1" },
      }),
      paramsOf(task.id)
    );
    expect(routeReplay.status).toBe(200);
    expect((await routeReplay.json()).occurrence.id).toBe(
      original.occurrence.id
    );

    // Fresh run keys on a dead target still fail 404 TARGET_UNAVAILABLE with no row.
    let freshErr: unknown;
    try {
      await runTaskNow(task.id, {
        idempotencyKey: "fresh-while-dead",
        nowMs: BASE + 6_000,
      });
    } catch (err) {
      freshErr = err;
    }
    expect(freshErr).toBeInstanceOf(ScheduleValidationError);
    const freshMapped = scheduleErrorResponse(freshErr)!;
    expect(freshMapped.status).toBe(404);
    expect((await freshMapped.json()).code).toBe("TARGET_UNAVAILABLE");
    expect(occCount(task.id)).toBe(1);

    // Stale version on a replay still conflicts (version rules still apply).
    await expect(
      runTaskNow(task.id, {
        idempotencyKey: "replay-dead-1",
        version: originalVersion + 1,
        nowMs: BASE + 7_000,
      })
    ).rejects.toBeInstanceOf(ScheduleConflictError);

    // (b) Target row hard-deleted -> replay still returns original occurrence,
    // fresh keys still 404 TARGET_UNAVAILABLE and never write a new row.
    db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId);
    const deletedTargetReplay = await runTaskNow(task.id, {
      idempotencyKey: "replay-dead-1",
      nowMs: BASE + 8_000,
    });
    expect(deletedTargetReplay.created).toBe(false);
    expect(deletedTargetReplay.occurrence.id).toBe(original.occurrence.id);
    expect(occCount(task.id)).toBe(1);
    expect(listQueue(sessionId)).toEqual(["replay prompt"]);

    await expect(
      runTaskNow(task.id, {
        idempotencyKey: "fresh-after-delete",
        nowMs: BASE + 9_000,
      })
    ).rejects.toMatchObject({ status: 404, code: "TARGET_UNAVAILABLE" });
    expect(occCount(task.id)).toBe(1);
  });
});

describe("manual run-now target preflight ordering (hash mismatch before target check)", () => {
  it("tampered queue_prompt sessionId to a missing target records ACTION_HASH_MISMATCH (not 404) with zero effects and keeps replay/overlap", async () => {
    const sessionId = seedSession("s-qp-missing-target");
    const task = createTask(
      {
        action: { kind: "queue_prompt", sessionId, prompt: "legit prompt" },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(BASE).toISOString(),
        },
      },
      BASE
    );
    const rawCursorBefore = rawNextRunAt(task.id);

    // Tamper ONLY sessionId to a nonexistent session (hash covers sessionId).
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "queue_prompt",
        sessionId: "nonexistent-tampered-session-id",
        prompt: "legit prompt",
      }),
      task.id
    );

    const enqueueSpy = vi.fn();
    const r1 = await runTaskNow(task.id, {
      idempotencyKey: "missing-target-hm-1",
      nowMs: BASE,
      deps: { enqueuePrompt: enqueueSpy },
    });
    expect(r1.created).toBe(true);
    expect(r1.occurrence.status).toBe("failed");
    expect(r1.occurrence.failureCode).toBe("ACTION_HASH_MISMATCH");
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(listQueue(sessionId)).toEqual([]);
    expect(occCount(task.id)).toBe(1);
    expect(rawNextRunAt(task.id)).toBe(rawCursorBefore);

    // Same-key replay of that failed occurrence works even though target is missing.
    const replay = await runTaskNow(task.id, {
      idempotencyKey: "missing-target-hm-1",
      nowMs: BASE + 100,
      deps: { enqueuePrompt: enqueueSpy },
    });
    expect(replay.created).toBe(false);
    expect(replay.occurrence.id).toBe(r1.occurrence.id);
    expect(occCount(task.id)).toBe(1);
    expect(enqueueSpy).not.toHaveBeenCalled();

    // Route-level fresh key also returns failed/ACTION_HASH_MISMATCH (201), never 404,
    // and overlap on an active dispatching row is still 409 without writing rows.
    const routeFresh = await runPost(
      req(`/api/tasks/${task.id}/run`, {
        method: "POST",
        body: { idempotencyKey: "missing-target-hm-route" },
      }),
      paramsOf(task.id)
    );
    expect(routeFresh.status).toBe(201);
    expect((await routeFresh.json()).occurrence.failureCode).toBe(
      "ACTION_HASH_MISMATCH"
    );
    expect(occCount(task.id)).toBe(2);

    const ts = new Date(BASE).toISOString();
    db.prepare(
      `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, created_at, started_at)
       VALUES ('mt-active-dispatching', ?, 1, ?, 'mt-active-dispatching', 'dispatching', ?, ?)`
    ).run(task.id, ts, ts, ts);
    const overlapRes = await runPost(
      req(`/api/tasks/${task.id}/run`, {
        method: "POST",
        body: { idempotencyKey: "missing-target-overlap" },
      }),
      paramsOf(task.id)
    );
    expect(overlapRes.status).toBe(409);
    expect((await overlapRes.json()).activeOccurrenceId).toBe(
      "mt-active-dispatching"
    );
    expect(occCount(task.id)).toBe(3);
  });

  it("tampered create_session projectId to a missing project records ACTION_HASH_MISMATCH with zero session creation", async () => {
    const projectId = "p-cs-hash-first";
    seedProject(projectId);
    const task = createTask(
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          model: null,
          name: "",
          prompt: "create work",
        },
        schedule: {
          kind: "interval",
          everyMinutes: 10,
          anchorAt: new Date(BASE).toISOString(),
        },
      },
      BASE
    );
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "create_session",
        projectId: "nonexistent-tampered-project-id",
        agentType: "claude",
        model: null,
        name: "",
        prompt: "create work",
      }),
      task.id
    );

    const createSpy = vi.fn(() => {
      throw new Error("must not create a session");
    });
    const enqueueSpy = vi.fn();
    const r = await runTaskNow(task.id, {
      idempotencyKey: "cs-missing-project-hm",
      nowMs: BASE,
      deps: { createTaskSession: createSpy, enqueuePrompt: enqueueSpy },
    });
    expect(r.created).toBe(true);
    expect(r.occurrence.status).toBe("failed");
    expect(r.occurrence.failureCode).toBe("ACTION_HASH_MISMATCH");
    expect(r.occurrence.sessionId).toBeNull();
    expect(createSpy).not.toHaveBeenCalled();
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number })
        .n
    ).toBe(0);
    expect(occCount(task.id)).toBe(1);
  });
});
