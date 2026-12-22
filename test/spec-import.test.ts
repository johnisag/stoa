/**
 * Tests for the sandboxed specification reader (lib/pipeline/spec-import.ts):
 * deterministic manifests, the bounds, sandbox escapes, link rejection, and
 * the read-integrity races through an injected fs. Everything runs against
 * throwaway mkdtemp folders under the OS temp dir — never the user's real
 * projects — with the project lookup mocked; no agent CLI, no network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  promises as fsp,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const state = vi.hoisted(() => ({
  project: null as { id: string; working_directory: string } | null,
}));

vi.mock("@/lib/db", () => ({
  db: {},
  queries: {
    getProject: () => ({
      get: (id: string) =>
        state.project && state.project.id === id ? state.project : undefined,
    }),
  },
}));

import {
  SpecImportError,
  type SpecImportErrorCode,
} from "@/lib/pipeline/spec-manifest";
import {
  importSpecificationSource,
  readSpecificationSource,
  type SpecImportFileStat,
  type SpecImportFs,
  type SpecSourceChoice,
} from "@/lib/pipeline/spec-import";

interface Sandbox {
  base: string;
  project: string;
  outside: string;
}

function makeSandbox(): Sandbox {
  const base = mkdtempSync(path.join(tmpdir(), "stoa-spec-import-"));
  const project = path.join(base, "project");
  const outside = path.join(base, "outside");
  mkdirSync(project);
  mkdirSync(outside);
  return { base, project, outside };
}

async function withSandbox(
  run: (sandbox: Sandbox) => Promise<void>
): Promise<void> {
  const sandbox = makeSandbox();
  try {
    await run(sandbox);
  } finally {
    rmSync(sandbox.base, { recursive: true, force: true });
  }
}

/** Write a file inside the sandbox, creating parent folders as needed. */
function write(root: string, rel: string, content: string | Buffer): void {
  const native = path.join(root, rel);
  mkdirSync(path.dirname(native), { recursive: true });
  writeFileSync(native, content);
}

async function expectCode(
  run: () => Promise<unknown>,
  code: SpecImportErrorCode
): Promise<SpecImportError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SpecImportError && error.code === code) return error;
    throw new Error(`expected ${code}, got: ${String(error)}`);
  }
  throw new Error(`expected ${code}, got no error`);
}

/** Symlink creation is unprivileged on macOS/Linux but needs developer mode
 * on Windows — probe once and skip cleanly where the OS refuses (EPERM). */
