/**
 * Search containment acceptance tests.
 *
 * Covers filename listing/search and ripgrep content search through their real
 * services and route handlers against real temp workspaces:
 *  - results confined to approved workspace roots (and requested subdirectories),
 *  - bounded result windows / depth limits / chunked read responsiveness where
 *    the existing search surfaces implement them,
 *  - binary detection in file content reads (and binary cutoff in content search),
 *  - structured argv safety for hostile / flag-like / shell-metacharacter queries,
 *  - refusal of lexical (`..`, sibling-prefix) and realpath (junction/symlink)
 *    escapes, plus observer refusal on privileged search/listing routes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { basename, isAbsolute, join, relative, resolve, sep } from "path";
import type { Session } from "@/lib/db";
import {
  buildSearchArgs,
  formatSearchResults,
  isRipgrepAvailable,
  searchCode,
} from "@/lib/code-search";
import { listDirectory, readFileContent } from "@/lib/files";
import { flattenFileNodes, relativeDisplayPath } from "@/lib/file-utils";
import {
  filterMentionFiles,
  mentionCandidatesFromTree,
} from "@/lib/mention-files";
import { searchTranscript } from "@/lib/output-search";
import { GET as filesGet } from "@/app/api/files/route";
import { GET as fileContentGet } from "@/app/api/files/content/route";
import { GET as codeSearchGet } from "@/app/api/code-search/route";
import { GET as codeSearchAvailableGet } from "@/app/api/code-search/available/route";
import { GET as outputSearchGet } from "@/app/api/output-search/route";

const securityState = vi.hoisted(() => ({ roots: [] as string[] }));
const dbState = vi.hoisted(() => ({ sessions: [] as Session[] }));
const readTranscriptMock = vi.hoisted(() => vi.fn());

// Real sandbox resolvers and admin checks; only the DB-derived root list is
// supplied by the test fixture.
vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () => securityState.roots,
  };
});

// Avoid touching SQLite for output-search session selection; serve fixture rows.
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => ({}),
    queries: {
      ...actual.queries,
      getAllSessions: () => ({ all: () => dbState.sessions }),
    },
  };
});

vi.mock("@/lib/claude-transcript", () => ({
  readClaudeTranscriptRaw: (cwd: string, sessionId: string) =>
    readTranscriptMock(cwd, sessionId),
}));

function adminRequest(pathAndQuery: string, signal?: AbortSignal): NextRequest {
  return new NextRequest(`http://localhost${pathAndQuery}`, {
    headers: { "x-stoa-scope": "admin" },
    signal,
  });
}

function codeSearchUrl(
  path: string,
  extra: Record<string, string> = {}
): string {
  const params = new URLSearchParams({ path, query: "needle", ...extra });
  return `/api/code-search?${params.toString()}`;
}

function filesUrl(path: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ path, ...extra });
  return `/api/files?${params.toString()}`;
}

/** True when `child` is `parent` or lives inside it, by lexical path segments. */
function isPathInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/** Normalize a ripgrep result path (`.\sub\a.txt` or `./sub/a.txt`) for comparison. */
function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    name: overrides.id,
    tmux_name: overrides.id,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    status: "idle",
    working_directory: "/work",
    parent_session_id: null,
    claude_session_id: `cs-${overrides.id}`,
    model: "sonnet",
    system_prompt: null,
    group_path: "sessions",
    project_id: null,
    agent_type: "claude",
    auto_approve: false,
    worktree_path: null,
    branch_name: null,
    base_branch: null,
    dev_server_port: null,
    pr_url: null,
    pr_number: null,
    pr_status: null,
    conductor_session_id: null,
    worker_task: null,
    worker_status: null,
    mcp_launch_args: null,
    ...overrides,
  } as Session;
}

function claudeJsonlWithMatchingLines(text: string, count: number): string {
  return Array.from({ length: count }, () =>
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text }] },
    })
  ).join("\n");
}

let tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A directory junction on Windows, dir symlink on POSIX. */
function makeDirLink(target: string, linkPath: string): void {
  symlinkSync(
    target,
    linkPath,
    process.platform === "win32" ? "junction" : "dir"
  );
}

beforeEach(() => {
  tempDirs = [];
  securityState.roots = [];
  dbState.sessions = [];
  readTranscriptMock.mockReset();
});

