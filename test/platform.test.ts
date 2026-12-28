import { afterEach, describe, it, expect, vi } from "vitest";
import {
  claudeProjectDirName,
  expandHome,
  baseName,
  isPortInUse,
  resolveBinary,
  defaultInteractiveShell,
  extraBinDirsForPlatform,
  pathWithExtraBinDirs,
  stoaHomeDir,
} from "@/lib/platform";
import os from "os";
import path from "path";
import net from "net";

describe("stoaHomeDir", () => {
  it("uses the cross-platform default and expands an explicit tilde path", () => {
    expect(stoaHomeDir("")).toBe(path.join(os.homedir(), ".stoa"));
    expect(stoaHomeDir("~/custom-stoa")).toBe(
      path.join(os.homedir(), "custom-stoa")
    );
  });
});

describe("extraBinDirsForPlatform / pathWithExtraBinDirs (macOS Homebrew PATH)", () => {
  it("extraBinDirsForPlatform returns the Homebrew dirs only on darwin", () => {
    expect(extraBinDirsForPlatform("darwin")).toEqual([
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ]);
    expect(extraBinDirsForPlatform("linux")).toEqual([]);
    expect(extraBinDirsForPlatform("win32")).toEqual([]);
  });

  it("prepends the missing Homebrew dirs on macOS so tmux/gh/etc. resolve", () => {
    expect(pathWithExtraBinDirs("/usr/bin:/bin", "darwin")).toBe(
      "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
    );
  });

  it("is idempotent — won't duplicate an already-present dir", () => {
    expect(pathWithExtraBinDirs("/opt/homebrew/bin:/usr/bin", "darwin")).toBe(
      "/usr/local/bin:/opt/homebrew/bin:/usr/bin"
    );
    expect(
      pathWithExtraBinDirs("/opt/homebrew/bin:/usr/local/bin", "darwin")
    ).toBe("/opt/homebrew/bin:/usr/local/bin");
  });

  it("handles an empty base PATH on macOS", () => {
    expect(pathWithExtraBinDirs("", "darwin")).toBe(
      "/opt/homebrew/bin:/usr/local/bin"
    );
  });

  it("defaults base to process.env.PATH when omitted (macOS)", () => {
    const saved = process.env.PATH;
    process.env.PATH = "/usr/bin";
    try {
      expect(pathWithExtraBinDirs(undefined, "darwin")).toBe(
        "/opt/homebrew/bin:/usr/local/bin:/usr/bin"
      );
    } finally {
      process.env.PATH = saved;
    }
  });

  it("leaves PATH unchanged off macOS (Linux/Windows)", () => {
    expect(pathWithExtraBinDirs("/usr/bin:/bin", "linux")).toBe(
      "/usr/bin:/bin"
    );
    expect(pathWithExtraBinDirs("C:\\Windows\\System32", "win32")).toBe(
      "C:\\Windows\\System32"
    );
  });
});

describe("claudeProjectDirName", () => {
  it("encodes a Windows path to Claude's project-dir convention", () => {
    // Verified on disk: C:\my-projects\stoa -> c--my-projects-stoa
    expect(claudeProjectDirName("C:\\my-projects\\stoa")).toBe(
      "c--my-projects-stoa"
    );
  });

  it("lowercases the drive letter and handles forward slashes too", () => {
    expect(claudeProjectDirName("D:/Work/proj")).toBe("d--Work-proj");
  });

  it("encodes a POSIX path (leading separator -> leading dash)", () => {
    expect(claudeProjectDirName("/Users/me/my-projects/stoa")).toBe(
      "-Users-me-my-projects-stoa"
    );
  });

  it("replaces dots in path segments (the regression case)", () => {
    expect(claudeProjectDirName("C:\\src\\my.app")).toBe("c--src-my-app");
    expect(claudeProjectDirName("/home/me/.config/x")).toBe(
      "-home-me--config-x"
    );
  });
});

describe("expandHome", () => {
  it("expands a leading ~ to the home directory", () => {
    expect(expandHome("~")).toBe(os.homedir());
    expect(expandHome(path.join("~", "x"))).toBe(path.join(os.homedir(), "x"));
  });
  it("leaves non-tilde paths unchanged", () => {
    expect(expandHome("C:\\abs\\path")).toBe("C:\\abs\\path");
    expect(expandHome("/abs/path")).toBe("/abs/path");
  });
});

describe("baseName (re-exported pure helper)", () => {
  it("is separator-agnostic", () => {
    expect(baseName("C:\\my-projects\\stoa")).toBe("stoa");
    expect(baseName("/a/b/c")).toBe("c");
  });
});

describe("isPortInUse", () => {
  it("is true while a port is bound and false once it's free", async () => {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as net.AddressInfo).port;
    expect(await isPortInUse(port)).toBe(true);
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await isPortInUse(port)).toBe(false);
  });
});

describe("resolveBinary / defaultInteractiveShell", () => {
  it("resolves node (on PATH in every environment)", () => {
    const resolved = resolveBinary("node");
    expect(resolved).toBeTruthy();
    expect(resolved!.toLowerCase()).toContain("node");
  });
  it("returns null for a binary that does not exist", () => {
    expect(resolveBinary("definitely-not-a-real-binary-xyz")).toBeNull();
  });
  it("picks a non-empty interactive shell for the platform", () => {
    expect(defaultInteractiveShell().length).toBeGreaterThan(0);
  });
});

