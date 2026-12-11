/**
 * OpenCode + FreeHand availability, prompt-gating, and host/delivery boundary
 * tests. Runs in the node environment (no jsdom / real agent binaries):
 *  - pure picker/reset/prompt decisions (lib/provider-availability.ts)
 *  - server host + dispatch gates (lib/providers/host-support.ts)
 *  - API route + executor enforcement (sessions, orchestrate/spawn, dispatch
 *    repos, projects PATCH, Command Stoa create_session, spawnWorker).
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
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { tmpDir } from "@/lib/platform";
import {
  freehandAvailabilityHint,
  launchPromptForAgent,
  shouldResetFreehandSelection,
} from "@/lib/provider-availability";
import {
  dispatchProviderError,
  isProviderSupportedOnHost,
  providerHostError,
} from "@/lib/providers/host-support";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  isWindows: true,
}));

const mocks = vi.hoisted(() => ({
  spawnWorker: vi.fn(),
}));

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return {
    ...actual,
    get isWindows() {
      return holder.isWindows;
    },
  };
});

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

vi.mock("@/lib/orchestration", () => ({
  spawnWorker: mocks.spawnWorker,
}));

import { queries, type Session } from "@/lib/db";
import { POST as createSession } from "@/app/api/sessions/route";
import { POST as orchestrateSpawn } from "@/app/api/orchestrate/spawn/route";
import { POST as createDispatchRepo } from "@/app/api/dispatch/repos/route";
import { PATCH as patchDispatchRepo } from "@/app/api/dispatch/repos/[id]/route";
import { PATCH as patchProject } from "@/app/api/projects/[id]/route";
import { executeCreateSession } from "@/lib/command/create-session";

function jsonRequest(url: string, body: unknown, method = "POST"): NextRequest {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

const PROJECT_ID = "proj_providers";
let fixtureRoot = "";
let projectRoot = "";

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

beforeEach(() => {
  holder.db.exec(
    "DELETE FROM sessions; DELETE FROM dispatch_repos; DELETE FROM projects;"
  );
  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-provider-gates-"));
  projectRoot = path.join(fixtureRoot, "project");
  mkdirSync(projectRoot, { recursive: true });
  queries
    .createProject(holder.db)
    .run(PROJECT_ID, "Providers", projectRoot, "claude", "sonnet", null, 1);
  holder.isWindows = true;
  vi.clearAllMocks();
});

afterEach(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("provider-availability — pure picker + prompt decisions", () => {
  it("describes each FreeHand probe state accurately", () => {
    expect(freehandAvailabilityHint("available")).toBe("");
    expect(freehandAvailabilityHint("loading")).toContain("checking");
    expect(freehandAvailabilityHint("windows")).toContain("native Windows");
    expect(freehandAvailabilityHint("windows")).toContain("WSL2");
    expect(freehandAvailabilityHint("error")).toContain("failed");
  });

  it("resets FreeHand to Claude ONLY on confirmed native Windows", () => {
    expect(shouldResetFreehandSelection("freehand", "loading")).toBe(false);
    expect(shouldResetFreehandSelection("freehand", "error")).toBe(false);
    expect(shouldResetFreehandSelection("freehand", "available")).toBe(false);
    expect(shouldResetFreehandSelection("freehand", "windows")).toBe(true);
    expect(shouldResetFreehandSelection("opencode", "windows")).toBe(false);
    expect(shouldResetFreehandSelection("claude", "windows")).toBe(false);
  });

  it("never submits a hidden launch prompt for FreeHand, and trims for others", () => {
    expect(launchPromptForAgent("freehand", "fix the bug")).toBeNull();
    expect(launchPromptForAgent("freehand", "   ")).toBeNull();
    expect(launchPromptForAgent("opencode", "  fix the bug  ")).toBe(
      "fix the bug"
    );
    expect(launchPromptForAgent("claude", "fix the bug")).toBe("fix the bug");
    expect(launchPromptForAgent("opencode", "   ")).toBeNull();
  });
});

describe("host-support — server host + dispatch gates", () => {
  it("supports FreeHand on POSIX but not native Windows", () => {
    expect(isProviderSupportedOnHost("freehand", true)).toBe(false);
    expect(isProviderSupportedOnHost("freehand", false)).toBe(true);
    expect(isProviderSupportedOnHost("opencode", true)).toBe(true);
    expect(providerHostError("freehand", true)).toContain("WSL2");
    expect(providerHostError("freehand", false)).toBeNull();
    expect(providerHostError("opencode", true)).toBeNull();
  });

  it("rejects FreeHand for Dispatch even on POSIX (no launch-prompt flag)", () => {
    expect(dispatchProviderError("freehand", false)).toContain("launch prompt");
    expect(dispatchProviderError("freehand", true)).toContain("WSL2");
    expect(dispatchProviderError("opencode", true)).toBeNull();
    expect(dispatchProviderError("claude", true)).toBeNull();
  });
});

describe("POST /api/sessions + POST /api/orchestrate/spawn host gate", () => {
  it("rejects FreeHand on native Windows with 400 and creates no session row", async () => {
    const res = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        agentType: "freehand",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("WSL2");
    expect(
      holder.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()
    ).toMatchObject({ n: 0 });
  });

  it("allows FreeHand on POSIX and OpenCode on native Windows", async () => {
    holder.isWindows = false;
    const posix = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        projectId: PROJECT_ID,
        agentType: "freehand",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    const posixBody = (await posix.json()) as {
      session: Session;
      error?: string;
    };
    expect(posix.status, posixBody.error).toBe(201);
    expect(posixBody.session).toMatchObject({
      agent_type: "freehand",
      model: "glm-5.4",
    });

    holder.isWindows = true;
    const win = await createSession(
      jsonRequest("http://stoa.local/api/sessions", {
        projectId: PROJECT_ID,
        agentType: "opencode",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    const winBody = (await win.json()) as { session: Session; error?: string };
    expect(win.status, winBody.error).toBe(201);
    // OpenCode picks its model in-session (/models), so Stoa records none.
    expect(winBody.session).toMatchObject({ agent_type: "opencode" });
    expect(winBody.session.model || null).toBeNull();
  });

  it("rejects FreeHand in orchestrate/spawn on native Windows before spawnWorker", async () => {
    const res = await orchestrateSpawn(
      jsonRequest("http://stoa.local/api/orchestrate/spawn", {
        conductorSessionId: "conductor-1",
        task: "do work",
        workingDirectory: projectRoot,
        agentType: "freehand",
      })
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("WSL2");
    expect(mocks.spawnWorker).not.toHaveBeenCalled();
  });
});

describe("Dispatch repos gate (POST + PATCH)", () => {
  const repoBody = {
    repoPath: "~/repos/app",
    repoSlug: "owner/app",
  };

  it("rejects FreeHand on POST even on POSIX, and accepts OpenCode", async () => {
    holder.isWindows = false;
    const rejected = await createDispatchRepo(
      jsonRequest("http://stoa.local/api/dispatch/repos", {
        ...repoBody,
        agentType: "freehand",
      })
    );
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as { error: string }).error).toContain(
      "launch prompt"
    );

    const accepted = await createDispatchRepo(
      jsonRequest("http://stoa.local/api/dispatch/repos", {
        ...repoBody,
        agentType: "opencode",
      })
    );
    expect(accepted.status).toBe(201);
    expect(
      ((await accepted.json()) as { repo: { agent_type: string } }).repo
        .agent_type
    ).toBe("opencode");
  });

  it("rejects switching an existing repo to FreeHand, but still allows non-agent edits", async () => {
    const created = await createDispatchRepo(
      jsonRequest("http://stoa.local/api/dispatch/repos", {
        ...repoBody,
        agentType: "opencode",
      })
    );
    const { repo } = (await created.json()) as { repo: { id: string } };
    const params = Promise.resolve({ id: repo.id });

    const rejected = await patchDispatchRepo(
      jsonRequest(
        `http://stoa.local/api/dispatch/repos/${repo.id}`,
        { agentType: "freehand" },
        "PATCH"
      ),
      { params }
    );
    expect(rejected.status).toBe(400);

    const quotaOnly = await patchDispatchRepo(
      jsonRequest(
        `http://stoa.local/api/dispatch/repos/${repo.id}`,
        { dailyQuota: 3 },
        "PATCH"
      ),
      { params }
    );
    expect(quotaOnly.status).toBe(200);
  });
});

describe("PATCH /api/projects/[id] agent validation", () => {
  it("accepts OpenCode and FreeHand project defaults and rejects unknown agents", async () => {
    const params = Promise.resolve({ id: PROJECT_ID });

    const bad = await patchProject(
      jsonRequest(
        `http://stoa.local/api/projects/${PROJECT_ID}`,
        { agentType: "not-an-agent" },
        "PATCH"
      ),
      { params }
    );
    expect(bad.status).toBe(400);

    const openCode = await patchProject(
      jsonRequest(
        `http://stoa.local/api/projects/${PROJECT_ID}`,
        { agentType: "opencode", defaultModel: "kimi/k3.1-pro" },
        "PATCH"
      ),
      { params }
    );
    expect(openCode.status).toBe(200);
    expect(
      ((await openCode.json()) as { project: { agent_type: string } }).project
        .agent_type
    ).toBe("opencode");

    const freehand = await patchProject(
      jsonRequest(
        `http://stoa.local/api/projects/${PROJECT_ID}`,
        { agentType: "freehand", defaultModel: "glm-5.4" },
        "PATCH"
      ),
      { params }
    );
    expect(freehand.status).toBe(200);
    expect(
      ((await freehand.json()) as { project: { agent_type: string } }).project
        .agent_type
    ).toBe("freehand");
  });
});

describe("Command Stoa + spawnWorker boundaries", () => {
  const resolvedProject = {
    id: PROJECT_ID,
    working_directory: projectRoot,
    default_model: "sonnet",
  };

  it("executeCreateSession blocks FreeHand on Windows before inserting a row", () => {
    expect(() =>
      executeCreateSession(
        { projectId: PROJECT_ID, agentType: "freehand" },
        resolvedProject
      )
    ).toThrow(/WSL2/);
    expect(
      holder.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()
    ).toMatchObject({ n: 0 });
  });

  it("executeCreateSession never returns a seed prompt for FreeHand on POSIX", () => {
    holder.isWindows = false;
    const created = executeCreateSession(
      {
        projectId: PROJECT_ID,
        agentType: "freehand",
        initialPrompt: "do not drop me silently",
      },
      resolvedProject
    );
    expect(created.initialPrompt).toBeUndefined();

    const openCode = executeCreateSession(
      {
        projectId: PROJECT_ID,
        agentType: "opencode",
        initialPrompt: "  fix the tests  ",
      },
      resolvedProject
    );
    expect(openCode.initialPrompt).toBe("fix the tests");
  });
});
