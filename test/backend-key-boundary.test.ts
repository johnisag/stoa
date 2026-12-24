import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  liveKeys: new Set<string>(),
  sql: [] as Array<{ query: string; args: unknown[] }>,
  rename: vi.fn<(oldKey: string, newKey: string) => Promise<void>>(),
  exists: vi.fn<(key: string) => Promise<boolean>>(),
  kill: vi.fn<(key: string) => Promise<void>>(),
  deletionFenced: vi.fn<(sessionId: string) => boolean>(),
  backendKeyFenced: vi.fn<(backendKey: string) => boolean>(),
  failNextRun: false,
  stoaWorktree: false,
}));

const fakeDb = {
  prepare(query: string) {
    return {
      run(...args: unknown[]) {
        if (state.failNextRun) {
          state.failNextRun = false;
          throw new Error("session deletion is in progress");
        }
        state.sql.push({ query, args });
        return { changes: 1 };
      },
    };
  },
  transaction<T>(callback: () => T) {
    return () => callback();
  },
};

vi.mock("@/lib/db", () => ({
  getDb: () => fakeDb,
  queries: {
    getAllSessions: () => ({ all: () => state.sessions }),
    getSession: () => ({
      get: (id: string) => state.sessions.find((session) => session.id === id),
    }),
  },
}));

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({
    rename: state.rename,
    exists: state.exists,
    kill: state.kill,
  }),
}));

vi.mock("@/lib/session-deletion", () => ({
  isSessionDeletionBoundaryFenced: (
    _db: unknown,
    sessionId: string,
    backendKeys: readonly string[]
  ) =>
    state.deletionFenced(sessionId) ||
    backendKeys.some((backendKey) => state.backendKeyFenced(backendKey)),
}));

vi.mock("@/lib/projects", () => ({ getProject: () => null }));
vi.mock("@/lib/worktrees", () => ({
  deleteWorktree: vi.fn(),
  isStoaWorktree: () => state.stoaWorktree,
  getMainRepoPath: vi.fn(),
}));
vi.mock("@/lib/multi-repo-worktree", () => ({ removeWorkspace: vi.fn() }));
vi.mock("@/lib/ports", () => ({ releasePort: vi.fn() }));
vi.mock("@/lib/orchestration", () => ({ killWorker: vi.fn() }));
vi.mock("@/lib/git", () => ({
  generateBranchName: vi.fn(() => "renamed"),
  getCurrentBranch: vi.fn(),
  renameBranch: vi.fn(),
  remoteBranchExists: vi.fn(),
}));
vi.mock("@/lib/async-operations", () => ({ runInBackground: vi.fn() }));
vi.mock("@/lib/mcp-config", () => ({ removeConductorMarker: vi.fn() }));
vi.mock("@/lib/prompt-queue", () => ({ clearQueue: vi.fn() }));
vi.mock("@/lib/channels", () => ({
  deleteChannelMessagesForSession: vi.fn(),
}));
vi.mock("@/lib/scheduler", () => ({ deleteSchedulesForSession: vi.fn() }));

import {
  generateBranchName,
  getCurrentBranch,
  remoteBranchExists,
  renameBranch,
} from "@/lib/git";
import { PATCH as patchSession } from "@/app/api/sessions/[id]/route";
import {
  backendKeyOwners,
  genericBackendKeyAccessFailure,
} from "@/lib/session-route-access";

const VISIBLE_ID = "11111111-1111-4111-8111-111111111111";
const INTERNAL_ID = "22222222-2222-4222-8222-222222222222";
const VISIBLE_KEY = `claude-${VISIBLE_ID}`;
const INTERNAL_KEY = `claude-${INTERNAL_ID}`;

function session(
  id: string,
  key: string | null,
  role: string,
  agentType = "claude"
) {
  return {
    id,
    name: id,
    tmux_name: key,
    working_directory: "~",
    worktree_path: null,
    worktree_paths: null,
    agent_type: agentType,
    session_role: role,
    project_id: null,
  };
}

function request(url: string, body: Record<string, unknown>): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:3011",
    },
    body: JSON.stringify(body),
  });
}

