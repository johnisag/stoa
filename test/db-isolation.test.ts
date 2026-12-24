/**
 * The test harness must never resolve a real Stoa deployment database.
 *
 * `lib/db/index.ts` captures its path at module load from `DB_PATH`, else
 * `STOA_HOME/stoa.db`. `test/setup.ts` pins `DB_PATH` to a per-worker temp file so
 * that neither a worker nor a process it spawns can open (and migrate) the
 * database of a Stoa install running on the same machine. These assertions fail
 * if that pin is ever removed — the hazard is invisible otherwise, because every
 * suite passes while writing into the user's live data.
 */
import { describe, it, expect } from "vitest";
import os from "os";
import path from "path";
import { resolveDbPath } from "../lib/db/index";

describe("test-suite DB isolation (test/setup.ts pin)", () => {
  it("pins DB_PATH for the worker", () => {
    expect(process.env.DB_PATH).toBeTruthy();
    // resolveDbPath() must honour the pin verbatim (no ~ to expand here).
    expect(resolveDbPath()).toBe(process.env.DB_PATH);
  });

  it("never resolves inside the canonical Stoa home", () => {
    const resolved = path.resolve(resolveDbPath());
    const liveDb = path.resolve(path.join(os.homedir(), ".stoa", "stoa.db"));
    expect(resolved).not.toBe(liveDb);
    // Not merely the file — nothing in the deployment's own directory either.
    expect(path.dirname(resolved)).not.toBe(path.dirname(liveDb));
  });

  it("lands in the OS temp dir when the harness chose the path", () => {
    // Only assert the default the setup installs, so an explicit DB_PATH (a
    // caller aiming a run somewhere specific) still passes.
    if (path.basename(process.env.DB_PATH ?? "").startsWith("stoa-test-")) {
      expect(resolvedInTmp(resolveDbPath())).toBe(true);
    } else {
      expect(process.env.DB_PATH).toBeTruthy();
    }
  });
});

function resolvedInTmp(target: string): boolean {
  const tmp = path.resolve(os.tmpdir());
  const abs = path.resolve(target);
  // Windows temp paths can differ only by drive-letter case.
  const fold = (v: string) =>
    process.platform === "win32" ? v.toLowerCase() : v;
  return fold(abs).startsWith(fold(tmp) + path.sep);
}
