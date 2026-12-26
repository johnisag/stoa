import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "fs";
import { tmpdir, homedir } from "os";
import { join } from "path";
import { resolveDbPath } from "../lib/db/index";

describe("resolveDbPath", () => {
  const saved = {
    DB_PATH: process.env.DB_PATH,
    STOA_HOME: process.env.STOA_HOME,
  };
  const cwd = process.cwd();
  const tmps: string[] = [];
  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), "stoa-dbpath-"));
    tmps.push(dir);
    return dir;
  };

  beforeEach(() => {
    delete process.env.DB_PATH;
    delete process.env.STOA_HOME;
  });

  afterEach(() => {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const dir of tmps.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults to STOA_HOME/stoa-clean.db, independent of cwd", () => {
    const home = fresh();
    process.env.STOA_HOME = home;
    process.chdir(fresh());
    expect(resolveDbPath()).toBe(join(home, "stoa-clean.db"));
  });

  it("treats an empty DB_PATH as unset", () => {
    const home = fresh();
    process.env.STOA_HOME = home;
    process.env.DB_PATH = "";
    expect(resolveDbPath()).toBe(join(home, "stoa-clean.db"));
  });

  it("honors an explicit DB_PATH and expands a leading ~", () => {
    process.env.DB_PATH = "~/.stoa/custom.db";
    expect(resolveDbPath()).toBe(join(homedir(), ".stoa", "custom.db"));
  });

  it("uses an absolute DB_PATH verbatim", () => {
    const absolute = join(fresh(), "custom.db");
    process.env.DB_PATH = absolute;
    expect(resolveDbPath()).toBe(absolute);
  });

  it("ignores historical stoa.db files without copying or altering them", () => {
    const home = fresh();
    const repo = fresh();
    const legacy = join(repo, "stoa.db");
    writeFileSync(legacy, "legacydata");
    process.env.STOA_HOME = home;
    process.chdir(repo);

    expect(resolveDbPath()).toBe(join(home, "stoa-clean.db"));
    expect(readFileSync(legacy, "utf8")).toBe("legacydata");
    expect(existsSync(join(home, "stoa-clean.db"))).toBe(false);
  });
});
