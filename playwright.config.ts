import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright real-browser acceptance harness for Stoa's custom Next server.
 *
 * Isolation contract (never touch a developer's home directory, live DB, or
 * running Stoa instance):
 * - One throwaway runtime root in os.tmpdir() holds DB_PATH, STOA_HOME, HOME and
 *   USERPROFILE. lib/worktrees.ts builds WORKTREES_DIR from homeDir() at module
 *   load time (and os.homedir() reads USERPROFILE on Windows, HOME on POSIX), so
 *   BOTH HOME and USERPROFILE must be redirected in addition to STOA_HOME.
 * - STOA_BACKEND=pty and STOA_PTY_HOST=0 keep sessions in-process (Tier 1) so no
 *   shared pty-host daemon or developer pipe is touched.
 * - STOA_PTY_HOST_NAME is still unique per run in case Tier 2 is ever enabled.
 * - STOA_AUTH=off on loopback 127.0.0.1 only; STOA_SKIP_ENV_FILE=1 prevents a
 *   repo-local .env from silently changing any setting above.
 * - workers=1: real ConPTY / PTY processes and a single shared server run
 *   sequentially.
 * - Tests only create shell sessions (`agentType: "shell"`) and drive a plain
 *   Node helper inside the PTY — never real agent CLI binaries.
 */

const PORT = Number.parseInt(process.env.STOA_E2E_PORT || "3187", 10);
const BASE_URL = `http://127.0.0.1:${PORT}`;

// playwright.config.ts is re-evaluated in every worker process. Persist the
// per-run temp paths on process.env so workers reuse (and never leak duplicates
// of) the server-owned directories.
const RUNTIME_ROOT =
  process.env.STOA_E2E_RUNTIME_DIR ||
  fs.mkdtempSync(path.join(os.tmpdir(), "stoa-e2e-server-"));
const OWNER_TOKEN =
  process.env.STOA_E2E_OWNER_TOKEN || randomBytes(16).toString("hex");
const HOME_DIR = path.join(RUNTIME_ROOT, "home");
const STOA_HOME_DIR = path.join(RUNTIME_ROOT, "stoa-home");
const DB_DIR = path.join(RUNTIME_ROOT, "db");
const DB_PATH = path.join(DB_DIR, "stoa-e2e.db");
const GIT_HOOKS_DIR = path.join(RUNTIME_ROOT, "empty-git-hooks");
const GIT_CONFIG_GLOBAL = path.join(RUNTIME_ROOT, "empty.gitconfig");
const PTY_HOST_NAME =
  process.env.STOA_E2E_PTY_HOST_NAME ||
  `stoa-e2e-${process.pid}-${randomBytes(4).toString("hex")}`;

for (const dir of [
  RUNTIME_ROOT,
  HOME_DIR,
  STOA_HOME_DIR,
  DB_DIR,
  GIT_HOOKS_DIR,
]) {
  fs.mkdirSync(dir, { recursive: true });
}
if (!fs.existsSync(GIT_CONFIG_GLOBAL)) {
  fs.writeFileSync(GIT_CONFIG_GLOBAL, "");
}
const ownerTokenFile = path.join(RUNTIME_ROOT, ".stoa-e2e-owner-token");
if (!fs.existsSync(ownerTokenFile)) {
  fs.writeFileSync(ownerTokenFile, OWNER_TOKEN, "utf8");
}

Object.assign(process.env, {
  STOA_E2E_RUNTIME_DIR: RUNTIME_ROOT,
  STOA_E2E_OWNER_TOKEN: OWNER_TOKEN,
  STOA_E2E_HOME_DIR: HOME_DIR,
  STOA_E2E_STOA_HOME: STOA_HOME_DIR,
  STOA_E2E_DB_PATH: DB_PATH,
  STOA_E2E_GIT_HOOKS_DIR: GIT_HOOKS_DIR,
  STOA_E2E_BASE_URL: BASE_URL,
  STOA_E2E_PTY_HOST_NAME: PTY_HOST_NAME,
});

