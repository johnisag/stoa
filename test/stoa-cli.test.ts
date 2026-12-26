import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from "vitest";
import { createRequire } from "module";
import { spawnSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, parse, sep } from "path";
import net from "net";

// The CLI is a CommonJS script (runs under plain `node`); load it via
// createRequire so this ESM/TS test can import its pure helpers. main() is
// guarded by `require.main === module`, so importing has no side effects.
const originalSkipEnvFile = process.env.STOA_SKIP_ENV_FILE;
process.env.STOA_SKIP_ENV_FILE = "1";
const require = createRequire(import.meta.url);
const CLI_PATH = "../scripts/stoa.js";
const {
  isGitInstall,
  parseEnvFile,
  loadEnvFile,
  resolveStoaHome,
  stoaStatePaths,
  commandSpec,
  buildIsComplete,
  parseNodeMajor,
  checkNodeVersion,
  doctorExitCode,
  formatDoctorLine,
  parsePort,
  checkPortFree,
  checkNativeModule,
  isIgnoreScriptsEnabled,
  checkIgnoreScripts,
  NODE_MIN_MAJOR,
  NATIVE_MODULES,
  nativeRebuildArgs,
  toolchainHint,
  decideUninstall,
} = require(CLI_PATH) as {
  isGitInstall: (dir?: string) => boolean;
  parseEnvFile: (content: string) => Record<string, string>;
  loadEnvFile: (dir: string) => Record<string, string>;
  resolveStoaHome: (value?: string, userHome?: string) => string;
  stoaStatePaths: (
    value?: string,
    userHome?: string
  ) => {
    stoaHome: string;
    pidFile: string;
    logDir: string;
    logFile: string;
    tokenFile: string;
  };
  commandSpec: (
    cmd: string,
    args?: string[]
  ) => { file: string; args: string[] };
  buildIsComplete: (dir?: string) => boolean;
  parseNodeMajor: (v: string) => number | null;
  checkNodeVersion: (
    v: string,
    min?: number
  ) => { name: string; status: string; detail: string; hint?: string };
  doctorExitCode: (results: { status: string }[]) => number;
  formatDoctorLine: (r: {
    name: string;
    status: string;
    detail: string;
    hint?: string;
  }) => string;
  parsePort: (v: unknown) => number | null;
  checkPortFree: (port: number, host?: string) => Promise<boolean>;
  checkNativeModule: (
    name: string,
    load?: (n: string) => unknown
  ) => { name: string; status: string; detail: string; hint?: string };
  isIgnoreScriptsEnabled: (v: unknown) => boolean;
  checkIgnoreScripts: (v: unknown) => {
    name: string;
    status: string;
    detail: string;
    hint?: string;
  };
  NODE_MIN_MAJOR: number;
  NATIVE_MODULES: string[];
  nativeRebuildArgs: () => string[];
  toolchainHint: () => string;
  decideUninstall: (state: {
    home: string;
    yes?: boolean;
    isTty?: boolean;
    exists: (p: string) => boolean;
    repoDir?: string;
    userHome?: string;
  }) => { ok: true } | { ok: false; reason: string };
};

function loadCliWith(env: Record<string, string | undefined>) {
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "STOA_PORT",
    "PORT",
    "STOA_HOME",
    "STOA_SKIP_ENV_FILE",
  ] as const;
  const overrides: Record<(typeof keys)[number], string | undefined> = {
    STOA_PORT: env.STOA_PORT,
    PORT: env.PORT,
    STOA_HOME: env.STOA_HOME,
    STOA_SKIP_ENV_FILE: "1",
  };

  for (const key of keys) {
    saved[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }

  delete require.cache[require.resolve(CLI_PATH)];
  try {
    return require(CLI_PATH) as {
      PORT: string;
      serverEnv: () => NodeJS.ProcessEnv;
      stoaPaths: ReturnType<typeof stoaStatePaths>;
    };
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const tmpDirs: string[] = [];
function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), "stoa-cli-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0))
    rmSync(d, { recursive: true, force: true });
  delete require.cache[require.resolve(CLI_PATH)];
});

afterAll(() => {
  if (originalSkipEnvFile === undefined) delete process.env.STOA_SKIP_ENV_FILE;
  else process.env.STOA_SKIP_ENV_FILE = originalSkipEnvFile;
});