afterEach(() => {
  for (const dir of [...tempDirs].reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
  securityState.roots = [];
});

describe("content search within approved roots", () => {
  it("finds real content matches only inside the approved root and returns formatted fields", async () => {
    const root = makeTempDir("stoa-search-root-");
    const outside = makeTempDir("stoa-search-outside-");
    securityState.roots = [root];

    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "alpha.ts"),
      "const other = 1;\nexport const alphaToken = 'uniqueAlphaNeedle';\n"
    );
    writeFileSync(
      join(root, "beta.txt"),
      "plain text with uniqueAlphaNeedle inside\n"
    );
    writeFileSync(
      join(outside, "outside-only.txt"),
      "outside file with uniqueAlphaNeedle secret\n"
    );

    // Root must also exist inside an outer parent so `..` traversal tests below
    // resolve to a real sibling outside the root. Here `outside` is a separate
    // mkdtemp dir, which already cannot be reached without an explicit escape.
    const res = await codeSearchGet(
      adminRequest(codeSearchUrl(root, { query: "uniqueAlphaNeedle" }))
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.results).toHaveLength(2);
    expect(body.path).toBe(resolve(root));
    expect(body.query).toBe("uniqueAlphaNeedle");

    const files = body.results.map((r: { file: string }) =>
      normalizeRelPath(r.file).split("/").pop()!
    );
    expect(files.sort()).toEqual(["alpha.ts", "beta.txt"]);
    for (const r of body.results) {
      const abs = resolve(body.path as string, r.file);
      expect(isPathInside(abs, root)).toBe(true);
      expect(isPathInside(abs, outside)).toBe(false);
      expect(r.matchText).toBe("uniqueAlphaNeedle");
      expect(r.line).toBeGreaterThanOrEqual(1);
      expect(r.column).toBeGreaterThanOrEqual(0);
      expect(r.lineText).toContain("uniqueAlphaNeedle");
    }
  });

  it("scopes results to a subdirectory under an approved root", async () => {
    const root = makeTempDir("stoa-search-root-");
    securityState.roots = [root];
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "in.txt"), "scopeNeedle in sub\n");
    writeFileSync(join(root, "out.txt"), "scopeNeedle at root level\n");

    const res = await codeSearchGet(
      adminRequest(codeSearchUrl(join(root, "sub"), { query: "scopeNeedle" }))
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(normalizeRelPath(body.results[0].file)).toBe("in.txt");
    expect(
      isPathInside(resolve(body.path, body.results[0].file), join(root, "sub"))
    ).toBe(true);
  });

  it("respects caseSensitive and case-insensitive matching on real content", () => {
    const root = makeTempDir("stoa-search-root-");
    writeFileSync(join(root, "case.txt"), "Needle here\nneedle there\n");

    const insensitive = formatSearchResults(
      searchCode(root, "NEEDLE", { maxResults: 20, caseSensitive: false })
    );
    expect(insensitive).toHaveLength(2);

    const sensitive = formatSearchResults(
      searchCode(root, "Needle", { maxResults: 20, caseSensitive: true })
    );
    expect(sensitive).toHaveLength(1);
    expect(sensitive[0].line).toBe(1);
  });

  it("does not traverse a symlink/junction descendant into an outside directory", async () => {
    const root = makeTempDir("stoa-search-root-");
    const outside = makeTempDir("stoa-search-outside-");
    securityState.roots = [root];
    writeFileSync(join(outside, "secret.txt"), "junctionOnlyNeedle\n");
    writeFileSync(join(root, "inside.txt"), "ordinary text\n");
    makeDirLink(outside, join(root, "escape-link"));

    expect(searchCode(root, "junctionOnlyNeedle")).toEqual([]);

    const res = await codeSearchGet(
      adminRequest(
        codeSearchUrl(root, { query: "junctionOnlyNeedle", contextLines: "0" })
      )
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      results: [],
      count: 0,
    });
  });

  it("does not return matches from binary content after the NUL cutoff", async () => {
    const root = makeTempDir("stoa-search-root-");
    writeFileSync(
      join(root, "blob.bin"),
      Buffer.concat([
        Buffer.from("plain header text\n"),
        Buffer.from([0x00, 0x01, 0xff, 0x00]),
        Buffer.from("postNulSecretNeedle\n"),
      ])
    );

    expect(searchCode(root, "postNulSecretNeedle")).toEqual([]);
  });

  it("answers 200 for no matches and 400 for a pattern ripgrep rejects", async () => {
    const root = makeTempDir("stoa-search-root-");
    securityState.roots = [root];
    writeFileSync(join(root, "a.txt"), "ordinary content\n");

    const noMatch = await codeSearchGet(
      adminRequest(codeSearchUrl(root, { query: "absentQueryToken" }))
    );
    expect(noMatch.status).toBe(200);
    await expect(noMatch.json()).resolves.toMatchObject({
      results: [],
      count: 0,
    });

    // Unbalanced regex metacharacter: ripgrep exits 2, meaning the workspace was
    // never searched. That is a client error, not an empty result set.
    const invalidRegex = await codeSearchGet(
      adminRequest(codeSearchUrl(root, { query: "[" }))
    );
    expect(invalidRegex.status).toBe(400);
    await expect(invalidRegex.json()).resolves.toEqual({
      error: "Search pattern is not a valid regular expression",
    });
  });
});