// Simulate Windows (or POSIX) at module load so the module-level `isWindows`
// constant and `execFileSync` seam are both exercised deterministically on every
// host OS (CI runs on Windows, macOS, and Linux).
async function withPlatformResolveBinary<T>(
  platform: NodeJS.Platform,
  opts: { whereOutput?: string; error?: unknown; pathext?: string },
  run: (
    resolve: (name: string) => string | null,
    execFileSyncMock: ReturnType<typeof vi.fn>
  ) => T
): Promise<T> {
  const originalPlatform = Object.getOwnPropertyDescriptor(
    process,
    "platform"
  )!;
  const savedPathExt = process.env.PATHEXT;
  const execFileSyncMock = vi.fn(() => {
    if (opts.error !== undefined) throw opts.error;
    return opts.whereOutput ?? "";
  });
  Object.defineProperty(process, "platform", {
    ...originalPlatform,
    value: platform,
  });
  if (opts.pathext === undefined) {
    delete process.env.PATHEXT;
  } else {
    process.env.PATHEXT = opts.pathext;
  }
  vi.resetModules();
  vi.doMock("child_process", async (importOriginal) => ({
    ...(await importOriginal<typeof import("child_process")>()),
    execFileSync: execFileSyncMock,
  }));
  try {
    const mod = await import("@/lib/platform");
    expect(mod.isWindows).toBe(platform === "win32");
    return run(mod.resolveBinary, execFileSyncMock);
  } finally {
    vi.doUnmock("child_process");
    vi.resetModules();
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", originalPlatform);
    if (savedPathExt === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = savedPathExt;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveBinary on simulated Windows (.cmd shims)", () => {
  it("prefers the .cmd shim over an npm extensionless script or .ps1 listed first by `where`", async () => {
    const dir = "C:\\Users\\Dev\\AppData\\Roaming\\npm";
    await withPlatformResolveBinary(
      "win32",
      {
        whereOutput: [
          `${dir}\\claude`,
          `${dir}\\claude.cmd`,
          `${dir}\\claude.ps1`,
          "",
        ].join("\r\n"),
      },
      (resolve, execMock) => {
        expect(resolve("claude")).toBe(`${dir}\\claude.cmd`);
        expect(execMock).toHaveBeenCalledTimes(1);
        expect(execMock.mock.calls[0][0]).toBe("where");
        expect(execMock.mock.calls[0][1]).toEqual(["claude"]);
        expect(execMock.mock.calls[0][2]).toMatchObject({
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        });
      }
    );
  });

  it("matches PATHEXT executables case-insensitively and honors a custom PATHEXT", async () => {
    await withPlatformResolveBinary(
      "win32",
      {
        pathext: ".EXE;.CMD",
        whereOutput:
          "C:\\tools\\agent.ps1\r\nC:\\tools\\agent.CMD\r\nC:\\tools\\agent.EXE\r\n",
      },
      (resolve, execMock) => {
        expect(resolve("agent")).toBe("C:\\tools\\agent.CMD");
        expect(execMock.mock.calls[0][1]).toEqual(["agent"]);
      }
    );
  });

  it("passes a space/metacharacter name as ONE argv element (no shell) and falls back / nulls cleanly", async () => {
    const hostileName = "my tool;$(id)";
    await withPlatformResolveBinary(
      "win32",
      { whereOutput: `C:\\npm\\${hostileName}.cmd\n` },
      (resolve, execMock) => {
        expect(resolve(hostileName)).toBe(`C:\\npm\\${hostileName}.cmd`);
        expect(execMock.mock.calls[0][0]).toBe("where");
        expect(execMock.mock.calls[0][1]).toEqual([hostileName]);
        expect(execMock.mock.calls[0][2]).toMatchObject({
          windowsHide: true,
        });
      }
    );

    // Only non-PATHEXT extensions present → documented fallback to first line.
    await withPlatformResolveBinary(
      "win32",
      { whereOutput: "C:\\npm\\thing\r\nC:\\npm\\thing.ps1\r\n" },
      (resolve) => {
        expect(resolve("thing")).toBe("C:\\npm\\thing");
      }
    );

    // `where` non-zero exit (throws) or empty output → null, never a shell string.
    await withPlatformResolveBinary(
      "win32",
      { error: new Error("INFO: Could not find files") },
      (resolve, execMock) => {
        expect(resolve("missing-cli")).toBeNull();
        expect(execMock.mock.calls[0][0]).toBe("where");
      }
    );
    await withPlatformResolveBinary(
      "win32",
      { whereOutput: "\r\n   \r\n" },
      (resolve) => {
        expect(resolve("missing-cli")).toBeNull();
      }
    );
  });

  it("contrast: simulated POSIX uses `which` (not `where`) and returns the first line", async () => {
    await withPlatformResolveBinary(
      "linux",
      { whereOutput: "/usr/local/bin/claude\n/opt/claude/claude\n" },
      (resolve, execMock) => {
        expect(resolve("claude")).toBe("/usr/local/bin/claude");
        expect(execMock.mock.calls[0][0]).toBe("which");
        expect(execMock.mock.calls[0][1]).toEqual(["claude"]);
        expect(execMock.mock.calls[0][2]).toMatchObject({
          windowsHide: false,
        });
      }
    );
  });
});
