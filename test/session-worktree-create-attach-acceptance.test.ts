/**
 * Real-Git acceptance coverage for the remaining sub-claims of:
 * - Session creation service and fail-closed worktrees
 * - Existing worktree attach (`owned = 0`)
 *
 * Real `git` in throwaway temp repos/worktrees with an empty isolated
 * `core.hooksPath`, empty `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM=1`,
 * `GIT_TERMINAL_PROMPT=0` and a temp `HOME`/`USERPROFILE` so Stoa's worktrees
 * root (`~/.stoa/worktrees`) never touches a developer's home directory.
 * Structured argv only (`execFileSync` with `shell: false`, `runGit` wrapper).
 *
 * Only `SessionBackend` creation and the PTY registry spawners are mocked so
 * backend spawns can be counted and NEVER launch a real shell/agent binary.
 * `runGit` delegates to real git for every call except explicitly injected
 * `git worktree add` exit failures.
 */
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { rm } from "fs/promises";
import path from "path";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { isWindows, tmpDir } from "@/lib/platform";
import { createSchema } from "@/lib/db/schema";
import type { Session, Worktree } from "@/lib/db/types";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
}));

const backendSpies = vi.hoisted(() => ({
  create: vi.fn(async () => {}),
}));

const ptyReg = vi.hoisted(() => {
  const sessions = new Map<string, Record<string, unknown>>();
  const makeFakeSession = (key: string, cwd: string) => ({
    key,
    cwd,
    alive: true,
    dying: false,
    subscribeWithSnapshot: async () => ({
      snapshot: "CANARY_WORKTREE_SNAPSHOT\n",
      unsubscribe: () => {},
    }),
    addClient: () => 1,
    removeClient: () => {},
    resizeClient: () => {},
    capture: () => "CANARY_WORKTREE_SNAPSHOT\n",
    write: () => {},
  });
  const spawnSession = vi.fn(
    (key: string, spec: { binary?: string; args?: string[]; cwd?: string }) => {
      const s = makeFakeSession(key, spec.cwd ?? process.cwd());
      sessions.set(key, s);
      return s;
    }
  );
  const spawnShellSession = vi.fn((key: string, cwd: string) => {
    const s = makeFakeSession(key, cwd);
    sessions.set(key, s);
    return s;
  });
  return {
    sessions,
    makeFakeSession,
    spawnSession,
    spawnShellSession,
  };
});

const gitControl = vi.hoisted(() => ({
  worktreeAddMode: "off" as "off" | "fail-only" | "succeed-then-fail",
  succeedThenFailBudget: 0,
  succeedThenFailHits: 0,
  calls: [] as Array<{ cwd: string; args: string[] }>,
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

vi.mock("@/lib/session-backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session-backend")>();
  return {
    ...actual,
    getSessionBackend: () => ({ create: backendSpies.create }),
  };
});

vi.mock("@/lib/session-backend/pty/registry", () => ({
  getSession: (key: string) => ptyReg.sessions.get(key),
  hasSession: (key: string) => ptyReg.sessions.has(key),
  listSessions: () => [...ptyReg.sessions.values()],
  spawnSession: ptyReg.spawnSession,
  spawnShellSession: ptyReg.spawnShellSession,
  killSessionAndWait: async (key: string) => {
    ptyReg.sessions.delete(key);
  },
  renameSession: () => true,
}));

vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  return {
    ...actual,
    runGit: async (
      cwd: string,
      args: string[],
      timeout?: number,
      maxBuffer?: number,
      env?: Record<string, string>
    ) => {
      gitControl.calls.push({ cwd, args: [...args] });
      if (
        args[0] === "worktree" &&
        args[1] === "add" &&
        gitControl.worktreeAddMode !== "off"
      ) {
        if (gitControl.worktreeAddMode === "fail-only") {
          throw Object.assign(
            new Error("injected git worktree add non-zero exit (code 128)"),
            { code: 128 }
          );
        }
        // succeed-then-fail: run real git first; only once it actually created
        // the worktree on disk and in git registration, report non-zero exit.
        const result = await actual.runGit(
          cwd,
          args,
          timeout ?? 30000,
          maxBuffer,
          env
        );
        if (gitControl.succeedThenFailBudget > 0) {
          gitControl.succeedThenFailBudget -= 1;
          gitControl.succeedThenFailHits += 1;
          throw Object.assign(
            new Error("injected git worktree add non-zero exit after creation"),
            { code: 1 }
          );
        }
        return result;
      }
      return actual.runGit(cwd, args, timeout ?? 30000, maxBuffer, env);
    },
  };
});

type WtLib = typeof import("@/lib/worktrees");
type SessionServiceMod = typeof import("@/lib/session-service");
type SessionsRouteMod = typeof import("@/app/api/sessions/route");
type ProjectsRouteMod = typeof import("@/app/api/projects/route");
type AttachSessionMod =
  typeof import("@/lib/session-backend/pty/attach-session");
type TransportMod = typeof import("@/lib/session-backend/pty/transport");
type RouteAccessMod = typeof import("@/lib/session-route-access");

let wtLib: WtLib;
let sessionService: SessionServiceMod;
let sessionsRoute: SessionsRouteMod;
let projectsRoute: ProjectsRouteMod;
let AttachSessionCls: AttachSessionMod["AttachSession"];
let transportMod: TransportMod;
let routeAccess: RouteAccessMod;

const originalEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
};

let rootBase = "";
let fakeHome = "";
let emptyHooksDir = "";
let gitConfigGlobalFile = "";
let caseDir = "";
let sourceRepo = "";
let createdLinks: string[] = [];

