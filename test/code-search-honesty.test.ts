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
import {
  searchCode,
  formatSearchResults,
  CodeSearchRejectedError,
  type SearchMatch,
} from "@/lib/code-search";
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

describe("formatSearchResults windowing contract (<=600 UTF-16 units, safe slices)", () => {
  function makeMatch(line: string, matchText: string): SearchMatch {
    return {
      type: "match",
      data: {
        path: { text: "big.txt" },
        lines: { text: line },
        line_number: 7,
        absolute_offset: 0,
        submatches: [
          { match: { text: matchText }, start: 0, end: matchText.length },
        ],
      },
    };
  }

  function expectNoLoneSurrogates(str: string): void {
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = str.charCodeAt(i + 1);
        expect(
          next >= 0xdc00 && next <= 0xdfff,
          `lone high surrogate at index ${i}`
        ).toBe(true);
        i++; // consume paired low surrogate
      } else {
        expect(
          code >= 0xdc00 && code <= 0xdfff,
          `lone low surrogate at index ${i}`
        ).toBe(false);
      }
    }
  }

  it("keeps short lines and matches unchanged with an exact 0-based column", () => {
    const match = "uniqueNeedle";
    const line = `const x = '${match}';`;
    const [row] = formatSearchResults([makeMatch(line, match)]);

    expect(row.lineText).toBe(line);
    expect(row.matchText).toBe(match);
    expect(row.column).toBe(line.indexOf(match));
    expect(
      row.lineText.slice(row.column, row.column + row.matchText.length)
    ).toBe(match);
  });

  it("windows a long mid-line match to exactly 600 units including both ellipses", () => {
    const match = "needle-at-center";
    const before = "a".repeat(1300);
    const after = "b".repeat(1300);
    const line = before + match + after;
    const [row] = formatSearchResults([makeMatch(line, match)]);

    expect(row.matchText).toBe(match);
    expect(row.lineText.length).toBe(600);
    expect(row.lineText.startsWith("…")).toBe(true);
    expect(row.lineText.endsWith("…")).toBe(true);
    expect(row.column).toBeGreaterThan(1);
    expect(row.column).toBeLessThan(row.lineText.length - 1);
    expect(
      row.lineText.slice(row.column, row.column + row.matchText.length)
    ).toBe(match);
  });

  it("windows line start and end to 600 units with only the needed ellipsis", () => {
    const match = "edge-needle";

    const nearStartLine = `${match}${"z".repeat(2000)}`;
    const [startRow] = formatSearchResults([makeMatch(nearStartLine, match)]);
    expect(startRow.lineText.length).toBe(600);
    expect(startRow.lineText.startsWith("…")).toBe(false);
    expect(startRow.lineText.endsWith("…")).toBe(true);
    expect(startRow.column).toBe(0);
    expect(
      startRow.lineText.slice(
        startRow.column,
        startRow.column + startRow.matchText.length
      )
    ).toBe(match);

    const nearEndLine = `${"z".repeat(2000)}${match}`;
    const [endRow] = formatSearchResults([makeMatch(nearEndLine, match)]);
    expect(endRow.lineText.length).toBe(600);
    expect(endRow.lineText.startsWith("…")).toBe(true);
    expect(endRow.lineText.endsWith("…")).toBe(false);
    expect(endRow.column).toBeGreaterThan(0);
    expect(
      endRow.lineText.slice(
        endRow.column,
        endRow.column + endRow.matchText.length
      )
    ).toBe(match);
  });

  it("bounds an oversized matchText to <=600 units with ellipsis and aligns column", () => {
    const fullMatch = "M".repeat(1490) + "MATCH-END";
    const line = `${"p".repeat(1000)}${fullMatch}${"q".repeat(1000)}`;
    const [row] = formatSearchResults([makeMatch(line, fullMatch)]);

    expect(row.matchText.length).toBe(600);
    expect(row.matchText.endsWith("…")).toBe(true);
    expect(row.matchText.slice(0, 599)).toBe(fullMatch.slice(0, 599));

    expect(row.lineText.length).toBeLessThanOrEqual(600);
    expect(row.lineText.startsWith("…")).toBe(true);
    expect(row.lineText.endsWith("…")).toBe(true);
    // Column points at the match start inside the returned lineText window.
    expect(row.column).toBeGreaterThan(0);
    expect(row.lineText.slice(row.column, row.column + 100)).toBe(
      row.matchText.slice(0, 100)
    );
    expect(row.lineText.slice(row.column, row.column + 100)).toBe(
      fullMatch.slice(0, 100)
    );
  });

  it("never splits surrogate pairs when cutting long emoji lines or long matches", () => {
    const fullMatch = "🚀".repeat(350); // 700 UTF-16 units (>600)
    const filler = "λ🚀a".repeat(600); // mixed BMP + astral filler
    const line = `${filler}${fullMatch}${filler}`;
    const [row] = formatSearchResults([makeMatch(line, fullMatch)]);

    expect(row.lineText.length).toBeLessThanOrEqual(600);
    expect(row.lineText.startsWith("…")).toBe(true);
    expect(row.lineText.endsWith("…")).toBe(true);
    expect(row.matchText.length).toBeLessThanOrEqual(600);
    expect(row.matchText.endsWith("…")).toBe(true);
    expectNoLoneSurrogates(row.lineText);
    expectNoLoneSurrogates(row.matchText);

    expect(row.column).toBeGreaterThan(0);
    // Column lands on the high surrogate of the match's first rocket emoji.
    expect(row.lineText.slice(row.column, row.column + 20)).toBe(
      fullMatch.slice(0, 20)
    );

    // Also guard the internal 4000-unit clean cut leaving a lone high surrogate
    // (high surrogate at index 3999, low surrogate cut off at index 4000).
    const boundaryMatch = "BOUNDARY_MATCH";
    const boundaryLine =
      "a".repeat(1000) +
      boundaryMatch +
      "a".repeat(3999 - 1000 - boundaryMatch.length) +
      "😀" +
      "tail".repeat(100);
    const [boundaryRow] = formatSearchResults([
      makeMatch(boundaryLine, boundaryMatch),
    ]);
    expect(boundaryRow.lineText.length).toBeLessThanOrEqual(600);
    expect(
      boundaryRow.lineText.slice(
        boundaryRow.column,
        boundaryRow.column + boundaryMatch.length
      )
    ).toBe(boundaryMatch);
    expectNoLoneSurrogates(boundaryRow.lineText);
    expectNoLoneSurrogates(boundaryRow.matchText);
  });
});