describe("/api/code-search/available", () => {
  it("returns boolean availability matching bundled binary presence", async () => {
    const res = await codeSearchAvailableGet();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.available).toBe("boolean");
    expect(body).toEqual({ available: isRipgrepAvailable() });
  });
});

describe("bounded content search results", () => {
  // 15 files x 20 matching lines = 300 match candidates. Ripgrep's --max-count
  // per-file bound equals the caller's maxResults budget (buildSearchArgs uses
  // --max-count=<maxResults>), so 15 files comfortably exceed the tested caps.
  function seedManyMatches(root: string, query: string): void {
    for (let f = 0; f < 15; f++) {
      const lines = Array.from(
        { length: 20 },
        (_, i) => `${query} line ${i} in file ${f}`
      );
      writeFileSync(join(root, `matches-${f}.txt`), lines.join("\n") + "\n");
    }
  }

  it("caps searchCode results at maxResults", () => {
    const root = makeTempDir("stoa-search-bounds-");
    seedManyMatches(root, "boundedNeedle");

    for (const maxResults of [1, 3, 7, 37]) {
      const matches = searchCode(root, "boundedNeedle", { maxResults });
      expect(matches.length).toBe(maxResults);
      expect(matches.every((m) => m.type === "match")).toBe(true);
    }
  });

  it("clamps maxResults at the route to its default and [1, MAX_RESULTS] bounds", async () => {
    const root = makeTempDir("stoa-search-bounds-");
    securityState.roots = [root];
    seedManyMatches(root, "boundedNeedle");

    // Default maxResults = 100.
    const defRes = await codeSearchGet(
      adminRequest(
        codeSearchUrl(root, { query: "boundedNeedle", contextLines: "0" })
      )
    );
    expect(defRes.status).toBe(200);
    let body = await defRes.json();
    expect(body.count).toBe(100);
    expect(body.results).toHaveLength(100);

    // Explicit small bound.
    const threeRes = await codeSearchGet(
      adminRequest(
        codeSearchUrl(root, {
          query: "boundedNeedle",
          maxResults: "3",
          contextLines: "0",
        })
      )
    );
    expect(threeRes.status).toBe(200);
    body = await threeRes.json();
    expect(body.results).toHaveLength(3);
    expect(body.count).toBe(3);

    // Zero and negative values clamp up to minimum 1, never 0/unbounded.
    for (const bad of ["0", "-50"]) {
      const res = await codeSearchGet(
        adminRequest(
          codeSearchUrl(root, {
            query: "boundedNeedle",
            maxResults: bad,
            contextLines: "999", // clamped to MAX_CONTEXT_LINES (10)
          })
        )
      );
      expect(res.status).toBe(200);
      body = await res.json();
      expect(body.results).toHaveLength(1);
      expect(body.count).toBe(1);
    }

    // Non-numeric falls back to default 100, and a huge value is capped at 1000
    // (the corpus has 300 matches total: 15 files x 20 matching lines).
    const nanRes = await codeSearchGet(
      adminRequest(
        codeSearchUrl(root, {
          query: "boundedNeedle",
          maxResults: "not-a-number",
        })
      )
    );
    body = await nanRes.json();
    expect(body.results).toHaveLength(100);

    const hugeRes = await codeSearchGet(
      adminRequest(
        codeSearchUrl(root, { query: "boundedNeedle", maxResults: "999999" })
      )
    );
    body = await hugeRes.json();
    expect(body.results.length).toBeLessThanOrEqual(1000);
    expect(body.results.length).toBeGreaterThan(0);
  });

  it("buildSearchArgs bounds per-file max-count and context into flag=value tokens", () => {
    const args = buildSearchArgs("q", { maxResults: 45, contextLines: 6 });
    expect(args).toContain("--max-count=45");
    expect(args).toContain("--context=6");
    expect(isRipgrepAvailable()).toBe(true);
  });
});

