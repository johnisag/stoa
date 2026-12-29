/**
 * Real-Git acceptance coverage for the remaining sub-claims of:
 * - Session creation service and fail-closed worktrees
 * - Existing worktree attach (`owned = 0`)
 *
 * Real `git` in throwaway temp repos/worktrees with an empty isolated
 * `core.hooksPath`, empty `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM=1`,
 * `GIT_TERMINAL_PROMPT=0` and a temp `HOME`/`USERPROFILE` so Stoa's worktrees
 * root (`~/.stoa/worktrees`) never touches a developer's home directory.
 * Structured argv only (`execFile` with `shell: false`, `runGit` wrapper).
 *
 * Only `SessionBackend` creation and the PTY registry spawners are mocked so
 * backend spawns can be counted and NEVER launch a real shell/agent binary.
 * `runGit` delegates to real git for every call except explicitly injected
 * `git worktree add` exit failures.
 *
 * Speed notes (Windows git spawn costs ~120-180ms each):
 * - A template repo is built once in `beforeAll`; each test gets an independent
 *   copy via `fs.cpSync` (plain non-worktree repos are portable by copy).
 * - `gitControl` fault-injection state and `runGit` call logs, plus the DB handle
 *   and per-test directories, are scoped per test via `AsyncLocalStorage` (set by
 *   `aroundEach`) so `it.concurrent` tests cannot leak state into one another.
 * - Tests that assert whole-directory `wtRootEntries()` equality or global PTY
 *   spies stay sequential (Vitest runs sequential groups as barriers between
 *   concurrent groups); tests with disjoint worktree paths run concurrently.
 */
import { execFile } from "child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { rm } from "fs/promises";
import path from "path";
import { promisify } from "util";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  aroundEach,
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

const hoisted = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  type DbHandle = import("better-sqlite3").Database;
  interface GitState {
    worktreeAddMode: "off" | "fail-only" | "succeed-then-fail";
    succeedThenFailBudget: number;
    succeedThenFailHits: number;
    calls: Array<{ cwd: string; args: string[] }>;
  }
  interface TestStore {
    db: DbHandle;
    caseDir: string;
    sourceRepo: string;
    createdLinks: string[];
    git: GitState;
    ptySessions: Map<string, Record<string, unknown>>;
    ptySpawnSession: import("vitest").Mock<
      (
        key: string,
        spec: { binary?: string; args?: string[]; cwd?: string }
      ) => Record<string, unknown>
    >;
    ptySpawnShellSession: import("vitest").Mock<
      (key: string, cwd: string) => Record<string, unknown>
    >;
    backendCreate: ReturnType<typeof vi.fn>;
    transportSpawnCalls: unknown[][];
    transportAttachStreamCalls: unknown[][];
  }
  const makeGitState = (): GitState => ({
    worktreeAddMode: "off",
    succeedThenFailBudget: 0,
    succeedThenFailHits: 0,
    calls: [],
  });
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
  const makeStore = (): TestStore => {
    const ptySessions = new Map<string, Record<string, unknown>>();
    return {
      db: null as unknown as DbHandle,
      caseDir: "",
      sourceRepo: "",
      createdLinks: [],
      git: makeGitState(),
      ptySessions,
      ptySpawnSession: vi.fn(
        (
          key: string,
          spec: { binary?: string; args?: string[]; cwd?: string }
        ) => {
          const s = makeFakeSession(key, spec.cwd ?? process.cwd());
          ptySessions.set(key, s);
          return s;
        }
      ),
      ptySpawnShellSession: vi.fn((key: string, cwd: string) => {
        const s = makeFakeSession(key, cwd);
        ptySessions.set(key, s);
        return s;
      }),
      backendCreate: vi.fn(async () => {}),
      transportSpawnCalls: [],
      transportAttachStreamCalls: [],
    };
  };
  const fallbackStore = makeStore();
  const storage = new AsyncLocalStorage<TestStore>();
  const ctx = (): TestStore => storage.getStore() ?? fallbackStore;
  const holder = {
    get db(): DbHandle {
      return ctx().db;
    },
  };
  const gitControl: GitState = new Proxy({} as GitState, {
    get: (_t, prop) => Reflect.get(ctx().git, prop),
    set: (_t, prop, value) => Reflect.set(ctx().git, prop, value),
  });
  return { storage, makeStore, ctx, holder, gitControl };
});

const holder = hoisted.holder;
const gitControl = hoisted.gitControl;
const ctx = hoisted.ctx;

const backendSpies = {
  get create() {
    return ctx().backendCreate;
  },
};

const ptyReg = {
  get sessions() {
    return ctx().ptySessions;
  },
  get spawnSession() {
    return ctx().ptySpawnSession;
  },
  get spawnShellSession() {
    return ctx().ptySpawnShellSession;
  },
};

