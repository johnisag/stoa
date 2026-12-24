import childProcess from "child_process";
import os from "os";
import path from "path";

// NEVER let a test run reach a developer's live Stoa database.
//
// `lib/db/index.ts` resolves the DB path ONCE at module load: an explicit
// `DB_PATH`, else `STOA_HOME/stoa.db` — which on a machine that runs Stoa is the
// real deployment. Most suites mock `getDb()` or build their own in-memory
// database, but that is a per-file convention, not an enforced boundary: a single
// unmocked path (and empirically at least one spawned child booting the app does
// exactly this) opens `~/.stoa/stoa.db` and runs createSchema + all migrations
// against it, so `npm test` would silently mutate or upgrade a live install.
//
// Pinning DB_PATH per worker sends every resolution — in the worker AND in
// children, which inherit the environment — to a throwaway file in the OS temp
// dir. An explicit DB_PATH still wins, so a caller can aim a run somewhere
// specific (e.g. `DB_PATH=/tmp/x.db npm test`).
if (!process.env.DB_PATH) {
  process.env.DB_PATH = path.join(os.tmpdir(), `stoa-test-${process.pid}.db`);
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