describe("backend-key ownership boundary", () => {
  beforeEach(() => {
    state.sessions = [
      session(VISIBLE_ID, VISIBLE_KEY, "interactive"),
      session(INTERNAL_ID, INTERNAL_KEY, "fleet_supervisor"),
    ];
    state.liveKeys = new Set([VISIBLE_KEY, INTERNAL_KEY]);
    state.sql = [];
    state.failNextRun = false;
    state.exists
      .mockReset()
      .mockImplementation(async (key) => state.liveKeys.has(key));
    state.rename.mockReset().mockImplementation(async (oldKey, newKey) => {
      if (!state.liveKeys.has(oldKey) || state.liveKeys.has(newKey)) {
        throw new Error("rename rejected");
      }
      state.liveKeys.delete(oldKey);
      state.liveKeys.add(newKey);
    });
    state.kill.mockReset().mockImplementation(async (key) => {
      state.liveKeys.delete(key);
    });
    state.deletionFenced.mockReset().mockReturnValue(false);
    state.backendKeyFenced.mockReset().mockReturnValue(false);
    state.stoaWorktree = false;
    vi.mocked(generateBranchName).mockReset().mockReturnValue("renamed");
    vi.mocked(getCurrentBranch).mockReset();
    vi.mocked(renameBranch).mockReset();
    vi.mocked(remoteBranchExists).mockReset();
  });

  it("uses the canonical fallback for unknown-provider internal rows", () => {
    const unknown = session("unknown", null, "future_internal", "invalid");
    expect(backendKeyOwners([unknown] as never, "claude-unknown")).toEqual([
      unknown,
    ]);
    expect(
      genericBackendKeyAccessFailure([unknown] as never, "claude-unknown")
    ).toMatch(/internal sessions/i);
  });

  it("session PATCH rejects an internal-key collision before backend effects", async () => {
    const response = await patchSession(
      request(`http://localhost/api/sessions/${VISIBLE_ID}`, {
        name: INTERNAL_KEY,
      }) as never,
      { params: Promise.resolve({ id: VISIBLE_ID }) }
    );

    expect(response.status).toBe(409);
    expect(state.rename).not.toHaveBeenCalled();
    expect(state.sql).toHaveLength(0);
  });

  it("session PATCH rejects reuse of a completed backend-key tombstone", async () => {
    state.backendKeyFenced.mockImplementation(
      (backendKey) => backendKey === "visible-renamed"
    );

    const response = await patchSession(
      request(`http://localhost/api/sessions/${VISIBLE_ID}`, {
        name: "Visible renamed",
      }) as never,
      { params: Promise.resolve({ id: VISIBLE_ID }) }
    );

    expect(response.status).toBe(409);
    expect(state.exists).not.toHaveBeenCalled();
    expect(state.rename).not.toHaveBeenCalled();
    expect(state.sql).toHaveLength(0);
  });

  it("session PATCH never stores a requested key after backend rename failure", async () => {
    state.rename.mockRejectedValueOnce(new Error("backend failure"));
    const response = await patchSession(
      request(`http://localhost/api/sessions/${VISIBLE_ID}`, {
        name: "Visible renamed",
      }) as never,
      { params: Promise.resolve({ id: VISIBLE_ID }) }
    );

    expect(response.status).toBe(200);
    expect(state.rename).toHaveBeenCalledWith(VISIBLE_KEY, "visible-renamed");
    expect(state.sql).toHaveLength(1);
    expect(state.sql[0].query).not.toContain("tmux_name = ?");
    expect(state.sql[0].args).toEqual(["Visible renamed", VISIBLE_ID]);
  });

  it("kills both rename identities when deletion wins before PATCH persistence", async () => {
    state.rename.mockImplementationOnce(async (oldKey, newKey) => {
      state.liveKeys.delete(oldKey);
      state.liveKeys.add(newKey);
      state.deletionFenced.mockReturnValue(true);
    });

    const response = await patchSession(
      request(`http://localhost/api/sessions/${VISIBLE_ID}`, {
        name: "Visible renamed",
      }) as never,
      { params: Promise.resolve({ id: VISIBLE_ID }) }
    );

    expect(response.status).toBe(409);
    expect(state.rename).toHaveBeenCalledTimes(1);
    expect(state.rename).toHaveBeenCalledWith(VISIBLE_KEY, "visible-renamed");
    expect(state.kill).toHaveBeenCalledWith("visible-renamed");
    expect(state.kill).toHaveBeenCalledWith(VISIBLE_KEY);
    expect(state.liveKeys.has(VISIBLE_KEY)).toBe(false);
    expect(state.liveKeys.has("visible-renamed")).toBe(false);
  });

  it("checks fences after PATCH rollback and kills both candidate keys", async () => {
    state.failNextRun = true;
    let renameCount = 0;
    state.rename.mockImplementation(async (oldKey, newKey) => {
      renameCount += 1;
      state.liveKeys.delete(oldKey);
      state.liveKeys.add(newKey);
      if (renameCount === 2) {
        state.backendKeyFenced.mockImplementation(
          (backendKey) => backendKey === VISIBLE_KEY
        );
      }
    });

    const response = await patchSession(
      request(`http://localhost/api/sessions/${VISIBLE_ID}`, {
        name: "Visible renamed",
      }) as never,
      { params: Promise.resolve({ id: VISIBLE_ID }) }
    );

    expect(response.status).toBe(409);
    expect(state.rename).toHaveBeenNthCalledWith(
      2,
      "visible-renamed",
      VISIBLE_KEY
    );
    expect(state.kill).toHaveBeenCalledWith("visible-renamed");
    expect(state.kill).toHaveBeenCalledWith(VISIBLE_KEY);
    expect(state.liveKeys.has("visible-renamed")).toBe(false);
    expect(state.liveKeys.has(VISIBLE_KEY)).toBe(false);
  });

  describe("worktree branch rename on session PATCH", () => {
    function arrangeWorktree(currentBranch: string) {
      const row = state.sessions[0];
      row.worktree_path = "/wt/feat";
      row.branch_name = currentBranch;
      state.stoaWorktree = true;
      vi.mocked(getCurrentBranch).mockResolvedValue(currentBranch);
      vi.mocked(generateBranchName).mockReturnValue("feature/new");
    }

    function patchName(name: string) {
      return patchSession(
        request(`http://localhost/api/sessions/${VISIBLE_ID}`, {
          name,
        }) as never,
        { params: Promise.resolve({ id: VISIBLE_ID }) }
      );
    }

    function updateStatement() {
      const update = state.sql.find((entry) =>
        entry.query.startsWith("UPDATE sessions SET")
      );
      expect(update).toBeDefined();
      return update!;
    }

    it("keeps a pushed branch and its branch_name when renaming the session", async () => {
      arrangeWorktree("feature/old");
      vi.mocked(remoteBranchExists).mockResolvedValue(true);

      const response = await patchName("Login v2");

      expect(response.status).toBe(200);
      expect(renameBranch).not.toHaveBeenCalled();
      expect(updateStatement().query).not.toContain("branch_name = ?");
    });

    it("renames an unpushed feature branch and updates branch_name", async () => {
      arrangeWorktree("feature/old");
      vi.mocked(remoteBranchExists).mockResolvedValue(false);

      const response = await patchName("Login v2");

      expect(response.status).toBe(200);
      expect(renameBranch).toHaveBeenCalledWith(
        "/wt/feat",
        "feature/old",
        "feature/new"
      );
      const update = updateStatement();
      expect(update.query).toContain("branch_name = ?");
      expect(update.args).toContain("feature/new");
    });

    it("never renames a non-feature branch the worktree was switched to", async () => {
      arrangeWorktree("fix/other");

      const response = await patchName("Login v2");

      expect(response.status).toBe(200);
      expect(renameBranch).not.toHaveBeenCalled();
      expect(remoteBranchExists).not.toHaveBeenCalled();
      expect(updateStatement().query).not.toContain("branch_name = ?");
    });
  });
});
