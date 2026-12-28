/**
 * Public Tasks HTTP API tests: /api/tasks and its nested lifecycle/history
 * routes ONLY (no /api/schedules, no archive/cancel/custom-command routes).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { clearQueue, listQueue } from "@/lib/prompt-queue";
import {
  GET as listTasksGet,
  POST as createTaskPost,
} from "@/app/api/tasks/route";
import {
  GET as getTaskGet,
  PATCH as patchTask,
  DELETE as deleteTaskReq,
} from "@/app/api/tasks/[id]/route";
import { POST as pausePost } from "@/app/api/tasks/[id]/pause/route";
import { POST as resumePost } from "@/app/api/tasks/[id]/resume/route";
import { POST as runPost } from "@/app/api/tasks/[id]/run/route";
import { GET as occurrencesGet } from "@/app/api/tasks/[id]/occurrences/route";
import { createTask } from "@/lib/schedule-service";
import { TASK_MAX_PER_SESSION } from "@/lib/schedule-contract";

const tempDirs: string[] = [];
const sessionIds = new Set<string>();

function seedSession(id: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-route-sess-"));
  tempDirs.push(dir);
  db.prepare(
    `INSERT INTO sessions (id, name, status, working_directory, agent_type, auto_approve, approval_mode)
     VALUES (?, ?, 'idle', ?, 'claude', 0, 'prompt')`
  ).run(id, `Session ${id}`, dir);
  sessionIds.add(id);
  return id;
}

function seedProject(id: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-route-proj-"));
  tempDirs.push(dir);
  db.prepare(`INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)`).run(
    id,
    `Project ${id}`,
    dir
  );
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

function cleanAll(): void {
  for (const id of sessionIds) clearQueue(id);
  sessionIds.clear();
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

describe("/api/tasks and /api/schedules retirement", () => {
  it("deletes the legacy /api/schedules route tree and exposes only /api/tasks routes", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    expect(
      fs.existsSync(path.join(here, "..", "app", "api", "schedules"))
    ).toBe(false);
    expect(
      fs.existsSync(path.join(here, "..", "app", "api", "tasks", "route.ts"))
    ).toBe(true);
  });

  it("GET/POST /api/tasks enforces admin scope on writes, four rules and two actions, and rejects legacy shapes with 422", async () => {
    const sessionId = seedSession("s-api-1");
    const projectId = seedProject("p-api-1");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    const anon = await createTaskPost(
      req("/api/tasks", {
        method: "POST",
        admin: false,
        body: {
          action: { kind: "queue_prompt", sessionId, prompt: "hi" },
          schedule: { kind: "daily", hour: 9, minute: 0 },
          timezone: "UTC",
        },
      })
    );
    expect(anon.status).toBe(403);

    const once = await createTaskPost(
      req("/api/tasks", {
        method: "POST",
        body: {
          name: "Once",
          action: { kind: "queue_prompt", sessionId, prompt: "hi" },
          schedule: { kind: "once", runAt: futureIso },
        },
      })
    );
    expect(once.status).toBe(201);
    const onceBody = await once.json();
    expect(onceBody.task.schedule.kind).toBe("once");
    expect(onceBody.task.action.kind).toBe("queue_prompt");

    const interval = await createTaskPost(
      req("/api/tasks", {
        method: "POST",
        body: {
          name: "Interval",
          action: {
            kind: "create_session",
            projectId,
            agentType: "claude",
            model: null,
            name: "Worker",
            prompt: "start",
          },
          schedule: {
            kind: "interval",
            everyMinutes: 20,
            anchorAt: new Date().toISOString(),
          },
          timezone: "UTC",
        },
      })
    );
    expect(interval.status).toBe(201);
    expect((await interval.json()).task.action.kind).toBe("create_session");

    const daily = await createTaskPost(
      req("/api/tasks", {
        method: "POST",
        body: {
          action: { kind: "queue_prompt", sessionId, prompt: "daily" },
          schedule: { kind: "daily", hour: 8, minute: 15 },
          timezone: "Europe/Athens",
        },
      })
    );
    expect(daily.status).toBe(201);

    const weekly = await createTaskPost(
      req("/api/tasks", {
        method: "POST",
        body: {
          action: { kind: "queue_prompt", sessionId, prompt: "weekly" },
          schedule: { kind: "weekly", weekdays: [1, 5], hour: 7, minute: 45 },
          timezone: "UTC",
        },
      })
    );
    expect(weekly.status).toBe(201);

    for (const bad of [
      {
        action: { kind: "send_prompt", sessionId, prompt: "hi" },
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "UTC",
      },
      {
        action: { kind: "start_workflow", workflowId: "wf1", prompt: "hi" },
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "UTC",
      },
      {
        action: {
          kind: "create_session",
          projectId,
          agentType: "claude",
          prompt: "hi",
          autoApprove: true,
        },
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "UTC",
      },
      {
        action: { kind: "queue_prompt", sessionId, prompt: "hi" },
        recurrence: "hourly",
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "UTC",
      },
    ]) {
      const res = await createTaskPost(
        req("/api/tasks", { method: "POST", body: bad })
      );
      expect(res.status).toBe(422);
      expect((await res.json()).error).toBeTruthy();
    }

    // Invalid JSON body -> 400.
    const badJson = await createTaskPost(
      new NextRequest("http://localhost/api/tasks", {
        method: "POST",
        headers: {
          "x-stoa-scope": "admin",
          "Content-Type": "application/json",
        },
        body: "{not json",
      })
    );
    expect(badJson.status).toBe(400);

    const list = await listTasksGet(req("/api/tasks"));
    expect(list.status).toBe(200);
    const listed = await list.json();
    expect(listed.tasks).toHaveLength(4);
    expect(listed.nextOffset).toBeNull();
  });

  it("GET/PATCH/DELETE /api/tasks/[id] and pause/resume/run/occurrences nested routes work end to end", async () => {
    const sessionId = seedSession("s-api-2");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    const created = await (
      await createTaskPost(
        req("/api/tasks", {
          method: "POST",
          body: {
            name: "Lifecycle",
            action: { kind: "queue_prompt", sessionId, prompt: "queued!" },
            schedule: { kind: "once", runAt: futureIso },
          },
        })
      )
    ).json();
    const id = created.task.id as string;

    const anonPatch = await patchTask(
      req(`/api/tasks/${id}`, {
        method: "PATCH",
        admin: false,
        body: { name: "Nope" },
      }),
      paramsOf(id)
    );
    expect(anonPatch.status).toBe(403);

    const got = await getTaskGet(req(`/api/tasks/${id}`), paramsOf(id));
    expect(got.status).toBe(200);
    expect((await got.json()).task.name).toBe("Lifecycle");

    const missingGet = await getTaskGet(
      req("/api/tasks/does-not-exist"),
      paramsOf("does-not-exist")
    );
    expect(missingGet.status).toBe(404);

    // Stale version -> 409 REVISION_CONFLICT; fresh version -> 200.
    const stale = await patchTask(
      req(`/api/tasks/${id}`, {
        method: "PATCH",
        body: { name: "Stale", version: 99 },
      }),
      paramsOf(id)
    );
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe("REVISION_CONFLICT");

    const patched = await patchTask(
      req(`/api/tasks/${id}`, {
        method: "PATCH",
        body: { name: "Renamed", version: created.task.version },
      }),
      paramsOf(id)
    );
    expect(patched.status).toBe(200);
    expect((await patched.json()).task.name).toBe("Renamed");

    // Pause / resume nested routes.
    const anonPause = await pausePost(
      req(`/api/tasks/${id}/pause`, { method: "POST", admin: false, body: {} }),
      paramsOf(id)
    );
    expect(anonPause.status).toBe(403);
    const paused = await pausePost(
      req(`/api/tasks/${id}/pause`, { method: "POST", body: {} }),
      paramsOf(id)
    );
    expect(paused.status).toBe(200);
    const pausedTask = (await paused.json()).task;
    expect(pausedTask.enabled).toBe(false);

    const resumed = await resumePost(
      req(`/api/tasks/${id}/resume`, { method: "POST", body: {} }),
      paramsOf(id)
    );
    expect(resumed.status).toBe(200);
    expect((await resumed.json()).task.enabled).toBe(true);

    // Pause again then run-now while paused via /run route.
    await pausePost(
      req(`/api/tasks/${id}/pause`, { method: "POST", body: {} }),
      paramsOf(id)
    );
    const run1 = await runPost(
      req(`/api/tasks/${id}/run`, {
        method: "POST",
        body: { idempotencyKey: "route-key-1" },
      }),
      paramsOf(id)
    );
    expect(run1.status).toBe(201);
    const run1Body = await run1.json();
    expect(run1Body.created).toBe(true);
    expect(run1Body.occurrence.status).toBe("delivered");
    expect(run1Body.occurrence.kind).toBe("queue_prompt");
    expect(listQueue(sessionId)).toEqual(["queued!"]);

    // Idempotent replay returns 200 created:false without re-enqueueing.
    const runReplay = await runPost(
      req(`/api/tasks/${id}/run`, {
        method: "POST",
        body: { idempotencyKey: "route-key-1" },
      }),
      paramsOf(id)
    );
    expect(runReplay.status).toBe(200);
    expect((await runReplay.json()).created).toBe(false);
    expect(listQueue(sessionId)).toEqual(["queued!"]);

    // Occurrences history endpoint + pagination (add a 2nd settled occurrence).
    const run2 = await runPost(
      req(`/api/tasks/${id}/run`, {
        method: "POST",
        body: { idempotencyKey: "route-key-2" },
      }),
      paramsOf(id)
    );
    expect(run2.status).toBe(201);

    const occPage1 = await occurrencesGet(
      req(`/api/tasks/${id}/occurrences?limit=1`),
      paramsOf(id)
    );
    expect(occPage1.status).toBe(200);
    const pageBody = await occPage1.json();
    expect(pageBody.occurrences).toHaveLength(1);
    expect(pageBody.nextOffset).toBe(1);

    const occAll = await occurrencesGet(
      req(`/api/tasks/${id}/occurrences`),
      paramsOf(id)
    );
    const allBody = await occAll.json();
    expect(allBody.occurrences).toHaveLength(2);
    expect(allBody.nextOffset).toBeNull();

    // Seed a `dispatching` row to trigger overlap 409 through the route.
    db.prepare(
      `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, created_at)
       VALUES ('route-active-occ', ?, 1, ?, 'route-active-occ', 'dispatching', ?)`
    ).run(id, new Date().toISOString(), new Date().toISOString());
    const overlapRes = await runPost(
      req(`/api/tasks/${id}/run`, { method: "POST", body: {} }),
      paramsOf(id)
    );
    expect(overlapRes.status).toBe(409);
    const overlapBody = await overlapRes.json();
    expect(overlapBody.code).toBe("OVERLAP_CONFLICT");
    expect(overlapBody.activeOccurrenceId).toBe("route-active-occ");

    // Delete cascades history and requires admin scope.
    const anonDel = await deleteTaskReq(
      req(`/api/tasks/${id}`, { method: "DELETE", admin: false }),
      paramsOf(id)
    );
    expect(anonDel.status).toBe(403);
    const del = await deleteTaskReq(
      req(`/api/tasks/${id}`, { method: "DELETE" }),
      paramsOf(id)
    );
    expect(del.status).toBe(200);
    expect((await del.json()).removed).toBe(true);
    expect(
      db
        .prepare(`SELECT COUNT(*) AS n FROM task_occurrences WHERE task_id = ?`)
        .get(id)
    ).toEqual({ n: 0 });
    const delAgain = await deleteTaskReq(
      req(`/api/tasks/${id}`, { method: "DELETE" }),
      paramsOf(id)
    );
    expect(delAgain.status).toBe(404);
    expect(listQueue(sessionId)).toEqual(["queued!", "queued!"]);
  });

  it("manual /run on a hash-tampered task returns one failed ACTION_HASH_MISMATCH occurrence without side effects", async () => {
    const sessionId = seedSession("s-route-hash");
    const created = await (
      await createTaskPost(
        req("/api/tasks", {
          method: "POST",
          body: {
            action: { kind: "queue_prompt", sessionId, prompt: "clean prompt" },
            schedule: {
              kind: "interval",
              everyMinutes: 10,
              anchorAt: new Date(Date.now() + 60_000).toISOString(),
            },
          },
        })
      )
    ).json();
    const id = created.task.id as string;
    db.prepare(`UPDATE tasks SET target_json = ? WHERE id = ?`).run(
      JSON.stringify({
        kind: "queue_prompt",
        sessionId,
        prompt: "tampered route prompt",
      }),
      id
    );

    const run1 = await runPost(
      req(`/api/tasks/${id}/run`, {
        method: "POST",
        body: { idempotencyKey: "route-hm-1" },
      }),
      paramsOf(id)
    );
    expect(run1.status).toBe(201);
    const body1 = await run1.json();
    expect(body1.created).toBe(true);
    expect(body1.occurrence.status).toBe("failed");
    expect(body1.occurrence.failureCode).toBe("ACTION_HASH_MISMATCH");
    expect(listQueue(sessionId)).toEqual([]);

    const runReplay = await runPost(
      req(`/api/tasks/${id}/run`, {
        method: "POST",
        body: { idempotencyKey: "route-hm-1" },
      }),
      paramsOf(id)
    );
    expect(runReplay.status).toBe(200);
    const replayBody = await runReplay.json();
    expect(replayBody.created).toBe(false);
    expect(replayBody.occurrence.id).toBe(body1.occurrence.id);
    expect(
      db
        .prepare(`SELECT COUNT(*) AS n FROM task_occurrences WHERE task_id = ?`)
        .get(id)
    ).toEqual({ n: 1 });
  });

  it("POST /resume enforces 100-enabled queue_prompt cap with 422 and zero mutation, allowing below cap", async () => {
    const atCapSession = seedSession("s-route-resume-at-cap");
    const belowCapSession = seedSession("s-route-resume-below-cap");
    const anchorAt = new Date(Date.now() + 3_600_000).toISOString();
    const schedule = { kind: "interval", everyMinutes: 15, anchorAt };

    const seedEnabled = (sessionId: string, count: number) => {
      for (let i = 0; i < count; i++) {
        createTask({
          action: { kind: "queue_prompt", sessionId, prompt: `seed ${i}` },
          schedule,
          enabled: true,
        });
      }
    };
    seedEnabled(atCapSession, TASK_MAX_PER_SESSION);
    seedEnabled(belowCapSession, TASK_MAX_PER_SESSION - 1);

    // Create disabled while at cap bypasses create's enabled-only cap...
    const cappedCreate = await createTaskPost(
      req("/api/tasks", {
        method: "POST",
        body: {
          action: {
            kind: "queue_prompt",
            sessionId: atCapSession,
            prompt: "sneak via resume",
          },
          schedule,
          enabled: false,
        },
      })
    );
    expect(cappedCreate.status).toBe(201);
    const cappedId = ((await cappedCreate.json()).task as { id: string }).id;
    const rawBefore = db
      .prepare(`SELECT * FROM tasks WHERE id = ?`)
      .get(cappedId);

    // ...but resume must refuse with 422 and leave every column untouched.
    const refused = await resumePost(
      req(`/api/tasks/${cappedId}/resume`, { method: "POST", body: {} }),
      paramsOf(cappedId)
    );
    expect(refused.status).toBe(422);
    const refusedBody = (await refused.json()) as {
      code?: string;
      error?: string;
    };
    expect(refusedBody.code).toBe("INVALID_SCHEDULE");
    expect(refusedBody.error?.length ?? 0).toBeLessThanOrEqual(200);
    expect(
      db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(cappedId)
    ).toEqual(rawBefore);
    expect(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM tasks
             WHERE enabled = 1 AND target_kind = 'queue_prompt'
               AND json_extract(target_json, '$.sessionId') = ?`
          )
          .get(atCapSession) as { n: number }
      ).n
    ).toBe(TASK_MAX_PER_SESSION);

    // Below cap resumes cleanly to exactly 100 enabled prompts.
    const okCreate = await createTaskPost(
      req("/api/tasks", {
        method: "POST",
        body: {
          action: {
            kind: "queue_prompt",
            sessionId: belowCapSession,
            prompt: "fits via resume",
          },
          schedule,
          enabled: false,
        },
      })
    );
    expect(okCreate.status).toBe(201);
    const okId = ((await okCreate.json()).task as { id: string }).id;
    const okResume = await resumePost(
      req(`/api/tasks/${okId}/resume`, { method: "POST", body: {} }),
      paramsOf(okId)
    );
    expect(okResume.status).toBe(200);
    expect(
      (
        (await okResume.json()) as {
          task: { enabled: boolean; nextRunAt: string | null };
        }
      ).task.enabled
    ).toBe(true);
    expect(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM tasks
             WHERE enabled = 1 AND target_kind = 'queue_prompt'
               AND json_extract(target_json, '$.sessionId') = ?`
          )
          .get(belowCapSession) as { n: number }
      ).n
    ).toBe(TASK_MAX_PER_SESSION);
  });
});
