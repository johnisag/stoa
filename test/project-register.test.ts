/**
 * Folder → project registration (Stage 1a).
 *
 * A project is meant to be the identity of a folder, not a record the user has
 * to create before using that folder. These lock the three pieces that make that
 * safe: one normalization so "the same folder" means the same thing on every OS,
 * a refusal list so Stoa's own tree and the home folder never become projects,
 * and a find-or-insert that is idempotent and never rewrites a curated row.
 *
 * Real in-memory SQLite (real schema + migrations) with the `db` proxy mocked to
 * it, mirroring test/agent-memory.test.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import path from "path";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  home: "",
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

// The refusal rules compare against home and STOA_HOME, so pin a home beside the
// fixtures: on Windows the OS temp dir is INSIDE the real home, which would make
// every fixture folder look like the home folder.
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return {
    ...actual,
    homeDir: () => holder.home,
    expandHome: (p: string) =>
      p === "~" || p.startsWith("~/") || p.startsWith("~\\")
        ? holder.home + p.slice(1)
        : p,
    // Must be overridden too: the spread copies `stoaHomeDir` whose BODY calls
    // the module's own homeDir binding, so a copied version still returns the
    // real home. Only imported bindings get swapped by a module mock.
    stoaHomeDir: () => path.join(holder.home, ".stoa"),
  };
});

import { tmpDir } from "@/lib/platform";
import { queries } from "@/lib/db";
import {
  ensureProjectForDirectory,
  isRegistrableFolder,
  projectFolderKey,
} from "@/lib/projects";

const projectCount = () =>
  (holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as { n: number })
    .n;

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

// The fake home has to exist for EVERY case: the normalization and the refusal
// rules both key off it, and an empty value silently makes "~" unexpandable —
// which reads as "registrable" and quietly inverts the assertions below.
beforeEach(() => {
  holder.home = path.join(tmpDir(), `stoa-register-home-${process.pid}`);
  holder.db.exec("DELETE FROM sessions; DELETE FROM projects;");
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
    expect(isRegistrableFolder(path.join(holder.home, "code", "app"))).toBe(
      true
    );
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
  });

  it("refuses an empty value", () => {
    expect(isRegistrableFolder("   ")).toBe(false);
  });

  it("refuses a volume root, which would make the whole disk the workspace", () => {
    expect(isRegistrableFolder("/")).toBe(false);
    expect(isRegistrableFolder("C:\\")).toBe(
      // On POSIX a bare "C:" is an ordinary relative directory name, not a root.
      process.platform !== "win32"
    );
    expect(isRegistrableFolder(path.parse(tmpDir()).root)).toBe(false);
  });
});

describe("ensureProjectForDirectory", () => {
  it("creates the row on first use, named from the folder", () => {
    const dir = path.join(holder.home, "code", "ideas");
    const project = ensureProjectForDirectory({
      directory: dir,
      agentType: "hermes",
      defaultModel: "k3.1-pro",
    });
    expect(project).not.toBeNull();
    expect(project?.name).toBe("ideas");
    expect(project?.working_directory).toBe(dir);
    expect(project?.agent_type).toBe("hermes");
    expect(projectCount()).toBe(1);
  });

  it("is idempotent: the same folder in another spelling reuses the row", () => {
    const dir = path.join(holder.home, "code", "dup");
    const first = ensureProjectForDirectory({ directory: dir });
    // Trailing separator + mixed separators is the same folder on disk.
    const second = ensureProjectForDirectory({
      directory: dir + path.sep,
      agentType: "claude",
    });
    expect(second?.id).toBe(first?.id);
    expect(projectCount()).toBe(1);
  });

  it("never rewrites a project the user already configured", () => {
    const dir = path.join(holder.home, "code", "curated");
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
    expect(again?.name).toBe("My Workspace");
    expect(again?.agent_type).toBe("hermes");
    expect(again?.default_model).toBe("k3.1-pro");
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

  it("files a nested folder under the deepest existing project", () => {
    // Same rule the dialog uses (lib/project-folder.ts): a subfolder of a known
    // project is that project, so the sidebar cannot grow a shadow row per
    // subdirectory. This is why the lookup delegates to findProjectForDirectory
    // instead of comparing keys.
    const parent = path.join(holder.home, "code", "mono");
    const child = path.join(parent, "packages", "ui");
    const a = ensureProjectForDirectory({ directory: parent });
    const b = ensureProjectForDirectory({ directory: child });
    expect(b?.id).toBe(a?.id);
    expect(b?.working_directory).toBe(parent);
    expect(projectCount()).toBe(1);
    expect(queries.getAllProjects(holder.db).all()).toHaveLength(1);
  });

  it("never spawns a second row for a folder inside an existing one", () => {
    const outer = path.join(holder.home, "code", "mono");
    ensureProjectForDirectory({ directory: outer });
    const deep = ensureProjectForDirectory({
      directory: path.join(outer, "packages", "ui"),
    });
    expect(deep?.name).toBe("mono");
    expect(projectCount()).toBe(1);
  });

  it("skips the Uncategorized placeholder rather than filing into it", () => {
    // The seed row's working_directory is "~", which would otherwise become the
    // deepest match for any folder under home and swallow every session.
    holder.db
      .prepare(
        `INSERT INTO projects (id, name, working_directory, is_uncategorized, sort_order)
         VALUES ('uncategorized', 'Uncategorized', '~', 1, 999999)`
      )
      .run();
    const dir = path.join(holder.home, "code", "solo");
    const made = ensureProjectForDirectory({ directory: dir });
    expect(made?.id).not.toBe("uncategorized");
    expect(made?.working_directory).toBe(dir);
  });
});