const SYMLINK_SUPPORTED = (() => {
  const probe = mkdtempSync(path.join(tmpdir(), "stoa-spec-probe-"));
  try {
    mkdirSync(path.join(probe, "target"));
    symlinkSync(path.join(probe, "target"), path.join(probe, "link"), "dir");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

function fakeStat(size: number): SpecImportFileStat {
  return {
    size,
    mtimeMs: 1000,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };
}

function fakeFs(overrides: Partial<SpecImportFs> = {}): SpecImportFs {
  return {
    realpath: (p) => fsp.realpath(p),
    lstat: (p) => fsp.lstat(p),
    readFile: (p) => fsp.readFile(p),
    readdir: (p) => fsp.readdir(p),
    ...overrides,
  };
}

describe("locator validation (before any filesystem access)", () => {
  it("rejects relative, empty, NUL-containing and mis-kinded locators", async () => {
    // Absolute on every OS, and never touched: validation throws first.
    const unused = path.join(tmpdir(), "stoa-spec-locator-unused.md");
    const cases: SpecSourceChoice[] = [
      { kind: "file", path: "specs.md" },
      { kind: "folder", path: "specs" },
      { kind: "file", path: "" },
      { kind: "file", path: `${unused}\0evil` },
      { kind: "nope", path: unused } as unknown as SpecSourceChoice,
    ];
    for (const source of cases) {
      await expectCode(
        () => readSpecificationSource({ projectRoot: tmpdir(), source }),
        "SPEC_PATH_INVALID"
      );
    }
  });
});

describe("single-file imports", () => {
  it("manifests one Markdown file with its bytes, hash and decoded text", async () => {
    await withSandbox(async (s) => {
      const text = "# specs\n\nhéllo ✓\n";
      write(s.project, "docs/specs.md", text);
      const result = await readSpecificationSource({
        projectRoot: s.project,
        source: {
          kind: "file",
          path: path.join(s.project, "docs", "specs.md"),
        },
      });
      expect(result.manifest.files).toHaveLength(1);
      expect(result.manifest.files[0].path).toBe("docs/specs.md");
      expect(result.manifest.files[0].bytes).toBe(Buffer.byteLength(text));
      expect(result.manifest.files[0].sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(result.manifest.totalBytes).toBe(Buffer.byteLength(text));
      expect(result.manifest.ignoredCount).toBe(0);
      expect(result.contents).toEqual([{ path: "docs/specs.md", text }]);
    });
  });

  it("is idempotent: identical input yields the identical manifest and digest", async () => {
    await withSandbox(async (s) => {
      write(s.project, "specs.md", "# spec");
      const source = {
        kind: "file",
        path: path.join(s.project, "specs.md"),
      } as const;
      const first = await readSpecificationSource({
        projectRoot: s.project,
        source,
      });
      const second = await readSpecificationSource({
        projectRoot: s.project,
        source,
      });
      expect(first.manifest).toEqual(second.manifest);
    });
  });

  it("rejects a folder chosen as a file and a file chosen as a folder", async () => {
    await withSandbox(async (s) => {
      write(s.project, "specs.md", "# spec");
      await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: { kind: "file", path: s.project },
          }),
        "SPEC_NOT_REGULAR_FILE"
      );
      await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: { kind: "folder", path: path.join(s.project, "specs.md") },
          }),
        "SPEC_NOT_REGULAR_FILE"
      );
    });
  });

  it("rejects a non-Markdown single file", async () => {
    await withSandbox(async (s) => {
      write(s.project, "notes.txt", "text");
      write(s.project, "data.json", "{}");
      for (const name of ["notes.txt", "data.json"]) {
        const error = await expectCode(
          () =>
            readSpecificationSource({
              projectRoot: s.project,
              source: { kind: "file", path: path.join(s.project, name) },
            }),
          "SPEC_UNSUPPORTED_TYPE"
        );
        expect(error.message).toContain(name);
      }
    });
  });

  it("rejects malformed UTF-8", async () => {
    await withSandbox(async (s) => {
      write(s.project, "broken.md", Buffer.from([0xc3]));
      await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: { kind: "file", path: path.join(s.project, "broken.md") },
          }),
        "SPEC_NOT_UTF8"
      );
    });
  });

  it("reports a missing source", async () => {
    await withSandbox(async (s) => {
      await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: {
              kind: "file",
              path: path.join(s.project, "ghost.md"),
            },
          }),
        "SPEC_NOT_FOUND"
      );
    });
  });

  it("rejects a single file past the per-file byte bound", async () => {
    await withSandbox(async (s) => {
      write(s.project, "big.md", Buffer.alloc(65537, 0x61));
      const error = await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: { kind: "file", path: path.join(s.project, "big.md") },
          }),
        "SPEC_FILE_TOO_LARGE"
      );
      expect(error.message).toContain("65536");
      expect(error.path).toBe("big.md");
    });
  });
});