describe("structured argv query safety", () => {
  it("keeps hostile and flag-like queries as one literal token after `--`", () => {
    const hostile = [
      "-l",
      "--files",
      "-e",
      "-C",
      "--pre=/bin/echo",
      "--glob=../outside/*",
      "$(touch PWNED_MARKER)",
      "`touch PWNED_MARKER`",
      "a; rm -rf /; & whoami | cat",
      "quote \" and 'single' \\ backslash\nnewline",
      ".*",
    ];
    for (const query of hostile) {
      const args = buildSearchArgs(query, {
        filePattern: "*.ts",
        maxResults: 10,
        contextLines: 0,
      });
      const sep = args.indexOf("--");
      expect(sep).toBeGreaterThan(0);
      expect(args.slice(sep)).toEqual(["--", query, "."]);
      // No unescaped copy of the query before the terminator.
      expect(args.slice(0, sep)).not.toContain(query);
      // Glob option is bound with `=` ahead of `--` (never a bare flag token).
      expect(args.slice(0, sep)).toContain("--glob=*.ts");
    }

    // A hostile filePattern cannot become a standalone ripgrep flag either.
    const globArgs = buildSearchArgs("needle", { filePattern: "--files" });
    expect(globArgs).toContain("--glob=--files");
    expect(globArgs).not.toContain("--files");
    expect(globArgs.indexOf("--glob=--files")).toBeLessThan(
      globArgs.indexOf("--")
    );
  });

  it("searches literal flag-like patterns via ripgrep instead of treating them as flags", () => {
    const root = makeTempDir("stoa-search-argv-");
    writeFileSync(
      join(root, "flags.txt"),
      "literal -l text here\nliteral --files text here\nplain line\n"
    );
    writeFileSync(join(root, "other.txt"), "unrelated content\n");

    // If `--files` were parsed as a ripgrep flag, rg would emit `path` events
    // (not `match` events) and searchCode would return zero matches.
    const filesFlagResults = formatSearchResults(
      searchCode(root, "--files", { maxResults: 20, contextLines: 0 })
    );
    expect(filesFlagResults.length).toBe(1);
    expect(filesFlagResults[0].matchText).toBe("--files");
    expect(filesFlagResults[0].lineText).toContain("literal --files text");

    // `-l` as a flag would mean --files-with-matches; after `--` it matches the
    // literal substring `-l` in its one matching line only.
    const dashLResults = formatSearchResults(
      searchCode(root, "-l", { maxResults: 20, contextLines: 0 })
    );
    expect(dashLResults).toHaveLength(1);
    expect(dashLResults[0].line).toBe(1);
    expect(dashLResults[0].lineText).toContain("literal -l text here");

    // A flag with a value after `--` is still just the literal pattern.
    expect(
      searchCode(root, "--max-count=999", { maxResults: 20, contextLines: 0 })
    ).toEqual([]);
  });

  it("treats shell metacharacters literally through the route without executing a shell", async () => {
    const root = makeTempDir("stoa-search-argv-");
    securityState.roots = [root];
    // `;` and `&&` are literal characters in a regex pattern but command
    // separators/chains in a shell — matching this exact line proves the whole
    // query arrived as ONE argv token and no shell interpreted it.
    const literal = "needle ; touch PWNED_MARKER && echo done";
    writeFileSync(join(root, "literal.txt"), `${literal}\n`);

    const res = await codeSearchGet(
      adminRequest(codeSearchUrl(root, { query: literal }))
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.query).toBe(literal);
    expect(body.results[0].lineText).toContain(literal);

    // Shell command-substitution syntax containing regex metacharacters is
    // likewise never executed by a shell (it simply finds no regex match here).
    const cmdSub = await codeSearchGet(
      adminRequest(codeSearchUrl(root, { query: "$(touch PWNED_MARKER)" }))
    );
    expect(cmdSub.status).toBe(200);
    await expect(cmdSub.json()).resolves.toMatchObject({
      results: [],
      count: 0,
    });

    expect(existsSync(join(root, "PWNED_MARKER"))).toBe(false);
    expect(existsSync(join(process.cwd(), "PWNED_MARKER"))).toBe(false);
  });

  it("treats fixedStrings=true and --pre/-C flag queries literally through the route", async () => {
    const root = makeTempDir("stoa-search-fixed-");
    securityState.roots = [root];
    writeFileSync(
      join(root, "fixed.txt"),
      [
        "a.c literal dot",
        "abc wildcard line",
        "A.C upper literal",
        "--pre=/bin/echo literal flag",
        "-C literal context flag",
      ].join("\n") + "\n"
    );

    const fixed = await codeSearchGet(
      adminRequest(
        codeSearchUrl(root, {
          query: "a.c",
          fixedStrings: "true",
          contextLines: "0",
        })
      )
    );
    expect(fixed.status).toBe(200);
    let body = await fixed.json();
    expect(body.count).toBe(2);
    expect(
      body.results.every(
        (r: { matchText: string }) => r.matchText.toLowerCase() === "a.c"
      )
    ).toBe(true);
    expect(
      body.results.some((r: { matchText: string }) => r.matchText === "a.c")
    ).toBe(true);

    // Omitting fixedStrings treats "a.c" as a regex matching "abc" too.
    const regexDefault = await codeSearchGet(
      adminRequest(codeSearchUrl(root, { query: "a.c", contextLines: "0" }))
    );
    expect(regexDefault.status).toBe(200);
    body = await regexDefault.json();
    expect(body.count).toBe(3);

    // fixedStrings + caseSensitive together narrow to the lowercase literal only.
    const fixedCase = await codeSearchGet(
      adminRequest(
        codeSearchUrl(root, {
          query: "a.c",
          fixedStrings: "true",
          caseSensitive: "true",
          contextLines: "0",
        })
      )
    );
    expect(fixedCase.status).toBe(200);
    body = await fixedCase.json();
    expect(body.count).toBe(1);
    expect(body.results[0].lineText).toContain("a.c literal dot");

    // Flag-shaped queries through the real route are literal patterns after `--`.
    for (const q of ["--pre=/bin/echo", "-C"]) {
      const res = await codeSearchGet(
        adminRequest(
          codeSearchUrl(root, {
            query: q,
            fixedStrings: "true",
            contextLines: "0",
          })
        )
      );
      expect(res.status, q).toBe(200);
      const flagBody = await res.json();
      expect(flagBody.count, q).toBe(1);
      expect(flagBody.results[0].matchText, q).toBe(q);
    }

    // Default-regex mode flag-shaped queries are also passed after `--`, never
    // parsed as ripgrep flags (`-C` would otherwise be --context's short alias).
    const dashCDefault = await codeSearchGet(
      adminRequest(codeSearchUrl(root, { query: "-C", contextLines: "0" }))
    );
    expect(dashCDefault.status).toBe(200);
    await expect(dashCDefault.json()).resolves.toMatchObject({ count: 1 });

    const pwnQuery = await codeSearchGet(
      adminRequest(
        codeSearchUrl(root, { query: "$(touch PWN)", fixedStrings: "true" })
      )
    );
    expect(pwnQuery.status).toBe(200);
    expect(existsSync(join(root, "PWN"))).toBe(false);
    expect(existsSync(join(process.cwd(), "PWN"))).toBe(false);
  });
});

