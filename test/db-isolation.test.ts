/**
 * The test harness must never resolve a real Stoa deployment database.
 *
 * `lib/db/index.ts` captures its path at module load from `DB_PATH`, else
 * `STOA_HOME/stoa.db`, else a legacy in-repo `./stoa.db`. `test/setup.ts` pins
 * `DB_PATH` to a per-worker temp file so that neither a worker nor a process it
 * spawns can open — and migrate — the database of a Stoa install running on the
 * same machine. These assertions fail if that pin is removed OR replaced (a
 * relative path is the #147/#154 hazard in disguise), because the hazard is
 * otherwise invisible: every suite still passes while writing into real data.
 */
import { describe, it, expect } from "vitest";
import os from "os";
import path from "path";
import { resolveDbPath } from "../lib/db/index";
import { expandHome } from "../lib/platform";

const harnessPin = (
  globalThis as typeof globalThis & { __stoaTestDbPath?: string }
).__stoaTestDbPath;

const fold = (value: string) =>
  process.platform === "win32" ? value.toLowerCase() : value;

describe("test-suite DB isolation (test/setup.ts pin)", () => {
  it("resolves to an absolute DB_PATH for this worker", () => {
    expect(process.env.DB_PATH).toBeTruthy();
    // resolveDbPath() expands a leading "~", so compare expanded forms: a caller
    // aiming the run at `DB_PATH=~/scratch.db` is legitimate, not a failure.
    expect(resolveDbPath()).toBe(expandHome(process.env.DB_PATH!));
    // Catches a pin replaced by a relative path (legacy ./stoa.db), which would
    // otherwise satisfy every other assertion here.
    expect(path.isAbsolute(resolveDbPath())).toBe(true);
  });

  it("never resolves inside the canonical Stoa home", () => {
    const resolved = path.resolve(resolveDbPath());
    const liveDb = path.resolve(path.join(os.homedir(), ".stoa", "stoa.db"));
    expect(resolved).not.toBe(liveDb);
    // Not merely the file — nothing inside the deployment's own directory either
    // (guardrails, logs and worktrees live beside it).
    expect(path.dirname(resolved)).not.toBe(path.dirname(liveDb));
  });

  it("pins to the OS temp dir when the harness chose the path", () => {
    if (!harnessPin) {
      // A caller exported DB_PATH deliberately; the two cases above still keep it
      // off the live install. Assert the escape hatch is honoured verbatim.
      expect(resolveDbPath()).toBe(expandHome(process.env.DB_PATH!));
      return;
    }
    expect(path.isAbsolute(harnessPin)).toBe(true);
    expect(fold(path.resolve(resolveDbPath()))).toBe(
      fold(path.resolve(harnessPin))
    );
    const tmp = fold(path.resolve(os.tmpdir()));
    expect(fold(path.resolve(harnessPin)).startsWith(tmp + path.sep)).toBe(
      true
    );
    // Per-worker: two files in the same run must never collide.
    expect(path.basename(harnessPin)).toBe(`stoa-test-${process.pid}.db`);
  });
});