let transportSpawnSpy: ReturnType<typeof vi.spyOn>;
let transportAttachStreamSpy: ReturnType<typeof vi.spyOn>;

function gitOut(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: isWindows,
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: gitConfigGlobalFile,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

function sameCanonical(a: string, b: string): boolean {
  const ra = realpathSync(a);
  const rb = realpathSync(b);
  return isWindows ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function makeGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  gitOut(dir, ["init", "-b", "main"]);
  gitOut(dir, ["config", "user.name", "Stoa Acceptance"]);
  gitOut(dir, ["config", "user.email", "stoa-acceptance@example.invalid"]);
  gitOut(dir, ["config", "commit.gpgsign", "false"]);
  gitOut(dir, ["config", "core.autocrlf", "false"]);
  gitOut(dir, ["config", "core.hooksPath", emptyHooksDir.replace(/\\/g, "/")]);
  writeFileSync(
    path.join(dir, "canary-base.txt"),
    "canary base content\n",
    "utf8"
  );
  writeFileSync(path.join(dir, ".gitignore"), "*.log\n", "utf8");
  mkdirSync(path.join(dir, "sub"), { recursive: true });
  writeFileSync(path.join(dir, "sub", "keep.txt"), "sub keep\n", "utf8");
  gitOut(dir, ["add", "-A"]);
  gitOut(dir, ["commit", "-q", "-m", "canary base commit"]);
  return realpathSync(dir);
}

function req(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method,
    ...(body !== undefined
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
}

async function postSessions(
  body: unknown
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await sessionsRoute.POST(req("/api/sessions", "POST", body));
  return { status: res.status, body: await res.json() };
}

async function getSessions(): Promise<Session[]> {
  const res = await sessionsRoute.GET();
  expect(res.status).toBe(200);
  const body = (await res.json()) as { sessions: Session[] };
  return body.sessions;
}

async function getProjects(): Promise<Array<{ id: string }>> {
  const res = await projectsRoute.GET();
  expect(res.status).toBe(200);
  const body = (await res.json()) as { projects: Array<{ id: string }> };
  return body.projects;
}

async function postProject(
  directory: string
): Promise<{ status: number; id?: string }> {
  const res = await projectsRoute.POST(
    req("/api/projects", "POST", {
      name: path.basename(directory),
      directory,
    })
  );
  const body = (await res.json()) as { project?: { id: string } };
  return { status: res.status, id: body.project?.id };
}

function worktreeRows(): Worktree[] {
  return holder.db.prepare("SELECT * FROM worktrees").all() as Worktree[];
}

function wtRootEntries(): string[] {
  const wtRoot = wtLib.getWorktreesDir();
  return existsSync(wtRoot) ? readdirSync(wtRoot).sort() : [];
}

function sessionCountSql(): number {
  return (
    holder.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as {
      n: number;
    }
  ).n;
}

function projectIdSql(id: string): string | null {
  const row = holder.db
    .prepare("SELECT project_id FROM sessions WHERE id = ?")
    .get(id) as { project_id: string | null } | undefined;
  expect(row).toBeDefined();
  return row!.project_id;
}

function gitWorktreeListPaths(repo: string): string[] {
  return gitOut(repo, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length).trim());
}

function worktreeAddCalls(): string[][] {
  return gitControl.calls
    .filter((c) => c.args[0] === "worktree" && c.args[1] === "add")
    .map((c) => c.args);
}

function worktreeRemoveCalls(): string[][] {
  return gitControl.calls
    .filter((c) => c.args[0] === "worktree" && c.args[1] === "remove")
    .map((c) => c.args);
}

function commonDirCalls(): string[] {
  return gitControl.calls
    .filter((c) => c.args.includes("--git-common-dir"))
    .map((c) => c.cwd);
}

function expectNoBackendSpawns(): void {
  expect(backendSpies.create.mock.calls.length).toBe(0);
  expect(transportSpawnSpy.mock.calls.length).toBe(0);
  expect(transportAttachStreamSpy.mock.calls.length).toBe(0);
  expect(ptyReg.spawnSession.mock.calls.length).toBe(0);
  expect(ptyReg.spawnShellSession.mock.calls.length).toBe(0);
  expect(ptyReg.sessions.size).toBe(0);
}

function expectNoRemoveForce(removeCalls: string[][]): void {
  for (const argv of removeCalls) {
    expect(argv[0]).toBe("worktree");
    expect(argv[1]).toBe("remove");
    expect(argv).toContain("--");
    expect(argv).not.toContain("--force");
    expect(argv).not.toContain("-f");
  }
}

function makeJunctionOrDirSymlink(target: string, linkPath: string): void {
  symlinkSync(realpathSync(target), linkPath, isWindows ? "junction" : "dir");
  createdLinks.push(linkPath);
}

function addLinkedWorktree(
  repo: string,
  targetPath: string,
  branch: string
): string {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  gitOut(repo, ["worktree", "add", "-q", "-b", branch, targetPath, "main"]);
  expect(existsSync(targetPath)).toBe(true);
  expect(wtLib.getWorktreeRecordByPath(targetPath, holder.db)).toBeNull();
  return realpathSync(targetPath);
}

function expectSourceMainClean(): void {
  expect(gitOut(sourceRepo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(
    "main"
  );
  expect(gitOut(sourceRepo, ["status", "--porcelain"])).toBe("");
  expect(readFileSync(path.join(sourceRepo, "canary-base.txt"), "utf8")).toBe(
    "canary base content\n"
  );
}

/** Mirror server.ts `/ws/terminal` "attach" dispatch over a real AttachSession. */
async function wsTerminalAttach(frame: {
  key: string;
  spawn?: { binary?: string; args?: string[]; cwd?: string };
  observer?: boolean;
  cols?: number;
  rows?: number;
}): Promise<{
  events: Array<{ type: string; data?: unknown }>;
  detach: () => void;
}> {
  const events: Array<{ type: string; data?: unknown }> = [];
  const stored = (await getSessions()) as Session[];
  // Same generic-key guard server.ts runs before activeSession.attach.
  expect(
    routeAccess.genericBackendKeyAccessFailure(stored, frame.key)
  ).toBeNull();
  const transport = new transportMod.LocalTransport();
  const active = new AttachSessionCls(
    transport,
    {
      output: (data) => events.push({ type: "output", data }),
      exit: (code) => events.push({ type: "exit", data: code }),
      error: (message) => events.push({ type: "error", data: message }),
      reset: () => events.push({ type: "reset" }),
    },
    () => false
  );
  await active.attach(
    frame.key,
    frame.spawn,
    frame.observer,
    frame.cols,
    frame.rows
  );
  return { events, detach: () => active.detach() };
}

beforeAll(async () => {
  rootBase = realpathSync(
    mkdtempSync(path.join(realpathSync(tmpDir()), "stoa-wt-ca-suite-"))
  );
  fakeHome = path.join(rootBase, "home");
  emptyHooksDir = path.join(rootBase, "empty-hooks");
  gitConfigGlobalFile = path.join(rootBase, "empty-gitconfig");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(emptyHooksDir, { recursive: true });
  writeFileSync(gitConfigGlobalFile, "", "utf8");
  expect(readdirSync(emptyHooksDir)).toEqual([]);

  // Must precede importing lib/worktrees (WORKTREES_DIR is fixed at load time).
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.GIT_CONFIG_GLOBAL = gitConfigGlobalFile;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";

  wtLib = await import("@/lib/worktrees");
  sessionService = await import("@/lib/session-service");
  sessionsRoute = await import("@/app/api/sessions/route");
  projectsRoute = await import("@/app/api/projects/route");
  AttachSessionCls = (await import("@/lib/session-backend/pty/attach-session"))
    .AttachSession;
  transportMod = await import("@/lib/session-backend/pty/transport");
  routeAccess = await import("@/lib/session-route-access");

  const expectedWtRoot = path.resolve(fakeHome, ".stoa", "worktrees");
  if (path.resolve(wtLib.getWorktreesDir()) !== expectedWtRoot) {
    throw new Error(
      `Refusing worktree tests outside temp home: ${wtLib.getWorktreesDir()} !== ${expectedWtRoot}`
    );
  }
}, 60_000);

beforeEach(async () => {
  if (holder.db) {
    try {
      holder.db.close();
    } catch {
      // already closed
    }
  }
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  createSchema(db);
  holder.db = db;

  gitControl.worktreeAddMode = "off";
  gitControl.succeedThenFailBudget = 0;
  gitControl.succeedThenFailHits = 0;
  gitControl.calls.length = 0;
  backendSpies.create.mockClear();
  ptyReg.sessions.clear();
  ptyReg.spawnSession.mockClear();
  ptyReg.spawnShellSession.mockClear();
  createdLinks = [];

  transportSpawnSpy = vi.spyOn(transportMod.LocalTransport.prototype, "spawn");
  transportAttachStreamSpy = vi.spyOn(
    transportMod.LocalTransport.prototype,
    "attachStream"
  );

  caseDir = realpathSync(mkdtempSync(path.join(rootBase, "case-")));
  sourceRepo = makeGitRepo(path.join(caseDir, "source-repo"));
  expect(gitOut(sourceRepo, ["status", "--porcelain"])).toBe("");
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  gitControl.worktreeAddMode = "off";
  gitControl.succeedThenFailBudget = 0;
  try {
    holder.db?.close();
  } catch {
    // already closed
  }
  for (const link of createdLinks) {
    try {
      unlinkSync(link);
    } catch {
      // best-effort link cleanup before deleting targets
    }
  }
  createdLinks = [];
  if (caseDir) {
    await rm(caseDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, 60_000);

afterAll(async () => {
  try {
    holder.db?.close();
  } catch {
    // already closed
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (rootBase) {
    await rm(rootBase, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, 60_000);

describe("session creation service and fail-closed worktrees", () => {
  it("creates shell+worktree with owned=1, worktree_id, worktree cwd and no POST backend spawn; /ws/terminal attach spawns with worktree cwd", async () => {
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    const projectsBefore = (await getProjects()).length;
    const sessionsBefore = (await getSessions()).length;

    const res = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      useWorktree: true,
      featureName: "canary",
    });
    expect(res.status).toBe(201);
    const session = res.body.session as Session;
    expect(session.agent_type).toBe("shell");
    expect(session.worktree_id).toBeTruthy();
    expect(session.worktree_path).toBeTruthy();
    expect(session.project_id).toBeNull();
    expect(projectIdSql(session.id)).toBeNull();
    expect(session.working_directory).not.toBe(sourceRepo);
    expect(
      sameCanonical(session.working_directory, session.worktree_path!)
    ).toBe(true);
    expect(sameCanonical(session.working_directory, sourceRepo)).toBe(false);
    expect(isInside(session.working_directory, wtLib.getWorktreesDir())).toBe(
      true
    );

    const wtRow = holder.db
      .prepare("SELECT * FROM worktrees WHERE id = ?")
      .get(session.worktree_id!) as Worktree;
    expect(wtRow).toBeDefined();
    expect(wtRow.owned).toBe(1);
    expect(wtRow.base_branch).toBe("main");
    expect(wtRow.branch_name).toBe(session.branch_name);
    expect(sameCanonical(wtRow.path, session.worktree_path!)).toBe(true);
    expect(worktreeRows()).toHaveLength(1);

    // `GET /api/sessions` reflects the persisted row; DB and git agree.
    const listed = await getSessions();
    expect(listed.length).toBe(sessionsBefore + 1);
    expect(listed[0].worktree_id).toBe(session.worktree_id);
    expectSourceMainClean();
    expect(gitOut(sourceRepo, ["check-ignore", "canary.log"]).trim()).toBe(
      "canary.log"
    );
    expect(
      gitOut(session.worktree_path!, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]).trim()
    ).toBe("feature/canary");
    expect(
      existsSync(path.join(session.worktree_path!, "canary-base.txt"))
    ).toBe(true);

    // POST / createSession writes rows only: zero backend spawns.
    expectNoBackendSpawns();

    // Unit-level createSession service assertion as well.
    const direct = await sessionService.createSession({
      agentType: "shell",
      workingDirectory: sourceRepo,
      useWorktree: true,
      featureName: "direct-service",
    });
    expect(direct.session.worktree_id).toBeTruthy();
    const directWtRow = holder.db
      .prepare("SELECT * FROM worktrees WHERE id = ?")
      .get(direct.session.worktree_id!) as Worktree;
    expect(directWtRow.owned).toBe(1);
    expect(
      sameCanonical(
        direct.session.working_directory,
        direct.session.worktree_path!
      )
    ).toBe(true);
    expectNoBackendSpawns();

    // Following `/ws/terminal` `attach` with `spawn` starts the backend in the
    // session's worktree cwd (real AttachSession + real LocalTransport over
    // mocked PTY registry spawners â€” no node-pty or real shell runs).
    const key = session.tmux_name!;
    expect(key).toBeTruthy();
    const attached = await wsTerminalAttach({
      key,
      spawn: { binary: "", args: [], cwd: session.working_directory },
      cols: 80,
      rows: 24,
    });
    try {
      expect(ptyReg.spawnShellSession.mock.calls.length).toBe(1);
      const [spawnKey, spawnCwd] = ptyReg.spawnShellSession.mock.calls[0];
      expect(spawnKey).toBe(key);
      expect(sameCanonical(spawnCwd as string, session.working_directory)).toBe(
        true
      );
      expect(sameCanonical(spawnCwd as string, sourceRepo)).toBe(false);
      expect(attached.events.some((e) => e.type === "reset")).toBe(true);
      expect(attached.events.some((e) => e.type === "error")).toBe(false);
    } finally {
      attached.detach();
    }

    // Mocked binary spawn (never executed) also receives the worktree cwd.
    const directAttached = await wsTerminalAttach({
      key: direct.session.tmux_name!,
      spawn: {
        binary: process.execPath,
        args: ["-e", "process.stdout.write('ok')"],
        cwd: direct.session.worktree_path!,
      },
      cols: 80,
      rows: 24,
    });
    try {
      expect(ptyReg.spawnSession.mock.calls.length).toBe(1);
      const [, spec] = ptyReg.spawnSession.mock.calls[0];
      expect(spec.binary).toBe(process.execPath);
      expect(spec.args).toEqual(["-e", "process.stdout.write('ok')"]);
      expect(sameCanonical(spec.cwd!, direct.session.worktree_path!)).toBe(
        true
      );
      expect(sameCanonical(spec.cwd!, sourceRepo)).toBe(false);
      expect(directAttached.events.some((e) => e.type === "error")).toBe(false);
    } finally {
      directAttached.detach();
    }
    expect(backendSpies.create.mock.calls.length).toBe(0);
    expect(projectsBefore).toBe(1);
    expect((await getProjects()).length).toBe(projectsBefore);
  }, 60_000);

  it("creates shell+worktree with explicit projectId bound to worktree cwd and owned=1 row", async () => {
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    const res = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: sourceRepo,
      useWorktree: true,
      featureName: "scoped-shell",
    });
    expect(res.status).toBe(201);
    const session = res.body.session as Session;
    expect(session.agent_type).toBe("shell");
    expect(session.project_id).toBe(proj.id);
    expect(session.worktree_id).toBeTruthy();
    expect(
      sameCanonical(session.working_directory, session.worktree_path!)
    ).toBe(true);
    expect(sameCanonical(session.working_directory, sourceRepo)).toBe(false);
    const wtRow = holder.db
      .prepare("SELECT * FROM worktrees WHERE id = ?")
      .get(session.worktree_id!) as Worktree;
    expect(wtRow.owned).toBe(1);
    expect(wtRow.project_id).toBe(proj.id);
    expectSourceMainClean();
    expectNoBackendSpawns();
  }, 60_000);

  it("creates unscoped non-worktree shell in a project folder with project_id null and cwd untouched", async () => {
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    const projectsBefore = (await getProjects()).length;
    const subDir = path.join(sourceRepo, "sub");

    const resSub = await postSessions({
      agentType: "shell",
      workingDirectory: subDir,
    });
    expect(resSub.status).toBe(201);
    const subSession = resSub.body.session as Session;
    expect(subSession.agent_type).toBe("shell");
    expect(subSession.project_id).toBeNull();
    expect(projectIdSql(subSession.id)).toBeNull();
    expect(sameCanonical(subSession.working_directory, subDir)).toBe(true);
    expect(sameCanonical(subSession.working_directory, sourceRepo)).toBe(false);
    expect(subSession.worktree_id).toBeNull();
    expect(subSession.worktree_path).toBeNull();

    const resRoot = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
    });
    expect(resRoot.status).toBe(201);
    const rootSession = resRoot.body.session as Session;
    expect(rootSession.project_id).toBeNull();
    expect(projectIdSql(rootSession.id)).toBeNull();
    expect(sameCanonical(rootSession.working_directory, sourceRepo)).toBe(true);

    expect((await getProjects()).length).toBe(projectsBefore);
    expect(worktreeRows()).toEqual([]);
    expectSourceMainClean();
    expectNoBackendSpawns();
  }, 60_000);

  it("refuses nonexistent baseBranch with 400 via real git failure, zero spawns and clean state", async () => {
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    const wtEntriesBefore = wtRootEntries();
    const sessionsBefore = (await getSessions()).length;

    const res = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: sourceRepo,
      useWorktree: true,
      featureName: "nonexistent-base",
      baseBranch: "does-not-exist-base-branch-xyz",
    });
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(worktreeAddCalls().length).toBeGreaterThanOrEqual(3);
    expect(worktreeRemoveCalls()).toEqual([]);
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);
    expect(wtRootEntries()).toEqual(wtEntriesBefore);
    expect(gitWorktreeListPaths(sourceRepo)).toHaveLength(1);
    expect(
      gitOut(sourceRepo, [
        "branch",
        "--list",
        "feature/nonexistent-base",
      ]).trim()
    ).toBe("");
    expectSourceMainClean();
    expectNoBackendSpawns();
  }, 60_000);

  it("refuses unsafe option-shaped/NUL baseBranch before git worktree add and shell metachar baseBranch without injection", async () => {
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    const sessionsBefore = (await getSessions()).length;
    const wtEntriesBefore = wtRootEntries();

    for (const [index, baseBranch] of [
      "-D",
      "--detach",
      "-",
      "main\0evil",
    ].entries()) {
      const res = await postSessions({
        agentType: "shell",
        projectId: proj.id,
        workingDirectory: sourceRepo,
        useWorktree: true,
        featureName: `unsafe-${index}`,
        baseBranch,
      });
      expect(res.status).toBe(400);
    }
    // Refused at validation before any `git worktree add` runs.
    expect(worktreeAddCalls()).toEqual([]);
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(worktreeRows()).toEqual([]);
    expectNoBackendSpawns();

    // Metacharacters in a nonexistent ref reach git only as literal argv tokens
    // after `--` (`shell: false`) and never execute.
    for (const baseBranch of [
      "main$(touch PWNED_BASE)",
      "main;touch PWNED_BASE",
    ]) {
      const res = await postSessions({
        agentType: "shell",
        projectId: proj.id,
        workingDirectory: sourceRepo,
        useWorktree: true,
        featureName: "metachar-base",
        baseBranch,
      });
      expect(res.status).toBe(400);
    }
    for (const dir of [
      sourceRepo,
      caseDir,
      wtLib.getWorktreesDir(),
      process.cwd(),
    ]) {
      expect(existsSync(path.join(dir, "PWNED_BASE"))).toBe(false);
    }
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);
    expect(wtRootEntries()).toEqual(wtEntriesBefore);
    expect(gitWorktreeListPaths(sourceRepo)).toHaveLength(1);
    expectSourceMainClean();
    expectNoBackendSpawns();
  }, 60_000);

  it("fails closed with zero source-checkout spawns on injected git worktree add non-zero exit", async () => {
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    gitControl.worktreeAddMode = "fail-only";
    const sessionsBefore = (await getSessions()).length;
    const wtEntriesBefore = wtRootEntries();
    const expectedWtPath = wtLib.worktreePathForFeature(
      sourceRepo,
      "wt-add-fail"
    );

    const res = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: sourceRepo,
      useWorktree: true,
      featureName: "wt-add-fail",
    });
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    // All three ref formats were attempted via structured argv and failed.
    expect(worktreeAddCalls()).toHaveLength(3);
    for (const argv of worktreeAddCalls()) {
      expect(argv.slice(0, 3)).toEqual(["worktree", "add", "-b"]);
      expect(argv).toContain("--");
    }
    expect(existsSync(expectedWtPath)).toBe(false);
    expect(wtRootEntries()).toEqual(wtEntriesBefore);
    expect(worktreeRows()).toEqual([]);
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(sessionCountSql()).toBe(0);
    expect(gitWorktreeListPaths(sourceRepo)).toHaveLength(1);
    expectSourceMainClean();
    expectNoBackendSpawns();
  }, 60_000);

  it("cleans up partial worktree dir and git registration when git worktree add fails after partial creation", async () => {
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    gitControl.worktreeAddMode = "succeed-then-fail";
    gitControl.succeedThenFailBudget = 1;
    gitControl.succeedThenFailHits = 0;
    const sessionsBefore = (await getSessions()).length;
    const wtEntriesBefore = wtRootEntries();
    const expectedWtPath = wtLib.worktreePathForFeature(
      sourceRepo,
      "wt-partial-fail"
    );

    const res = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: sourceRepo,
      useWorktree: true,
      featureName: "wt-partial-fail",
    });
    expect(res.status).toBe(400);
    // Proves real git actually created and registered the worktree before the
    // injected non-zero exit â€” cleanup below is not vacuous.
    expect(gitControl.succeedThenFailHits).toBe(1);
    expect(existsSync(expectedWtPath)).toBe(false);
    expect(wtRootEntries()).toEqual(wtEntriesBefore);
    const listed = gitWorktreeListPaths(sourceRepo);
    expect(listed).toHaveLength(1);
    expect(sameCanonical(listed[0], sourceRepo)).toBe(true);
    expect(worktreeRemoveCalls().length).toBeGreaterThanOrEqual(1);
    expectNoRemoveForce(worktreeRemoveCalls());
    expect(worktreeRows()).toEqual([]);
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(sessionCountSql()).toBe(0);
    expectSourceMainClean();
    expectNoBackendSpawns();
  }, 60_000);

  it("cleans up worktree dir and registration when the worktrees DB row INSERT throws", async () => {
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    holder.db.exec(`
      CREATE TRIGGER inject_wt_insert_fail
      BEFORE INSERT ON worktrees
      BEGIN
        SELECT RAISE(FAIL, 'injected worktrees insert failure');
      END;
    `);
    const sessionsBefore = (await getSessions()).length;
    const wtEntriesBefore = wtRootEntries();
    const expectedWtPath = wtLib.worktreePathForFeature(
      sourceRepo,
      "wt-db-fail"
    );

    const res = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: sourceRepo,
      useWorktree: true,
      featureName: "wt-db-fail",
    });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/Failed to create worktree/);
    // Real git created and registered the worktree first, then cleanup removed it.
    expect(worktreeAddCalls().length).toBeGreaterThanOrEqual(1);
    expect(worktreeRemoveCalls().length).toBeGreaterThanOrEqual(1);
    expectNoRemoveForce(worktreeRemoveCalls());
    expect(existsSync(expectedWtPath)).toBe(false);
    expect(wtRootEntries()).toEqual(wtEntriesBefore);
    const listed = gitWorktreeListPaths(sourceRepo);
    expect(listed).toHaveLength(1);
    expect(sameCanonical(listed[0], sourceRepo)).toBe(true);
    expect(worktreeRows()).toEqual([]);
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(sessionCountSql()).toBe(0);
    expectSourceMainClean();
    expectNoBackendSpawns();

    // Control: dropping the trigger lets an otherwise identical create succeed.
    holder.db.exec("DROP TRIGGER inject_wt_insert_fail");
    const okRes = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: sourceRepo,
      useWorktree: true,
      featureName: "wt-db-ok",
    });
    expect(okRes.status).toBe(201);
    expect(worktreeRows()).toHaveLength(1);
    expect(worktreeRows()[0].owned).toBe(1);
    expectNoBackendSpawns();
  }, 60_000);
});