describe("filename listing and filename search containment", () => {
  it("lists filenames within an approved root and finds nested names via existing selectors", async () => {
    const root = makeTempDir("stoa-search-files-");
    securityState.roots = [root];
    mkdirSync(join(root, "lib", "deep"), { recursive: true });
    writeFileSync(join(root, "lib", "budget.ts"), "export {};\n");
    writeFileSync(
      join(root, "lib", "deep", "budget-helper.ts"),
      "export {};\n"
    );
    writeFileSync(join(root, "README.md"), "read me\n");

    const shallow = await filesGet(adminRequest(filesUrl(root)));
    expect(shallow.status).toBe(200);
    const shallowBody = await shallow.json();
    const shallowNames = shallowBody.files.map((f: { name: string }) => f.name);
    expect(shallowNames).toContain("lib");
    expect(shallowNames).toContain("README.md");
    expect(shallowNames).not.toContain("budget.ts");

    const recursive = await filesGet(
      adminRequest(filesUrl(root, { recursive: "true", depth: "4" }))
    );
    expect(recursive.status).toBe(200);
    const body = await recursive.json();
    for (const node of flattenFileNodes(body.files)) {
      expect(isPathInside(node.path, root)).toBe(true);
    }

    const candidates = mentionCandidatesFromTree(body.files, body.path);
    const hits = filterMentionFiles(candidates, "budget", 8);
    expect(hits.map((h) => h.name)).toEqual(
      expect.arrayContaining(["budget.ts", "budget-helper.ts"])
    );
    for (const hit of hits) {
      expect(isPathInside(join(root, hit.rel), root)).toBe(true);
      expect(relativeDisplayPath(root, join(root, hit.rel))).toBe(hit.rel);
    }
  });

  it("never includes sibling-outside-root canaries in filtered filename results", async () => {
    const root = makeTempDir("stoa-search-fn-root-");
    const sibling = `${root}-sibling`;
    mkdirSync(sibling, { recursive: true });
    tempDirs.push(sibling);
    securityState.roots = [root];

    writeFileSync(
      join(sibling, "sibling-only-canary-xyz.txt"),
      "outside needle-token\n"
    );
    mkdirSync(join(root, "sub"));
    writeFileSync(
      join(root, "sub", "sibling-only-canary-inside.txt"),
      "inside needle-token\n"
    );

    const res = await filesGet(
      adminRequest(filesUrl(root, { recursive: "true", depth: "4" }))
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.stringify(body.files)).not.toContain("sibling-only-canary-xyz");

    const candidates = mentionCandidatesFromTree(body.files, body.path);
    const hits = filterMentionFiles(candidates, "sibling-only-canary", 10);
    expect(hits.map((h) => h.name)).toEqual(["sibling-only-canary-inside.txt"]);
    for (const hit of hits) {
      expect(isPathInside(join(root, hit.rel), root)).toBe(true);
    }
  });

  it("bounds filename filter windows by limit", () => {
    const candidates = Array.from({ length: 30 }, (_, i) => ({
      name: `item-${String(i).padStart(2, "0")}.ts`,
      rel: `src/item-${String(i).padStart(2, "0")}.ts`,
    }));

    const emptyQuery = filterMentionFiles(candidates, "", 5);
    expect(emptyQuery).toHaveLength(5);
    expect(emptyQuery.map((c) => c.name)).toEqual(
      candidates.slice(0, 5).map((c) => c.name)
    );

    const limited = filterMentionFiles(candidates, "item", 7);
    expect(limited.length).toBeLessThanOrEqual(7);
  });

  it("bounds recursive depth and never enumerates through symlink/junction children", async () => {
    const root = makeTempDir("stoa-search-files-");
    const outside = makeTempDir("stoa-search-outside-");
    securityState.roots = [root];

    let nested = root;
    for (let level = 1; level <= 7; level++) {
      nested = join(nested, `level${level}`);
    }
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "deep-marker.ts"), "deep\n");
    writeFileSync(join(root, "level1", "top.ts"), "top\n");
    writeFileSync(join(outside, "outside-secret-name.txt"), "secret\n");
    makeDirLink(outside, join(root, "linked-outside"));

    // depth=1 lists root children and immediate children (currentDepth < maxDepth).
    const shallow = await filesGet(
      adminRequest(filesUrl(root, { recursive: "true", depth: "1" }))
    );
    expect(shallow.status).toBe(200);
    const shallowNames = JSON.stringify((await shallow.json()).files);
    expect(shallowNames).toContain("top.ts");
    expect(shallowNames).not.toContain("deep-marker.ts");
    expect(shallowNames).not.toContain("outside-secret-name.txt");

    // Huge depth is clamped to MAX 8 (and level7 is within 8) while links are not followed.
    const deep = await filesGet(
      adminRequest(filesUrl(root, { recursive: "true", depth: "999" }))
    );
    expect(deep.status).toBe(200);
    const deepBody = await deep.json();
    const allFiles = flattenFileNodes(deepBody.files);
    expect(allFiles.some((f) => f.name === "deep-marker.ts")).toBe(true);
    const serialized = JSON.stringify(deepBody.files);
    expect(serialized).not.toContain("outside-secret-name.txt");
    for (const f of allFiles) {
      expect(isPathInside(f.path, root)).toBe(true);
    }

    // Direct listDirectory agrees: the junction entry itself has no children.
    const direct = listDirectory(root, { recursive: true, maxDepth: 8 });
    const linkNode = direct.find((n) => n.name === "linked-outside");
    expect(linkNode?.type).toBe("directory");
    expect(linkNode?.children).toBeUndefined();
  });

  it("refuses non-admin callers asking for browse listings outside roots", async () => {
    const root = makeTempDir("stoa-search-files-");
    const outside = makeTempDir("stoa-search-outside-");
    securityState.roots = [root];
    writeFileSync(join(outside, "outside-secret-name.txt"), "secret\n");

    const observerBrowse = await filesGet(
      new NextRequest(
        `http://localhost${filesUrl(outside, { browse: "true" })}`,
        { headers: { "x-stoa-scope": "observer" } }
      )
    );
    expect(observerBrowse.status).toBe(403);
    await expect(observerBrowse.json()).resolves.toEqual({
      error: "admin token required",
    });

    // Even with browse=true and admin, recursive listing cannot be forced via browse.
    const adminBrowse = await filesGet(
      adminRequest(filesUrl(outside, { browse: "true", recursive: "true" }))
    );
    expect(adminBrowse.status).toBe(200);
    const body = await adminBrowse.json();
    expect(JSON.stringify(body.files)).toContain("outside-secret-name.txt");
    for (const f of body.files as Array<{ children?: unknown }>) {
      expect(f.children).toBeUndefined();
    }
  });
});

