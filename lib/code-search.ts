import { existsSync, statSync } from "fs";
import path from "path";
import { spawnSync } from "child_process";

/**
 * Resolve ripgrep's bundled binary path at runtime.
 *
 * Turbopack traces even a literal `require("@vscode/ripgrep")` and tries to
 * bundle the platform package's raw `rg.exe` ("Unknown module type"), which
 * breaks `next dev`. We resolve the real Node require and pass a NON-LITERAL
 * specifier so the bundler can't follow it; the module is loaded from
 * node_modules at runtime. Paired with serverExternalPackages in next.config.ts.
 */
function getRgPath(): string {
  const nodeRequire = eval("require") as NodeRequire;
  const pkg = ["@vscode", "ripgrep"].join("/");
  return (nodeRequire(pkg) as { rgPath: string }).rgPath;
}

/** Bundled @vscode/ripgrep binary presence. */
export function isRipgrepAvailable(): boolean {
  try {
    return existsSync(getRgPath());
  } catch {
    return false;
  }
}

/**
 * Ripgrep rejected the QUERY or GLOB itself (exit 2 with a parse error). The
 * caller's input is at fault, so the route answers 400 instead of pretending the
 * workspace was searched and found nothing.
 */
export class CodeSearchRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodeSearchRejectedError";
  }
}

export const MAX_QUERY_LENGTH = 500;
export const MAX_FILE_PATTERN_LENGTH = 200;
export const MAX_CONTENT_RESULTS = 1000;
export const MAX_SEARCH_CONTEXT_LINES = 10;
/** Longest line text returned to the client (windowed around the match). */
const MAX_LINE_TEXT_CHARS = 600;

export interface SearchOptions {
  maxResults?: number;
  contextLines?: number;
  filePattern?: string;
  caseSensitive?: boolean;
  /** Treat query as a literal string rather than a regex (`--fixed-strings`). */
  fixedStrings?: boolean;
}

export interface SearchSubmatch {
  match: { text: string };
  start: number;
  end: number;
}

export interface SearchMatch {
  type: "match";
  data: {
    path: { text: string };
    lines: { text: string };
    line_number: number;
    absolute_offset: number;
    submatches: SearchSubmatch[];
  };
}

export interface FormattedMatch {
  /** Path relative to the searched root (native separators, never `..`). */
  file: string;
  /** 1-based line number. */
  line: number;
  /** 0-based column offset of the first submatch in the cleaned line. */
  column: number;
  matchText: string;
  lineText: string;
}

function boundedInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number
) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/**
 * Build the ripgrep argv from a query + options. Extracted as a pure function
 * so the flag handling (case sensitivity, file globbing) can be unit-tested
 * without spawning a process.
 *
 * Structured argv rules (AGENTS.md):
 *  - never shell out (`shell: false` at the spawn boundary), so metacharacters
 *    in `query` are inert data;
 *  - every flag ahead of `--` is bound with `=` when it carries a value;
 *  - `--` precedes the verbatim `query` token so `-l`, `--files`, etc. are
 *    treated as the search pattern, never as ripgrep flags;
 *  - `.` confines ripgrep's walk to cwd (and symlinks are NOT followed — no
 *    `--follow` — so a junction/symlink descendant cannot escape the root).
 */
export function buildSearchArgs(
  query: string,
  options: SearchOptions = {}
): string[] {
  const {
    maxResults = 100,
    contextLines = 2,
    filePattern = "*",
    caseSensitive = false,
    fixedStrings = false,
  } = options;

  if (typeof query !== "string" || !query || query.includes("\0")) {
    throw new Error(
      "Search query must be a non-empty string without NUL bytes"
    );
  }
  if (typeof filePattern === "string" && filePattern.includes("\0")) {
    throw new Error("File pattern must not contain NUL bytes");
  }

  const safeMax = boundedInt(maxResults, 1, 100000, 100);
  const safeContext = boundedInt(contextLines, 0, MAX_SEARCH_CONTEXT_LINES, 2);

  const args = [
    "--json",
    // Per-file bound = the whole caller budget. Dividing it (the old /10) made a
    // single busy file under-report silently: 40 hits in one file with
    // maxResults=100 returned 10 and claimed the answer was complete. The global
    // cap is applied by the caller, which also reports `truncated`.
    `--max-count=${safeMax}`,
    `--context=${safeContext}`,
    "--max-columns=2000",
  ];

  if (!caseSensitive) {
    args.push("--ignore-case");
  }
  if (fixedStrings) {
    args.push("--fixed-strings");
  }
  if (filePattern && filePattern !== "*") {
    const safePattern = filePattern.slice(0, MAX_FILE_PATTERN_LENGTH);
    args.push(`--glob=${safePattern}`);
  }

  args.push("--", query, ".");
  return args;
}

