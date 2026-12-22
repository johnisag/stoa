/**
 * The V3-10 occurrence routes' HTTP contract: archive / Run now / occurrence
 * history / cancel — the admin gate, the status mapping (201/200/409/404/422)
 * and the error codes. The services are mocked; only the HTTP mapping is
 * under test.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  archiveScheduledTask: vi.fn(),
  runScheduledTaskNow: vi.fn(),
  listScheduleOccurrences: vi.fn(),
  cancelScheduleOccurrence: vi.fn(),
}));
vi.mock("@/lib/schedule-manual", () => ({
  archiveScheduledTask: mocks.archiveScheduledTask,
  runScheduledTaskNow: mocks.runScheduledTaskNow,
  listScheduleOccurrences: mocks.listScheduleOccurrences,
  cancelScheduleOccurrence: mocks.cancelScheduleOccurrence,
  realScheduleDeps: vi.fn(() => ({})),
  ScheduleOverlapError: class extends Error {
    activeOccurrenceId: string;
    constructor(message: string, activeOccurrenceId: string) {
      super(message);
      this.activeOccurrenceId = activeOccurrenceId;
    }
  },
}));

import { POST as archive } from "@/app/api/schedules/[id]/archive/route";
import { POST as runNow } from "@/app/api/schedules/[id]/run/route";
import { GET as listRuns } from "@/app/api/schedules/[id]/runs/route";
import { POST as cancel } from "@/app/api/schedules/[id]/runs/[runId]/cancel/route";
import { ScheduleValidationError } from "@/lib/schedule-errors";
import { ScheduleOverlapError } from "@/lib/schedule-manual";

const OCC = { id: "occ-1", status: "running", scheduleId: "s1" };

const ADMIN = { "x-stoa-scope": "admin", host: "localhost:3011" };

function post(
  url: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN
) {
  return new NextRequest(`http://localhost:3011${url}`, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const idParams = { params: Promise.resolve({ id: "s1" }) };
const runParams = { params: Promise.resolve({ id: "s1", runId: "occ-1" }) };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/schedules/[id]/archive", () => {
  it("returns the archived task", async () => {
    mocks.archiveScheduledTask.mockReturnValue({ id: "s1", enabled: 0 });
    const res = await archive(post("/api/schedules/s1/archive"), idParams);
    expect(res.status).toBe(200);
    expect((await res.json()).schedule).toEqual({ id: "s1", enabled: 0 });
    expect(mocks.archiveScheduledTask).toHaveBeenCalledWith(
      "s1",
      expect.any(Number)
    );
  });

  it("requires the admin gate (403 without it)", async () => {
    const res = await archive(
      post("/api/schedules/s1/archive", undefined, { host: "localhost:3011" }),
      idParams
    );
    expect(res.status).toBe(403);
    expect(mocks.archiveScheduledTask).not.toHaveBeenCalled();
  });

  it("maps an unknown task to 404", async () => {
    mocks.archiveScheduledTask.mockImplementation(() => {
      throw new ScheduleValidationError("not found", 404);
    });
    const res = await archive(post("/api/schedules/s1/archive"), idParams);
    expect(res.status).toBe(404);
  });
});

describe("POST /api/schedules/[id]/run", () => {
  it("creates a manual occurrence (201) and passes the idempotency key", async () => {
    mocks.runScheduledTaskNow.mockResolvedValue({
      created: true,
      occurrence: OCC,
    });
    const res = await runNow(
      post("/api/schedules/s1/run", { idempotencyKey: "k1" }),
      idParams
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ occurrence: OCC, created: true });
    expect(mocks.runScheduledTaskNow).toHaveBeenCalledWith("s1", {
      idempotencyKey: "k1",
      deps: expect.anything(),
      nowMs: expect.any(Number),
    });
  });

  it("returns 200 on an idempotent replay", async () => {
    mocks.runScheduledTaskNow.mockResolvedValue({
      created: false,
      occurrence: OCC,
    });
    const res = await runNow(post("/api/schedules/s1/run", {}), idParams);
    expect(res.status).toBe(200);
    expect((await res.json()).created).toBe(false);
  });

  it("requires the admin gate", async () => {
    const res = await runNow(
      post("/api/schedules/s1/run", {}, { host: "localhost:3011" }),
      idParams
    );
    expect(res.status).toBe(403);
    expect(mocks.runScheduledTaskNow).not.toHaveBeenCalled();
  });

  it("maps overlap to 409 with the blocking occurrence id", async () => {
    mocks.runScheduledTaskNow.mockImplementation(() => {
      throw new ScheduleOverlapError(
        "overlap of in-flight occurrence occ-9",
        "occ-9"
      );
    });
    const res = await runNow(post("/api/schedules/s1/run"), idParams);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "overlap of in-flight occurrence occ-9",
      code: "OVERLAP_CONFLICT",
      activeOccurrenceId: "occ-9",
    });
  });

  it("maps an archived task to 409 ARCHIVED and a stale revision to 409", async () => {
    mocks.runScheduledTaskNow.mockImplementation(() => {
      throw new ScheduleValidationError("task is archived", 409, "ARCHIVED");
    });
    const archived = await runNow(post("/api/schedules/s1/run"), idParams);
    expect(archived.status).toBe(409);
    expect((await archived.json()).code).toBe("ARCHIVED");

    mocks.runScheduledTaskNow.mockImplementation(() => {
      throw new ScheduleValidationError(
        "task changed during the request; retry",
        409,
        "REVISION_CONFLICT"
      );
    });
    const stale = await runNow(post("/api/schedules/s1/run"), idParams);
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe("REVISION_CONFLICT");
  });

  it("maps an unavailable target to 404 and a bad key to 422", async () => {
    mocks.runScheduledTaskNow.mockImplementation(() => {
      throw new ScheduleValidationError(
        "target session ghost missing",
        404,
        "TARGET_UNAVAILABLE"
      );
    });
    expect((await runNow(post("/api/schedules/s1/run"), idParams)).status).toBe(
      404
    );
    mocks.runScheduledTaskNow.mockImplementation(() => {
      throw new ScheduleValidationError(
        "idempotencyKey must be a non-empty string of at most 128 characters",
        422,
        "INVALID_SCHEDULE"
      );
    });
    expect((await runNow(post("/api/schedules/s1/run"), idParams)).status).toBe(
      422
    );
  });
});

describe("GET /api/schedules/[id]/runs", () => {
  it("returns the bounded page", async () => {
    mocks.listScheduleOccurrences.mockReturnValue({
      runs: [OCC],
      nextOffset: null,
    });
    const req = new NextRequest("http://localhost:3011/api/schedules/s1/runs");
    const res = await listRuns(req, idParams);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ runs: [OCC], nextOffset: null });
    expect(mocks.listScheduleOccurrences).toHaveBeenCalledWith(
      "s1",
      undefined,
      0
    );
  });

  it("maps an unknown task to 404", async () => {
    mocks.listScheduleOccurrences.mockImplementation(() => {
      throw new ScheduleValidationError("not found", 404);
    });
    const res = await listRuns(
      new NextRequest("http://localhost:3011/api/schedules/s1/runs"),
      idParams
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /api/schedules/[id]/runs/[runId]/cancel", () => {
  it("returns the canceled occurrence", async () => {
    mocks.cancelScheduleOccurrence.mockResolvedValue({
      ...OCC,
      status: "canceled",
    });
    const res = await cancel(
      post("/api/schedules/s1/runs/occ-1/cancel"),
      runParams
    );
    expect(res.status).toBe(200);
    expect((await res.json()).occurrence.status).toBe("canceled");
    expect(mocks.cancelScheduleOccurrence).toHaveBeenCalledWith("s1", "occ-1", {
      deps: expect.anything(),
      nowMs: expect.any(Number),
    });
  });

  it("requires the admin gate", async () => {
    const res = await cancel(
      post("/api/schedules/s1/runs/occ-1/cancel", undefined, {
        host: "localhost:3011",
      }),
      runParams
    );
    expect(res.status).toBe(403);
    expect(mocks.cancelScheduleOccurrence).not.toHaveBeenCalled();
  });

  it("maps a refused cancel to 409 CANCEL_CONFLICT and an unknown run to 404", async () => {
    mocks.cancelScheduleOccurrence.mockImplementation(() => {
      throw new ScheduleValidationError(
        "the session was already created and cannot be undone",
        409,
        "CANCEL_CONFLICT"
      );
    });
    const refused = await cancel(
      post("/api/schedules/s1/runs/occ-1/cancel"),
      runParams
    );
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("CANCEL_CONFLICT");

    mocks.cancelScheduleOccurrence.mockImplementation(() => {
      throw new ScheduleValidationError("occurrence not found", 404);
    });
    const missing = await cancel(
      post("/api/schedules/s1/runs/occ-x/cancel"),
      runParams
    );
    expect(missing.status).toBe(404);
  });
});
