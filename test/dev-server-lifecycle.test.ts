import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { execFileSync, spawn, type ChildProcess } from "child_process";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { isWindows, killTreeArgs } from "@/lib/platform";

// In-memory DB swap (same pattern as test/startup-commands-routes.test.ts).
const holder = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    get db() {
      return holder.db;
    },
    getDb: () => holder.db,
  };
});

import { queries } from "@/lib/db";
import {
  startServer,
  stopServer,
  restartServer,
  removeServer,
  getAllServers,
} from "@/lib/dev-servers";

const fixture = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "verification-descendant.cjs"
);
const projectId = "proj_ds";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stoa-dev-server-"));

const cleanupPids = new Set<number>();
const serverIds = new Set<string>();
const listeners = new Set<ChildProcess>();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKillPid(pid: number): void {
  if (!pid || !isAlive(pid)) return;
  try {
    const argv = killTreeArgs(pid, isWindows);
    if (argv) {
      execFileSync(argv[0], argv.slice(1), {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

async function waitForFile(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ port, host: "127.0.0.1" });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => {
      sock.destroy();
      resolve(false);
    });
  });
}

async function startListenerOnFreePort(): Promise<{
  port: number;
  pid: number;
  child: ChildProcess;
}> {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    ["-e", `require("net").createServer().listen(${port}, "127.0.0.1")`],
    { stdio: "ignore" }
  );
  listeners.add(child);
  if (child.pid) cleanupPids.add(child.pid);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(await canConnect(port))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(await canConnect(port)).toBe(true);
  return { port, pid: child.pid!, child };
}

function stopListener(child: ChildProcess): void {
  listeners.delete(child);
  if (child.pid) {
    cleanupPids.delete(child.pid);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

beforeAll(() => {
  const mem = new Database(":memory:");
  createSchema(mem);
  runMigrations(mem);
  holder.db = mem;
  queries
    .createProject(holder.db)
    .run(projectId, "DS", dir, "claude", "sonnet", null, 1);
});

afterAll(() => {
  holder.db.exec("DELETE FROM dev_servers; DELETE FROM projects;");
  holder.db.close();
  fs.rmSync(dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

afterEach(async () => {
  for (const id of [...serverIds]) {
    try {
      await removeServer(id);
    } catch {
      // Best-effort row/log cleanup.
    }
  }
  serverIds.clear();
  holder.db.exec("DELETE FROM dev_servers;");
  for (const child of [...listeners]) stopListener(child);
  for (const pid of [...cleanupPids]) forceKillPid(pid);
  cleanupPids.clear();
});

describe("dev-server lifecycle tracks only Stoa's own process", () => {
  it("stopServer kills the dev server's descendant process tree", async () => {
    const pidFile = path.join(dir, "descendant.pid");
    const server = await startServer({
      projectId,
      type: "node",
      name: "tree",
      command: `node "${fixture}" run "${pidFile}"`,
      workingDirectory: dir,
    });
    serverIds.add(server.id);

    await waitForFile(pidFile);
    await waitForFile(`${pidFile}.root`);
    const descendantPid = Number(fs.readFileSync(pidFile, "utf-8"));
    const rootPid = Number(fs.readFileSync(`${pidFile}.root`, "utf-8"));
    cleanupPids.add(descendantPid);
    cleanupPids.add(rootPid);

    await stopServer(server.id);

    const deadline = Date.now() + 3000;
    while (isAlive(descendantPid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(isAlive(descendantPid)).toBe(false);

    await removeServer(server.id);
    serverIds.delete(server.id);
    cleanupPids.clear();
  });

  it("stopServer leaves an unrelated listener on the same port alive", async () => {
    const { port, pid, child } = await startListenerOnFreePort();
    const id = "ds_unrelated_running";
    queries
      .createDevServer(holder.db)
      .run(
        id,
        projectId,
        "node",
        "other",
        "npm run dev",
        "running",
        null,
        null,
        JSON.stringify([port]),
        dir
      );
    serverIds.add(id);

    await stopServer(id);

    // Give a SIGTERM sent to the wrong process time to take effect.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(isAlive(pid)).toBe(true);
    expect(await canConnect(port)).toBe(true);

    stopListener(child);
    await removeServer(id);
    serverIds.delete(id);
  });

  it("getAllServers keeps a stopped row stopped when its port is occupied", async () => {
    const { port, child } = await startListenerOnFreePort();
    const id = "ds_unrelated_stopped";
    queries
      .createDevServer(holder.db)
      .run(
        id,
        projectId,
        "node",
        "stopped-card",
        "npm run dev",
        "stopped",
        null,
        null,
        JSON.stringify([port]),
        dir
      );
    serverIds.add(id);

    const all = await getAllServers();
    expect(all.find((s) => s.id === id)?.status).toBe("stopped");
    expect(
      (queries.getDevServer(holder.db).get(id) as { status: string }).status
    ).toBe("stopped");

    stopListener(child);
    await removeServer(id);
    serverIds.delete(id);
  });
});

describe("failed dev-server launches are reported as failed", () => {
  it("startServer rejects a failed docker launch and getAllServers reports failed", async () => {
    const emptyDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "stoa-dev-server-empty-")
    );
    const failProjectId = "proj_ds_docker_fail";
    queries
      .createProject(holder.db)
      .run(failProjectId, "DS fail", emptyDir, "claude", "sonnet", null, 2);

    try {
      await expect(
        startServer({
          projectId: failProjectId,
          type: "docker",
          name: "no-such-service",
          command: "no-such-service",
          workingDirectory: emptyDir,
        })
      ).rejects.toThrow();

      const all = await getAllServers();
      const failed = all.find((s) => s.project_id === failProjectId);
      if (failed) serverIds.add(failed.id);
      expect(failed?.status).toBe("failed");
      expect(
        (queries.getDevServer(holder.db).get(failed!.id) as { status: string })
          .status
      ).toBe("failed");
    } finally {
      holder.db.prepare("DELETE FROM projects WHERE id = ?").run(failProjectId);
      fs.rmSync(emptyDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });

  it("restartServer rejects a node row whose working directory is gone and marks it failed", async () => {
    const id = "ds_missing_folder";
    const missingDir = path.join(dir, "does-not-exist");
    queries
      .createDevServer(holder.db)
      .run(
        id,
        projectId,
        "node",
        "missing-folder",
        "node -v",
        "stopped",
        null,
        null,
        "[]",
        missingDir
      );
    serverIds.add(id);

    await expect(restartServer(id)).rejects.toThrow();

    expect(
      (queries.getDevServer(holder.db).get(id) as { status: string }).status
    ).toBe("failed");
    const all = await getAllServers();
    expect(all.find((s) => s.id === id)?.status).toBe("failed");
  });
});
