import fs from "fs";
import os from "os";
import path from "path";
import net from "net";
import { execFileSync } from "child_process";

// Unique per-process IPC endpoint and isolated temp state home so this suite never
// shares a pipe/socket or STOA_HOME with a developer's running Stoa instance.
process.env.STOA_PTY_HOST_NAME = "stoa-pty-b-" + process.pid;
const originalStoaHome = process.env.STOA_HOME;
const isolatedStoaHome = fs.mkdtempSync(
  path.join(os.tmpdir(), "stoa-pty-backend-home-")
);
process.env.STOA_HOME = isolatedStoaHome;

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { PtyBackend } from "@/lib/session-backend/pty-backend";
import {
  LocalTransport,
  HostTransport,
  type PtyTransport,
} from "@/lib/session-backend/pty/transport";
import { startHost, stopHost } from "@/lib/session-backend/pty/host";
import {
  _resetRegistryForTests,
  listSessions,
} from "@/lib/session-backend/pty/registry";
import { getHostClient } from "@/lib/session-backend/pty/host-client";
import { hostAddress } from "@/lib/session-backend/pty/protocol";
import {
  defaultInteractiveShell,
  isWindows,
  normalizePathForCompare,
} from "@/lib/platform";
import { resolveDbPath } from "@/lib/db";

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return fn();
}

const ALIVE = ["-e", "setInterval(() => {}, 1000)"];
const ECHO = [
  "-e",
  "process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => process.stdout.write('GOT:' + d));",
];

const trackedPids = new Set<number>();
const tempDirs = new Set<string>();
let keyCounter = 0;

function trackRegistryPids(): void {
  for (const s of listSessions()) trackedPids.add(s.pid);
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  } catch {
    // Best-effort cleanup; afterAll sweeps again.
  }
}

function uniqueKey(prefix: string): string {
  return `${prefix}-${process.pid}-${++keyCounter}`;
}

function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen >= 0 && /^\s*[ZX]/.test(stat.slice(rparen + 1))) return false;
    } catch {
      // Fall through to signal-0 probe.
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killPidBestEffort(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Snapshot persistent child PIDs of ppid across two snapshots so probe processes
 * themselves (powershell/ps) never count as survivors. */
function persistentChildPids(ppid: number): Promise<number[]> {
  if (isWindows) {
    const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${ppid}" | ForEach-Object { $_.ProcessId }`;
    const sample = () => {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 8000,
          maxBuffer: 1024 * 1024,
        }
      ) as string;
      return new Set(
        out
          .split(/\r?\n/)
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid)
      );
    };
    return (async () => {
      const a = sample();
      await new Promise((r) => setTimeout(r, 150));
      const b = sample();
      return [...a].filter((p) => b.has(p));
    })();
  }
  const sample = () => {
    const out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    }) as string;
    const set = new Set<number>();
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const parent = Number(m[2]);
      if (parent === ppid && pid > 1 && pid !== process.pid) set.add(pid);
    }
    return set;
  };
  return (async () => {
    const a = sample();
    await new Promise((r) => setTimeout(r, 120));
    const b = sample();
    return [...a].filter((p) => b.has(p));
  })();
}

