/**
 * Migration 92 — `token_projects` is removed.
 *
 * Migration 86 shipped the join table and its admin CRUD route, but the
 * enforcement half never landed: nothing read the rows, so a token "scoped" to a
 * project could still read every project. The table, its queries, its route and
 * the `revokeToken` cleanup call are gone; this locks the migration AND the one
 * security path that used to depend on the table (revoking a token must not
 * throw once the table stops existing).
 */
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { createToken, revokeToken, resolveTokenScope } from "@/lib/tokens";

type Db = InstanceType<typeof Database>;

const hasTable = (d: Db, name: string) =>
  !!d
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);

const migrationName = (d: Db, id: number) =>
  (
    d.prepare("SELECT name FROM _migrations WHERE id = ?").get(id) as
      { name: string } | undefined
  )?.name;

function freshDb(): Db {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  return d;
}

/** Walk a source tree, returning files whose text matches `needle`. */
function sourcesMentioning(dir: string, needle: RegExp, hits: string[] = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      sourcesMentioning(full, needle, hits);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      if (needle.test(readFileSync(full, "utf8"))) hits.push(full);
    }
  }
  return hits;
}

describe("migration 92 (drop token_projects)", () => {
  it("a fresh DB never keeps the table, and 92 is recorded", () => {
    const d = freshDb();
    expect(hasTable(d, "token_projects")).toBe(false);
    expect(migrationName(d, 92)).toBe("drop_token_projects");
  });

  it("an upgrade from 91 drops the table and its rows", () => {
    const d = new Database(":memory:");
    createSchema(d);
    runMigrations(d);
    // Reconstruct the pre-92 state: the table exists with scope rows recorded.
    d.exec(`CREATE TABLE token_projects (
      token_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      PRIMARY KEY (token_id, project_id)
    )`);
    d.prepare(
      "INSERT INTO token_projects (token_id, project_id) VALUES (?, ?)"
    ).run("tok_1", "proj_1");
    d.prepare("DELETE FROM _migrations WHERE id = 92").run();

    runMigrations(d);

    expect(hasTable(d, "token_projects")).toBe(false);
    expect(migrationName(d, 92)).toBe("drop_token_projects");
    // Nothing else was touched by the drop.
    expect(hasTable(d, "auth_tokens")).toBe(true);
    expect(hasTable(d, "projects")).toBe(true);
    expect(hasTable(d, "sessions")).toBe(true);
  });

  it("re-running the migration is idempotent (a replay must not throw)", () => {
    const d = freshDb();
    expect(() => runMigrations(d)).not.toThrow();
    expect(() => runMigrations(d)).not.toThrow();
    expect(hasTable(d, "token_projects")).toBe(false);
  });

  it("revoking a token works with NO token_projects table present", () => {
    // revokeToken used to prepare a token_projects statement, so a dropped table
    // would have made revocation (a security control) throw at 500.
    const d = freshDb();
    expect(hasTable(d, "token_projects")).toBe(false);
    const { id, token } = createToken("laptop", "observer", d);
    expect(resolveTokenScope(token, d)).toBe("observer");
    expect(revokeToken(id, d)).toBe(true);
    expect(resolveTokenScope(token, d)).toBeNull();
    expect(revokeToken(id, d)).toBe(false); // still idempotent
    expect(revokeToken("", d)).toBe(false);
    expect(revokeToken(null, d)).toBe(false);
  });

  it("no product source uses the removed query builders or route", () => {
    // The real regression risk is a call site reaching for a statement that no
    // longer exists (it would throw at prepare time), so scan for the SYMBOLS —
    // nowhere may reference them. The table NAME additionally appears only in
    // the two places that explain the history: migration 92 and lib/tokens.ts.
    const root = process.cwd();
    const tree = ["lib", "app", "components", "data", "mcp"];
    const symbols = [
      "listTokenProjects",
      "addTokenProject",
      "removeTokenProject",
      "clearTokenProjects",
      "getTokenProjects",
      "resolveTokenProjects",
      "tokenProjectsQueries",
    ].join("|");
    const symbolHits = tree.flatMap((d) =>
      sourcesMentioning(join(root, d), new RegExp(symbols))
    );
    expect(symbolHits).toEqual([]);

    const tableHits = tree
      .flatMap((d) => sourcesMentioning(join(root, d), /token_projects/))
      .map((h) =>
        h.replace(/\\/g, "/").replace(root.replace(/\\/g, "/") + "/", "")
      )
      .filter((h) => h !== "lib/db/migrations.ts" && h !== "lib/tokens.ts");
    expect(tableHits).toEqual([]);

    // And the admin route that wrote those rows is gone.
    expect(
      existsSync(join(root, "app", "api", "tokens", "[id]", "projects"))
    ).toBe(false);
  });
});
