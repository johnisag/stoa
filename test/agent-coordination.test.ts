import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  waitForSessionStatus: vi.fn(),
}));

vi.mock("@/lib/agent-coordination", () => ({
  waitForSessionStatus: mocks.waitForSessionStatus,
}));

import { POST } from "@/app/api/sessions/[id]/wait/route";

const WAIT_RESULT = {
  status: "idle",
  matched: true,
  elapsedMs: 42,
  lastLine: "ready",
};

function post(body: string) {
  const request = new NextRequest("http://localhost/api/sessions/sess-1/wait", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  return POST(request, { params: Promise.resolve({ id: "sess-1" }) });
}

const postJson = (body: unknown) => post(JSON.stringify(body));

beforeEach(() => {
  mocks.waitForSessionStatus.mockReset().mockResolvedValue({
    ok: true,
    result: WAIT_RESULT,
  });
});

describe("POST /api/sessions/[id]/wait", () => {
  it("returns 400 for invalid or missing target and never starts a wait", async () => {
    for (const body of [
      {},
      { target: "" },
      { target: "blocked" },
      { target: "done" },
      { target: "unknown" },
      { target: "RUNNING" },
      { target: 123 },
    ]) {
      const res = await postJson(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(mocks.waitForSessionStatus).not.toHaveBeenCalled();
  });

  it("returns 400 on malformed JSON without starting a wait", async () => {
    const res = await post("{ not json");
    expect(res.status).toBe(400);
    expect(mocks.waitForSessionStatus).not.toHaveBeenCalled();
  });

  it("forwards default timeoutMs 120000 and pollIntervalMs 1000 when unspecified", async () => {
    const res = await postJson({ target: "idle" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(WAIT_RESULT);
    expect(mocks.waitForSessionStatus).toHaveBeenCalledWith("sess-1", "idle", {
      timeoutMs: 120_000,
      pollIntervalMs: 1000,
    });
  });

  it("defaults only the omitted option when just one is provided", async () => {
    await postJson({ target: "running", timeoutMs: 10_000 });
    expect(mocks.waitForSessionStatus).toHaveBeenLastCalledWith(
      "sess-1",
      "running",
      { timeoutMs: 10_000, pollIntervalMs: 1000 }
    );

    await postJson({ target: "running", pollIntervalMs: 500 });
    expect(mocks.waitForSessionStatus).toHaveBeenLastCalledWith(
      "sess-1",
      "running",
      { timeoutMs: 120_000, pollIntervalMs: 500 }
    );
  });

  it("caps timeoutMs at 300000 and passes 300000 through unchanged", async () => {
    await postJson({ target: "waiting", timeoutMs: 600_000 });
    expect(mocks.waitForSessionStatus).toHaveBeenLastCalledWith(
      "sess-1",
      "waiting",
      { timeoutMs: 300_000, pollIntervalMs: 1000 }
    );

    await postJson({ target: "waiting", timeoutMs: 300_000 });
    expect(mocks.waitForSessionStatus).toHaveBeenLastCalledWith(
      "sess-1",
      "waiting",
      { timeoutMs: 300_000, pollIntervalMs: 1000 }
    );
  });

  it("floors pollIntervalMs at 250 and passes 250 through unchanged", async () => {
    for (const pollIntervalMs of [1, 100, 249]) {
      await postJson({ target: "idle", pollIntervalMs });
      expect(mocks.waitForSessionStatus).toHaveBeenLastCalledWith(
        "sess-1",
        "idle",
        { timeoutMs: 120_000, pollIntervalMs: 250 }
      );
    }

    await postJson({ target: "idle", pollIntervalMs: 250 });
    expect(mocks.waitForSessionStatus).toHaveBeenLastCalledWith(
      "sess-1",
      "idle",
      { timeoutMs: 120_000, pollIntervalMs: 250 }
    );
  });

  it("forwards a valid custom timeoutMs and pollIntervalMs unchanged", async () => {
    const res = await postJson({
      target: "error",
      timeoutMs: 45_000,
      pollIntervalMs: 750,
    });
    expect(res.status).toBe(200);
    expect(mocks.waitForSessionStatus).toHaveBeenCalledWith("sess-1", "error", {
      timeoutMs: 45_000,
      pollIntervalMs: 750,
    });
  });

  it("propagates a failed wait's status and error message", async () => {
    mocks.waitForSessionStatus.mockResolvedValueOnce({
      ok: false,
      error: "Session not found",
      status: 404,
    });
    const res = await postJson({ target: "idle" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Session not found" });
  });
});