describe("binary detection and size bounds in file content", () => {
  it("detects NUL-containing binary files without exposing raw bytes", async () => {
    const root = makeTempDir("stoa-search-bin-");
    securityState.roots = [root];
    const bytes = Buffer.concat([
      Buffer.from("MZ"),
      Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]),
      Buffer.from("readable-looking-tail"),
    ]);
    const file = join(root, "sample.bin");
    writeFileSync(file, bytes);

    const direct = readFileContent(file);
    expect(direct.isBinary).toBe(true);
    expect(direct.size).toBe(bytes.length);
    expect(direct.content).toMatch(/^Binary file \(\d+\.\d{2}KB\)$/);
    expect(direct.content).not.toContain("readable-looking-tail");

    const res = await fileContentGet(
      adminRequest(`/api/files/content?path=${encodeURIComponent(file)}`)
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.isBinary).toBe(true);
    expect(body.content).toBe(direct.content);
    expect(body.size).toBe(bytes.length);

    // Ordinary text next to it is NOT classified binary.
    const textFile = join(root, "text.txt");
    writeFileSync(textFile, "plain utf-8 text\n");
    expect(readFileContent(textFile)).toEqual({
      content: "plain utf-8 text\n",
      isBinary: false,
      size: Buffer.byteLength("plain utf-8 text\n"),
    });
  });

  it("bounds oversized reads with a size notice instead of raw content", () => {
    const root = makeTempDir("stoa-search-bin-");
    const file = join(root, "large.txt");
    const content = "x".repeat(4096);
    writeFileSync(file, content);

    const bounded = readFileContent(file, { maxSize: 1024 });
    expect(bounded.isBinary).toBe(false);
    expect(bounded.size).toBe(4096);
    expect(bounded.content).toMatch(/^File too large \(/);
    expect(bounded.content).not.toContain("xxxx");

    const unboundedEnough = readFileContent(file, { maxSize: 4096 });
    expect(unboundedEnough.content).toBe(content);
  });
});

