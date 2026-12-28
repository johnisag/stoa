import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { drainPendingSandboxRoots } from "./support/pending-roots";

/**
 * Register cleanup of ONLY this run's exact server runtime root and any exact
 * per-test sandbox roots recorded in its manifest.
 *
 * Playwright's top-level webServer plugin tears down AFTER globalTeardown, so
 * SQLite database files are still locked by the live server during
 * globalTeardown on Windows. Deleting at main-process "exit" runs after all
 * webServer teardown handlers have stopped the server.
 *
 * Never sweeps shared temp prefixes and verifies an ownership token written at
 * directory creation. Failure traces/screenshots live in a separate per-run
 * temp dir (config.outputDir) and are intentionally preserved.
 */
export default async function globalTeardown(): Promise<void> {
  const distDir = process.env.STOA_E2E_DIST_DIR;
  if (distDir) {
    const target = path.resolve(distDir);
    const nextRoot = path.resolve(__dirname, ".next");
    if (
      path.dirname(target) === nextRoot &&
      path.basename(target).startsWith("e2e-")
    ) {
      process.once("exit", () => {
        try {
          fs.rmSync(target, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 200,
          });
        } catch {
          // Best-effort exact-run Next output cleanup.
        }
      });
    }
  }

  const runtimeRoot = process.env.STOA_E2E_RUNTIME_DIR;
  const expectedToken = process.env.STOA_E2E_OWNER_TOKEN;
  if (!runtimeRoot || !expectedToken) return;

  const target = path.resolve(runtimeRoot);
  const tmp = path.resolve(os.tmpdir());
  const isExactOwnTempDir =
    path.dirname(target) === tmp &&
    path.basename(target).startsWith("stoa-e2e-server-");
  if (!isExactOwnTempDir) return;

  process.once("exit", () => {
    try {
      drainPendingSandboxRoots(target);
    } catch {
      // Best-effort deferred sandbox cleanup; never fail process exit.
    }
    try {
      const tokenFile = path.join(target, ".stoa-e2e-owner-token");
      if (fs.readFileSync(tokenFile, "utf8").trim() !== expectedToken.trim()) {
        return;
      }
      fs.rmSync(target, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    } catch {
      // Best-effort OS temp cleanup; never fail process exit.
    }
  });
}
