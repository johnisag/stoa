/**
 * Code-search honesty:
 * - ripgrep exit 2 means the search never ran. It must surface as an error, never
 *   as a 200 with zero matches that reads as "nothing in your workspace".
 * - The per-file `--max-count` bound is the caller's whole budget, so one busy
 *   file cannot silently under-report, and the route says when the list is only a
 *   prefix (`truncated`).
 *
 * `child_process.spawnSync` is faked, so no real ripgrep process is started.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";

// searchCode refuses a directory it cannot stat, so the searched root is real.
const state = vi.hoisted(() => ({ root: "" }));

vi.mock("child_process", () => ({ spawnSync: vi.fn() }));
vi.mock("@/lib/api-security", () => ({
  getAllowedPathRoots: () => [state.root],
  requireAdmin: () => null,
  resolveRealSandboxedPath: async () => ({
    allowed: true,
    resolved: state.root,
  }),
  parseBoundedInt: (
    raw: string | null,
    min: number,
    max: number,
    dflt: number
  ) => {
    const n = Number(raw);
    return Number.isFinite(n)
      ? Math.min(max, Math.max(min, Math.floor(n)))
      : dflt;
  },
}));

import { spawnSync } from "child_process";
import { searchCode, CodeSearchRejectedError } from "@/lib/code-search";
import { GET } from "@/app/api/code-search/route";

const spawnMock = vi.mocked(spawnSync);

function rgLine(file: string, line: number): string {
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: file },
      lines: { text: `hit on line ${line}` },
      line_number: line,
      absolute_offset: 0,
      submatches: [{ match: { text: "hit" }, start: 0, end: 3 }],
    },
  });
}

function reply(over: Record<string, unknown>) {
  spawnMock.mockReturnValue({
    status: 0,
    signal: null,
    error: undefined,
    stdout: "",
    stderr: "",
    ...over,
  } as unknown as ReturnType<typeof spawnSync>);
}

function req(params: Record<string, string>): NextRequest {
  const url = new URL("http://localhost/api/code-search");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new NextRequest(url.toString(), {
    headers: { "x-stoa-scope": "admin" },
  });
}

beforeAll(() => {
  state.root = mkdtempSync(join(tmpdir(), "stoa-codesearch-"));
});

afterAll(() => {
  if (state.root) rmSync(state.root, { recursive: true, force: true });
  state.root = "";
});

beforeEach(() => {
  spawnMock.mockReset();
});

describe("ripgrep failure is never reported as no matches", () => {
  it("throws a rejected-input error on a regex parse failure", () => {
    reply({
      status: 2,
      stderr: "regex parse error:\n    [\nerror: unclosed character class",
    });

    expect(() => searchCode(state.root, "[", {})).toThrow(
      CodeSearchRejectedError
    );
    expect(() => searchCode(state.root, "[", {})).toThrow(
      "Search pattern is not a valid regular expression"
    );
  });

  it("names a bad glob as its own case", () => {
    reply({
      status: 2,
      stderr: 'error: the literal "--glob" requires a value',
    });
    expect(() => searchCode(state.root, "x", {})).toThrow(
      "File glob is not valid"
    );
  });

  it("keeps an unexplained ripgrep failure a server error, not a client one", () => {
    reply({ status: 2, stderr: "some internal rg complaint" });
    expect(() => searchCode(state.root, "x", {})).toThrow("Code search failed");
    expect(() => searchCode(state.root, "x", {})).not.toThrow(
      CodeSearchRejectedError
    );
  });

  it("still returns an empty list for a genuine no-match (exit 1)", () => {
    reply({ status: 1 });
    expect(searchCode(state.root, "nothing-here", {})).toEqual([]);
  });

  it("maps a rejected pattern to 400 at the route", async () => {
    reply({ status: 2, stderr: "regex parse error: unclosed character class" });

    const response = await GET(req({ path: state.root, query: "[" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Search pattern is not a valid regular expression",
    });
  });
});

describe("match budget is the caller's, not one tenth of it", () => {
  it("passes --max-count equal to the requested budget", () => {
    reply({ status: 1 });
    searchCode(state.root, "x", { maxResults: 100 });

    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toContain("--max-count=100");
    expect(args).not.toContain("--max-count=10");
  });

  it("reports truncated when the budget was filled", async () => {
    reply({
      status: 0,
      stdout: [rgLine("a.txt", 1), rgLine("a.txt", 2)].join("\n"),
    });

    const body = await (
      await GET(req({ path: state.root, query: "hit", maxResults: "2" }))
    ).json();

    expect(body.count).toBe(2);
    expect(body.truncated).toBe(true);
  });

  it("does not claim truncation for a short answer", async () => {
    reply({ status: 0, stdout: rgLine("a.txt", 1) });

    const body = await (
      await GET(req({ path: state.root, query: "hit", maxResults: "100" }))
    ).json();

    expect(body.count).toBe(1);
    expect(body.truncated).toBe(false);
  });
});