const nodeDirOnPath = `${path.dirname(process.execPath)}${path.delimiter}${
  process.env.PATH || ""
}`;

// Per-run output directory OUTSIDE runtimeRoot so failure traces survive the
// post-exit cleanup of runtimeRoot and never collide across concurrent runs.
const RUN_ID = path.basename(RUNTIME_ROOT).replace(/^stoa-e2e-server-/, "");
const DIST_DIR = path.join(__dirname, ".next", `e2e-${RUN_ID}`);
process.env.STOA_E2E_DIST_DIR = DIST_DIR;

// Android-sized Chromium emulation ONLY. This approximates viewport, touch
// input, mobile viewport meta handling and an Android Chrome UA; it is NOT a
// physical Android device and does NOT run Gboard (or Samsung Keyboard). Manual
// physical-Android checks that emulation cannot cover are documented in
// e2e/android-ime.spec.ts.
const ANDROID_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7 Pro) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/138.0.7204.0 Mobile Safari/537.36";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  // Generated helper scripts/fixtures live under support/ and fixtures/.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 150_000,
  expect: {
    timeout: 20_000,
  },
  outputDir: path.join(os.tmpdir(), `stoa-e2e-results-${RUN_ID}`),
  preserveOutput: "always",
  reporter: [["list"]],
  globalTeardown: "./e2e/global-teardown.ts",
  metadata: {
    runtimeRoot: RUNTIME_ROOT,
    homeDir: HOME_DIR,
    stoaHome: STOA_HOME_DIR,
    dbPath: DB_PATH,
  },
  use: {
    baseURL: BASE_URL,
    headless: true,
    actionTimeout: 30_000,
    navigationTimeout: 120_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "desktop-chromium",
      use: {
        ...devices["Desktop Chrome"],
        browserName: "chromium",
        viewport: { width: 1440, height: 900 },
        isMobile: false,
        hasTouch: false,
        deviceScaleFactor: 1,
      },
    },
    {
      name: "android-chromium-emulation",
      use: {
        browserName: "chromium",
        viewport: { width: 412, height: 915 },
        screen: { width: 412, height: 915 },
        deviceScaleFactor: 2.625,
        isMobile: true,
        hasTouch: true,
        userAgent: ANDROID_USER_AGENT,
      },
    },
  ],
  webServer: {
    // Direct tsx CLI entry via `node` on PATH (no spaces/quotes in command
    // string so cmd/sh both parse cleanly, and no npx/npm shim needed).
    command: "node node_modules/tsx/dist/cli.mjs server.ts",
    cwd: __dirname,
    // Probe a lightweight API route for server readiness (not "/" whose cold
    // dev compile couples server startup to every client component compiling).
    url: `${BASE_URL}/api/whoami`,
    reuseExistingServer: false,
    timeout: 240_000,
    stdout: "ignore",
    stderr: "ignore",
    gracefulShutdown: {
      signal: "SIGTERM",
      timeout: 12_000,
    },
    env: {
      PATH: nodeDirOnPath,
      NODE_ENV: "development",
      STOA_HOST: "127.0.0.1",
      STOA_PORT: String(PORT),
      PORT: String(PORT),
      DB_PATH,
      // Next's dev-server single-instance lock lives under distDir. Use an
      // exact per-run child of ignored `.next/`, never the developer's own dir.
      STOA_DIST_DIR: path.relative(__dirname, DIST_DIR),
      STOA_HOME: STOA_HOME_DIR,
      STOA_PTY_HOST_NAME: PTY_HOST_NAME,
      HOME: HOME_DIR,
      USERPROFILE: HOME_DIR,
      STOA_BACKEND: "pty",
      STOA_PTY_HOST: "0",
      STOA_CONTAINER: "0",
      STOA_AUTH: "off",
      STOA_REQUIRE_AUTH: "0",
      STOA_SKIP_ENV_FILE: "1",
      // Isolate git global config and hooks for server-side git invocations
      // (status/diff/worktree helpers) so developer global hooks/signing never run.
      GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  },
});