describe("refusal of lexical and realpath escapes", () => {
  let root: string;
  let outside: string;
  let siblingPrefix: string;

  beforeEach(() => {
    root = makeTempDir("stoa-search-escape-root-");
    outside = makeTempDir("stoa-search-escape-outside-");
    siblingPrefix = `${root}-sibling`;
    mkdirSync(siblingPrefix, { recursive: true });
    tempDirs.push(siblingPrefix);

    writeFileSync(join(outside, "secret.txt"), "escapeNeedle outside secret\n");
    writeFileSync(
      join(siblingPrefix, "sibling.txt"),
      "escapeNeedle sibling secret\n"
    );
    writeFileSync(join(root, "inside.txt"), "escapeNeedle inside\n");
    securityState.roots = [root];
  });

  it("refuses lexical `..` traversal, outside paths, and shared-prefix siblings on content search", async () => {
    const lexicalDotDot = `${root}/../${basename(outside)}`;
    const paths = [
      outside,
      join(root, "..", basename(outside)),
      lexicalDotDot,
      siblingPrefix,
      join(root, "missing-nonexistent-dir"),
    ];
    for (const p of paths) {
      const res = await codeSearchGet(
        adminRequest(codeSearchUrl(p, { query: "escapeNeedle" }))
      );
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toEqual({ error: "Path is outside the allowed workspace" });
    }
  });

  it("does not let browse=true bypass code-search root containment", async () => {
    const lexicalDotDot = `${root}/../${basename(siblingPrefix)}`;
    for (const p of [outside, siblingPrefix, lexicalDotDot]) {
      const res = await codeSearchGet(
        adminRequest(
          codeSearchUrl(p, {
            query: "escapeNeedle",
            browse: "true",
          })
        )
      );
      expect(res.status, p).toBe(403);
      const body = await res.json();
      expect(body).toEqual({
        error: "Path is outside the allowed workspace",
      });
    }
  });

  it("refuses realpath escapes through a junction/symlink on code search, file listing, and content read", async () => {
    const link = join(root, "escape-link");
    makeDirLink(outside, link);

    // Content search rooted at the link or a child inside it.
    for (const p of [link, join(link, ".")]) {
      const res = await codeSearchGet(
        adminRequest(codeSearchUrl(p, { query: "escapeNeedle" }))
      );
      expect(res.status).toBe(403);
    }

    // Filename listing rooted at the link (non-browse).
    const listRes = await filesGet(
      adminRequest(filesUrl(link, { recursive: "true" }))
    );
    expect(listRes.status).toBe(403);

    // File content read through the junction to an outside file.
    const contentRes = await fileContentGet(
      adminRequest(
        `/api/files/content?path=${encodeURIComponent(
          join(link, "secret.txt")
        )}`
      )
    );
    expect(contentRes.status).toBe(403);
    await expect(contentRes.json()).resolves.toEqual({
      error: "Path is outside the allowed workspace",
    });
  });

  it("refuses lexical traversal outside roots on file listing and content read", async () => {
    const traversal = join(root, "..", basename(outside));
    for (const p of [outside, traversal]) {
      const listRes = await filesGet(adminRequest(filesUrl(p)));
      expect(listRes.status).toBe(403);

      const fileRes = await fileContentGet(
        adminRequest(
          `/api/files/content?path=${encodeURIComponent(join(p, "secret.txt"))}`
        )
      );
      expect(fileRes.status).toBe(403);
    }
  });

  it("still allows normalized `..` paths that resolve back inside the approved root", async () => {
    mkdirSync(join(root, "sub"), { recursive: true });
    const backInside = join(root, "sub", "..", "inside.txt");
    const res = await fileContentGet(
      adminRequest(`/api/files/content?path=${encodeURIComponent(backInside)}`)
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      content: "escapeNeedle inside\n",
      isBinary: false,
    });
  });

  it("enforces admin scope on code search even when path is approved", async () => {
    const res = await codeSearchGet(
      new NextRequest(`http://localhost${codeSearchUrl(root)}`, {
        headers: { "x-stoa-scope": "observer" },
      })
    );
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({
      error: "admin token required",
    });
  });
});