describe("stoa CLI: isGitInstall (git-checkout vs npm-global detection)", () => {
  it("returns false for a plain directory (e.g. an npm-global install)", () => {
    expect(isGitInstall(freshDir())).toBe(false);
  });

  it("returns true when a .git directory is present (a git clone)", () => {
    const dir = freshDir();
    mkdirSync(join(dir, ".git"));
    expect(isGitInstall(dir)).toBe(true);
  });

  it("returns true when .git is a file (linked git worktree)", () => {
    const dir = freshDir();
    writeFileSync(join(dir, ".git"), "gitdir: ../.git/worktrees/repo\n");
    expect(isGitInstall(dir)).toBe(true);
  });
});

describe("stoa CLI: port resolution", () => {
  // In VM test pools the module cannot be reliably re-evaluated per case, so
  // load it once and vary env via vi.stubEnv (which is visible to the getter).
  const cli = loadCliWith({ STOA_PORT: undefined, PORT: undefined });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 3011 when neither STOA_PORT nor PORT is set", () => {
    expect(cli.PORT).toBe("3011");
    expect(cli.serverEnv().PORT).toBe("3011");
  });

  it("maps STOA_PORT into the spawned server env as PORT", () => {
    vi.stubEnv("STOA_PORT", "3022");
    expect(cli.PORT).toBe("3022");
    expect(cli.serverEnv().PORT).toBe("3022");
  });

  it("honors raw PORT only when STOA_PORT is unset", () => {
    vi.stubEnv("PORT", "4000");
    expect(cli.PORT).toBe("4000");
    vi.stubEnv("STOA_PORT", "3022");
    expect(cli.PORT).toBe("3022");
  });

  it("emits exactly one canonical PORT key", () => {
    vi.stubEnv("Port", "9999");
    vi.stubEnv("STOA_PORT", "3022");
    const env = cli.serverEnv();
    expect(Object.keys(env).filter((k) => k.toUpperCase() === "PORT")).toEqual([
      "PORT",
    ]);
    expect(env.PORT).toBe("3022");
  });
});

describe("stoa CLI: .env loading", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {
      STOA_PORT: process.env.STOA_PORT,
      FROM_FILE: process.env.FROM_FILE,
      STOA_SKIP_ENV_FILE: process.env.STOA_SKIP_ENV_FILE,
    };
    delete process.env.STOA_PORT;
    delete process.env.FROM_FILE;
    delete process.env.STOA_SKIP_ENV_FILE;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("parses comments, export prefixes, quotes, spaces, BOM, and inner equals", () => {
    expect(
      parseEnvFile(
        "\uFEFF# comment\nexport STOA_PORT = \"3022\"\nTOKEN='a=b'\nBAD-KEY=x\n"
      )
    ).toEqual({ STOA_PORT: "3022", TOKEN: "a=b" });
  });

  it("loads .env without clobbering real environment values", () => {
    const dir = freshDir();
    process.env.STOA_PORT = "9999";
    writeFileSync(join(dir, ".env"), "STOA_PORT=3022\nFROM_FILE=yes\n");

    expect(loadEnvFile(dir)).toEqual({
      STOA_PORT: "3022",
      FROM_FILE: "yes",
    });
    expect(process.env.STOA_PORT).toBe("9999");
    expect(process.env.FROM_FILE).toBe("yes");
  });
});

describe("stoa CLI: command resolution", () => {
  it("resolves commands from PATH without shell:true", () => {
    const dir = freshDir();
    const savedPath = process.env.PATH;
    const savedPathext = process.env.PATHEXT;
    const name = process.platform === "win32" ? "fake-tool.cmd" : "fake-tool";
    const fake = join(dir, name);
    writeFileSync(fake, "");
    if (process.platform !== "win32") chmodSync(fake, 0o755);

    process.env.PATH = dir;
    process.env.PATHEXT = ".CMD";
    try {
      const spec = commandSpec("fake-tool", ["a"]);
      if (process.platform === "win32") {
        expect(spec.file.toLowerCase()).toContain("cmd");
        // cmd.exe /c with the path + args as their OWN argv entries (Node quotes
        // each; no /s, so the quotes survive). The shim path is one element.
        expect(spec.args[0]).toBe("/c");
        expect(spec.args[1].toLowerCase()).toBe(fake.toLowerCase());
        expect(spec.args.slice(2)).toEqual(["a"]);
      } else {
        expect(spec).toEqual({ file: fake, args: ["a"] });
      }
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedPathext === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = savedPathext;
    }
  });

  // Regression: `stoa update`/`install` silently failed when npm/node lived under a
  // spaced path (`C:\Program Files\...`). The old `/d /s /c` form let cmd strip
  // Node's quotes and split the path → `'C:\Program' is not recognized`, and the
  // update then restarted on the OLD build. The spaced path must stay a SINGLE argv
  // element so Node quotes it and plain `/c` keeps it intact.
  it("keeps a spaced .cmd path as one argv element (the 'C:\\Program Files' bug)", () => {
    // An absolute, non-existent path resolves to itself (resolveCommand → null →
    // fallback), so we control the spaces without needing the file on disk.
    const npm = "C:\\Program Files\\nodejs\\npm.cmd";
    const spec = commandSpec(npm, ["install", "--legacy-peer-deps"]);
    if (process.platform === "win32") {
      expect(spec.file.toLowerCase()).toContain("cmd");
      // No /s, and the spaced path is its OWN element (not split or concatenated).
      expect(spec.args).toEqual(["/c", npm, "install", "--legacy-peer-deps"]);
    } else {
      // POSIX never routes through cmd: a non-existent absolute path passes through.
      expect(spec).toEqual({
        file: npm,
        args: ["install", "--legacy-peer-deps"],
      });
    }
  });
});