describe("folder imports", () => {
  it("walks nested folders deterministically with project-relative POSIX paths", async () => {
    await withSandbox(async (s) => {
      write(s.project, "specs/intro.md", "# intro");
      write(s.project, "specs/a/alpha.md", "alpha ✓");
      write(s.project, "specs/b/zulu.md", "zulu");
      write(s.project, "specs/b/nested/mid.md", "mid");
      const source = {
        kind: "folder",
        path: path.join(s.project, "specs"),
      } as const;
      const first = await readSpecificationSource({
        projectRoot: s.project,
        source,
      });
      const second = await readSpecificationSource({
        projectRoot: s.project,
        source,
      });
      expect(first.manifest.files.map((file) => file.path)).toEqual([
        "specs/a/alpha.md",
        "specs/b/nested/mid.md",
        "specs/b/zulu.md",
        "specs/intro.md",
      ]);
      expect(first.manifest).toEqual(second.manifest);
      expect(first.contents.map((c) => c.path)).toEqual(
        first.manifest.files.map((file) => file.path)
      );
      expect(first.contents[0].text).toBe("alpha ✓");
      expect(first.manifest.totalBytes).toBe(
        first.manifest.files.reduce((sum, file) => sum + file.bytes, 0)
      );
    });
  });

  it("keeps duplicate basenames in different subfolders distinct", async () => {
    await withSandbox(async (s) => {
      write(s.project, "a/specs.md", "A");
      write(s.project, "b/specs.md", "B");
      const result = await readSpecificationSource({
        projectRoot: s.project,
        source: { kind: "folder", path: s.project },
      });
      expect(result.manifest.files.map((file) => file.path)).toEqual([
        "a/specs.md",
        "b/specs.md",
      ]);
      expect(result.contents.map((c) => c.text)).toEqual(["A", "B"]);
    });
  });

  it("changes the digest when one file changes", async () => {
    await withSandbox(async (s) => {
      write(s.project, "a/alpha.md", "before");
      write(s.project, "b/beta.md", "beta");
      const before = await readSpecificationSource({
        projectRoot: s.project,
        source: { kind: "folder", path: s.project },
      });
      write(s.project, "a/alpha.md", "after");
      const after = await readSpecificationSource({
        projectRoot: s.project,
        source: { kind: "folder", path: s.project },
      });
      expect(after.manifest.files).toHaveLength(2);
      expect(after.manifest.digest).not.toBe(before.manifest.digest);
    });
  });

  it("ignores unsupported ordinary files and reports the count", async () => {
    await withSandbox(async (s) => {
      write(s.project, "keep.md", "keep");
      write(s.project, "notes.txt", "notes");
      write(s.project, "skip.json", "{}");
      write(s.project, "skip.png", "png");
      write(s.project, "README", "readme");
      const result = await readSpecificationSource({
        projectRoot: s.project,
        source: { kind: "folder", path: s.project },
      });
      expect(result.manifest.files.map((file) => file.path)).toEqual([
        "keep.md",
        "notes.txt",
      ]);
      expect(result.manifest.ignoredCount).toBe(3);
    });
  });

  it("rejects a folder with an empty supported set", async () => {
    await withSandbox(async (s) => {
      write(s.project, "skip.json", "{}");
      write(s.project, "skip.png", "png");
      const error = await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: { kind: "folder", path: s.project },
          }),
        "SPEC_EMPTY"
      );
      expect(error.message).toContain(".md");
    });
  });

  it("rejects more than 20 files, whole", async () => {
    await withSandbox(async (s) => {
      for (let i = 0; i < 21; i += 1) {
        write(s.project, `f${String(i).padStart(2, "0")}.md`, "x");
      }
      const error = await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: { kind: "folder", path: s.project },
          }),
        "SPEC_TOO_MANY_FILES"
      );
      expect(error.message).toContain("at most 20");
    });
  });

  it("rejects a source past the total byte bound", async () => {
    await withSandbox(async (s) => {
      for (let i = 0; i < 4; i += 1) {
        write(s.project, `part${i}.md`, Buffer.alloc(65536, 0x61));
      }
      write(s.project, "tail.md", Buffer.alloc(1, 0x61));
      const error = await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: { kind: "folder", path: s.project },
          }),
        "SPEC_TOTAL_TOO_LARGE"
      );
      expect(error.message).toContain("262144");
    });
  });

  it("stops scanning at the 20000-entry cap", async () => {
    await withSandbox(async (s) => {
      const projectReal = await fsp.realpath(s.project);
      const deps = fakeFs({
        readdir: async () =>
          Array.from({ length: 20001 }, (_, i) => `entry-${i}.bin`),
        // The source locator stays real (a directory); only the walk entries
        // are faked, since they never exist on disk. Accept both its caller
        // spelling and canonical realpath (macOS /var, Windows 8.3 aliases).
        lstat: async (p) =>
          p === s.project || p === projectReal
            ? await fsp.lstat(p)
            : fakeStat(1),
      });
      const error = await expectCode(
        () =>
          readSpecificationSource(
            {
              projectRoot: s.project,
              source: { kind: "folder", path: s.project },
            },
            deps
          ),
        "SPEC_TOO_MANY_FILES"
      );
      expect(error.message).toContain("20000");
    });
  });
});