const transportSpawnSpy = {
  mock: {
    get calls() {
      return ctx().transportSpawnCalls;
    },
  },
};
const transportAttachStreamSpy = {
  mock: {
    get calls() {
      return ctx().transportAttachStreamCalls;
    },
  },
};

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
  getSession: (key: string) => ctx().ptySessions.get(key),
  hasSession: (key: string) => ctx().ptySessions.has(key),
  listSessions: () => [...ctx().ptySessions.values()],
  spawnSession: (
    key: string,
    spec: { binary?: string; args?: string[]; cwd?: string }
  ) => ctx().ptySpawnSession(key, spec),
  spawnShellSession: (key: string, cwd: string) =>
    ctx().ptySpawnShellSession(key, cwd),
  killSessionAndWait: async (key: string) => {
    ctx().ptySessions.delete(key);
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
let origLocalSpawn: InstanceType<TransportMod["LocalTransport"]>["spawn"];
let origLocalAttachStream: InstanceType<
  TransportMod["LocalTransport"]
>["attachStream"];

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
let templateRepo = "";
let templateHeadSha = "";
let wtTemplateAdminDir = "";
let wtTemplateLinkedDir = "";
let adminSeq = 0;
const completedCaseDirs: string[] = [];

const execFileAsync = promisify(execFile);

async function gitOutAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: isWindows,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: gitConfigGlobalFile,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

/** Pure-fs gitdir resolution for main checkouts (.git dir) and linked worktrees (gitfile). */
function resolveGitDir(repoDir: string): string {
  const dotGit = path.join(repoDir, ".git");
  if (statSync(dotGit).isDirectory()) return dotGit;
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
  if (!m) throw new Error(`Invalid gitfile: ${dotGit}`);
  return path.resolve(repoDir, m[1].trim());
}

/** Same value as `git rev-parse --abbrev-ref HEAD` for branch/detached HEAD, zero spawns. */
function readHeadBranch(repoDir: string): string {
  const head = readFileSync(
    path.join(resolveGitDir(repoDir), "HEAD"),
    "utf8"
  ).trim();
  if (head.startsWith("ref: ")) {
    const ref = head.slice(5).trim();
    return ref.startsWith("refs/heads/")
      ? ref.slice("refs/heads/".length)
      : ref;
  }
  return "HEAD";
}

/** Same result as `git branch --list <name>` (`""` when absent), zero spawns. */
function localBranchListLine(repoDir: string, branch: string): string {
  const gitDir = resolveGitDir(repoDir);
  if (existsSync(path.join(gitDir, "refs", "heads", branch))) return branch;
  const packedFile = path.join(gitDir, "packed-refs");
  if (existsSync(packedFile)) {
    const packed = readFileSync(packedFile, "utf8")
      .split(/\r?\n/)
      .some((line) => line.endsWith(` refs/heads/${branch}`));
    if (packed) return branch;
  }
  return "";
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

/** Build a clean template repo once (3 git spawns; config written via fs). */
async function makeGitRepo(dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  await gitOutAsync(dir, ["init", "-b", "main"]);
  const hooksPath = emptyHooksDir.replace(/\\/g, "/");
  const configFile = path.join(dir, ".git", "config");
  writeFileSync(
    configFile,
    readFileSync(configFile, "utf8") +
      [
        "[core]",
        "\tautocrlf = false",
        `\thooksPath = ${hooksPath}`,
        "[user]",
        "\tname = Stoa Acceptance",
        "\temail = stoa-acceptance@example.invalid",
        "[commit]",
        "\tgpgsign = false",
        "",
      ].join("\n"),
    "utf8"
  );
  writeFileSync(
    path.join(dir, "canary-base.txt"),
    "canary base content\n",
    "utf8"
  );
  writeFileSync(path.join(dir, ".gitignore"), "*.log\n", "utf8");
  mkdirSync(path.join(dir, "sub"), { recursive: true });
  writeFileSync(path.join(dir, "sub", "keep.txt"), "sub keep\n", "utf8");
  await gitOutAsync(dir, ["add", "-A"]);
  await gitOutAsync(dir, ["commit", "-q", "-m", "canary base commit"]);
  return realpathSync(dir);
}

function cloneTemplateRepo(destDir: string): string {
  cpSync(templateRepo, destDir, { recursive: true });
  return realpathSync(destDir);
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

async function gitWorktreeListPaths(repo: string): Promise<string[]> {
  return (await gitOutAsync(repo, ["worktree", "list", "--porcelain"]))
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
  ctx().createdLinks.push(linkPath);
}

const toFwd = (p: string): string => p.replace(/\\/g, "/");

/**
 * Create a real git-linked worktree from a prebuilt template via pure fs.
 * Git's on-disk format is just the admin dir (`.git/worktrees/<id>`: HEAD, index,
 * gitdir, commondir) + worktree `.git` gitfile + loose branch ref. Writing those
 * files directly produces a genuine registered worktree (`git worktree list`,
 * `rev-parse`, `status` and `worktree prune` all treat it identically) with zero
 * ~300ms `git worktree add` child processes.
 */
async function addLinkedWorktree(
  repo: string,
  targetPath: string,
  branch: string
): Promise<string> {
  const repoGitDir = resolveGitDir(repo);
  const adminDir = path.join(repoGitDir, "worktrees", `wt${++adminSeq}`);
  mkdirSync(path.dirname(targetPath), { recursive: true });
  cpSync(wtTemplateAdminDir, adminDir, { recursive: true });
  cpSync(wtTemplateLinkedDir, targetPath, { recursive: true });

  const dotGitPath = path.join(targetPath, ".git");
  writeFileSync(
    path.join(adminDir, "gitdir"),
    `${toFwd(dotGitPath)}\n`,
    "utf8"
  );
  unlinkSync(dotGitPath); // git marks the gitfile read-only on Windows
  writeFileSync(dotGitPath, `gitdir: ${toFwd(adminDir)}\n`, "utf8");
  writeFileSync(
    path.join(adminDir, "HEAD"),
    `ref: refs/heads/${branch}\n`,
    "utf8"
  );
  const branchRefFile = path.join(repoGitDir, "refs", "heads", branch);
  mkdirSync(path.dirname(branchRefFile), { recursive: true });
  writeFileSync(branchRefFile, `${templateHeadSha}\n`, "utf8");

  expect(existsSync(targetPath)).toBe(true);
  expect(wtLib.getWorktreeRecordByPath(targetPath, holder.db)).toBeNull();
  return realpathSync(targetPath);
}

async function expectSourceMainClean(): Promise<void> {
  expect(readHeadBranch(ctx().sourceRepo)).toBe("main");
  expect(await gitOutAsync(ctx().sourceRepo, ["status", "--porcelain"])).toBe(
    ""
  );
  expect(
    readFileSync(path.join(ctx().sourceRepo, "canary-base.txt"), "utf8")
  ).toBe("canary base content\n");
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
  // `.native` expands Windows 8.3 short names (RUNNER~1 on GitHub Actions
  // TMPDIR); JS realpathSync preserves them and diverges from git's paths.
  rootBase = realpathSync.native(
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

  [
    wtLib,
    sessionService,
    sessionsRoute,
    projectsRoute,
    transportMod,
    routeAccess,
  ] = await Promise.all([
    import("@/lib/worktrees"),
    import("@/lib/session-service"),
    import("@/app/api/sessions/route"),
    import("@/app/api/projects/route"),
    import("@/lib/session-backend/pty/transport"),
    import("@/lib/session-route-access"),
  ]);
  AttachSessionCls = (await import("@/lib/session-backend/pty/attach-session"))
    .AttachSession;

  const expectedWtRoot = path.resolve(fakeHome, ".stoa", "worktrees");
  if (path.resolve(wtLib.getWorktreesDir()) !== expectedWtRoot) {
    throw new Error(
      `Refusing worktree tests outside temp home: ${wtLib.getWorktreesDir()} !== ${expectedWtRoot}`
    );
  }
  mkdirSync(wtLib.getWorktreesDir(), { recursive: true });
  const wtTemplateOwner = path.join(rootBase, "wt-template-owner");
  const wtTemplateLinkedPath = path.join(rootBase, "wt-template-linked");
  await Promise.all([
    makeGitRepo(path.join(rootBase, "template-repo")).then(async (repo) => {
      templateRepo = repo;
      expect(await gitOutAsync(repo, ["status", "--porcelain"])).toBe("");
    }),
    makeGitRepo(wtTemplateOwner).then(async () => {
      await gitOutAsync(wtTemplateOwner, [
        "worktree",
        "add",
        "-q",
        "-b",
        "template-linked-branch",
        wtTemplateLinkedPath,
        "main",
      ]);
    }),
  ]);
  templateHeadSha = readFileSync(
    path.join(templateRepo, ".git", "refs", "heads", "main"),
    "utf8"
  ).trim();
  const ownerWorktreesDir = path.join(wtTemplateOwner, ".git", "worktrees");
  const ownerAdminEntries = readdirSync(ownerWorktreesDir);
  expect(ownerAdminEntries).toHaveLength(1);
  wtTemplateAdminDir = path.join(rootBase, "wt-template-admin");
  wtTemplateLinkedDir = path.join(rootBase, "wt-template-wt-copy");
  cpSync(
    path.join(ownerWorktreesDir, ownerAdminEntries[0]),
    wtTemplateAdminDir,
    { recursive: true }
  );
  cpSync(wtTemplateLinkedPath, wtTemplateLinkedDir, { recursive: true });

  const localProto = transportMod.LocalTransport.prototype;
  origLocalSpawn = localProto.spawn;
  origLocalAttachStream = localProto.attachStream;
  localProto.spawn = async function (key, spec) {
    ctx().transportSpawnCalls.push([key, spec]);
    return origLocalSpawn.call(this, key, spec);
  };
  localProto.attachStream = async function (req) {
    ctx().transportAttachStreamCalls.push([req]);
    return origLocalAttachStream.call(this, req);
  };
}, 60_000);

aroundEach(async (runTest) => {
  await hoisted.storage.run(hoisted.makeStore(), () => runTest());
}, 60_000);

beforeEach(() => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  createSchema(db);
  ctx().db = db;

  // Template repo is verified clean once in beforeAll; copy per test via fs.
  ctx().caseDir = realpathSync(mkdtempSync(path.join(rootBase, "case-")));
  ctx().sourceRepo = cloneTemplateRepo(path.join(ctx().caseDir, "source-repo"));
}, 60_000);

afterEach(() => {
  gitControl.worktreeAddMode = "off";
  gitControl.succeedThenFailBudget = 0;
  try {
    ctx().db?.close();
  } catch {
    // already closed
  }
  for (const link of ctx().createdLinks) {
    try {
      unlinkSync(link);
    } catch {
      // best-effort link cleanup before deleting targets
    }
  }
  ctx().createdLinks = [];
  if (ctx().caseDir) completedCaseDirs.push(ctx().caseDir);
}, 60_000);

afterAll(async () => {
  transportMod.LocalTransport.prototype.spawn = origLocalSpawn;
  transportMod.LocalTransport.prototype.attachStream = origLocalAttachStream;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // Parallel batched removal keeps caseDir cleanup off every test's serial tail.
  await Promise.all(
    completedCaseDirs.map((dir) =>
      rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      }).catch(() => {})
    )
  );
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
  it.concurrent(
    "creates unscoped non-worktree shell in a project folder with project_id null and cwd untouched",
    async () => {
      const proj = await postProject(ctx().sourceRepo);
      expect(proj.status).toBe(201);
      const projectsBefore = (await getProjects()).length;
      const subDir = path.join(ctx().sourceRepo, "sub");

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
      expect(
        sameCanonical(subSession.working_directory, ctx().sourceRepo)
      ).toBe(false);
      expect(subSession.worktree_id).toBeNull();
      expect(subSession.worktree_path).toBeNull();

      const resRoot = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
      });
      expect(resRoot.status).toBe(201);
      const rootSession = resRoot.body.session as Session;
      expect(rootSession.project_id).toBeNull();
      expect(projectIdSql(rootSession.id)).toBeNull();
      expect(
        sameCanonical(rootSession.working_directory, ctx().sourceRepo)
      ).toBe(true);

      expect((await getProjects()).length).toBe(projectsBefore);
      expect(worktreeRows()).toEqual([]);
      await expectSourceMainClean();
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "refuses nonexistent baseBranch with 400 via real git failure, zero spawns and clean state",
    async () => {
      const proj = await postProject(ctx().sourceRepo);
      expect(proj.status).toBe(201);
      const wtEntriesBefore = wtRootEntries();
      const sessionsBefore = (await getSessions()).length;

      const res = await postSessions({
        agentType: "shell",
        projectId: proj.id,
        workingDirectory: ctx().sourceRepo,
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
      expect(await gitWorktreeListPaths(ctx().sourceRepo)).toHaveLength(1);
      expect(
        localBranchListLine(ctx().sourceRepo, "feature/nonexistent-base")
      ).toBe("");
      await expectSourceMainClean();
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "refuses unsafe option-shaped/NUL baseBranch before git worktree add and shell metachar baseBranch without injection",
    async () => {
      const proj = await postProject(ctx().sourceRepo);
      expect(proj.status).toBe(201);
      const sessionsBefore = (await getSessions()).length;
      const wtEntriesBefore = wtRootEntries();

      await Promise.all(
        ["-D", "--detach", "-", "main\0evil"].map(async (baseBranch, index) => {
          const res = await postSessions({
            agentType: "shell",
            projectId: proj.id,
            workingDirectory: ctx().sourceRepo,
            useWorktree: true,
            featureName: `unsafe-${index}`,
            baseBranch,
          });
          expect(res.status).toBe(400);
        })
      );

      // Refused at validation before any `git worktree add` runs.
      expect(worktreeAddCalls()).toEqual([]);
      expect((await getSessions()).length).toBe(sessionsBefore);
      expect(worktreeRows()).toEqual([]);
      expectNoBackendSpawns();

      // Metacharacters in a nonexistent ref reach git only as literal argv tokens
      // after `--` (`shell: false`) and never execute.
      await Promise.all(
        ["main$(touch PWNED_BASE)", "main;touch PWNED_BASE"].map(
          async (baseBranch) => {
            const res = await postSessions({
              agentType: "shell",
              projectId: proj.id,
              workingDirectory: ctx().sourceRepo,
              useWorktree: true,
              featureName: "metachar-base",
              baseBranch,
            });
            expect(res.status).toBe(400);
          }
        )
      );

      for (const dir of [
        ctx().sourceRepo,
        ctx().caseDir,
        wtLib.getWorktreesDir(),
        process.cwd(),
      ]) {
        expect(existsSync(path.join(dir, "PWNED_BASE"))).toBe(false);
      }
      expect((await getSessions()).length).toBe(sessionsBefore);
      expect(sessionCountSql()).toBe(0);
      expect(worktreeRows()).toEqual([]);
      expect(wtRootEntries()).toEqual(wtEntriesBefore);
      const [listed] = await Promise.all([
        gitWorktreeListPaths(ctx().sourceRepo),
        expectSourceMainClean(),
      ]);
      expect(listed).toHaveLength(1);
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "fails closed with zero source-checkout spawns on injected git worktree add non-zero exit",
    async () => {
      const proj = await postProject(ctx().sourceRepo);
      expect(proj.status).toBe(201);
      gitControl.worktreeAddMode = "fail-only";
      const sessionsBefore = (await getSessions()).length;
      const wtEntriesBefore = wtRootEntries();
      const expectedWtPath = wtLib.worktreePathForFeature(
        ctx().sourceRepo,
        "wt-add-fail"
      );

      const res = await postSessions({
        agentType: "shell",
        projectId: proj.id,
        workingDirectory: ctx().sourceRepo,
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
      const [listedPaths] = await Promise.all([
        gitWorktreeListPaths(ctx().sourceRepo),
        expectSourceMainClean(),
      ]);
      expect(listedPaths).toHaveLength(1);
      expectNoBackendSpawns();
    },
    60_000
  );

  it("cleans up partial worktree dir and git registration when git worktree add fails after partial creation", async () => {
    const proj = await postProject(ctx().sourceRepo);
    expect(proj.status).toBe(201);
    gitControl.worktreeAddMode = "succeed-then-fail";
    gitControl.succeedThenFailBudget = 1;
    gitControl.succeedThenFailHits = 0;
    const sessionsBefore = (await getSessions()).length;
    const wtEntriesBefore = wtRootEntries();
    const expectedWtPath = wtLib.worktreePathForFeature(
      ctx().sourceRepo,
      "wt-partial-fail"
    );

    const res = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: ctx().sourceRepo,
      useWorktree: true,
      featureName: "wt-partial-fail",
    });
    expect(res.status).toBe(400);
    // Proves real git actually created and registered the worktree before the
    // injected non-zero exit â€” cleanup below is not vacuous.
    expect(gitControl.succeedThenFailHits).toBe(1);
    expect(existsSync(expectedWtPath)).toBe(false);
    expect(wtRootEntries()).toEqual(wtEntriesBefore);
    const [listed] = await Promise.all([
      gitWorktreeListPaths(ctx().sourceRepo),
      expectSourceMainClean(),
    ]);
    expect(listed).toHaveLength(1);
    expect(sameCanonical(listed[0], ctx().sourceRepo)).toBe(true);
    expect(worktreeRemoveCalls().length).toBeGreaterThanOrEqual(1);
    expectNoRemoveForce(worktreeRemoveCalls());
    expect(worktreeRows()).toEqual([]);
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(sessionCountSql()).toBe(0);
    expectNoBackendSpawns();
  }, 60_000);

  it("cleans up worktree dir and registration when the worktrees DB row INSERT throws", async () => {
    const proj = await postProject(ctx().sourceRepo);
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
      ctx().sourceRepo,
      "wt-db-fail"
    );

    const res = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: ctx().sourceRepo,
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
    const listed = await gitWorktreeListPaths(ctx().sourceRepo);
    expect(listed).toHaveLength(1);
    expect(sameCanonical(listed[0], ctx().sourceRepo)).toBe(true);
    expect(worktreeRows()).toEqual([]);
    expect((await getSessions()).length).toBe(sessionsBefore);
    expect(sessionCountSql()).toBe(0);
    await expectSourceMainClean();
    expectNoBackendSpawns();

    // Control: dropping the trigger lets an otherwise identical create succeed.
    holder.db.exec("DROP TRIGGER inject_wt_insert_fail");
    const okRes = await postSessions({
      agentType: "shell",
      projectId: proj.id,
      workingDirectory: ctx().sourceRepo,
      useWorktree: true,
      featureName: "wt-db-ok",
    });
    expect(okRes.status).toBe(201);
    expect(worktreeRows()).toHaveLength(1);
    expect(worktreeRows()[0].owned).toBe(1);
    expectNoBackendSpawns();
  }, 60_000);

  it.concurrent(
    "creates shell+worktree with owned=1, worktree_id, worktree cwd and no POST backend spawn; /ws/terminal attach spawns with worktree cwd",
    async () => {
      const proj = await postProject(ctx().sourceRepo);
      expect(proj.status).toBe(201);
      const projectsBefore = (await getProjects()).length;
      const sessionsBefore = (await getSessions()).length;

      const res = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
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
      expect(session.working_directory).not.toBe(ctx().sourceRepo);
      expect(
        sameCanonical(session.working_directory, session.worktree_path!)
      ).toBe(true);
      expect(sameCanonical(session.working_directory, ctx().sourceRepo)).toBe(
        false
      );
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
      const [ignoreOut] = await Promise.all([
        gitOutAsync(ctx().sourceRepo, ["check-ignore", "canary.log"]),
        expectSourceMainClean(),
      ]);
      expect(ignoreOut.trim()).toBe("canary.log");
      expect(readHeadBranch(session.worktree_path!)).toBe("feature/canary");
      expect(
        existsSync(path.join(session.worktree_path!, "canary-base.txt"))
      ).toBe(true);

      // POST / createSession writes rows only: zero backend spawns.
      expectNoBackendSpawns();

      // Unit-level createSession service assertion as well.
      const direct = await sessionService.createSession({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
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
        expect(
          sameCanonical(spawnCwd as string, session.working_directory)
        ).toBe(true);
        expect(sameCanonical(spawnCwd as string, ctx().sourceRepo)).toBe(false);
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
        expect(sameCanonical(spec.cwd!, ctx().sourceRepo)).toBe(false);
        expect(directAttached.events.some((e) => e.type === "error")).toBe(
          false
        );
      } finally {
        directAttached.detach();
      }
      expect(backendSpies.create.mock.calls.length).toBe(0);
      expect(projectsBefore).toBe(1);
      expect((await getProjects()).length).toBe(projectsBefore);
    },
    60_000
  );

  it.concurrent(
    "creates shell+worktree with explicit projectId bound to worktree cwd and owned=1 row",
    async () => {
      const proj = await postProject(ctx().sourceRepo);
      expect(proj.status).toBe(201);
      const res = await postSessions({
        agentType: "shell",
        projectId: proj.id,
        workingDirectory: ctx().sourceRepo,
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
      expect(sameCanonical(session.working_directory, ctx().sourceRepo)).toBe(
        false
      );
      const wtRow = holder.db
        .prepare("SELECT * FROM worktrees WHERE id = ?")
        .get(session.worktree_id!) as Worktree;
      expect(wtRow.owned).toBe(1);
      expect(wtRow.project_id).toBe(proj.id);
      await expectSourceMainClean();
      expectNoBackendSpawns();
    },
    60_000
  );
});

describe("existing worktree attach (owned = 0)", () => {
  it.concurrent(
    "refuses unregistered directories and a git worktree prune-removed directory with 403 and zero spawns",
    async () => {
      // Non-worktree subdir of the repo: same common dir, not in live worktree list.
      const subDir = path.join(ctx().sourceRepo, "sub");
      // Standalone plain directory outside any git repository.
      const plainDir = path.join(ctx().caseDir, "standalone-plain-dir");
      mkdirSync(plainDir, { recursive: true });
      const [unregSub, unregPlain] = await Promise.all([
        postSessions({
          agentType: "shell",
          workingDirectory: ctx().sourceRepo,
          existingWorktreePath: subDir,
        }),
        postSessions({
          agentType: "shell",
          workingDirectory: ctx().sourceRepo,
          existingWorktreePath: plainDir,
        }),
      ]);
      expect(unregSub.status).toBe(403);
      expect(unregPlain.status).toBe(403);

      // Real linked worktree pruned from git registration while directory remains.
      const prunedWt = path.join(
        wtLib.getWorktreesDir(),
        "pruned-linked-worktree"
      );
      await addLinkedWorktree(ctx().sourceRepo, prunedWt, "pruned-branch");
      expect(
        (await gitWorktreeListPaths(ctx().sourceRepo)).some((p) =>
          sameCanonical(p, prunedWt)
        )
      ).toBe(true);
      unlinkSync(path.join(prunedWt, ".git"));
      await gitOutAsync(ctx().sourceRepo, [
        "worktree",
        "prune",
        "--expire=now",
      ]);
      expect(
        (await gitWorktreeListPaths(ctx().sourceRepo)).some((p) =>
          sameCanonical(p, prunedWt)
        )
      ).toBe(false);
      expect(existsSync(prunedWt)).toBe(true);

      const resPruned = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: prunedWt,
      });
      expect(resPruned.status).toBe(403);

      expect(sessionCountSql()).toBe(0);
      expect(worktreeRows()).toEqual([]);
      await expectSourceMainClean();
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "never downgrades an already-registered owned=1 worktree row to 0 on attach",
    async () => {
      const info = await wtLib.createWorktree({
        projectPath: ctx().sourceRepo,
        featureName: "keep-owned",
        baseBranch: "main",
        db: holder.db,
      });
      expect(info.worktreeId).toBeTruthy();
      const beforeRow = wtLib.getWorktreeRecordById(
        info.worktreeId!,
        holder.db
      )!;
      expect(beforeRow.owned).toBe(1);
      expect(worktreeRows()).toHaveLength(1);

      const res = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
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
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: info.worktreePath,
      });
      expect(duplicate.status).toBe(409);
      expect(worktreeRows()).toHaveLength(1);
      expect(worktreeRows()[0].owned).toBe(1);
      expect(sessionCountSql()).toBe(1);
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "attaches a real worktree with no projectId as owned=0, project_id null and unchanged GET /api/projects count",
    async () => {
      const wtRoot = wtLib.getWorktreesDir();
      const wtPath = path.join(wtRoot, "linked-attach-one");
      await addLinkedWorktree(ctx().sourceRepo, wtPath, "attach-branch");

      expect((await getProjects()).length).toBe(0);
      const res = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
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
      const proj = await postProject(ctx().sourceRepo);
      expect(proj.status).toBe(201);
      const wtPath2 = path.join(wtRoot, "linked-attach-two");
      await addLinkedWorktree(ctx().sourceRepo, wtPath2, "attach-branch-two");
      const res2 = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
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
    },
    60_000
  );

  it.concurrent(
    "refuses source main checkout (including via junction/symlink) with 400 and zero spawns",
    async () => {
      const direct = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: ctx().sourceRepo,
      });
      expect(direct.status).toBe(400);

      const proj = await postProject(ctx().sourceRepo);
      const scoped = await postSessions({
        agentType: "shell",
        projectId: proj.id,
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: ctx().sourceRepo,
      });
      expect(scoped.status).toBe(400);

      const mainAlias = path.join(ctx().caseDir, "source-main-alias");
      makeJunctionOrDirSymlink(ctx().sourceRepo, mainAlias);
      const aliased = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: mainAlias,
      });
      expect(aliased.status).toBe(400);

      expect(sessionCountSql()).toBe(0);
      expect(worktreeRows()).toEqual([]);
      await expectSourceMainClean();
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "refuses re-attaching a worktree already attached to an active session with 409 and zero spawns",
    async () => {
      const wtPath = path.join(wtLib.getWorktreesDir(), "already-attached-wt");
      await addLinkedWorktree(
        ctx().sourceRepo,
        wtPath,
        "already-attached-branch"
      );
      const body = {
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: wtPath,
      };

      const first = await postSessions({ ...body, name: "First attach" });
      expect(first.status).toBe(201);
      const second = await postSessions({ ...body, name: "Second attach" });
      expect(second.status).toBe(409);
      expect((await getSessions()).length).toBe(1);
      expect(sessionCountSql()).toBe(1);
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "refuses attach without projectId or workingDirectory via ~-rooted repository resolution with 403 and zero spawns",
    async () => {
      const wtPath = await addLinkedWorktree(
        ctx().sourceRepo,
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
      const plainDir = path.join(ctx().caseDir, "plain-non-repo");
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
    },
    60_000
  );

  it.concurrent(
    "attaches a junction/symlink whose canonical target is a registered same-repo worktree as owned=0",
    async () => {
      // Target under Stoa's worktrees root (where createWorktree would own it):
      // attach still records owned=0 and canonicalizes the link target.
      const targetInRoot = path.join(
        wtLib.getWorktreesDir(),
        "link-target-in-stoa-root"
      );
      await addLinkedWorktree(
        ctx().sourceRepo,
        targetInRoot,
        "link-target-root-branch"
      );
      const linkInRoot = path.join(ctx().caseDir, "wt-junction-link-in-root");
      makeJunctionOrDirSymlink(targetInRoot, linkInRoot);

      const res1 = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: linkInRoot,
      });
      expect(res1.status).toBe(201);
      const session1 = res1.body.session as Session;
      expect(session1.project_id).toBeNull();
      expect(sameCanonical(session1.working_directory, targetInRoot)).toBe(
        true
      );
      expect(sameCanonical(session1.worktree_path!, targetInRoot)).toBe(true);

      const rows = worktreeRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].owned).toBe(0);
      expect(sameCanonical(rows[0].path, targetInRoot)).toBe(true);

      // Target outside Stoa's worktrees root reached through a symlink/junction.
      const targetOutside = path.join(
        ctx().caseDir,
        "outside-link-target",
        "external-target-wt"
      );
      await addLinkedWorktree(
        ctx().sourceRepo,
        targetOutside,
        "link-target-outside-branch"
      );
      const linkOutside = path.join(ctx().caseDir, "wt-symlink-link-outside");
      makeJunctionOrDirSymlink(targetOutside, linkOutside);

      const res2 = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: linkOutside,
      });
      expect(res2.status).toBe(201);
      const session2 = res2.body.session as Session;
      expect(session2.project_id).toBeNull();
      expect(sameCanonical(session2.working_directory, targetOutside)).toBe(
        true
      );

      const rows2 = worktreeRows();
      expect(rows2).toHaveLength(2);
      expect(rows2.every((r) => r.owned === 0)).toBe(true);
      expect(
        rows2.map((r) => r.path).some((p) => sameCanonical(p, targetOutside))
      ).toBe(true);
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "refuses a worktree belonging to a different Git common dir with 403 and zero spawns",
    async () => {
      const otherRepo = cloneTemplateRepo(
        path.join(ctx().caseDir, "other-repo")
      );
      // Even placed under Stoa's worktrees root, a foreign common dir is refused.
      const otherWt = await addLinkedWorktree(
        otherRepo,
        path.join(wtLib.getWorktreesDir(), "foreign-common-dir-wt"),
        "foreign-wt-branch"
      );

      const res = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: otherWt,
      });
      expect(res.status).toBe(403);
      expect(sessionCountSql()).toBe(0);
      expect(worktreeRows()).toEqual([]);

      // And projectId selecting the foreign repo refuses our own worktree.
      const sourceWt = await addLinkedWorktree(
        ctx().sourceRepo,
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
    },
    60_000
  );

  it.concurrent(
    "attaches a canonical same-repo worktree outside Stoa's worktrees root as owned=0",
    async () => {
      const outsideWt = path.join(
        ctx().caseDir,
        "outside-stoa-root",
        "linked-external"
      );
      expect(isInside(outsideWt, wtLib.getWorktreesDir())).toBe(false);
      await addLinkedWorktree(
        ctx().sourceRepo,
        outsideWt,
        "outside-stoa-branch"
      );
      const projectsBefore = (await getProjects()).length;

      const res = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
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
    },
    60_000
  );

  it.concurrent.each([
    "worktree_id",
    "worktree_path",
    "working_directory",
  ] as const)(
    "refuses conflicting active session identity via %s with 409 and zero spawns",
    async (field) => {
      const wtPath = path.join(
        wtLib.getWorktreesDir(),
        `identity-conflict-${field}`
      );
      await addLinkedWorktree(
        ctx().sourceRepo,
        wtPath,
        `identity-conflict-${field}`
      );
      const wtRow = wtLib.upsertWorktreeRecord(
        {
          path: wtPath,
          repositoryPath: ctx().sourceRepo,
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
          field === "working_directory" ? wtRow.path : ctx().sourceRepo,
          field === "worktree_id" ? wtRow.id : null,
          field === "worktree_path" ? wtRow.path : null
        );

      const res = await postSessions({
        agentType: "shell",
        workingDirectory: ctx().sourceRepo,
        existingWorktreePath: wtPath,
      });
      expect(res.status).toBe(409);
      expect((await getSessions()).length).toBe(1);
      expect(sessionCountSql()).toBe(1);
      expectNoBackendSpawns();
    },
    60_000
  );

  it.concurrent(
    "refuses blank, NUL, non-string, file and nonexistent existingWorktreePath with 400 before git and zero spawns",
    async () => {
      const realWt = await addLinkedWorktree(
        ctx().sourceRepo,
        path.join(wtLib.getWorktreesDir(), "linked-valid-target"),
        "attach-valid-target"
      );
      const beforeCommonDirCalls = commonDirCalls().length;
      const filePath = path.join(ctx().sourceRepo, "canary-base.txt");
      expect(existsSync(filePath)).toBe(true);

      const badValues: unknown[] = [
        "",
        "   ",
        `${realWt}\0suffix`,
        { path: realWt },
        123,
        filePath,
        path.join(ctx().caseDir, "missing-dir-xyz"),
      ];
      for (const existingWorktreePath of badValues) {
        const res = await postSessions({
          agentType: "shell",
          workingDirectory: ctx().sourceRepo,
          existingWorktreePath,
        });
        expect(res.status).toBe(400);
      }
      expect(commonDirCalls().length).toBe(beforeCommonDirCalls);
      expect(sessionCountSql()).toBe(0);
      expect(worktreeRows()).toEqual([]);
      expect(existsSync(realWt)).toBe(true);
      expectNoBackendSpawns();
    },
    60_000
  );
});