describe("stoa CLI: native-module rebuild list (ABI-mismatch fix)", () => {
  // install/update force-rebuild this set so a Node-version change can't leave a
  // stale ABI-mismatched binary (NODE_MODULE_VERSION mismatch → 500s every DB route).
  it("includes the native modules the server loads at runtime", () => {
    expect(NATIVE_MODULES.length).toBeGreaterThan(0);
    expect(NATIVE_MODULES).toContain("better-sqlite3"); // the DB binding
    expect(NATIVE_MODULES).toContain("node-pty"); // the pty backend
  });

  it("lists only real package.json dependencies (the list can't silently go stale)", () => {
    const pkg = require("../package.json") as {
      dependencies?: Record<string, string>;
    };
    const deps = pkg.dependencies ?? {};
    for (const mod of NATIVE_MODULES) {
      // A phantom entry would make `npm rebuild` error or no-op; a missing-from-deps
      // entry means the list drifted from what's actually installed.
      expect(
        deps[mod],
        `${mod} must be a dependency in package.json`
      ).toBeDefined();
    }
  });

  it("toolchainHint names the C++ toolchain remediation for the current OS", () => {
    // The hint is printed before every rebuild so a compile-fallback failure stays
    // actionable on whichever OS the user is on — not just macOS.
    const hint = toolchainHint();
    expect(hint).toBeTruthy();
    if (process.platform === "darwin") expect(hint).toContain("xcode-select");
    else if (process.platform === "win32")
      expect(hint).toContain("Build Tools");
    else expect(hint).toContain("build-essential");
  });

  it("forces scripts on for the rebuild (defeats a global ignore-scripts=true)", () => {
    // CRITICAL: under a global `ignore-scripts=true` (supply-chain hardening), a plain
    // `npm rebuild` skips the compile step and the .node binary is never built — every
    // DB route then 500s. `--ignore-scripts=false` re-enables scripts for ONLY these
    // trusted, vendored packages. Without this flag the whole fix is a silent no-op.
    const args = nativeRebuildArgs();
    expect(args[0]).toBe("rebuild");
    expect(args).toContain("--ignore-scripts=false");
    for (const mod of NATIVE_MODULES) expect(args).toContain(mod);
    // The flag must NOT leak onto the npm-install step, which would run EVERY package's
    // scripts and defeat the user's global hardening — only the targeted rebuild gets it.
  });
});