function canConnect(address: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection(address);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    sock.once("error", () => {
      clearTimeout(timer);
      finish(false);
    });
    sock.once("close", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

function canonicalEqual(a: string, b: string): boolean {
  return (
    normalizePathForCompare(fs.realpathSync(a)) ===
    normalizePathForCompare(fs.realpathSync(b))
  );
}

// The SAME contract, run against both transports — proving Tier 1 (in-process
// registry) and Tier 2 (host daemon) share one PtyBackend implementation.
function runContract(
  makeBackend: () => PtyBackend,
  makeTransport: () => PtyTransport
) {
  it("create(argv): spawns a session visible to exists/list/listWithActivity", async () => {
    const backend = makeBackend();
    await backend.create({
      name: "b-1",
      cwd: process.cwd(),
      command: "",
      binary: "node",
      args: ALIVE,
    });
    expect(await backend.exists("b-1")).toBe(true);
    expect(await backend.list()).toContain("b-1");
    const activity = await backend.listWithActivity();
    expect(activity.some((a) => a.name === "b-1")).toBe(true);
    expect(await backend.getPanePath("b-1")).toBeTruthy();
    expect(await backend.getEnv("b-1", "ANYTHING")).toBeNull();
    await backend.kill("b-1");
    expect(await backend.exists("b-1")).toBe(false);
  });

  it("input ops (sendKeysLiteral / pasteText) reach the process stdin", async () => {
    const backend = makeBackend();
    await backend.create({
      name: "b-echo",
      cwd: process.cwd(),
      command: "",
      binary: "node",
      args: ECHO,
    });
    await new Promise((r) => setTimeout(r, 600)); // let node start reading stdin

    // A pty starts in canonical (line) mode, so input is delivered on Enter.
    await backend.sendKeysLiteral("b-echo", "hello");
    await backend.sendEnter("b-echo");
    await waitFor(async () =>
      (await backend.capture("b-echo", { lines: 100 })).includes("GOT:hello")
    );
    expect(await backend.capture("b-echo", { lines: 100 })).toContain(
      "GOT:hello"
    );

    await backend.pasteText("b-echo", "pasted", { enter: true });
    await waitFor(async () =>
      (await backend.capture("b-echo", { lines: 100 })).includes("pasted")
    );
    expect(await backend.capture("b-echo", { lines: 100 })).toContain("pasted");

    await backend.kill("b-echo");
  });

  it("empty environment overlays clear inherited authority values", async () => {
    const previous = {
      STOA_TOKEN: process.env.STOA_TOKEN,
      CONDUCTOR_SESSION_ID: process.env.CONDUCTOR_SESSION_ID,
      DB_PATH: process.env.DB_PATH,
    };
    process.env.STOA_TOKEN = "parent-stoa-token";
    process.env.CONDUCTOR_SESSION_ID = "parent-conductor";
    process.env.DB_PATH = "parent-database";
    const backend = makeBackend();
    try {
      await backend.create({
        name: "b-env-clear",
        cwd: process.cwd(),
        command: "",
        binary: "node",
        args: [
          "-e",
          "setInterval(() => process.stdout.write('AUTH:<' + process.env.STOA_TOKEN + '>|<' + process.env.CONDUCTOR_SESSION_ID + '>|<' + process.env.DB_PATH + '>\\r\\n'), 250);",
        ],
        env: {
          STOA_TOKEN: "",
          CONDUCTOR_SESSION_ID: "",
          DB_PATH: "",
        },
      });
      const seen = await waitFor(async () =>
        (await backend.capture("b-env-clear", { lines: 20 })).includes(
          "AUTH:<>|<>|<>"
        )
      );
      expect(
        seen,
        JSON.stringify({
          alive: await backend.exists("b-env-clear"),
          capture: await backend.capture("b-env-clear", { lines: 20 }),
        })
      ).toBe(true);
    } finally {
      await backend.kill("b-env-clear");
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  it("create(argv): hostile single arg and worktree cwd stay literal; PWN never exists", async () => {
    const backend = makeBackend();
    const baseDir = makeTempDir("stoa-pty-argv-");
    const worktreeDir = path.join(baseDir, "worktree", "feature-wt");
    fs.mkdirSync(worktreeDir, { recursive: true });
    const expectedCwd = fs.realpathSync(worktreeDir);
    const name = uniqueKey("b-argv");
    const canaryPath = path.join(worktreeDir, "argv-canary.json");
    const userCanaryArg =
      "spaces here \"double quotes\" 'single quotes' $HOME `touch PWN_BACKTICK` ; $(touch PWN)";
    // Exact acceptance script shape plus pid so we can prove the process exited.
    const canaryScript =
      "require('fs').writeFileSync('argv-canary.json', JSON.stringify({cwd: process.cwd(), arg: process.argv[1], pid: process.pid}))";

    try {
      await backend.create({
        name,
        cwd: worktreeDir,
        command: "",
        binary: process.execPath,
        args: ["-e", canaryScript, userCanaryArg],
      });
      trackRegistryPids();

      let parsed: { cwd: string; arg: string; pid: number } | undefined;
      const wrote = await waitFor(() => {
        try {
          parsed = JSON.parse(fs.readFileSync(canaryPath, "utf8"));
          return Boolean(parsed && typeof parsed.arg === "string");
        } catch {
          return false;
        }
      }, 15000);
      expect(wrote).toBe(true);
      expect(parsed).toBeDefined();

      // Byte-equal single argv token: no shell word-splitting, expansion or quoting.
      expect(parsed!.arg).toBe(userCanaryArg);
      expect(
        Buffer.from(parsed!.arg, "utf8").equals(
          Buffer.from(userCanaryArg, "utf8")
        )
      ).toBe(true);
      expect(
        canonicalEqual(parsed!.cwd, expectedCwd),
        `child cwd ${parsed!.cwd} vs expected ${expectedCwd}`
      ).toBe(true);
      expect(normalizePathForCompare(parsed!.cwd)).toBe(
        normalizePathForCompare(expectedCwd)
      );
      trackedPids.add(parsed!.pid);

      // Canary process exits on its own cleanly; no shell payload ever spawned a process.
      await waitFor(async () => !(await backend.exists(name)), 10000);
      await new Promise((r) => setTimeout(r, 200));
      expect(fs.existsSync(path.join(worktreeDir, "PWN"))).toBe(false);
      expect(fs.existsSync(path.join(baseDir, "PWN"))).toBe(false);
      expect(fs.existsSync(path.join(process.cwd(), "PWN"))).toBe(false);
      expect(fs.existsSync(path.join(worktreeDir, "PWN_BACKTICK"))).toBe(false);
      expect(processExists(parsed!.pid)).toBe(false);
    } finally {
      await backend.kill(name).catch(() => {});
      removeTempDir(baseDir);
    }
  }, 45_000);

  it("plain shell spawn (binary omitted) runs defaultInteractiveShell() in canonical cwd", async () => {
    const transport = makeTransport();
    const backend = makeBackend();
    const dir = makeTempDir("stoa-pty-shell-cwd-");
    // Native realpath expands Windows 8.3 temp paths to the shell's long cwd.
    const canonicalCwd = fs.realpathSync.native(dir);
    const key = uniqueKey("b-shell");
    const shellBin = defaultInteractiveShell();

    try {
      const handle = await transport.attachStream({
        key,
        // binary omitted -> plain interactive shell via defaultInteractiveShell().
        spawn: { cwd: canonicalCwd },
        cols: 140,
        rows: 40,
        onOutput: () => {},
        onExit: () => {},
      });
      expect(typeof handle.snapshot).toBe("string");
      trackRegistryPids();
      expect(await transport.exists(key)).toBe(true);
      const panePath = await transport.panePath(key);
      expect(panePath).not.toBeNull();
      expect(normalizePathForCompare(panePath!)).toBe(
        normalizePathForCompare(canonicalCwd)
      );

      const isPs = isWindows && /pwsh|powershell/i.test(shellBin);
      const cmdLine = isWindows
        ? isPs
          ? 'Write-Output ("CWD_OUT:" + (Get-Location).Path + "#EXE#" + [IO.Path]::GetFileNameWithoutExtension((Get-Process -Id $PID).Path))'
          : "echo CWD_OUT:%CD%#EXE#cmd"
        : 'n=${0##*/}; n=${n#-}; printf \'CWD_OUT:%s#EXE#%s\\n\' "$PWD" "$n"';

      transport.write(key, cmdLine + "\r");

      let found: { cwd: string; exe: string } | null = null;
      const saw = await waitFor(async () => {
        const text = await backend.capture(key, { lines: 200 });
        for (const raw of text.split("\n")) {
          const m = /^CWD_OUT:(.+)#EXE#([A-Za-z0-9_.-]+)$/.exec(raw.trim());
          if (m) {
            found = { cwd: m[1], exe: m[2] };
            return true;
          }
        }
        return false;
      }, 15000);
      expect(saw).toBe(true);
      expect(found).not.toBeNull();
      expect(normalizePathForCompare(found!.cwd)).toBe(
        normalizePathForCompare(canonicalCwd)
      );

      const expectedExe = path
        .basename(shellBin)
        .replace(/\.exe$/i, "")
        .toLowerCase();
      expect(found!.exe.replace(/\.exe$/i, "").toLowerCase()).toBe(expectedExe);

      // Still a live interactive shell: handles a second command and survives handle detach.
      transport.write(key, "echo SECOND_SHELL_OK_42\r");
      const secondOk = await waitFor(
        async () =>
          (await backend.capture(key, { lines: 200 }))
            .split("\n")
            .some((l) => l.trim() === "SECOND_SHELL_OK_42"),
        10000
      );
      expect(secondOk).toBe(true);
      expect(await transport.exists(key)).toBe(true);
      handle.detach();
      expect(await transport.exists(key)).toBe(true);
    } finally {
      await transport.kill(key).catch(() => {});
      removeTempDir(dir);
    }
  }, 45_000);

  it("rename moves the session; a no-op rename rejects", async () => {
    const backend = makeBackend();
    await backend.create({
      name: "r-old",
      cwd: process.cwd(),
      command: "",
      binary: "node",
      args: ALIVE,
    });
    await backend.rename("r-old", "r-new");
    expect(await backend.exists("r-new")).toBe(true);
    expect(await backend.exists("r-old")).toBe(false);
    await expect(backend.rename("does-not-exist", "x")).rejects.toThrow();
    await backend.kill("r-new");
  });

  it("capture of a missing session is empty; exists is false", async () => {
    const backend = makeBackend();
    expect(await backend.capture("nope")).toBe("");
    expect(await backend.exists("nope")).toBe(false);
  });
}

describe("PtyBackend over LocalTransport (Tier 1)", () => {
  afterEach(async () => {
    trackRegistryPids();
    await _resetRegistryForTests();
  });
  runContract(
    () => new PtyBackend(new LocalTransport()),
    () => new LocalTransport()
  );
});

describe("PtyBackend over HostTransport (Tier 2)", () => {
  beforeAll(async () => {
    expect(await startHost()).toBe(true);
  });
  afterAll(async () => {
    await _resetRegistryForTests();
    getHostClient().close();
    await stopHost();
  });
  afterEach(async () => {
    trackRegistryPids();
    await _resetRegistryForTests();
  });
  runContract(
    () => new PtyBackend(new HostTransport()),
    () => new HostTransport()
  );
});

// Lock the exact control bytes (no spawn → deterministic, cross-platform): a
// spy transport records writes so a regression in the ESC/Enter byte is caught.
describe("PtyBackend control bytes", () => {
  it("sendEnter writes CR, sendEscape writes the ESC byte", async () => {
    const writes: Array<[string, string]> = [];
    const spy = {
      write: (key: string, data: string) => writes.push([key, data]),
    } as unknown as import("@/lib/session-backend/pty/transport").PtyTransport;
    const backend = new PtyBackend(spy);
    await backend.sendEnter("s1");
    await backend.sendEscape("s1");
    expect(writes).toEqual([
      ["s1", "\r"],
      ["s1", "\x1b"],
    ]);
  });

  it("pasteText sends the bracketed body + Enter as ONE write (no split)", async () => {
    const writes: Array<[string, string]> = [];
    const spy = {
      write: (key: string, data: string) => writes.push([key, data]),
    } as unknown as import("@/lib/session-backend/pty/transport").PtyTransport;
    const backend = new PtyBackend(spy);
    await backend.pasteText("s1", "hello", { enter: true });
    // Single frame — body + Enter can't be split across the Tier-2 socket.
    expect(writes).toEqual([["s1", "\x1b[200~hello\x1b[201~\r"]]);
  });

  it("pasteText without enter omits the CR (still one write)", async () => {
    const writes: Array<[string, string]> = [];
    const spy = {
      write: (key: string, data: string) => writes.push([key, data]),
    } as unknown as import("@/lib/session-backend/pty/transport").PtyTransport;
    await new PtyBackend(spy).pasteText("s1", "hi");
    expect(writes).toEqual([["s1", "\x1b[200~hi\x1b[201~"]]);
  });
});

afterAll(() => {
  if (originalStoaHome === undefined) delete process.env.STOA_HOME;
  else process.env.STOA_HOME = originalStoaHome;
  removeTempDir(isolatedStoaHome);
  for (const dir of tempDirs) removeTempDir(dir);
  tempDirs.clear();
});

describe("Real PTY teardown leaves zero orphans and isolated state (line 98)", () => {
  it("zero live sessions, zero surviving child PIDs, and stopped daemon IPC endpoint after teardown", async () => {
    trackRegistryPids();
    await _resetRegistryForTests();
    getHostClient().close();
    await stopHost();

    expect(listSessions()).toHaveLength(0);
    expect(listSessions().some((s) => s.alive)).toBe(false);

    // Every PID ever observed in the registry during this file must be gone.
    const survivors = [...trackedPids].filter((pid) => processExists(pid));
    if (survivors.length > 0) {
      await waitFor(
        () => [...trackedPids].every((pid) => !processExists(pid)),
        5000
      );
    }
    const stillAlive = [...trackedPids].filter((pid) => processExists(pid));
    // Clean machine even on failure before failing the assertion.
    for (const pid of stillAlive) killPidBestEffort(pid);
    expect(stillAlive).toEqual([]);

    // Also catch any child processes reparented under or still parented to this
    // worker that never appeared in the registry at afterEach (e.g. killed via
    // synchronous killSession earlier in a test).
    await new Promise((r) => setTimeout(r, 300));
    const workerChildren = await persistentChildPids(process.pid);
    expect(workerChildren).toEqual([]);

    // Daemon socket/named pipe must no longer accept connections.
    expect(await canConnect(hostAddress())).toBe(false);

    // Unique per-process IPC name and isolated temp DB_PATH / STOA_HOME.
    expect(process.env.STOA_PTY_HOST_NAME).toBe("stoa-pty-b-" + process.pid);
    expect(isolatedStoaHome).not.toBe(originalStoaHome);
    expect(
      path
        .relative(os.tmpdir(), path.resolve(isolatedStoaHome))
        .startsWith("..")
    ).toBe(false);
    const dbPath = path.resolve(resolveDbPath());
    expect(dbPath).toBe(path.resolve(process.env.DB_PATH!));
    expect(path.relative(os.tmpdir(), dbPath).startsWith("..")).toBe(false);
    expect(dbPath.startsWith(path.resolve(process.cwd()) + path.sep)).toBe(
      false
    );
  }, 45_000);
});