describe("sandbox escapes", () => {
  it("rejects client-side traversal out of the project", async () => {
    await withSandbox(async (s) => {
      write(s.outside, "specs.md", "outside");
      await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: {
              kind: "file",
              path: path.join(s.project, "..", "outside", "specs.md"),
            },
          }),
        "SPEC_OUTSIDE_PROJECT"
      );
    });
  });

  it("rejects a foreign absolute path inside a sibling directory", async () => {
    await withSandbox(async (s) => {
      write(s.outside, "secret.md", "secret");
      await expectCode(
        () =>
          readSpecificationSource({
            projectRoot: s.project,
            source: { kind: "file", path: path.join(s.outside, "secret.md") },
          }),
        "SPEC_OUTSIDE_PROJECT"
      );
    });
  });

  it.skipIf(process.platform !== "win32")(
    "rejects a foreign absolute Windows folder elsewhere on disk",
    async () => {
      await withSandbox(async (s) => {
        await expectCode(
          () =>
            readSpecificationSource({
              projectRoot: s.project,
              source: { kind: "folder", path: "C:\\Windows" },
            }),
          "SPEC_OUTSIDE_PROJECT"
        );
      });
    }
  );

  it.skipIf(!SYMLINK_SUPPORTED)(
    "rejects a symlink that escapes the project",
    async () => {
      await withSandbox(async (s) => {
        write(s.outside, "secret.md", "secret");
        symlinkSync(s.outside, path.join(s.project, "escape"), "dir");
        await expectCode(
          () =>
            readSpecificationSource({
              projectRoot: s.project,
              source: {
                kind: "folder",
                path: path.join(s.project, "escape"),
              },
            }),
          "SPEC_OUTSIDE_PROJECT"
        );
      });
    }
  );

  it.skipIf(process.platform !== "win32")(
    "rejects a junction escape (no privilege needed to create one)",
    async () => {
      await withSandbox(async (s) => {
        write(s.outside, "secret.md", "secret");
        symlinkSync(s.outside, path.join(s.project, "escape"), "junction");
        await expectCode(
          () =>
            readSpecificationSource({
              projectRoot: s.project,
              source: {
                kind: "folder",
                path: path.join(s.project, "escape"),
              },
            }),
          "SPEC_OUTSIDE_PROJECT"
        );
      });
    }
  );

  it.skipIf(!SYMLINK_SUPPORTED)(
    "rejects a file link that stays inside the project",
    async () => {
      await withSandbox(async (s) => {
        write(s.project, "docs/real.md", "real");
        symlinkSync(
          path.join(s.project, "docs", "real.md"),
          path.join(s.project, "alias.md"),
          "file"
        );
        const error = await expectCode(
          () =>
            readSpecificationSource({
              projectRoot: s.project,
              source: { kind: "file", path: path.join(s.project, "alias.md") },
            }),
          "SPEC_LINK_REJECTED"
        );
        expect(error.path).toBe("alias.md");
      });
    }
  );

  it.skipIf(!SYMLINK_SUPPORTED)(
    "rejects a folder link that stays inside the project",
    async () => {
      await withSandbox(async (s) => {
        write(s.project, "docs/real.md", "real");
        symlinkSync(
          path.join(s.project, "docs"),
          path.join(s.project, "alias"),
          "dir"
        );
        await expectCode(
          () =>
            readSpecificationSource({
              projectRoot: s.project,
              source: { kind: "folder", path: path.join(s.project, "alias") },
            }),
          "SPEC_LINK_REJECTED"
        );
      });
    }
  );
});

