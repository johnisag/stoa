/**
 * Regression: PATCH from an enabled `create_session` task to an enabled
 * `queue_prompt` task must enforce TASK_MAX_PER_SESSION on the target session
 * (previously skipped when the previous action kind was not `queue_prompt`),
 * while preserving existing enable / target-session-change / unchanged-target
 * cap behavior. Calls the real PATCH /api/tasks/[id] route over the clean schema
 * on the worker-pinned throwaway DB.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { createTask, getTask } from "@/lib/schedule-service";
import { TASK_MAX_PER_SESSION } from "@/lib/schedule-contract";
import { PATCH as patchTask } from "@/app/api/tasks/[id]/route";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProject(id: string): string {
  db.prepare(`INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)`).run(
    id,
    `Project ${id}`,
    makeTempDir("stoa-cap-proj-")
  );
  return id;
}

function seedSession(id: string): string {
  db.prepare(
    `INSERT INTO sessions (id, name, status, working_directory, agent_type, auto_approve, approval_mode)
     VALUES (?, ?, 'idle', ?, 'claude', 0, 'prompt')`
  ).run(id, `Session ${id}`, makeTempDir("stoa-cap-sess-"));
  return id;
}

function intervalSchedule() {
  return {
    kind: "interval" as const,
    everyMinutes: 30,
    anchorAt: "2026-01-01T00:00:00.000Z",
  };
}

function seedPromptTasks(sessionId: string, count: number): void {
  for (let i = 0; i < count; i++) {
    createTask({
      action: { kind: "queue_prompt", sessionId, prompt: `seed ${i}` },
      schedule: intervalSchedule(),
      enabled: true,
    });
  }
}

function enabledPromptCount(sessionId: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks
         WHERE enabled = 1 AND target_kind = 'queue_prompt'
           AND json_extract(target_json, '$.sessionId') = ?`
      )
      .get(sessionId) as { n: number }
  ).n;
}

function createEnabledCreateSessionTask(projectId: string) {
  return createTask({
    action: {
      kind: "create_session",
      projectId,
      agentType: "claude",
      model: null,
      prompt: "create from task",
    },
    schedule: intervalSchedule(),
    enabled: true,
  });
}

function patch(id: string, body: unknown) {
  return patchTask(
    new NextRequest(`http://localhost/api/tasks/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-stoa-scope": "admin" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
}

function cleanAll(): void {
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

describe("PATCH action-kind change into enabled queue_prompt enforces session cap", () => {
  it("rejects enabled create_session -> queue_prompt at cap with 422 and leaves no 101st task", async () => {
    const sessionId = seedSession("target-at-cap");
    const projectId = seedProject("proj-cap");
    seedPromptTasks(sessionId, TASK_MAX_PER_SESSION);
    const task = createEnabledCreateSessionTask(projectId);
    const before = getTask(task.id)!;

    const res = await patch(task.id, {
      action: {
        kind: "queue_prompt",
        sessionId,
        prompt: "sneak past the cap",
      },
    });

    expect(res.status).toBe(422);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("INVALID_SCHEDULE");
    expect(enabledPromptCount(sessionId)).toBe(TASK_MAX_PER_SESSION);

    const after = getTask(task.id)!;
    expect(after.action).toEqual(before.action);
    expect(after.actionHash).toBe(before.actionHash);
    expect(after.enabled).toBe(true);
    expect(after.version).toBe(before.version);
  });

  it("allows the same enabled create_session -> queue_prompt switch below cap and reaches exactly the cap", async () => {
    const sessionId = seedSession("target-below-cap");
    const projectId = seedProject("proj-below-cap");
    seedPromptTasks(sessionId, TASK_MAX_PER_SESSION - 1);
    const task = createEnabledCreateSessionTask(projectId);

    const res = await patch(task.id, {
      action: {
        kind: "queue_prompt",
        sessionId,
        prompt: "fits under the cap",
      },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      task: { enabled: boolean; action: { kind: string; sessionId?: string } };
    };
    expect(body.task.enabled).toBe(true);
    expect(body.task.action.kind).toBe("queue_prompt");
    expect(body.task.action.sessionId).toBe(sessionId);
    expect(enabledPromptCount(sessionId)).toBe(TASK_MAX_PER_SESSION);
  });

  it("preserves unchanged-session prompt edit at cap and existing enable/target-change checks", async () => {
    const sessionId = seedSession("target-existing-cap");
    const projectId = seedProject("proj-existing-cap");
    seedPromptTasks(sessionId, TASK_MAX_PER_SESSION - 1);
    const ownPromptTask = createTask({
      action: { kind: "queue_prompt", sessionId, prompt: "original" },
      schedule: intervalSchedule(),
      enabled: true,
    });
    expect(enabledPromptCount(sessionId)).toBe(TASK_MAX_PER_SESSION);

    // Already enabled queue_prompt for this session is already counted: editing
    // its prompt at exactly the cap must not reject itself.
    const selfEdit = await patch(ownPromptTask.id, {
      action: { kind: "queue_prompt", sessionId, prompt: "edited at cap" },
    });
    expect(selfEdit.status).toBe(200);
    expect(enabledPromptCount(sessionId)).toBe(TASK_MAX_PER_SESSION);

    // Unrelated PATCH on an enabled create_session task does not touch the prompt cap.
    const createTaskRow = createEnabledCreateSessionTask(projectId);
    const renameOnly = await patch(createTaskRow.id, { name: "renamed" });
    expect(renameOnly.status).toBe(200);
    expect(enabledPromptCount(sessionId)).toBe(TASK_MAX_PER_SESSION);

    // Paused create_session -> enabled queue_prompt still runs enable preflight cap.
    const pausedRes = await patch(createTaskRow.id, { enabled: false });
    expect(pausedRes.status).toBe(200);
    const enableAtCap = await patch(createTaskRow.id, {
      enabled: true,
      action: { kind: "queue_prompt", sessionId, prompt: "from paused" },
    });
    expect(enableAtCap.status).toBe(422);
    expect(enabledPromptCount(sessionId)).toBe(TASK_MAX_PER_SESSION);

    // Already-enabled queue_prompt moving to another capped session still refuses.
    const otherSession = seedSession("other-target-capped");
    seedPromptTasks(otherSession, TASK_MAX_PER_SESSION);
    const moveTarget = await patch(ownPromptTask.id, {
      action: {
        kind: "queue_prompt",
        sessionId: otherSession,
        prompt: "move target",
      },
    });
    expect(moveTarget.status).toBe(422);
    expect(enabledPromptCount(otherSession)).toBe(TASK_MAX_PER_SESSION);
    expect(enabledPromptCount(sessionId)).toBe(TASK_MAX_PER_SESSION);
  });
});
