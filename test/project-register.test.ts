/**
 * Folder → project registration (Stage 1a).
 *
 * A project is meant to be the identity of a folder, not a record the user has to
 * create before using that folder. These lock the three pieces that make that
 * safe: one identity so "the same folder" means the same thing on every OS and
 * through every alias, a refusal list so Stoa's own tree, the home folder and
 * volume roots never become projects, and a find-or-insert that is idempotent and
 * never rewrites a curated row.
 *
 * Real in-memory SQLite (real schema + migrations) with the `db` proxy mocked to
 * it, and REAL fixture directories: the registrar resolves paths through
 * `realpath` and refuses a folder that does not exist, so synthetic strings would
 * only test the fallback.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import path from "path";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  home: "",
  code: "",
  root: "",
  stoaHome: "",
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

// The refusal rules compare against home and STOA_HOME, so pin both beside the
// fixtures: on Windows the OS temp dir is INSIDE the real home, which would make
// every fixture folder look like the home folder. `stoaHomeDir` must be overridden
// too — a spread copy keeps the module's own homeDir closure, so the real
// ~/.stoa would otherwise leak into the comparison.
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return {
    ...actual,
    homeDir: () => holder.home,
    expandHome: (p: string) =>
      p === "~" || p.startsWith("~/") || p.startsWith("~\\")
        ? holder.home + p.slice(1)
        : p,
    stoaHomeDir: () => holder.stoaHome || path.join(holder.home, ".stoa"),
  };
});

import { tmpDir } from "@/lib/platform";
import { queries, type Project } from "@/lib/db";
import {
  createProject,
  ensureProjectForDirectory,
  isRegistrableFolder,
  projectFolderKey,
  updateProject,
  updateProjectDevServer,
} from "@/lib/projects";

const projectCount = () =>
  (holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as { n: number })
    .n;

/** Best-effort directory symlink; false where the platform refuses one. */
function trySymlink(target: string, link: string): boolean {
  try {
    symlinkSync(
      target,
      link,
      process.platform === "win32" ? "junction" : "dir"
    );
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

beforeEach(() => {
  holder.stoaHome = "";
  holder.root = mkdtempSync(path.join(tmpDir(), "stoa-register-"));
  holder.home = path.join(holder.root, "home");
  holder.code = path.join(holder.home, "code");
  mkdirSync(holder.code, { recursive: true });
  mkdirSync(path.join(holder.home, ".stoa", "worktrees"), { recursive: true });
  holder.db.exec("DELETE FROM sessions; DELETE FROM projects;");
});

afterEach(() => {
  vi.restoreAllMocks();
  if (holder.root) rmSync(holder.root, { recursive: true, force: true });
});

function projectFixture(id: string, workingDirectory: string): Project {
  return {
    id,
    name: id,
    working_directory: workingDirectory,
    agent_type: "claude",
    default_model: "sonnet",
    initial_prompt: null,
    expanded: false,
    sort_order: 1,
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
  };
}

function mockRowsAfterFirstScan(rows: Project[]): void {
  let scan = 0;
  vi.spyOn(queries, "getAllProjects").mockImplementation(
    () =>
      ({
        all: () => (++scan === 1 ? [] : rows),
      }) as unknown as ReturnType<typeof queries.getAllProjects>
  );
}

describe("projectFolderKey", () => {
  it("ignores a trailing separator", () => {
    expect(projectFolderKey("/srv/code/app/")).toBe(
      projectFolderKey("/srv/code/app")
    );
  });

  it("collapses the tilde form and the expanded form of one folder", () => {
    expect(projectFolderKey("~/code/app")).toBe(
      projectFolderKey(path.join(holder.home, "code", "app"))
    );
  });

  it("folds drive-letter case only where paths are case-insensitive", () => {
    const folded =
      projectFolderKey("C:\\Code\\App") === projectFolderKey("c:/code/app");
    expect(folded).toBe(process.platform === "win32");
  });
});

describe("isRegistrableFolder", () => {
  it("accepts an ordinary checkout folder", () => {
    const dir = path.join(holder.code, "app");
    mkdirSync(dir);
    expect(isRegistrableFolder(dir)).toBe(true);
  });

  it("refuses the home folder itself", () => {
    expect(isRegistrableFolder(holder.home)).toBe(false);
    // …including the "~" placeholder the projects table uses for it.
    expect(isRegistrableFolder("~")).toBe(false);
  });

  it("refuses Stoa's own tree, where every worktree session lives", () => {
    expect(isRegistrableFolder(path.join(holder.home, ".stoa"))).toBe(false);
    expect(
      isRegistrableFolder(
        path.join(holder.home, ".stoa", "worktrees", "app-feature-x")
      )
    ).toBe(false);
    // A sibling named like it is NOT refused (prefix rule uses the separator).
    const sibling = path.join(holder.home, ".stoa-backup");
    mkdirSync(sibling);
    expect(isRegistrableFolder(sibling)).toBe(true);
  });

  it("refuses a folder whose REAL path is inside Stoa's tree", () => {
    const link = path.join(holder.code, "sneaky");
    const target = path.join(holder.home, ".stoa", "worktrees", "real");
    mkdirSync(target);
    if (!trySymlink(target, link)) return; // no symlink privilege on this box
    expect(isRegistrableFolder(link)).toBe(false);
  });

  it("refuses an empty value", () => {
    expect(isRegistrableFolder("   ")).toBe(false);
  });

  it("refuses a volume root, which would make the whole disk the workspace", () => {
    expect(isRegistrableFolder("/")).toBe(false);
    expect(isRegistrableFolder(path.parse(tmpDir()).root)).toBe(false);
    // A bare "C:" is a root only on Windows; on POSIX it is a directory name.
    expect(isRegistrableFolder("C:\\")).toBe(process.platform !== "win32");
  });
});

describe("ensureProjectForDirectory", () => {
  it("creates the row on first use, named from the folder", () => {
    const dir = path.join(holder.code, "ideas");
    mkdirSync(dir);
    const project = ensureProjectForDirectory({
      directory: dir,
      agentType: "hermes",
      defaultModel: "k3.1-pro",
    });
    expect(project?.created).toBe(true);
    expect(project?.project.name).toBe("ideas");
    // Stored canonical: the row names the directory the sandbox will authorize.
    expect(project?.project.working_directory).toBe(realpathSync(dir));
    expect(project?.project.agent_type).toBe("hermes");
    expect(projectCount()).toBe(1);
  });

  it("is idempotent across spellings of one folder", () => {
    const dir = path.join(holder.code, "dup");
    mkdirSync(dir);
    const first = ensureProjectForDirectory({ directory: dir });
    const second = ensureProjectForDirectory({
      directory: dir + path.sep,
      agentType: "claude",
    });
    expect(second?.project.id).toBe(first?.project.id);
    expect(second?.created).toBe(false);
    expect(projectCount()).toBe(1);
  });

  it("collapses a symlink or junction onto one row", () => {
    // The sandbox authorizes by realpath, so a lexical-only key would file
    // /var/x and /private/var/x (or a junctioned checkout) as two projects.
    const real = path.join(holder.code, "realrepo");
    mkdirSync(real);
    const link = path.join(holder.code, "alias");
    if (!trySymlink(real, link)) return;
    const viaReal = ensureProjectForDirectory({ directory: real });
    const viaLink = ensureProjectForDirectory({ directory: link });
    expect(viaLink?.project.id).toBe(viaReal?.project.id);
    expect(viaLink?.project.working_directory).toBe(realpathSync(real));
    expect(projectCount()).toBe(1);
  });

  it("never rewrites a project the user already configured", () => {
    const dir = path.join(holder.code, "curated");
    mkdirSync(dir);
    ensureProjectForDirectory({
      directory: dir,
      name: "My Workspace",
      agentType: "hermes",
      defaultModel: "k3.1-pro",
    });
    const again = ensureProjectForDirectory({
      directory: dir,
      agentType: "codex",
      defaultModel: "gpt-5.5",
    });
    expect(again?.project.name).toBe("My Workspace");
    expect(again?.project.agent_type).toBe("hermes");
    expect(again?.project.default_model).toBe("k3.1-pro");
    expect(projectCount()).toBe(1);
  });

  it("returns null and stores nothing for a folder that must not register", () => {
    expect(ensureProjectForDirectory({ directory: holder.home })).toBeNull();
    expect(
      ensureProjectForDirectory({
        directory: path.join(holder.home, ".stoa", "worktrees", "x"),
      })
    ).toBeNull();
    expect(projectCount()).toBe(0);
  });

  it("stores nothing for a folder that does not exist", () => {
    expect(
      ensureProjectForDirectory({ directory: path.join(holder.code, "ghost") })
    ).toBeNull();
    expect(projectCount()).toBe(0);
  });

  it("files a nested folder under the deepest existing project", () => {
    const parent = path.join(holder.code, "mono");
    const childDir = path.join(parent, "packages", "ui");
    mkdirSync(childDir, { recursive: true });
    ensureProjectForDirectory({ directory: parent });
    const child = ensureProjectForDirectory({ directory: childDir });
    expect(child?.project.name).toBe("mono");
    expect(projectCount()).toBe(1);
  });

  it("rejects blank paths and regular files without writing a row", () => {
    expect(ensureProjectForDirectory({ directory: "" })).toBeNull();
    const file = path.join(holder.code, "not-a-folder.txt");
    writeFileSync(file, "plain text");
    expect(ensureProjectForDirectory({ directory: file })).toBeNull();
    expect(projectCount()).toBe(0);
  });

  it("protects default ~/.stoa even with a custom configured Stoa home", () => {
    const custom = path.join(holder.code, "custom-state");
    mkdirSync(custom);
    holder.stoaHome = custom;
    const protectedWorktree = path.join(
      holder.home,
      ".stoa",
      "worktrees",
      "session"
    );
    mkdirSync(protectedWorktree);
    expect(
      ensureProjectForDirectory({ directory: protectedWorktree })
    ).toBeNull();
    expect(projectCount()).toBe(0);
  });

  it("refuses a UNC share root on Windows", () => {
    if (process.platform === "win32") {
      expect(isRegistrableFolder("\\\\nas\\share")).toBe(false);
    }
  });

  it("canonicalizes a concurrent row inserted after the first scan", () => {
    const real = path.join(holder.code, "race-real");
    const child = path.join(real, "child");
    const alias = path.join(holder.code, "race-alias");
    mkdirSync(child, { recursive: true });
    if (!trySymlink(real, alias)) return;
    mockRowsAfterFirstScan([projectFixture("concurrent", alias)]);

    const result = ensureProjectForDirectory({ directory: child });
    expect(result?.project.id).toBe("concurrent");
    expect(result?.created).toBe(false);
    expect(projectCount()).toBe(0);
  });

  it("chooses the deepest concurrent row, not the first sorted row", () => {
    const parent = path.join(holder.code, "race-parent");
    const child = path.join(parent, "nested");
    const leaf = path.join(child, "leaf");
    mkdirSync(leaf, { recursive: true });
    mockRowsAfterFirstScan([
      projectFixture("parent", parent),
      projectFixture("child", child),
    ]);

    const result = ensureProjectForDirectory({ directory: leaf });
    expect(result?.project.id).toBe("child");
    expect(result?.created).toBe(false);
    expect(projectCount()).toBe(0);
  });
});

describe("cleared project and dev-server fields", () => {
  it("clears a dev-server port on explicit null and keeps it when omitted", () => {
    const dir = path.join(holder.code, "shop");
    mkdirSync(dir);
    const project = createProject({
      name: "Shop",
      workingDirectory: dir,
      devServers: [
        { name: "web", type: "node", command: "npm run dev", port: 3000 },
      ],
    });
    const dsId = project.devServers[0].id;

    const renamed = updateProjectDevServer(dsId, { name: "x" });
    expect(renamed?.name).toBe("x");
    expect(renamed?.port).toBe(3000);

    const cleared = updateProjectDevServer(dsId, { port: null });
    expect(cleared?.port).toBeNull();
  });

  it("keeps the stored working_directory when updated with an empty folder", () => {
    const dir = path.join(holder.code, "app");
    mkdirSync(dir);
    const project = createProject({ name: "App", workingDirectory: dir });

    const updated = updateProject(project.id, {
      name: "n",
      working_directory: "",
    });
    expect(updated?.name).toBe("n");
    expect(updated?.working_directory).toBe(project.working_directory);
  });
});