describe("read integrity", () => {
  it.each([2, 3])(
    "rejects a directory swapped to a link at walk stat %i",
    async (swapAt) => {
      await withSandbox(async (s) => {
        write(s.project, "specs/nested/specs.md", "abcd");
        const native = await fsp.realpath(
          path.join(s.project, "specs", "nested")
        );
        let directoryStats = 0;
        let reads = 0;
        const deps = fakeFs({
          lstat: async (candidate) => {
            if (candidate !== native) return fsp.lstat(candidate);
            directoryStats += 1;
            if (directoryStats !== swapAt) return fsp.lstat(candidate);
            return {
              ...fakeStat(4),
              isFile: () => false,
              isDirectory: () => false,
              isSymbolicLink: () => true,
            };
          },
          readFile: async () => {
            reads += 1;
            return new TextEncoder().encode("abcd");
          },
        });
        await expectCode(
          () =>
            readSpecificationSource(
              {
                projectRoot: s.project,
                source: {
                  kind: "folder",
                  path: path.join(s.project, "specs"),
                },
              },
              deps
            ),
          "SPEC_LINK_REJECTED"
        );
        expect(reads).toBe(0);
      });
    }
  );

  it("rejects a file swapped to a link after the folder walk", async () => {
    await withSandbox(async (s) => {
      write(s.project, "specs/specs.md", "abcd");
      const native = await fsp.realpath(
        path.join(s.project, "specs", "specs.md")
      );
      let fileStats = 0;
      let reads = 0;
      const deps = fakeFs({
        lstat: async (candidate) => {
          if (candidate !== native) return fsp.lstat(candidate);
          fileStats += 1;
          if (fileStats === 1) return fakeStat(4);
          return {
            ...fakeStat(4),
            isFile: () => false,
            isSymbolicLink: () => true,
          };
        },
        readFile: async () => {
          reads += 1;
          return new TextEncoder().encode("abcd");
        },
      });
      await expectCode(
        () =>
          readSpecificationSource(
            {
              projectRoot: s.project,
              source: {
                kind: "folder",
                path: path.join(s.project, "specs"),
              },
            },
            deps
          ),
        "SPEC_LINK_REJECTED"
      );
      expect(reads).toBe(0);
    });
  });

  it("rejects a file whose size changes between the stats around the read", async () => {
    await withSandbox(async (s) => {
      write(s.project, "specs.md", "abcd");
      let lstatCalls = 0;
      // The locator lstat and the pre-read stat see 4 bytes; the post-read
      // stat sees the grown file — a change while it was being read.
      const deps = fakeFs({
        lstat: async () => (lstatCalls++ < 2 ? fakeStat(4) : fakeStat(5)),
      });
      await expectCode(
        () =>
          readSpecificationSource(
            {
              projectRoot: s.project,
              source: {
                kind: "file",
                path: path.join(s.project, "specs.md"),
              },
            },
            deps
          ),
        "SPEC_CHANGED"
      );
    });
  });

  it("rejects a same-size rewrite that only the re-read hash can see", async () => {
    await withSandbox(async (s) => {
      write(s.project, "specs.md", "abcd");
      const encoder = new TextEncoder();
      let reads = 0;
      const deps = fakeFs({
        lstat: async () => fakeStat(4),
        readFile: async () =>
          reads++ === 0 ? encoder.encode("abcd") : encoder.encode("wxyz"),
      });
      await expectCode(
        () =>
          readSpecificationSource(
            {
              projectRoot: s.project,
              source: {
                kind: "file",
                path: path.join(s.project, "specs.md"),
              },
            },
            deps
          ),
        "SPEC_CHANGED"
      );
    });
  });

  it("maps a failing read to SPEC_UNREADABLE", async () => {
    await withSandbox(async (s) => {
      write(s.project, "specs.md", "abcd");
      const deps = fakeFs({
        readFile: async () => {
          throw new Error("read failed");
        },
      });
      await expectCode(
        () =>
          readSpecificationSource(
            {
              projectRoot: s.project,
              source: {
                kind: "file",
                path: path.join(s.project, "specs.md"),
              },
            },
            deps
          ),
        "SPEC_UNREADABLE"
      );
    });
  });
});

describe("project resolution", () => {
  afterEach(() => {
    state.project = null;
  });

  it("resolves the registered project directory and imports through it", async () => {
    await withSandbox(async (s) => {
      write(s.project, "specs.md", "# spec");
      state.project = { id: "proj_one", working_directory: s.project };
      const viaProject = await importSpecificationSource({
        projectId: "proj_one",
        source: { kind: "file", path: path.join(s.project, "specs.md") },
      });
      const direct = await readSpecificationSource({
        projectRoot: s.project,
        source: { kind: "file", path: path.join(s.project, "specs.md") },
      });
      expect(viaProject.manifest).toEqual(direct.manifest);
      expect(viaProject.contents[0].text).toBe("# spec");
    });
  });

  it("rejects an unknown project id, naming the id and no path", async () => {
    state.project = null;
    const unused = path.join(tmpdir(), "stoa-spec-unknown.md");
    const error = await expectCode(
      () =>
        importSpecificationSource({
          projectId: "proj_ghost",
          source: { kind: "file", path: unused },
        }),
      "SPEC_NOT_FOUND"
    );
    expect(error.message).toContain("proj_ghost");
    expect(error.message).not.toMatch(/[\\/]/);
  });
});

describe("no shell in the reader", () => {
  it("imports no child_process and never calls exec or spawn", () => {
    const source = readFileSync(
      new URL("../lib/pipeline/spec-import.ts", import.meta.url),
      "utf8"
    );
    expect(source).not.toMatch(/child_process/);
    expect(source).not.toMatch(/\bexec(File|Sync)?\b/);
    expect(source).not.toMatch(/\bspawn(Sync)?\b/);
  });
});
