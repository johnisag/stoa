/**
 * POST /api/sessions settingsFile on clean createSchema: a file NAME in Claude
 * Code's config dir resolved server-side only. Never a path, link, or non-Claude
 * agent file. Forks via /fork keep their parent's settings file.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "crypto";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { tmpDir } from "@/lib/platform";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  claudeDir: "",
}));

const mocks = vi.hoisted(() => ({
  createWorktree: vi.fn(),
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    get db() {
      return holder.db;
    },
    getDb: () => holder.db,
  };
});

vi.mock("@/lib/claude-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/claude-settings")>();
  return {
    ...actual,
    claudeSettingsDir: () => holder.claudeDir,
    resolveSettingsFile: (name: string) =>
      actual.resolveSettingsFile(name, holder.claudeDir),
  };
});

vi.mock("@/lib/worktrees", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktrees")>();
  return { ...actual, createWorktree: mocks.createWorktree };
});

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({
    exists: vi.fn(async () => false),
    capture: vi.fn(async () => ""),
    create: vi.fn(async () => {}),
    kill: vi.fn(async () => {}),
  }),
}));

import { queries, type Session } from "@/lib/db";
import { POST as createSession } from "@/app/api/sessions/route";
import { POST as forkSession } from "@/app/api/sessions/[id]/fork/route";

const KIMI_FILE = "settings-kimi.json";
const CONFIG_FILE = "configs-kimi.json";
const MISSING_FILE = "settings-glm.json";
const INVALID_NAME_ERROR =
  "settingsFile must be a settings or config file name in the Claude config directory";
const DIR_LINK = process.platform === "win32" ? "junction" : "dir";

function request(body: unknown): NextRequest {
  return new Request("http://stoa.local/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function createBody(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "Settings",
    projectId: "proj1",
    workingDirectory: projectRoot,
    ...extra,
  };
}

function sessionCount(): number {
  return (
    holder.db.prepare("SELECT COUNT(*) AS count FROM sessions").get() as {
      count: number;
    }
  ).count;
}

function storedSettingsFile(id: string): string | null | undefined {
  return (queries.getSession(holder.db).get(id) as Session).settings_file;
}

function insertParent(settingsFile: string | null): string {
  const id = randomUUID();
  queries
    .createSession(holder.db)
    .run(
      id,
      "Parent",
      `claude-${id}`,
      projectRoot,
      "claude",
      "sonnet",
      0,
      "prompt",
      "proj1",
      null,
      null,
      null,
      null,
      null,
      settingsFile,
      null,
      null
    );
  return id;
}

let fixtureRoot = "";
let projectRoot = "";
let kimiPath = "";

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  holder.db = memory;
});

beforeEach(() => {
  vi.clearAllMocks();
  holder.db.exec(
    "DELETE FROM session_deletion_tombstones; DELETE FROM sessions; DELETE FROM worktrees; DELETE FROM projects;"
  );

  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-session-settings-"));
  projectRoot = path.join(fixtureRoot, "project");
  holder.claudeDir = path.join(fixtureRoot, "claude");
  for (const dir of [projectRoot, holder.claudeDir]) {
    mkdirSync(dir);
  }
  kimiPath = path.join(holder.claudeDir, KIMI_FILE);
  writeFileSync(kimiPath, "{}");
  writeFileSync(path.join(holder.claudeDir, CONFIG_FILE), "{}");
  writeFileSync(path.join(holder.claudeDir, "providers.json"), "{}");

  queries.createProject(holder.db).run("proj1", "Project", projectRoot);
});

afterEach(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("POST /api/sessions settingsFile", () => {
  it.each([
    ["absent", undefined],
    ["null", null],
    ["empty", ""],
    ["whitespace", "   "],
    ['"settings.json"', "settings.json"],
  ])(
    "stores no settings file for the default (%s), with no settings.json on disk",
    async (_label, settingsFile) => {
      const response = await createSession(
        request(createBody({ settingsFile }))
      );
      expect(response.status).toBe(201);
      const { session } = (await response.json()) as { session: Session };
      expect(session.settings_file).toBeNull();
      expect(storedSettingsFile(session.id)).toBeNull();
    }
  );

  it("keeps the default flag-free when ~/.claude/settings.json exists", async () => {
    writeFileSync(path.join(holder.claudeDir, "settings.json"), "{}");
    const response = await createSession(
      request(createBody({ settingsFile: "settings.json" }))
    );
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: Session };
    expect(storedSettingsFile(session.id)).toBeNull();
  });

  it("stores the resolved absolute path of an existing settings file", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: KIMI_FILE }))
    );
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: Session };
    expect(session.settings_file).toBe(kimiPath);
  });

  it("accepts a config-named file the same way", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: CONFIG_FILE }))
    );
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: Session };
    expect(session.settings_file).toBe(
      path.join(holder.claudeDir, CONFIG_FILE)
    );
  });

  it("ignores spaces around the file name", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: `  ${KIMI_FILE}  ` }))
    );
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: Session };
    expect(storedSettingsFile(session.id)).toBe(kimiPath);
  });

  it.each([
    ["a parent-folder escape", "../settings-kimi.json"],
    ["a subfolder", "sub/settings-kimi.json"],
    ["a hidden file", ".claude/settings-kimi.json"],
    ["a hidden name", ".settings.json"],
    ["a name without 'settings' or 'config'", "kimi.json"],
    ["another JSON store that is not a settings file", "providers.json"],
    ["another extension", "settings-kimi.txt"],
    ["shell characters", "settings-kimi.json;echo pwned"],
    ["a very long name", `settings-${"a".repeat(70)}.json`],
    ["a very long config name", `config-${"a".repeat(70)}.json`],
  ])("rejects %s as a settings file name", async (_label, settingsFile) => {
    const response = await createSession(request(createBody({ settingsFile })));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      INVALID_NAME_ERROR
    );
    expect(sessionCount()).toBe(0);
  });

  it("rejects a backslash path to a config-named file", async () => {
    const settingsFile = ["..", CONFIG_FILE].join(String.fromCharCode(92));
    const response = await createSession(request(createBody({ settingsFile })));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      INVALID_NAME_ERROR
    );
    expect(sessionCount()).toBe(0);
  });

  it("rejects even the real absolute path of an existing file", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: kimiPath }))
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      INVALID_NAME_ERROR
    );
    expect(sessionCount()).toBe(0);
  });

  it("rejects a valid name whose file is missing", async () => {
    const response = await createSession(
      request(createBody({ settingsFile: MISSING_FILE }))
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      `Settings file not found in ${holder.claudeDir}: ${MISSING_FILE}`
    );
    expect(sessionCount()).toBe(0);
  });

  it("rejects a folder named like a settings file", async () => {
    mkdirSync(path.join(holder.claudeDir, "settings-folder.json"));
    const response = await createSession(
      request(createBody({ settingsFile: "settings-folder.json" }))
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      `Settings file not found in ${holder.claudeDir}: settings-folder.json`
    );
    expect(sessionCount()).toBe(0);
  });

  it("rejects a name that is a link, and never stores where it points", async () => {
    const target = path.join(fixtureRoot, "linked");
    mkdirSync(target);
    writeFileSync(path.join(target, CONFIG_FILE), "{}");
    symlinkSync(
      target,
      path.join(holder.claudeDir, "configs-linked.json"),
      DIR_LINK
    );

    const response = await createSession(
      request(createBody({ settingsFile: "configs-linked.json" }))
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      `Settings file not found in ${holder.claudeDir}: configs-linked.json`
    );
    expect(sessionCount()).toBe(0);
  });

  it.each([
    ["a number", 42],
    ["a boolean", true],
    ["an object", { name: KIMI_FILE }],
    ["an array", [KIMI_FILE]],
  ])("rejects %s", async (_label, settingsFile) => {
    const response = await createSession(request(createBody({ settingsFile })));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      "settingsFile must be a string"
    );
    expect(sessionCount()).toBe(0);
  });

  it("rejects the settings file before creating a worktree", async () => {
    const response = await createSession(
      request(
        createBody({
          useWorktree: true,
          featureName: "risky",
          baseBranch: "main",
          settingsFile: "../settings-kimi.json",
        })
      )
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      INVALID_NAME_ERROR
    );
    expect(mocks.createWorktree).not.toHaveBeenCalled();
    expect(sessionCount()).toBe(0);
  });
});

describe("POST /api/sessions settingsFile for another agent", () => {
  it("rejects a custom settings file", async () => {
    const response = await createSession(
      request(createBody({ agentType: "codex", settingsFile: KIMI_FILE }))
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      "settingsFile is only supported for Claude Code"
    );
    expect(sessionCount()).toBe(0);
  });

  it.each([null, "", "settings.json"])(
    "accepts the default (%s)",
    async (settingsFile) => {
      const response = await createSession(
        request(createBody({ agentType: "codex", settingsFile }))
      );
      expect(response.status).toBe(201);
      const { session } = (await response.json()) as { session: Session };
      expect(session.agent_type).toBe("codex");
      expect(storedSettingsFile(session.id)).toBeNull();
    }
  );
});

describe("fork route keeps the parent's settings file", () => {
  it("a plain fork copies it", async () => {
    const parentId = insertParent(kimiPath);
    const response = await forkSession(request({}) as never, {
      params: Promise.resolve({ id: parentId }),
    });
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: Session };
    expect(session.parent_session_id).toBe(parentId);
    expect(session.settings_file).toBe(kimiPath);
    expect(storedSettingsFile(session.id)).toBe(kimiPath);
  });

  it("a config-named file rides along a plain fork", async () => {
    const configPath = path.join(holder.claudeDir, CONFIG_FILE);
    const parentId = insertParent(configPath);
    const response = await forkSession(request({}) as never, {
      params: Promise.resolve({ id: parentId }),
    });
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: Session };
    expect(session.settings_file).toBe(configPath);
  });

  it("keeps every fork on the default settings when the parent is", async () => {
    const parentId = insertParent(null);
    const response = await forkSession(request({}) as never, {
      params: Promise.resolve({ id: parentId }),
    });
    expect(response.status).toBe(201);
    const { session } = (await response.json()) as { session: Session };
    expect(session.settings_file).toBeNull();
  });
});