/** Extract a UTF-8 string from a ripgrep JSON text field (`{text}` or `{bytes}`). */
function rgText(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as { text?: unknown; bytes?: unknown };
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.bytes === "string") {
    try {
      const buf = Buffer.from(obj.bytes, "base64");
      // Non-UTF8 / binary content: don't surface replacement-char garbage.
      if (buf.includes(0)) return null;
      const decoded = buf.toString("utf8");
      return decoded.includes("�") ? null : decoded;
    } catch {
      return null;
    }
  }
  return null;
}

/** Strip ANSI escapes and non-tab C0 control bytes from a display string. */

const ANSI_CSI = /\x1b\[[0-9;?]*[\x20-\x2f]*[@-~]/g;

const UNSAFE_CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/g;

function isHighSurrogateCode(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogateCode(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** True when cutting at `index` would separate a surrogate pair. */
function splitsSurrogatePair(str: string, index: number): boolean {
  return (
    index > 0 &&
    index < str.length &&
    isHighSurrogateCode(str.charCodeAt(index - 1)) &&
    isLowSurrogateCode(str.charCodeAt(index))
  );
}

function cleanLineText(raw: string): string {
  const cleaned = raw
    .replace(ANSI_CSI, "")
    .replace(/[\r\n]+/g, " ")
    .replace(UNSAFE_CONTROL_CHARS, "")
    .slice(0, 4000);
  // Never leave a dangling high surrogate from the 4000-unit slice.
  return isHighSurrogateCode(cleaned.charCodeAt(cleaned.length - 1))
    ? cleaned.slice(0, -1)
    : cleaned;
}

function isPathInside(childAbs: string, rootAbs: string): boolean {
  const rel = path.relative(path.resolve(rootAbs), path.resolve(childAbs));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Deterministic, shell-free ripgrep content search inside `workingDir`.
 * Results are capped at `maxResults` and filtered so no returned path escapes
 * `workingDir` lexically. Binary matches and non-UTF8 payloads are skipped.
 */
export function searchCode(
  workingDir: string,
  query: string,
  options: SearchOptions = {}
): SearchMatch[] {
  const maxResults = boundedInt(options.maxResults, 1, 10000, 100);
  if (
    !workingDir ||
    workingDir.includes("\0") ||
    !query ||
    query.includes("\0") ||
    query.length > MAX_QUERY_LENGTH
  ) {
    return [];
  }

  let workingStat;
  try {
    workingStat = statSync(workingDir);
  } catch {
    return [];
  }
  if (!workingStat.isDirectory()) return [];

  const args = buildSearchArgs(query, {
    ...options,
    maxResults,
  });
  const rgPath = getRgPath();

  const result = spawnSync(rgPath, args, {
    cwd: workingDir,
    shell: false,
    encoding: "utf-8",
    timeout: 10000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  if (result.error || result.signal) {
    if (
      (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
    ) {
      throw new Error(
        "Bundled ripgrep binary was not found. Reinstall dependencies to restore search."
      );
    }
    // Timeout or output-buffer kill must never masquerade as "0 matches".
    throw new Error(
      "Code search timed out or hit the output limit. Narrow the query, folder, or file glob."
    );
  }

  // ripgrep exits 0 on match, 1 on no match, 2 on error (e.g. invalid regex).
  // An errored search must never be reported as "no matches": the caller has no
  // way to tell an empty workspace from a query ripgrep refused.
  if (result.status !== 0 && result.status !== 1) {
    const detail = typeof result.stderr === "string" ? result.stderr : "";
    // Classified, never echoed: rg's own lines carry absolute paths from inside
    // the searched tree.
    if (/glob/i.test(detail)) {
      throw new CodeSearchRejectedError("File glob is not valid");
    }
    if (
      /regex parse error|look-around|invalid escape|unexpected|repetition/i.test(
        detail
      )
    ) {
      throw new CodeSearchRejectedError(
        "Search pattern is not a valid regular expression"
      );
    }
    throw new Error("Code search failed");
  }

  const output = typeof result.stdout === "string" ? result.stdout : "";
  const rootAbs = path.resolve(workingDir);
  const matches: SearchMatch[] = [];

  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (
        parsed.type !== "match" ||
        !parsed.data ||
        typeof parsed.data !== "object"
      ) {
        continue;
      }
      const data = parsed.data as Record<string, unknown>;
      const fileText = rgText(data.path);
      const lineContent = rgText(data.lines);
      const lineNumber = data.line_number;
      if (
        fileText === null ||
        lineContent === null ||
        typeof lineNumber !== "number" ||
        !Number.isFinite(lineNumber) ||
        lineNumber < 1 ||
        path.isAbsolute(fileText) ||
        !isPathInside(path.resolve(rootAbs, fileText), rootAbs)
      ) {
        continue;
      }
      const rawSubs = Array.isArray(data.submatches) ? data.submatches : [];
      const submatches: SearchSubmatch[] = [];
      for (const sub of rawSubs) {
        if (!sub || typeof sub !== "object") continue;
        const s = sub as Record<string, unknown>;
        const matchText = rgText(s.match);
        if (
          matchText === null ||
          typeof s.start !== "number" ||
          typeof s.end !== "number"
        ) {
          continue;
        }
        submatches.push({
          match: { text: matchText },
          start: s.start,
          end: s.end,
        });
      }

      matches.push({
        type: "match",
        data: {
          path: { text: fileText },
          lines: { text: lineContent },
          line_number: lineNumber,
          absolute_offset:
            typeof data.absolute_offset === "number" ? data.absolute_offset : 0,
          submatches,
        },
      });
      if (matches.length >= maxResults) break;
    } catch {
      // Skip malformed JSONL fragments (e.g. buffer boundary noise).
    }
  }

  return matches;
}

/**
 * Convert ripgrep match events into clean display rows. `lineText` and
 * `matchText` are stripped of ANSI/control bytes and windowed to at most
 * MAX_LINE_TEXT_CHARS (600) UTF-16 units each, INCLUDING any `…` ellipsis
 * markers, without splitting UTF-16 surrogate pairs. `column` is a 0-based
 * index into the returned `lineText` pointing at the start of the match.
 */
export function formatSearchResults(
  matches: SearchMatch[],
  options: { relativeTo?: string } = {}
): FormattedMatch[] {
  const out: FormattedMatch[] = [];
  for (const match of matches) {
    const rawFile = match.data.path.text;
    const file = options.relativeTo
      ? path.relative(
          path.resolve(options.relativeTo),
          path.resolve(options.relativeTo, rawFile)
        )
      : rawFile.replace(/^\.[\\/]/, "");
    const lineTextClean = cleanLineText(match.data.lines.text);
    const sub = match.data.submatches[0];
    const cleanMatch = sub ? cleanLineText(sub.match.text) : "";

    // Locate the match in the CLEANED UTF-16 string (rg's `start` is a byte
    // offset into the raw line, which is wrong after multibyte chars or ANSI).
    const lowerLine = lineTextClean.toLowerCase();
    const lowerMatch = cleanMatch.toLowerCase();
    const foundIdx = lowerMatch ? lowerLine.indexOf(lowerMatch) : -1;
    const matchIdx = foundIdx >= 0 ? foundIdx : 0;

    // Window the match to <=600 UTF-16 units including any trailing ellipsis.
    let matchText = cleanMatch;
    if (cleanMatch.length > MAX_LINE_TEXT_CHARS) {
      let matchEnd = MAX_LINE_TEXT_CHARS - 1; // reserve one unit for `…`
      if (splitsSurrogatePair(cleanMatch, matchEnd)) matchEnd -= 1;
      matchText = `${cleanMatch.slice(0, matchEnd)}…`;
    }

    let windowStart = 0;
    let windowEnd = lineTextClean.length;
    if (lineTextClean.length > MAX_LINE_TEXT_CHARS) {
      windowStart = Math.max(0, matchIdx - 120);
      windowStart = Math.min(
        windowStart,
        Math.max(0, lineTextClean.length - (MAX_LINE_TEXT_CHARS - 1))
      );
      const contentBudget = MAX_LINE_TEXT_CHARS - (windowStart > 0 ? 1 : 0);
      windowEnd = Math.min(lineTextClean.length, windowStart + contentBudget);
      if (windowEnd < lineTextClean.length) {
        // Reserve one unit for the trailing `…` when the window has one.
        windowEnd = Math.min(
          lineTextClean.length,
          windowStart + contentBudget - 1
        );
      }
      // Both adjustments only shrink the content slice, never past 600 total.
      if (splitsSurrogatePair(lineTextClean, windowStart)) windowStart += 1;
      if (splitsSurrogatePair(lineTextClean, windowEnd)) windowEnd -= 1;
      if (windowStart > windowEnd) windowStart = windowEnd;
    }

    const prefix = windowStart > 0 ? "…" : "";
    const suffix = windowEnd < lineTextClean.length ? "…" : "";
    const lineText = `${prefix}${lineTextClean.slice(windowStart, windowEnd)}${suffix}`;
    const contentEnd = lineText.length - suffix.length;
    let column = Math.max(
      prefix.length,
      Math.min(contentEnd, prefix.length + Math.max(0, matchIdx - windowStart))
    );
    if (splitsSurrogatePair(lineText, column)) column -= 1;

    out.push({
      file,
      line: Math.max(1, Math.floor(match.data.line_number)),
      column,
      matchText,
      lineText,
    });
  }
  return out;
}
