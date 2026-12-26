/**
 * Folder → project registration on clean `projects` (id, name, directory,
 * created_at, updated_at). Locks folder keys, refusal rules (home, ~/.stoa /
 * STOA_HOME, volume roots, links into them), idempotent find-or-insert, deepest
 * canonical containment, and clean name/directory updates. No migrations.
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
} from "@/lib/projects";

const projectCount = () =>
  (holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as { n: number })
    .n;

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
  holder.db = memory;
});

beforeEach(() => {
  holder.stoaHome = "";
  holder.root = mkdtempSync(path.join(tmpDir(), "stoa-register-"));
  holder.home = path.join(holder.root, "home");
  holder.code = path.join(holder.home, "code");
  mkdirSync(holder.code, { recursive: true });
  mkdirSync(path.join(holder.home, ".stoa", "worktrees"), { recursive: true });
  holder.db.exec(
    "DELETE FROM sessions; DELETE FROM worktrees; DELETE FROM projects;"
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  if (holder.root) rmSync(holder.root, { recursive: true, force: true });
});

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
    expect(isRegistrableFolder("~")).toBe(false);
  });

  it("refuses Stoa's own tree, where every worktree session lives", () => {
    expect(isRegistrableFolder(path.join(holder.home, ".stoa"))).toBe(false);
    expect(
      isRegistrableFolder(
        path.join(holder.home, ".stoa", "worktrees", "app-feature-x")
      )
    ).toBe(false);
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
    expect(isRegistrableFolder("C:\\")).toBe(process.platform !== "win32");
  });
});

describe("ensureProjectForDirectory", () => {
  it("creates the row on first use, named from the folder, stored canonically", () => {
    const dir = path.join(holder.code, "ideas");
    mkdirSync(dir);
    const result = ensureProjectForDirectory({ directory: dir });
    expect(result?.created).toBe(true);
    expect(result?.project.name).toBe("ideas");
    expect(result?.project.directory).toBe(realpathSync(dir));
    expect(projectCount()).toBe(1);
  });

  it("is idempotent across spellings of one folder", () => {
    const dir = path.join(holder.code, "dup");
    mkdirSync(dir);
    const first = ensureProjectForDirectory({ directory: dir });
    const second = ensureProjectForDirectory({
      directory: dir + path.sep,
      name: "Ignored second name",
    });
    expect(second?.project.id).toBe(first?.project.id);
    expect(second?.project.name).toBe("dup");
    expect(second?.created).toBe(false);
    expect(projectCount()).toBe(1);
  });

  it("collapses a symlink or junction onto one row", () => {
    const real = path.join(holder.code, "realrepo");
    mkdirSync(real);
    const link = path.join(holder.code, "alias");
    if (!trySymlink(real, link)) return;
    const viaReal = ensureProjectForDirectory({ directory: real });
    const viaLink = ensureProjectForDirectory({ directory: link });
    expect(viaLink?.project.id).toBe(viaReal?.project.id);
    expect(viaLink?.project.directory).toBe(realpathSync(real));
    expect(projectCount()).toBe(1);
  });

  it("never rewrites a project the user already configured", () => {
    const dir = path.join(holder.code, "curated");
    mkdirSync(dir);
    ensureProjectForDirectory({
      directory: dir,
      name: "My Workspace",
    });
    const again = ensureProjectForDirectory({
      directory: dir,
      name: "Other Name",
    });
    expect(again?.project.name).toBe("My Workspace");
    expect(again?.project.directory).toBe(realpathSync(dir));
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

  it("matches an existing project row registered via a symlink alias canonically", () => {
    const real = path.join(holder.code, "race-real");
    const child = path.join(real, "child");
    const alias = path.join(holder.code, "race-alias");
    mkdirSync(child, { recursive: true });
    if (!trySymlink(real, alias)) return;
    // Store the alias spelling verbatim in the projects row.
    queries.createProject(holder.db).run("alias-proj", "alias-proj", alias);

    const result = ensureProjectForDirectory({ directory: child });
    expect(result?.project.id).toBe("alias-proj");
    expect(result?.created).toBe(false);
    expect(projectCount()).toBe(1);
  });

  it("chooses the deepest containing project row regardless of insertion order", () => {
    const parent = path.join(holder.code, "race-parent");
    const child = path.join(parent, "nested");
    const leaf = path.join(child, "leaf");
    mkdirSync(leaf, { recursive: true });
    queries.createProject(holder.db).run("parent", "parent", parent);
    queries.createProject(holder.db).run("child", "child", child);

    const result = ensureProjectForDirectory({ directory: leaf });
    expect(result?.project.id).toBe("child");
    expect(result?.created).toBe(false);
    expect(projectCount()).toBe(2);
  });
});

describe("clean createProject and updateProject", () => {
  it("creates a project with only clean columns", () => {
    const dir = path.join(holder.code, "shop");
    mkdirSync(dir);
    const project = createProject({ name: "Shop", directory: dir });
    expect(project.name).toBe("Shop");
    expect(project.directory).toBe(realpathSync(dir));
    expect(Object.keys(project).sort()).toEqual([
      "created_at",
      "directory",
      "id",
      "name",
      "updated_at",
    ]);
  });

  it("keeps the stored directory when updated with an empty folder and never touches session cwd", () => {
    const dir = path.join(holder.code, "app");
    mkdirSync(dir);
    const project = createProject({ name: "App", directory: dir });
    const updated = updateProject(project.id, {
      name: "n",
      directory: "",
    });
    expect(updated?.name).toBe("n");
    expect(updated?.directory).toBe(project.directory);
    expect(updateProject("missing-id", { name: "x" })).toBeUndefined();
    const asProject: Project = updated!;
    expect(asProject.directory).toBe(realpathSync(dir));
  });
});
