import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getStatusDetail: vi.fn(),
  restoreSnapshot: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  getDb: () => ({}),
  queries: {
    getSession: () => ({ get: mocks.getSession }),
  },
}));

vi.mock("@/lib/snapshots", () => ({
  restoreSnapshot: mocks.restoreSnapshot,
}));

vi.mock("@/lib/status-detector", () => ({
  statusDetector: {
    getStatusDetail: mocks.getStatusDetail,
  },
}));

import { POST } from "@/app/api/sessions/[id]/snapshots/[seq]/restore/route";

const session = {
  id: "session-1",
  working_directory: "/workspace/repo",
  session_role: "interactive",
  status: "idle",
  tmux_name: "live-agent-key",
  agent_type: "claude",
};

function restore(seq = "3") {
  return POST(
    new NextRequest(
      `http://localhost/api/sessions/${session.id}/snapshots/${seq}/restore`,
      { method: "POST" }
    ),
    { params: Promise.resolve({ id: session.id, seq }) }
  );
}

describe("POST /api/sessions/[id]/snapshots/[seq]/restore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockReturnValue(session);
    mocks.restoreSnapshot.mockResolvedValue({ restored: true, safetySeq: 9 });
  });

  it("returns 409 from live running status when the DB row still says idle", async () => {
    mocks.getStatusDetail.mockResolvedValue({
      status: "running",
      lastLine: "",
      rateLimit: null,
      prompt: null,
    });

    const res = await restore();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Stop the agent before rewinding",
    });
    expect(mocks.getStatusDetail).toHaveBeenCalledWith("live-agent-key");
    expect(mocks.restoreSnapshot).not.toHaveBeenCalled();
  });

  it.each(["idle", "dead"] as const)(
    "restores and returns 200 when live status is %s",
    async (status) => {
      mocks.getStatusDetail.mockResolvedValue({
        status,
        lastLine: "",
        rateLimit: null,
        prompt: null,
      });

      const res = await restore();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ restored: true, safetySeq: 9 });
      expect(mocks.getStatusDetail).toHaveBeenCalledWith("live-agent-key");
      expect(mocks.restoreSnapshot).toHaveBeenCalledWith(
        "/workspace/repo",
        "session-1",
        3
      );
    }
  );
});