describe("existing worktree attach (owned = 0)", () => {
  it("attaches a real worktree with no projectId as owned=0, project_id null and unchanged GET /api/projects count", async () => {
    const wtRoot = wtLib.getWorktreesDir();
    const wtPath = path.join(wtRoot, "linked-attach-one");
    addLinkedWorktree(sourceRepo, wtPath, "attach-branch");

    expect((await getProjects()).length).toBe(0);
    const res = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: wtPath,
    });
    expect(res.status).toBe(201);
    const session = res.body.session as Session;
    expect(session.agent_type).toBe("shell");
    expect(session.project_id).toBeNull();
    expect(projectIdSql(session.id)).toBeNull();
    expect(session.worktree_id).toBeTruthy();
    expect(sameCanonical(session.working_directory, wtPath)).toBe(true);
    expect(sameCanonical(session.worktree_path!, wtPath)).toBe(true);
    expect(session.branch_name).toBe("attach-branch");

    const rows = worktreeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].owned).toBe(0);
    expect(rows[0].id).toBe(session.worktree_id);
    expect(sameCanonical(rows[0].path, wtPath)).toBe(true);
    expect((await getProjects()).length).toBe(0);

    // Also unchanged project count (1) when a project is already registered.
    const proj = await postProject(sourceRepo);
    expect(proj.status).toBe(201);
    const wtPath2 = path.join(wtRoot, "linked-attach-two");
    addLinkedWorktree(sourceRepo, wtPath2, "attach-branch-two");
    const res2 = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: wtPath2,
    });
    expect(res2.status).toBe(201);
    const session2 = res2.body.session as Session;
    expect(session2.project_id).toBeNull();
    expect(sameCanonical(session2.working_directory, wtPath2)).toBe(true);
    expect(worktreeRows()).toHaveLength(2);
    expect(worktreeRows().every((r) => r.owned === 0)).toBe(true);
    expect((await getProjects()).length).toBe(1);
    expectNoBackendSpawns();
  }, 60_000);

  it("refuses attach without projectId or workingDirectory via ~-rooted repository resolution with 403 and zero spawns", async () => {
    const wtPath = addLinkedWorktree(
      sourceRepo,
      path.join(wtLib.getWorktreesDir(), "linked-no-project"),
      "attach-no-project-branch"
    );
    const sessionsBefore = (await getSessions()).length;

    // Omitting BOTH projectId and workingDirectory resolves repositoryRoot from "~".
    const res = await postSessions({
      agentType: "shell",
      existingWorktreePath: wtPath,
    });
    expect(res.status).toBe(403);
    expect(typeof res.body.error).toBe("string");
    expect(commonDirCalls().some((cwd) => sameCanonical(cwd, fakeHome))).toBe(
      true
    );
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);
    expectNoBackendSpawns();

    // With workingDirectory naming a non-repository folder, also refused 403.
    const plainDir = path.join(caseDir, "plain-non-repo");
    mkdirSync(plainDir, { recursive: true });
    const res2 = await postSessions({
      agentType: "shell",
      workingDirectory: plainDir,
      existingWorktreePath: wtPath,
    });
    expect(res2.status).toBe(403);
    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);
    expectNoBackendSpawns();
  }, 60_000);

  it("refuses blank, NUL, non-string, file and nonexistent existingWorktreePath with 400 before git and zero spawns", async () => {
    const realWt = addLinkedWorktree(
      sourceRepo,
      path.join(wtLib.getWorktreesDir(), "linked-valid-target"),
      "attach-valid-target"
    );
    const beforeCommonDirCalls = commonDirCalls().length;
    const filePath = path.join(sourceRepo, "canary-base.txt");
    expect(existsSync(filePath)).toBe(true);

    const badValues: unknown[] = [
      "",
      "   ",
      `${realWt}\0suffix`,
      { path: realWt },
      123,
      filePath,
      path.join(caseDir, "missing-dir-xyz"),
    ];
    for (const existingWorktreePath of badValues) {
      const res = await postSessions({
        agentType: "shell",
        workingDirectory: sourceRepo,
        existingWorktreePath,
      });
      expect(res.status).toBe(400);
    }
    expect(commonDirCalls().length).toBe(beforeCommonDirCalls);
    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);
    expect(existsSync(realWt)).toBe(true);
    expectNoBackendSpawns();
  }, 60_000);

  it("refuses source main checkout (including via junction/symlink) with 400 and zero spawns", async () => {
    const direct = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: sourceRepo,
    });
    expect(direct.status).toBe(400);

    const proj = await postProject(sourceRepo);
    const scoped = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: sourceRepo,
      existingWorktreePath: sourceRepo,
    });
    expect(scoped.status).toBe(400);

    const mainAlias = path.join(caseDir, "source-main-alias");
    makeJunctionOrDirSymlink(sourceRepo, mainAlias);
    const aliased = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: mainAlias,
    });
    expect(aliased.status).toBe(400);

    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);
    expectSourceMainClean();
    expectNoBackendSpawns();
  }, 60_000);

  it("refuses unregistered directories and a git worktree prune-removed directory with 403 and zero spawns", async () => {
    // Non-worktree subdir of the repo: same common dir, not in live worktree list.
    const subDir = path.join(sourceRepo, "sub");
    const unregSub = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: subDir,
    });
    expect(unregSub.status).toBe(403);

    // Standalone plain directory outside any git repository.
    const plainDir = path.join(caseDir, "standalone-plain-dir");
    mkdirSync(plainDir, { recursive: true });
    const unregPlain = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: plainDir,
    });
    expect(unregPlain.status).toBe(403);

    // Real linked worktree pruned from git registration while directory remains.
    const prunedWt = path.join(
      wtLib.getWorktreesDir(),
      "pruned-linked-worktree"
    );
    gitOut(sourceRepo, [
      "worktree",
      "add",
      "-q",
      "-b",
      "pruned-branch",
      prunedWt,
      "main",
    ]);
    expect(
      gitWorktreeListPaths(sourceRepo).some((p) => sameCanonical(p, prunedWt))
    ).toBe(true);
    unlinkSync(path.join(prunedWt, ".git"));
    gitOut(sourceRepo, ["worktree", "prune", "--expire=now"]);
    expect(
      gitWorktreeListPaths(sourceRepo).some((p) => sameCanonical(p, prunedWt))
    ).toBe(false);
    expect(existsSync(prunedWt)).toBe(true);

    const resPruned = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: prunedWt,
    });
    expect(resPruned.status).toBe(403);

    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);
    expectSourceMainClean();
    expectNoBackendSpawns();
  }, 60_000);

  it("refuses a worktree belonging to a different Git common dir with 403 and zero spawns", async () => {
    const otherRepo = makeGitRepo(path.join(caseDir, "other-repo"));
    // Even placed under Stoa's worktrees root, a foreign common dir is refused.
    const otherWt = addLinkedWorktree(
      otherRepo,
      path.join(wtLib.getWorktreesDir(), "foreign-common-dir-wt"),
      "foreign-wt-branch"
    );

    const res = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: otherWt,
    });
    expect(res.status).toBe(403);
    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);

    // And projectId selecting the foreign repo refuses our own worktree.
    const sourceWt = addLinkedWorktree(
      sourceRepo,
      path.join(wtLib.getWorktreesDir(), "source-repo-wt"),
      "source-wt-branch"
    );
    const foreignProj = await postProject(otherRepo);
    expect(foreignProj.status).toBe(201);
    const res2 = await postSessions({
      agentType: "shell",
      projectId: foreignProj.id,
      existingWorktreePath: sourceWt,
    });
    expect(res2.status).toBe(403);
    expect(sessionCountSql()).toBe(0);
    expect(worktreeRows()).toEqual([]);
    expectNoBackendSpawns();
  }, 60_000);

  it("refuses re-attaching a worktree already attached to an active session with 409 and zero spawns", async () => {
    const wtPath = path.join(wtLib.getWorktreesDir(), "already-attached-wt");
    addLinkedWorktree(sourceRepo, wtPath, "already-attached-branch");
    const body = {
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: wtPath,
    };

    const first = await postSessions({ ...body, name: "First attach" });
    expect(first.status).toBe(201);
    const second = await postSessions({ ...body, name: "Second attach" });
    expect(second.status).toBe(409);
    expect((await getSessions()).length).toBe(1);
    expect(sessionCountSql()).toBe(1);
    expectNoBackendSpawns();
  }, 60_000);

  it.each(["worktree_id", "worktree_path", "working_directory"] as const)(
    "refuses conflicting active session identity via %s with 409 and zero spawns",
    async (field) => {
      const wtPath = path.join(
        wtLib.getWorktreesDir(),
        `identity-conflict-${field}`
      );
      addLinkedWorktree(sourceRepo, wtPath, `identity-conflict-${field}`);
      const wtRow = wtLib.upsertWorktreeRecord(
        {
          path: wtPath,
          repositoryPath: sourceRepo,
          owned: false,
          branchName: `identity-conflict-${field}`,
        },
        holder.db
      );

      holder.db
        .prepare(
          `INSERT INTO sessions
            (id, name, working_directory, agent_type, worktree_id, worktree_path)
           VALUES (?, ?, ?, 'shell', ?, ?)`
        )
        .run(
          `pre-existing-${field}`,
          `Pre-existing ${field}`,
          field === "working_directory" ? wtRow.path : sourceRepo,
          field === "worktree_id" ? wtRow.id : null,
          field === "worktree_path" ? wtRow.path : null
        );

      const res = await postSessions({
        agentType: "shell",
        workingDirectory: sourceRepo,
        existingWorktreePath: wtPath,
      });
      expect(res.status).toBe(409);
      expect((await getSessions()).length).toBe(1);
      expect(sessionCountSql()).toBe(1);
      expectNoBackendSpawns();
    },
    60_000
  );

  it("attaches a canonical same-repo worktree outside Stoa's worktrees root as owned=0", async () => {
    const outsideWt = path.join(
      caseDir,
      "outside-stoa-root",
      "linked-external"
    );
    expect(isInside(outsideWt, wtLib.getWorktreesDir())).toBe(false);
    addLinkedWorktree(sourceRepo, outsideWt, "outside-stoa-branch");
    const projectsBefore = (await getProjects()).length;

    const res = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: outsideWt,
    });
    expect(res.status).toBe(201);
    const session = res.body.session as Session;
    expect(session.project_id).toBeNull();
    expect(session.worktree_id).toBeTruthy();
    expect(sameCanonical(session.working_directory, outsideWt)).toBe(true);
    expect(sameCanonical(session.worktree_path!, outsideWt)).toBe(true);

    const rows = worktreeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].owned).toBe(0);
    expect(rows[0].id).toBe(session.worktree_id);
    expect(sameCanonical(rows[0].path, outsideWt)).toBe(true);
    expect((await getProjects()).length).toBe(projectsBefore);
    expectNoBackendSpawns();
  }, 60_000);

  it("attaches a junction/symlink whose canonical target is a registered same-repo worktree as owned=0", async () => {
    // Target under Stoa's worktrees root (where createWorktree would own it):
    // attach still records owned=0 and canonicalizes the link target.
    const targetInRoot = path.join(
      wtLib.getWorktreesDir(),
      "link-target-in-stoa-root"
    );
    addLinkedWorktree(sourceRepo, targetInRoot, "link-target-root-branch");
    const linkInRoot = path.join(caseDir, "wt-junction-link-in-root");
    makeJunctionOrDirSymlink(targetInRoot, linkInRoot);

    const res1 = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: linkInRoot,
    });
    expect(res1.status).toBe(201);
    const session1 = res1.body.session as Session;
    expect(session1.project_id).toBeNull();
    expect(sameCanonical(session1.working_directory, targetInRoot)).toBe(true);
    expect(sameCanonical(session1.worktree_path!, targetInRoot)).toBe(true);

    const rows = worktreeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].owned).toBe(0);
    expect(sameCanonical(rows[0].path, targetInRoot)).toBe(true);

    // Target outside Stoa's worktrees root reached through a symlink/junction.
    const targetOutside = path.join(
      caseDir,
      "outside-link-target",
      "external-target-wt"
    );
    addLinkedWorktree(sourceRepo, targetOutside, "link-target-outside-branch");
    const linkOutside = path.join(caseDir, "wt-symlink-link-outside");
    makeJunctionOrDirSymlink(targetOutside, linkOutside);

    const res2 = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: linkOutside,
    });
    expect(res2.status).toBe(201);
    const session2 = res2.body.session as Session;
    expect(session2.project_id).toBeNull();
    expect(sameCanonical(session2.working_directory, targetOutside)).toBe(true);

    const rows2 = worktreeRows();
    expect(rows2).toHaveLength(2);
    expect(rows2.every((r) => r.owned === 0)).toBe(true);
    expect(
      rows2.map((r) => r.path).some((p) => sameCanonical(p, targetOutside))
    ).toBe(true);
    expectNoBackendSpawns();
  }, 60_000);

  it("never downgrades an already-registered owned=1 worktree row to 0 on attach", async () => {
    const info = await wtLib.createWorktree({
      projectPath: sourceRepo,
      featureName: "keep-owned",
      baseBranch: "main",
      db: holder.db,
    });
    expect(info.worktreeId).toBeTruthy();
    const beforeRow = wtLib.getWorktreeRecordById(info.worktreeId!, holder.db)!;
    expect(beforeRow.owned).toBe(1);
    expect(worktreeRows()).toHaveLength(1);

    const res = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: info.worktreePath,
    });
    expect(res.status).toBe(201);
    const session = res.body.session as Session;
    expect(session.worktree_id).toBe(info.worktreeId);

    const afterRows = worktreeRows();
    expect(afterRows).toHaveLength(1);
    expect(afterRows[0].id).toBe(info.worktreeId);
    expect(afterRows[0].owned).toBe(1);
    expect(sameCanonical(session.working_directory, info.worktreePath)).toBe(
      true
    );

    // A refused duplicate attach of the owned row also leaves owned=1 intact.
    const duplicate = await postSessions({
      agentType: "shell",
      workingDirectory: sourceRepo,
      existingWorktreePath: info.worktreePath,
    });
    expect(duplicate.status).toBe(409);
    expect(worktreeRows()).toHaveLength(1);
    expect(worktreeRows()[0].owned).toBe(1);
    expect(sessionCountSql()).toBe(1);
    expectNoBackendSpawns();
  }, 60_000);
});
