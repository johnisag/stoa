import childProcess from "child_process";
import os from "os";
import path from "path";

// NEVER let a test run reach a developer's live Stoa database.
//
// `lib/db/index.ts` resolves the DB path ONCE at module load: an explicit
// `DB_PATH`, else `STOA_HOME/stoa.db` — which on a machine that runs Stoa is the
// real deployment. Most suites mock `getDb()` or build their own in-memory
// database, but that is a per-file convention, not an enforced boundary. Two ways
// it leaks today: a file that simply never mocks it, and the `db` proxy — which
// closes over the MODULE-LOCAL `getDb`, so a test that mocks only the `getDb`
// export still hands unmocked consumers the real handle (see the note at
// lib/db/index.ts and test/saved-workflows.test.ts). Verified on a Windows dev
// box: an un-isolated run created a full schema at the resolved default path.
//
// Pinning DB_PATH per worker sends every resolution — in the worker and in any
// child it spawns, since children inherit the environment — to a throwaway file
// in the OS temp dir. An explicit DB_PATH still wins, so a caller can aim a run
// somewhere specific (e.g. `DB_PATH=/tmp/x.db npm test`).
//
// Per-WORKER uniqueness relies on the vitest pool being process-based ("forks",
// the v4 default, which vitest.config.ts relies on for its ConPTY corral): every
// fork has its own pid. A future switch to `pool: "threads"` would make all
// workers share one pid, and then one database file.
if (!process.env.DB_PATH) {
  const pinned = path.join(os.tmpdir(), `stoa-test-${process.pid}.db`);
  process.env.DB_PATH = pinned;
  // Recorded for test/db-isolation.test.ts: reading the env alone cannot tell
  // "the harness pinned this" from "a caller exported a relative path", so a
  // broken-but-present pin would pass every assertion without this marker.
  (
    globalThis as typeof globalThis & { __stoaTestDbPath?: string }
  ).__stoaTestDbPath = pinned;
}

// Some browser-targeted dependencies (e.g. @xterm/addon-canvas) reference the
// global `self` at module load. Provide it in the Node test environment.
(globalThis as any).self = globalThis;

// Application startup explicitly closes this gate before Fleet recovery. Unit
// tests run isolated runtimes with in-memory databases, so default their worker
// to the post-recovery state; recovery-specific tests override it explicitly.
(
  globalThis as typeof globalThis & { __stoaFleetSchedulerReady?: boolean }
).__stoaFleetSchedulerReady = true;

const originalFork = childProcess.fork as (...args: unknown[]) => unknown;

childProcess.fork = ((...args: unknown[]) => {
  const modulePath = String(args[0]).replace(/\\/g, "/");

  if (
    process.platform === "win32" &&
    modulePath.endsWith("/node-pty/lib/conpty_console_list_agent")
  ) {
    const optionsIndex = Array.isArray(args[1]) ? 2 : 1;
    const current = args[optionsIndex];
    const options =
      current && typeof current === "object" && !Array.isArray(current)
        ? current
        : {};

    args[optionsIndex] = { ...options, silent: true };
  }

  return originalFork.apply(childProcess, args);
}) as typeof childProcess.fork;