describe("stoa CLI: doctor native-module + ignore-scripts checks", () => {
  it("checkNativeModule passes when the module loads", () => {
    const r = checkNativeModule("better-sqlite3", () => ({}));
    expect(r.status).toBe("ok");
    expect(r.name).toContain("better-sqlite3");
  });

  it("checkNativeModule fails (with the error + a rebuild hint) when the binary won't load", () => {
    const r = checkNativeModule("better-sqlite3", () => {
      throw new Error(
        "NODE_MODULE_VERSION 115. This version requires 127.\nstack frame"
      );
    });
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("NODE_MODULE_VERSION 115"); // first line of the error
    expect(r.detail).not.toContain("stack frame"); // only the first line is shown
    expect(r.hint).toContain("--ignore-scripts=false");
  });

  it("isIgnoreScriptsEnabled is true only for an exact `true` (trimmed)", () => {
    expect(isIgnoreScriptsEnabled("true")).toBe(true);
    expect(isIgnoreScriptsEnabled(" true\n")).toBe(true);
    expect(isIgnoreScriptsEnabled("false")).toBe(false);
    expect(isIgnoreScriptsEnabled("")).toBe(false);
    expect(isIgnoreScriptsEnabled(null)).toBe(false);
    expect(isIgnoreScriptsEnabled("TRUE")).toBe(false); // npm prints lowercase
  });

  it("checkIgnoreScripts warns (with a workaround hint) only when enabled", () => {
    const on = checkIgnoreScripts("true");
    expect(on.status).toBe("warn");
    expect(on.hint).toContain("--ignore-scripts=false");

    expect(checkIgnoreScripts("false").status).toBe("ok");
    expect(checkIgnoreScripts(null).status).toBe("ok"); // npm unqueryable → not a warning
  });
});

describe("stoa CLI: build artifact verification", () => {
  it("requires the production Next.js artifacts", () => {
    const dir = freshDir();
    mkdirSync(join(dir, ".next"));
    expect(buildIsComplete(dir)).toBe(false);

    writeFileSync(join(dir, ".next", "BUILD_ID"), "build\n");
    writeFileSync(join(dir, ".next", "prerender-manifest.json"), "{}");
    expect(buildIsComplete(dir)).toBe(true);
  });
});

describe("stoa CLI: doctor (preflight) pure helpers", () => {
  it("parseNodeMajor extracts the major from a version string", () => {
    expect(parseNodeMajor("v24.14.0")).toBe(24);
    expect(parseNodeMajor("24.0.1")).toBe(24); // no leading v
    expect(parseNodeMajor("v20.11.1")).toBe(20);
    expect(parseNodeMajor("")).toBeNull();
    expect(parseNodeMajor("nonsense")).toBeNull();
  });

  it("checkNodeVersion passes at/above the minimum, fails below", () => {
    expect(checkNodeVersion(`v${NODE_MIN_MAJOR}.0.0`).status).toBe("ok");
    expect(checkNodeVersion(`v${NODE_MIN_MAJOR + 3}.2.0`).status).toBe("ok");
    const low = checkNodeVersion(`v${NODE_MIN_MAJOR - 1}.0.0`);
    expect(low.status).toBe("fail");
    expect(low.hint).toBeTruthy(); // a failure carries an actionable hint
    expect(low.detail).toContain(String(NODE_MIN_MAJOR)); // tells you the minimum
  });

  it("checkNodeVersion warns (not fails) on an unparseable version", () => {
    expect(checkNodeVersion("garbage").status).toBe("warn");
  });

  it("doctorExitCode is 1 iff any check failed (a warn is advisory)", () => {
    expect(doctorExitCode([{ status: "ok" }, { status: "warn" }])).toBe(0);
    expect(doctorExitCode([{ status: "ok" }, { status: "fail" }])).toBe(1);
    expect(doctorExitCode([])).toBe(0);
  });

  it("formatDoctorLine shows the icon, and the hint only when not ok", () => {
    const ok = formatDoctorLine({
      name: "Node.js",
      status: "ok",
      detail: "v24",
    });
    expect(ok).toContain("Node.js: v24");
    expect(ok).not.toContain("→"); // ok lines have no hint arrow
    const bad = formatDoctorLine({
      name: "git",
      status: "fail",
      detail: "missing",
      hint: "Install Git",
    });
    expect(bad).toContain("git: missing");
    expect(bad).toContain("→ Install Git"); // hint rendered for a failure
  });

  it("formatDoctorLine renders the hint arrow for a WARN too (the common non-ok line)", () => {
    const warn = formatDoctorLine({
      name: "Agent CLIs",
      status: "warn",
      detail: "none found",
      hint: "Install one",
    });
    expect(warn).toContain("Agent CLIs: none found");
    expect(warn).toContain("→ Install one"); // warn carries its hint, like fail
  });

  it("parsePort accepts a clean 1–65535 port, rejects 0 / out-of-range / non-numeric", () => {
    expect(parsePort("3011")).toBe(3011);
    expect(parsePort(" 8080 ")).toBe(8080); // trimmed
    expect(parsePort("1")).toBe(1);
    expect(parsePort("65535")).toBe(65535);
    expect(parsePort("0")).toBeNull(); // would bind a random ephemeral port
    expect(parsePort("65536")).toBeNull(); // out of range
    expect(parsePort("-1")).toBeNull();
    expect(parsePort("3011x")).toBeNull(); // not purely numeric
    expect(parsePort("abc")).toBeNull();
    expect(parsePort("")).toBeNull();
    expect(parsePort(undefined)).toBeNull();
  });
});

