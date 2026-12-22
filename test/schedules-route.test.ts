/**
 * /api/schedules route contract (V3-09): the additive v2 body dispatches to the
 * v2 service while every legacy body keeps the legacy path and its 400s; errors
 * map as the spec says — 409 stale revision, 422 field/schedule validation, 404
 * unknown/inaccessible target. The service and scheduler modules are mocked;
 * only the HTTP mapping is under test.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  createScheduledTask: vi.fn(),
  listScheduleTasks: vi.fn(),
  updateScheduledTask: vi.fn(),
  getScheduleTask: vi.fn(),
  createSchedule: vi.fn(),
  setScheduleEnabled: vi.fn(),
  deleteSchedule: vi.fn(),
}));
vi.mock("@/lib/schedule-service", () => ({
  createScheduledTask: mocks.createScheduledTask,
  listScheduleTasks: mocks.listScheduleTasks,
  updateScheduledTask: mocks.updateScheduledTask,
  getScheduleTask: mocks.getScheduleTask,
}));
vi.mock("@/lib/scheduler", async () => {
  const errors = await import("@/lib/schedule-errors");
  return {
    createSchedule: mocks.createSchedule,
    setScheduleEnabled: mocks.setScheduleEnabled,
    deleteSchedule: mocks.deleteSchedule,
    ScheduleValidationError: errors.ScheduleValidationError,
  };
});

import { GET as list, POST as create } from "@/app/api/schedules/route";
import {
  GET as getOne,
  PATCH as patch,
  DELETE as remove,
} from "@/app/api/schedules/[id]/route";
import {
  ScheduleValidationError,
  ScheduleConflictError,
} from "@/lib/schedule-errors";

const ROW = { id: "s1", version: 1, next_run_at: "2026-06-28T00:00:00.000Z" };

// server.ts stamps the resolved scope on every request it forwards.
const ADMIN = { host: "localhost:3011", "x-stoa-scope": "admin" };

function post(body: unknown, headers: Record<string, string> = ADMIN) {
  return new NextRequest("http://localhost:3011/api/schedules", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function patchRequest(body: unknown, headers: Record<string, string> = ADMIN) {
  return new NextRequest("http://localhost:3011/api/schedules/s1", {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
}

function deleteRequest(headers: Record<string, string> = ADMIN) {
  return new NextRequest("http://localhost:3011/api/schedules/s1", {
    method: "DELETE",
    headers,
  });
}

const params = { params: Promise.resolve({ id: "s1" }) };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("schedule writes need the admin scope", () => {
  it("answers an observer 403 on create, edit, and delete before any service runs", async () => {
    const observer = { host: "localhost:3011" };
    const created = await create(
      post({ sessionId: "s", prompt: "p" }, observer)
    );
    const edited = await patch(
      patchRequest({ enabled: false }, observer),
      params as never
    );
    const removed = await remove(deleteRequest(observer), params as never);

    expect(created.status).toBe(403);
    expect(edited.status).toBe(403);
    expect(removed.status).toBe(403);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
    expect(mocks.createScheduledTask).not.toHaveBeenCalled();
    expect(mocks.setScheduleEnabled).not.toHaveBeenCalled();
    expect(mocks.updateScheduledTask).not.toHaveBeenCalled();
    expect(mocks.deleteSchedule).not.toHaveBeenCalled();
  });
});

describe("POST /api/schedules", () => {
  it("dispatches a v2 body (action/schedule) to the v2 service", async () => {
    mocks.createScheduledTask.mockReturnValue(ROW);
    const res = await create(
      post({ action: { kind: "send_prompt" }, schedule: { kind: "once" } })
    );
    expect(res.status).toBe(201);
    expect(mocks.createScheduledTask).toHaveBeenCalledTimes(1);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it("passes only the fail-closed MCP actor through to the v2 service", async () => {
    mocks.createScheduledTask.mockReturnValue(ROW);
    const body = {
      action: { kind: "start_workflow" },
      schedule: { kind: "once" },
      actor: "mcp",
      enabled: false,
    };
    await create(post(body));
    expect(mocks.createScheduledTask).toHaveBeenCalledWith(
      body,
      expect.any(Number),
      { actor: "mcp" }
    );

    mocks.createScheduledTask.mockClear();
    await create(post({ ...body, actor: "assistant_proposal", enabled: true }));
    expect(mocks.createScheduledTask).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "assistant_proposal" }),
      expect.any(Number),
      { actor: "operator" }
    );
  });

  it("keeps the legacy body on the legacy path", async () => {
    mocks.createSchedule.mockReturnValue(ROW);
    const res = await create(
      post({ sessionId: "s", prompt: "p", recurrence: "daily" })
    );
    expect(res.status).toBe(201);
    expect(mocks.createSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s",
        prompt: "p",
        recurrence: "daily",
      })
    );
    expect(mocks.createScheduledTask).not.toHaveBeenCalled();
  });

  it("maps a v2 field error to 422 with its code", async () => {
    mocks.createScheduledTask.mockImplementation(() => {
      throw new ScheduleValidationError("bad rule", 422, "INVALID_SCHEDULE");
    });
    const res = await create(
      post({ action: { kind: "send_prompt" }, schedule: { kind: "once" } })
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "bad rule",
      code: "INVALID_SCHEDULE",
    });
  });

  it("maps an unknown target to 404", async () => {
    mocks.createScheduledTask.mockImplementation(() => {
      throw new ScheduleValidationError(
        "target session ghost missing",
        404,
        "TARGET_UNAVAILABLE"
      );
    });
    const res = await create(
      post({ action: { kind: "send_prompt" }, schedule: { kind: "once" } })
    );
    expect(res.status).toBe(404);
  });

  it("keeps legacy validation errors at 400 without a code", async () => {
    mocks.createSchedule.mockImplementation(() => {
      throw new ScheduleValidationError("prompt is required");
    });
    const res = await create(post({ sessionId: "s", prompt: "" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "prompt is required" });
  });

  it("rejects a malformed body with 400", async () => {
    const res = await create(post("not json"));
    expect(res.status).toBe(400);
  });
});

describe("GET /api/schedules", () => {
  it("returns the wire list", async () => {
    mocks.listScheduleTasks.mockReturnValue({
      schedules: [ROW],
      nextOffset: null,
    });
    const res = await list();
    expect(res.status).toBe(200);
    expect((await res.json()).schedules).toEqual([ROW]);
  });
});

describe("PATCH /api/schedules/[id]", () => {
  it("keeps {enabled} on the legacy path", async () => {
    mocks.setScheduleEnabled.mockReturnValue(ROW);
    const res = await patch(patchRequest({ enabled: false }), params as never);
    expect(res.status).toBe(200);
    expect(mocks.setScheduleEnabled).toHaveBeenCalledWith("s1", false);
    expect(mocks.updateScheduledTask).not.toHaveBeenCalled();
  });

  it("routes a v2 edit body to the v2 update", async () => {
    mocks.updateScheduledTask.mockReturnValue({ ...ROW, version: 2 });
    const res = await patch(
      patchRequest({ name: "x", version: 1 }),
      params as never
    );
    expect(res.status).toBe(200);
    expect(mocks.updateScheduledTask).toHaveBeenCalledWith(
      "s1",
      { name: "x", version: 1 },
      expect.any(Number)
    );
  });

  it("maps a stale revision to 409 with the current version", async () => {
    mocks.updateScheduledTask.mockImplementation(() => {
      throw new ScheduleConflictError(
        "stale revision",
        3,
        "2026-06-27T00:00:00.000Z"
      );
    });
    const res = await patch(
      patchRequest({ name: "x", version: 1 }),
      params as never
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "stale revision",
      code: "REVISION_CONFLICT",
      current: { version: 3, updatedAt: "2026-06-27T00:00:00.000Z" },
    });
  });

  it("keeps the legacy enabled-type error at 400 and unknown id at 404", async () => {
    const bad = await patch(patchRequest({ enabled: "yes" }), params as never);
    expect(bad.status).toBe(400);
    mocks.setScheduleEnabled.mockReturnValue(null);
    const missing = await patch(
      patchRequest({ enabled: true }),
      params as never
    );
    expect(missing.status).toBe(404);
  });
});

describe("GET/DELETE /api/schedules/[id]", () => {
  it("returns 404 for an unknown task and the task otherwise", async () => {
    mocks.getScheduleTask.mockReturnValue(null);
    expect(
      (await getOne(new NextRequest("http://localhost/x"), params as never))
        .status
    ).toBe(404);
    mocks.getScheduleTask.mockReturnValue(ROW);
    const ok = await getOne(
      new NextRequest("http://localhost/x"),
      params as never
    );
    expect((await ok.json()).schedule).toEqual(ROW);
  });

  it("keeps the legacy delete contract", async () => {
    mocks.deleteSchedule.mockReturnValue(true);
    const res = await remove(deleteRequest(), params as never);
    expect(await res.json()).toEqual({ removed: true });
  });
});
