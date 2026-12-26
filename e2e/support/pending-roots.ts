import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Exact-path deferred cleanup for per-test sandbox roots on Windows.
 *
 * PTY child process cwd handles can still be held at fixture teardown even
 * after session DELETE returns. Paths whose synchronous removal did not fully
 * succeed are recorded in a manifest inside THIS run's server runtime dir
 * (never by scanning os.tmpdir()). They are retried at worker exit and again at
 * runner exit after the webServer has stopped, alongside exact-path guards.
 */

const MANIFEST_NAME = "pending-sandbox-roots.json";
const workerPending = new Set<string>();
let workerExitHookInstalled = false;

function isExactSandboxRoot(candidate: string): boolean {
  const resolved = path.resolve(candidate);
  return (
    path.dirname(resolved) === path.resolve(os.tmpdir()) &&
    path.basename(resolved).startsWith("stoa-e2e-test-")
  );
}

function isValidRuntimeRoot(runtimeRoot: string | undefined): boolean {
  if (!runtimeRoot) return false;
  const resolved = path.resolve(runtimeRoot);
  return (
    path.dirname(resolved) === path.resolve(os.tmpdir()) &&
    path.basename(resolved).startsWith("stoa-e2e-server-")
  );
}

function readManifest(manifestFile: string): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((p): p is string => typeof p === "string")
      : [];
  } catch {
    return [];
  }
}

function writeManifest(manifestFile: string, entries: string[]): void {
  const tmpFile = `${manifestFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify([...new Set(entries)]), "utf8");
  fs.renameSync(tmpFile, manifestFile);
}

function removeExactSandboxRoot(rootDir: string): boolean {
  if (!isExactSandboxRoot(rootDir)) return true;
  try {
    fs.rmSync(path.resolve(rootDir), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 150,
    });
  } catch {
    // Fall through to existence re-check below.
  }
  return !fs.existsSync(path.resolve(rootDir));
}

export function recordPendingSandboxRoot(rootDir: string): void {
  const resolved = path.resolve(rootDir);
  if (!isExactSandboxRoot(resolved)) return;

  workerPending.add(resolved);
  if (!workerExitHookInstalled) {
    workerExitHookInstalled = true;
    process.once("exit", () => {
      for (const entry of workerPending) {
        removeExactSandboxRoot(entry);
      }
    });
  }

  const runtimeRoot = process.env.STOA_E2E_RUNTIME_DIR;
  if (!isValidRuntimeRoot(runtimeRoot)) return;
  try {
    const manifestFile = path.join(runtimeRoot!, MANIFEST_NAME);
    const existing = readManifest(manifestFile);
    writeManifest(manifestFile, [...existing, resolved]);
  } catch {
    // Worker exit hook still retries this exact path.
  }
}

/**
 * Called only from global-teardown's process "exit" handler (after webServer
 * teardown stopped the server and its PTYs). Removes ONLY exact paths written
 * to this run's manifest — never enumerates shared os.tmpdir().
 */
export function drainPendingSandboxRoots(runtimeRoot: string): void {
  if (!isValidRuntimeRoot(runtimeRoot)) return;
  const manifestFile = path.join(path.resolve(runtimeRoot), MANIFEST_NAME);
  const entries = readManifest(manifestFile);
  for (const entry of entries) {
    removeExactSandboxRoot(entry);
  }
}