describe("stoa CLI: checkPortFree (real net round-trip)", () => {
  it("reports an occupied port not-free and a released port free", async () => {
    const srv = net.createServer();
    const port: number = await new Promise((resolve) => {
      srv.listen(0, "127.0.0.1", () => {
        resolve((srv.address() as net.AddressInfo).port);
      });
    });
    expect(await checkPortFree(port, "127.0.0.1")).toBe(false); // held
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await checkPortFree(port, "127.0.0.1")).toBe(true); // released
  });
});

describe("STOA_HOME state paths", () => {
  const fakeHome = join(tmpdir(), "stoa-cli-user-home");

  it("keeps token and operational files under a custom STOA_HOME", () => {
    const customHome = join(tmpdir(), "custom-stoa-home");
    const loaded = loadCliWith({ STOA_HOME: customHome });

    expect(resolveStoaHome(customHome, fakeHome)).toBe(customHome);
    const expected = {
      stoaHome: customHome,
      pidFile: join(customHome, "stoa.pid"),
      logDir: join(customHome, "logs"),
      logFile: join(customHome, "logs", "stoa.log"),
      tokenFile: join(customHome, "token"),
    };
    expect(stoaStatePaths(customHome, fakeHome)).toEqual(expected);
    expect(loaded.stoaPaths).toEqual(expected);
  });

  it.each(["~/custom-stoa", "~\\custom-stoa"])(
    "expands a leading tilde in STOA_HOME (%s) without HOME",
    (configuredHome) => {
      const expected = join(fakeHome, "custom-stoa");
      const paths = stoaStatePaths(configuredHome, fakeHome);
      const loaded = loadCliWith({ STOA_HOME: configuredHome });

      expect(resolveStoaHome(configuredHome, fakeHome)).toBe(expected);
      expect(paths.stoaHome).toBe(expected);
      expect(paths.tokenFile).toBe(join(expected, "token"));
      expect(loaded.stoaPaths.stoaHome).toBe(resolveStoaHome(configuredHome));
      expect(loaded.stoaPaths.tokenFile).toBe(
        join(resolveStoaHome(configuredHome), "token")
      );
    }
  );

  it("uses the platform home for an unset or empty STOA_HOME", () => {
    expect(resolveStoaHome("", fakeHome)).toBe(join(fakeHome, ".stoa"));
    expect(loadCliWith({ STOA_HOME: undefined }).stoaPaths.stoaHome).toBe(
      resolveStoaHome("")
    );
  });
});

