import childProcess from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll } from "vitest";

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
// in the OS temp dir. ALWAYS override an inherited DB_PATH too: a caller's
// exported DB_PATH (e.g. pointing at a custom or live STOA_HOME) is never touched
// by the suite. The name combines pid with a random UUID so a recycled PID or a
// concurrent worker never reuses — or deletes — another run's database.
const pinned = path.join(
  os.tmpdir(),
  `stoa-test-${process.pid}-${crypto.randomUUID()}.db`
);
process.env.DB_PATH = pinned;
// Recorded for test/db-isolation.test.ts: reading the env alone cannot tell
// "the harness pinned this" from "a caller exported a path", so a broken-but-
// present pin would pass every assertion without this marker.
(
  globalThis as typeof globalThis & { __stoaTestDbPath?: string }
).__stoaTestDbPath = pinned;

// Close the worker DB if it was opened and remove ONLY this worker's DB + WAL/SHM.
// Importing lib/db is deferred until we know a DB file actually exists, so pure /
// in-memory suites never load it just to clean up.
afterAll(async () => {
  if (!fs.existsSync(pinned)) return;
  try {
    const { getDb } = await import("../lib/db/index");
    getDb().close();
  } catch {
    // Best-effort close; still try to remove the temp files below.
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(pinned + suffix, { force: true });
    } catch {
      // Temp-file cleanup must never fail a passing suite.
    }
  }
});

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
