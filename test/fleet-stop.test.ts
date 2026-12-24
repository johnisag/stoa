import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  session: {
    id: "session-1",
    tmux_name: "codex-session-1",
    agent_type: "codex",
    session_role: "fleet_worker",
    worker_status: "working" as string | null,
  },
  backendExists: false,
}));

const kill = vi.hoisted(() => vi.fn(async (_key: string) => {}));

vi.mock("@/lib/db", () => ({
  getDb: () => ({}),
  queries: {
    getSession: () => ({ get: () => state.session }),
    updateWorkerStatus: () => ({
      run: (status: string | null) => {
        state.session.worker_status = status;
      },
    }),
  },
}));
vi.mock("@/lib/providers/registry", () => ({
  backendKeyForSession: () => "codex-session-1",
}));
vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({
    kill,
    exists: async () => state.backendExists,
  }),
}));

import { stopFleetSession } from "@/lib/fleet/stop";

beforeEach(() => {
  kill.mockReset();
  kill.mockResolvedValue(undefined);
  state.session.worker_status = "working";
  state.backendExists = false;
});

describe("stopFleetSession", () => {
  it("kills the backend session and persists the completed status after verified shutdown", async () => {
    expect(await stopFleetSession("session-1", "completed")).toBe(true);
    expect(kill).toHaveBeenCalledWith("codex-session-1");
    expect(state.session.worker_status).toBe("completed");
  });

  it("returns false and keeps the prior status when shutdown cannot be verified", async () => {
    state.backendExists = true;
    expect(await stopFleetSession("session-1", "failed")).toBe(false);
    expect(state.session.worker_status).toBe("working");
  });

  it("persists the final status when kill rejects but the session no longer exists", async () => {
    kill.mockRejectedValueOnce(new Error("backend kill failed"));
    expect(await stopFleetSession("session-1", "completed")).toBe(true);
    expect(kill).toHaveBeenCalledWith("codex-session-1");
    expect(state.session.worker_status).toBe("completed");
  });
});
