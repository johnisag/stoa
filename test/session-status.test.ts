/**
 * Locks the pure diff the /ws/events broadcaster uses to decide which session
 * status transitions to push. Only changed/new entries go on the wire; the
 * client status poll backstops removals.
 */
import { beforeEach, describe, it, expect, vi } from "vitest";
import {
  computeManagedStatuses,
  diffStatuses,
  snapshotStatuses,
  type ManagedStatus,
} from "@/lib/session-status";

const state = vi.hoisted(() => ({
  sessions: [] as Array<{
    id: string;
    tmux_name: string | null;
    agent_type: string;
  }>,
  dbError: null as Error | null,
  list: vi.fn<() => Promise<string[]>>(),
  captureStatus: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  getDb: () => ({}),
  queries: {
    getAllSessions: () => ({
      all: () => {
        if (state.dbError) throw state.dbError;
        return state.sessions;
      },
    }),
  },
}));

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ list: state.list }),
}));

vi.mock("@/lib/status-detector", () => ({
  statusDetector: { getStatusDetail: state.captureStatus },
}));

const PROMPT: ManagedStatus["prompt"] = { kind: "continue", line: "[Y/n]" };

const wt = (
  id: string,
  status: ManagedStatus["status"],
  lastLine = "",
  prompt: ManagedStatus["prompt"] = null
): ManagedStatus => ({
  id,
  name: `claude-${id}`,
  status,
  lastLine,
  rateLimit: null,
  prompt,
});

describe("diffStatuses", () => {
  it("emits everything against an empty snapshot (first tick)", () => {
    const curr = [wt("a", "running", "build"), wt("b", "idle")];
    const deltas = diffStatuses(new Map(), curr);
    expect(deltas.map((d) => d.id).sort()).toEqual(["a", "b"]);
  });

  it("emits only entries whose status changed", () => {
    const prev = snapshotStatuses([wt("a", "running"), wt("b", "idle")]);
    const deltas = diffStatuses(prev, [wt("a", "waiting"), wt("b", "idle")]);
    expect(deltas).toEqual([
      {
        id: "a",
        name: "claude-a",
        status: "waiting",
        lastLine: "",
        rateLimit: null,
        hasPrompt: false,
      },
    ]);
  });

  it("treats a changed lastLine as a delta (drives the live preview)", () => {
    const prev = snapshotStatuses([wt("a", "running", "step 1")]);
    const deltas = diffStatuses(prev, [wt("a", "running", "step 2")]);
    expect(deltas).toEqual([
      {
        id: "a",
        name: "claude-a",
        status: "running",
        lastLine: "step 2",
        rateLimit: null,
        hasPrompt: false,
      },
    ]);
  });

  it("a prompt appearing (while status stays 'waiting') emits a delta with hasPrompt", () => {
    const prev = snapshotStatuses([wt("a", "waiting", "done")]);
    const deltas = diffStatuses(prev, [wt("a", "waiting", "done", PROMPT)]);
    expect(deltas).toEqual([
      {
        id: "a",
        name: "claude-a",
        status: "waiting",
        lastLine: "done",
        rateLimit: null,
        hasPrompt: true,
      },
    ]);
  });

  it("emits nothing when nothing changed", () => {
    const snap = [wt("a", "running", "x"), wt("b", "waiting", "y")];
    expect(diffStatuses(snapshotStatuses(snap), snap)).toEqual([]);
  });

  it("emits a newly-appeared session", () => {
    const prev = snapshotStatuses([wt("a", "running")]);
    const deltas = diffStatuses(prev, [wt("a", "running"), wt("b", "idle")]);
    expect(deltas).toEqual([
      {
        id: "b",
        name: "claude-b",
        status: "idle",
        lastLine: "",
        rateLimit: null,
        hasPrompt: false,
      },
    ]);
  });
});

describe("computeManagedStatuses", () => {
  const FIRST_ID = "11111111-1111-4111-8111-111111111111";
  const SECOND_ID = "22222222-2222-4222-8222-222222222222";

  beforeEach(() => {
    state.dbError = null;
    state.sessions = [
      {
        id: FIRST_ID,
        tmux_name: `claude-${FIRST_ID}`,
        agent_type: "claude",
      },
      {
        id: SECOND_ID,
        tmux_name: "my-feature",
        agent_type: "claude",
      },
    ];
    state.list
      .mockReset()
      .mockResolvedValue([`claude-${FIRST_ID}`, "my-feature", "notes"]);
    state.captureStatus
      .mockReset()
      .mockImplementation(async (name: string) => ({
        status: "running",
        lastLine: `visible:${name}`,
        rateLimit: null,
        prompt: null,
      }));
  });

  it("captures registered sessions by backend key and ignores unrelated names", async () => {
    const statuses = await computeManagedStatuses();
    expect(statuses).toHaveLength(2);
    expect(statuses).toContainEqual({
      id: FIRST_ID,
      name: `claude-${FIRST_ID}`,
      status: "running",
      lastLine: `visible:claude-${FIRST_ID}`,
      rateLimit: null,
      prompt: null,
    });
    expect(statuses).toContainEqual(
      expect.objectContaining({ id: SECOND_ID, name: "my-feature" })
    );
    expect(state.captureStatus).toHaveBeenCalledTimes(2);
    expect(state.captureStatus).not.toHaveBeenCalledWith("notes");
  });

  it("skips a session whose capture fails without failing the batch", async () => {
    state.captureStatus
      .mockRejectedValueOnce(new Error("terminal vanished"))
      .mockResolvedValueOnce({
        status: "waiting",
        lastLine: "ready",
        rateLimit: null,
        prompt: null,
      });

    const statuses = await computeManagedStatuses();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ id: SECOND_ID, name: "my-feature" });
  });

  it("fails closed before enumerating terminals when sessions cannot be read", async () => {
    state.dbError = new Error("database unavailable");

    await expect(computeManagedStatuses()).resolves.toEqual([]);
    expect(state.list).not.toHaveBeenCalled();
    expect(state.captureStatus).not.toHaveBeenCalled();
  });
});