describe("responsive chunked / bounded session output search (existing search surface)", () => {
  it("returns empty for 1-char queries without reading transcripts", async () => {
    dbState.sessions = [makeSession({ id: "s1", claude_session_id: "cs-1" })];
    readTranscriptMock.mockResolvedValue(claudeJsonlWithMatchingLines("a", 5));

    const res = await outputSearchGet(adminRequest("/api/output-search?q=a"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      results: [],
      query: "a",
      count: 0,
    });
    expect(readTranscriptMock).not.toHaveBeenCalled();
  });

  it("only searches Claude sessions that have transcript ids and cwd", async () => {
    dbState.sessions = [
      makeSession({ id: "ok", claude_session_id: "cs-ok" }),
      makeSession({
        id: "codex",
        agent_type: "codex",
        claude_session_id: "cs-codex",
      }),
      makeSession({ id: "no-transcript", claude_session_id: null }),
    ];
    readTranscriptMock.mockResolvedValue(
      claudeJsonlWithMatchingLines("selectorNeedle", 1)
    );

    const res = await outputSearchGet(
      adminRequest("/api/output-search?q=selectorNeedle")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.map((r: { id: string }) => r.id)).toEqual(["ok"]);
    expect(readTranscriptMock).toHaveBeenCalledTimes(1);
    expect(readTranscriptMock).toHaveBeenCalledWith("/work", "cs-ok");
  });

  it("stops reading further transcript batches once the request is aborted (responsive chunking)", async () => {
    // READ_CONCURRENCY = 12: seed 30 sessions across 3 chunks.
    dbState.sessions = Array.from({ length: 30 }, (_, i) =>
      makeSession({ id: `s-${i}`, claude_session_id: `cs-${i}` })
    );
    const controller = new AbortController();
    readTranscriptMock.mockImplementation(async () => {
      controller.abort();
      return claudeJsonlWithMatchingLines("abortNeedle", 1);
    });

    const res = await outputSearchGet(
      adminRequest("/api/output-search?q=abortNeedle", controller.signal)
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    // Only the first in-flight chunk of 12 was read; later chunks never started.
    expect(readTranscriptMock).toHaveBeenCalledTimes(12);
    expect(body.results).toHaveLength(12);
    expect(body.count).toBe(12);
  });

  it("caps per-session hit windows and total returned sessions while ranking by match count", async () => {
    dbState.sessions = Array.from({ length: 60 }, (_, i) =>
      makeSession({ id: `s-${i}`, claude_session_id: `cs-${i}` })
    );
    // 10..14 matches per session (varied by index so ranking is non-trivial).
    readTranscriptMock.mockImplementation(
      async (_cwd: string, sessionId: string) => {
        const n = Number(sessionId.split("-")[1]);
        return claudeJsonlWithMatchingLines("capNeedle", 10 + (n % 5));
      }
    );

    const res = await outputSearchGet(
      adminRequest("/api/output-search?q=capNeedle")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(60);
    expect(body.results).toHaveLength(50);
    for (let i = 0; i < body.results.length; i++) {
      expect(body.results[i].hits.length).toBeLessThanOrEqual(5);
      expect(body.results[i].total).toBeGreaterThan(
        body.results[i].hits.length
      );
      if (i > 0) {
        expect(body.results[i - 1].total).toBeGreaterThanOrEqual(
          body.results[i].total
        );
      }
    }

    // Pure matcher exposes both capped hits and uncapped total consistently.
    const pure = searchTranscript(
      claudeJsonlWithMatchingLines("capNeedle", 9),
      "capNeedle",
      { maxHits: 4 }
    );
    expect(pure.hits).toHaveLength(4);
    expect(pure.total).toBe(9);
  });
});