describe("stoa uninstall", () => {
  // Synthetic paths; `exists` is injected, so nothing on disk is touched.
  const userHome = join(tmpdir(), "stoa-cli-uninstall-user");
  const repoDir = join(tmpdir(), "stoa-cli-uninstall-src", "stoa");
  const home = join(tmpdir(), "stoa-cli-uninstall-stoa");
  type UninstallState = Parameters<typeof decideUninstall>[0];
  type UninstallInput = Omit<UninstallState, "exists" | "yes" | "isTty"> &
    Partial<Pick<UninstallState, "exists" | "yes" | "isTty">>;
  const allowed = { exists: () => true, yes: true, isTty: false };
  const decide = (state: UninstallInput) =>
    decideUninstall({ ...allowed, userHome, repoDir, ...state });
  const reasonOf = (state: UninstallInput) =>
    (decide(state) as { ok: false; reason: string }).reason;

  it("allows a Stoa home, also in the standard layout where the checkout is <home>/repo", () => {
    expect(decide({ home })).toEqual({ ok: true });
    expect(decide({ home, repoDir: join(home, "repo") })).toEqual({ ok: true });
  });

  it("refuses a path that is not absolute", () => {
    for (const bad of ["stoa-data", "", undefined as unknown as string]) {
      expect(reasonOf({ home: bad })).toMatch(/not absolute/);
    }
  });

  it("refuses the OS home directory and a filesystem root", () => {
    expect(reasonOf({ home: userHome })).toMatch(/home directory/);
    expect(reasonOf({ home: parse(home).root })).toMatch(/filesystem root/);
  });

  it("never removes the checkout it runs from, or a folder that merely holds it", () => {
    expect(reasonOf({ home: repoDir })).toMatch(/holds the Stoa checkout/);
    expect(reasonOf({ home: join(repoDir, "..") })).toMatch(
      /holds the Stoa checkout/
    );
  });

  it("refuses a folder that is not a Stoa home", () => {
    expect(reasonOf({ home, exists: () => false })).toMatch(/not a Stoa home/);
    // Either marker is enough: the database, or a Stoa checkout under repo.
    expect(
      decide({ home, exists: (p) => p.endsWith("stoa-clean.db") })
    ).toEqual({
      ok: true,
    });
    expect(
      decide({
        home,
        exists: (p) => p.endsWith(join("repo", "scripts", "stoa.js")),
      })
    ).toEqual({ ok: true });
    // A directory that is merely named `repo` can be an unrelated project.
    expect(reasonOf({ home, exists: (p) => p.endsWith(`${sep}repo`) })).toMatch(
      /not a Stoa home/
    );
  });

  it("refuses without --yes when there is no terminal to ask on", () => {
    expect(reasonOf({ home, yes: false, isTty: false })).toMatch(
      /without confirmation/
    );
    // With a terminal the command asks instead.
    expect(decide({ home, yes: false, isTty: true })).toEqual({ ok: true });
  });

  describe("the real command, in a temp Stoa home", () => {
    function makeHome(): string {
      const dir = join(freshDir(), "stoa-home");
      mkdirSync(join(dir, "repo"), { recursive: true });
      writeFileSync(join(dir, "stoa-clean.db"), "");
      writeFileSync(join(dir, "token"), "secret");
      return dir;
    }

    // A private npm prefix keeps the installer-link lookup away from this
    // machine's real global npm.
    function isolatedEnv(home: string) {
      const npmPrefix = join(freshDir(), "npm-prefix");
      mkdirSync(npmPrefix, { recursive: true });
      // npm's launcher exports its config as NPM_CONFIG_*, and on Windows the
      // first spelling of a variable wins: drop the prefix ones under any name.
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/^npm_config_(local_|global_)?prefix$/i.test(key)) delete env[key];
      }
      Object.assign(env, {
        STOA_HOME: home,
        STOA_SKIP_ENV_FILE: "1",
        npm_config_prefix: npmPrefix,
      });
      return { npmPrefix, env };
    }

    function runUninstall(home: string, args: string[]) {
      const { env } = isolatedEnv(home);
      return spawnSync(
        process.execPath,
        [require.resolve(CLI_PATH), "uninstall", ...args],
        { encoding: "utf8", env }
      );
    }

    it("removes the home with --yes", () => {
      const home = makeHome();
      const { npmPrefix, env } = isolatedEnv(home);

      // Prove the npm prefix is private before anything destructive runs.
      const probeSpec = commandSpec("npm", ["prefix", "-g"]);
      const probe = spawnSync(probeSpec.file, probeSpec.args, {
        encoding: "utf8",
        env,
        windowsHide: true,
      });
      expect(realpathSync(probe.stdout.trim())).toBe(realpathSync(npmPrefix));

      const r = runUninstall(home, ["--yes"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Stoa uninstalled");
      expect(existsSync(home)).toBe(false);
    }, 30_000);

    it("refuses without --yes when there is no terminal to ask on", () => {
      const home = makeHome();
      const r = runUninstall(home, []);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("without confirmation");
      expect(existsSync(home)).toBe(true);
    });

    it("refuses an unknown option and removes nothing", () => {
      const home = makeHome();
      const r = runUninstall(home, ["--force"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("Unknown option");
      expect(existsSync(home)).toBe(true);
    });

    it("refuses a folder that is not a Stoa home", () => {
      const notAHome = freshDir();
      const r = runUninstall(notAHome, ["--yes"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("not a Stoa home");
      expect(existsSync(notAHome)).toBe(true);
    });

    it("refuses a folder that only holds a directory named repo", () => {
      const someoneElsesProject = freshDir();
      mkdirSync(join(someoneElsesProject, "repo", "src"), { recursive: true });
      writeFileSync(
        join(someoneElsesProject, "repo", "src", "main.c"),
        "int main(void) { return 0; }\n"
      );
      const r = runUninstall(someoneElsesProject, ["--yes"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("not a Stoa home");
      expect(
        existsSync(join(someoneElsesProject, "repo", "src", "main.c"))
      ).toBe(true);
    });
  });
});
