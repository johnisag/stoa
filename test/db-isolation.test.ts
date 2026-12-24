/**
 * The test harness must never resolve a real Stoa deployment database.
 *
 * `lib/db/index.ts` captures its path at module load from `DB_PATH`, else
 * `STOA_HOME/stoa.db`, else a legacy in-repo `./stoa.db`. `test/setup.ts` always
 * overrides `DB_PATH` to a per-worker temp file so that neither a worker nor a
 * process it spawns can open — and migrate — a database a caller or deployment
 * pointed it at. These assertions fail if that pin is removed OR replaced (a
 * relative path is the #147/#154 hazard in disguise), because the hazard is
 * otherwise invisible: every suite still passes while writing into real data.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { getDb, resolveDbPath } from "../lib/db/index";

const harnessPin = (
  globalThis as typeof globalThis & { __stoaTestDbPath?: string }
).__stoaTestDbPath;

const fold = (value: string) =>
  process.platform === "win32" ? value.toLowerCase() : value;

describe("test-suite DB isolation (test/setup.ts pin)", () => {
  it("resolves to an absolute DB_PATH for this worker", () => {
    expect(process.env.DB_PATH).toBeTruthy();
    expect(path.isAbsolute(process.env.DB_PATH!)).toBe(true);
    expect(resolveDbPath()).toBe(process.env.DB_PATH);
    // The harness pin marker must always reflect the active pin.
    expect(harnessPin).toBe(process.env.DB_PATH);
  });

  it("never resolves inside the canonical Stoa home", () => {
    const resolved = path.resolve(resolveDbPath());
    const liveDb = path.resolve(path.join(os.homedir(), ".stoa", "stoa.db"));
    expect(resolved).not.toBe(liveDb);
    // Not merely the file — nothing inside the deployment's own directory either
    // (guardrails, logs and worktrees live beside it).
    expect(path.dirname(resolved)).not.toBe(path.dirname(liveDb));
  });

  it("pins a unique per-worker file in the OS temp dir", () => {
    expect(harnessPin).toBeTruthy();
    expect(path.isAbsolute(harnessPin!)).toBe(true);
    const tmp = fold(path.resolve(os.tmpdir()));
    expect(fold(path.resolve(harnessPin!)).startsWith(tmp + path.sep)).toBe(
      true
    );
    // pid + random suffix: two workers — or two runs reusing a recycled pid —
    // never share a database path.
    const expected = new RegExp(
      `^stoa-test-${process.pid}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.db$`
    );
    expect(path.basename(harnessPin!)).toMatch(expected);
  });
});

const REGRESSION_TEST_NAME = "pins over a caller-supplied DB_PATH";

describe("test-suite DB isolation (pre-existing DB_PATH regression)", () => {
  it(
    REGRESSION_TEST_NAME,
    () => {
      if (process.env.STOA_DB_ISOLATION_CHILD === "1") {
        // Inner vitest worker: started with DB_PATH pointed at a pre-existing
        // sentinel database. setup.ts must have replaced the pin BEFORE lib/db
        // resolved its module-level path, and teardown must remove it afterwards.
        const sentinel = process.env.STOA_DB_ISOLATION_SENTINEL!;
        expect(harnessPin).toBeTruthy();
        expect(process.env.DB_PATH).toBe(harnessPin);
        expect(fold(path.resolve(process.env.DB_PATH!))).not.toBe(
          fold(path.resolve(sentinel))
        );
        expect(
          fold(path.resolve(process.env.DB_PATH!)).startsWith(
            fold(path.resolve(os.tmpdir())) + path.sep
          )
        ).toBe(true);

        getDb().prepare("SELECT 1").get();
        // Proves lib/db opened the isolated pin (not the supplied DB_PATH).
        expect(fs.existsSync(harnessPin!)).toBe(true);
        fs.writeFileSync(process.env.STOA_DB_ISOLATION_REPORT!, harnessPin!);
        return;
      }

      // Outer worker: launch a real vitest child with DB_PATH explicitly set to an
      // existing file (the old setup honoured it and skipped pinning).
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-db-sentinel-"));
      try {
        const sentinel = path.join(dir, "custom-live.db");
        const originals = new Map<string, Buffer>([
          [sentinel, Buffer.from("pre-existing caller database bytes")],
          [sentinel + "-wal", Buffer.from("sentinel wal bytes")],
          [sentinel + "-shm", Buffer.from("sentinel shm bytes")],
        ]);
        for (const [file, bytes] of originals) fs.writeFileSync(file, bytes);
        const reportPath = path.join(dir, "child-db-path.txt");

        const vitestBin = fileURLToPath(
          new URL("../node_modules/vitest/vitest.mjs", import.meta.url)
        );
        const root = fileURLToPath(new URL("..", import.meta.url));
        const result = spawnSync(
          process.execPath,
          [
            vitestBin,
            "run",
            "--project",
            "unit",
            "test/db-isolation.test.ts",
            "-t",
            REGRESSION_TEST_NAME,
            "--reporter=dot",
          ],
          {
            cwd: root,
            env: {
              ...process.env,
              DB_PATH: sentinel,
              STOA_DB_ISOLATION_CHILD: "1",
              STOA_DB_ISOLATION_SENTINEL: sentinel,
              STOA_DB_ISOLATION_REPORT: reportPath,
            },
            encoding: "utf8",
            timeout: 60000,
            windowsHide: true,
          }
        );

        expect(
          result.status,
          `child vitest failed (${result.error ?? ""}):\n${result.stdout}\n${result.stderr}`
        ).toBe(0);

        // Child opened its isolated DB; setup.ts teardown must have closed and
        // removed it along with its WAL/SHM files.
        const childDb = fs.readFileSync(reportPath, "utf8");
        expect(fold(childDb)).not.toBe(fold(sentinel));
        expect(childDb).not.toBe(process.env.DB_PATH);
        expect(fs.existsSync(childDb)).toBe(false);
        expect(fs.existsSync(childDb + "-wal")).toBe(false);
        expect(fs.existsSync(childDb + "-shm")).toBe(false);

        // The caller-supplied path (and its sidecars) was never opened or deleted.
        for (const [file, bytes] of originals) {
          expect(fs.existsSync(file)).toBe(true);
          expect(fs.readFileSync(file).equals(bytes)).toBe(true);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    90000
  );
});
