import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Session } from "@/lib/db";
import { claudeProjectDirName } from "@/lib/platform";

const PANE_PATH = "/repo";

const state = {
  sessions: [] as string[],
  dbSessions: new Map<string, Session>(),
  panePath: PANE_PATH as string | null,
  updateRuns: [] as unknown[][],
};

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    prepare: (sql: string) => ({
      run: (...args: unknown[]) => {
        if (sql.includes("SET claude_session_id = ?")) {
          state.updateRuns.push(args);
        }
      },
      get: () => undefined,
    }),
  }),
  queries: {
    getSession: () => ({
      get: (id: string) => state.dbSessions.get(id),
    }),
    getAllSessions: () => ({
      all: () => [...state.dbSessions.values()],
    }),
  },
}));

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({
    list: async () => state.sessions,
    listWithActivity: async () =>
      state.sessions.map((name) => ({ name, activity: null })),
    getPanePath: async () => state.panePath,
    getEnv: async () => null,
  }),
}));

vi.mock("@/lib/status-detector", () => ({
  statusDetector: {
    getStatusDetail: async () => ({
      status: "idle",
      lastLine: "",
      rateLimit: null,
      prompt: null,
    }),
    cleanup: () => {},
    getKimiSessionId: () => null,
  },
}));

vi.mock("@/lib/codex-usage", () => ({
  resolveCodexThreadIdForSession: vi.fn(() => null),
  markCodexThreadVerified: vi.fn(),
  clearCodexThreadVerification: vi.fn(),
}));

vi.mock("@/lib/api-security", () => ({
  getAllowedPathRoots: () => [PANE_PATH],
  resolveRealSandboxedPath: async (inputPath: string) => ({
    allowed: true,
    resolved: inputPath,
  }),
}));

import { GET } from "@/app/api/sessions/status/route";

function seedClaudeSession(id: string, claudeSessionId: string | null) {
  const name = `claude-${id}`;
  state.sessions.push(name);
  state.dbSessions.set(id, {
    id,
    name,
    tmux_name: name,
    working_directory: PANE_PATH,
    agent_type: "claude",
    claude_session_id: claudeSessionId,
  } as unknown as Session);
}

let configDir: string;
let projectDir: string;

function writeTranscript(uuid: string, ageMs: number) {
  const filePath = path.join(projectDir, `${uuid}.jsonl`);
  fs.writeFileSync(filePath, "{}\n");
  const mtime = new Date(Date.now() - ageMs);
  fs.utimesSync(filePath, mtime, mtime);
}

async function getStatuses() {
  const res = await GET();
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    statuses: Record<string, { claudeSessionId?: string | null }>;
  };
  return body.statuses;
}

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-status-claude-"));
  process.env.CLAUDE_CONFIG_DIR = configDir;
  projectDir = path.join(
    configDir,
    "projects",
    claudeProjectDirName(PANE_PATH)
  );
  fs.mkdirSync(projectDir, { recursive: true });
  state.sessions = [];
  state.dbSessions.clear();
  state.panePath = PANE_PATH;
  state.updateRuns = [];
});

afterEach(() => {
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe("/api/sessions/status — Claude session id resolution per session", () => {
  it("does not give session B another session's transcript and picks its own once it exists", async () => {
    const idA = "11111111-1111-4111-8111-111111111111";
    const idB = "22222222-2222-4222-8222-222222222222";
    const uuidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const uuidB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    seedClaudeSession(idA, uuidA);
    seedClaudeSession(idB, null);
    writeTranscript(uuidA, 1000);

    const first = await getStatuses();
    expect(first[idA].claudeSessionId).toBe(uuidA);
    expect(first[idB].claudeSessionId).toBeNull();
    expect(state.updateRuns.filter((args) => args[1] === idB)).toEqual([]);

    writeTranscript(uuidB, 500);
    const second = await getStatuses();
    expect(second[idA].claudeSessionId).toBe(uuidA);
    expect(second[idB].claudeSessionId).toBe(uuidB);
    expect(state.updateRuns).toContainEqual([uuidB, idB, uuidB]);
  });

  it("keeps B's stored claude_session_id when A's transcript file is newer", async () => {
    const idA = "33333333-3333-4333-8333-333333333333";
    const idB = "44444444-4444-4444-8444-444444444444";
    const uuidA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const uuidB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    seedClaudeSession(idA, uuidA);
    seedClaudeSession(idB, uuidB);
    writeTranscript(uuidB, 2000);
    writeTranscript(uuidA, 1000);

    const statuses = await getStatuses();
    expect(statuses[idA].claudeSessionId).toBe(uuidA);
    expect(statuses[idB].claudeSessionId).toBe(uuidB);
    expect(state.updateRuns.filter((args) => args[1] === idB)).toEqual([
      [uuidB, idB, uuidB],
    ]);
  });
});
