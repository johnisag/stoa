/**
 * File system utilities for file explorer (server-only)
 */

import {
  lstatSync,
  readdirSync,
  statSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  writeFileSync,
} from "fs";
import { join, extname } from "path";
import { MAX_TEXT_FILE_BYTES } from "./file-utils";

// Re-export client-safe types and utilities
export type { FileNode } from "./file-utils";
export { getLanguageFromExtension } from "./file-utils";
import type { FileNode } from "./file-utils";

/**
 * Directory / file names the explorer never lists.
 *
 * Deliberately MINIMAL. The explorer is a developer tool, so gitignored project
 * artifacts — build output (`dist/`, `build/`, `out/`, `.next/`), coverage,
 * caches, logs (`*.log`), local databases (`*.db`), and `.env*` files — MUST be
 * visible and editable, exactly as in VS Code. Hiding them behind a broad
 * ignore list was a bug: you could not see (or open) your own ignored files.
 *
 * So the ONLY names excluded are the dependency / VCS mega-directories that are
 * (a) never browsed by hand and (b) pathological to walk: the directory SEARCH
 * lists RECURSIVELY (`data/files/queries.ts`, depth up to 8) and shares this
 * list, so recursing into `node_modules` or a Python venv would enumerate
 * thousands of entries. The shallow tree is lazy (expand-on-click), but the
 * recursive search is why these stay out.
 */
const DEFAULT_EXCLUDES = ["node_modules", ".git", ".venv", "venv"];

/** Hard caps on listing size so one huge tree cannot produce unbounded work. */
const MAX_LIST_DEPTH = 8;
const DEFAULT_MAX_ENTRIES_PER_DIR = 5000;
const DEFAULT_MAX_TOTAL_ENTRIES = 20000;

/**
 * Check if a file/directory should be excluded. Pattern matching is limited
 * to `*` wildcards over literal names (regex metacharacters are escaped).
 */
function shouldExclude(name: string, excludePatterns: string[]): boolean {
  return excludePatterns.some((pattern) => {
    if (pattern.includes("*")) {
      const escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*");
      return new RegExp(`^${escaped}$`).test(name);
    }
    return name === pattern;
  });
}

function clampListDepth(depth: number): number {
  if (!Number.isFinite(depth)) return 1;
  return Math.max(1, Math.min(MAX_LIST_DEPTH, Math.floor(depth)));
}

/**
 * List directory contents with exclusions.
 *
 * Non-recursive by default: direct children only, with NO `children` arrays on
 * returned nodes (the explorer expands one level at a time). When `recursive`
 * is true, depth and total entry count are bounded, and directory symlinks /
 * junctions are listed as directory nodes WITHOUT descending into them.
 */
export function listDirectory(
  dirPath: string,
  options: {
    excludePatterns?: string[];
    recursive?: boolean;
    maxDepth?: number;
    currentDepth?: number;
    maxEntriesPerDir?: number;
    maxTotalEntries?: number;
  } = {}
): FileNode[] {
  const {
    excludePatterns = DEFAULT_EXCLUDES,
    recursive = false,
    maxDepth = 3,
    currentDepth = 0,
    maxEntriesPerDir = DEFAULT_MAX_ENTRIES_PER_DIR,
    maxTotalEntries = DEFAULT_MAX_TOTAL_ENTRIES,
  } = options;

  const budget = { remaining: Math.max(0, maxTotalEntries) };
  const perDirLimit = Math.max(1, maxEntriesPerDir);

  const walk = (
    targetDir: string,
    depth: number,
    boundedDepth: number,
    isRoot: boolean
  ): FileNode[] => {
    let entries: string[];
    try {
      entries = readdirSync(targetDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // ENOENT (deleted directory) returns an empty listing so callers drop it.
      // Transient/permission failures on the REQUESTED directory must surface
      // as errors (HTTP 500) rather than a fake empty 200 listing that would
      // wipe cached expanded children. Nested unreadable subdirs in a
      // recursive walk simply contribute no children.
      if (isRoot && code !== "ENOENT") {
        throw error;
      }
      return [];
    }

    const nodes: FileNode[] = [];
    // Deterministic truncation order if the per-directory cap is hit. Use a
    // plain codepoint comparator (cheap) for any huge pre-cap sort; localeCompare
    // runs only on the bounded node list below.
    if (entries.length > perDirLimit) {
      entries = [...entries].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    for (const entry of entries) {
      if (budget.remaining <= 0 || nodes.length >= perDirLimit) break;
      if (shouldExclude(entry, excludePatterns)) continue;

      const fullPath = join(targetDir, entry);
      let stat;
      let isLink = false;
      try {
        // Never follow a directory symlink/junction during recursive listing.
        // The route validates the requested root, but a descendant link could
        // otherwise walk outside it and enumerate server authority.
        isLink = lstatSync(fullPath).isSymbolicLink();
        stat = statSync(fullPath);
      } catch {
        // Permission denied, broken link, or race — skip.
        continue;
      }

      const isDir = stat.isDirectory();
      // Skip special files (sockets, FIFOs, devices) — they are not text files.
      if (!isDir && !stat.isFile()) continue;

      const node: FileNode = {
        name: entry,
        path: fullPath,
        type: isDir ? "directory" : "file",
      };
      budget.remaining--;

      if (!isDir) {
        node.size = stat.size;
        node.extension = extname(entry).slice(1); // Remove leading dot
      }

      // Recurse only into real directories (never symlinks/junctions) within depth.
      if (isDir && !isLink && recursive && depth < boundedDepth) {
        node.children = walk(fullPath, depth + 1, boundedDepth, false);
      }

      nodes.push(node);
    }

    // Sort: directories first, then files, alphabetically within each group
    return nodes.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === "directory" ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
  };

  const boundedDepth = clampListDepth(maxDepth);
  const startDepth = Math.max(0, Math.floor(currentDepth) || 0);
  return walk(dirPath, startDepth, boundedDepth, true);
}

function tooLargeMessage(size: number, maxSize: number): string {
  return `File too large (${(size / 1024 / 1024).toFixed(2)}MB). Maximum size: ${(maxSize / 1024 / 1024).toFixed(2)}MB`;
}

/**
 * Read file contents with encoding detection. Bounded to `maxSize` (1 MiB by
 * default) on a single open file descriptor (fstat + bounded read) so a growing
 * file cannot cause an unbounded read or report a stale small size. Oversized
 * and binary files are reported honestly rather than returning partial/garbled
 * text. Directories and non-regular files throw.
 */
export function readFileContent(
  filePath: string,
  options: { maxSize?: number } = {}
): { content: string; isBinary: boolean; size: number } {
  const { maxSize = MAX_TEXT_FILE_BYTES } = options;

  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const stat = fstatSync(fd);
    if (stat.isDirectory()) {
      throw new Error("Cannot read a directory");
    }
    if (!stat.isFile()) {
      throw new Error("Unsupported file type");
    }

    if (stat.size > maxSize) {
      return {
        content: tooLargeMessage(stat.size, maxSize),
        isBinary: false,
        size: stat.size,
      };
    }

    // Read at most maxSize + 1 bytes (one extra byte detects growth past maxSize).
    const buffer = Buffer.allocUnsafe(maxSize + 1);
    let total = 0;
    while (total < maxSize + 1) {
      const n = readSync(fd, buffer, total, maxSize + 1 - total, total);
      if (n === 0) break;
      total += n;
    }

    if (total > maxSize) {
      const size = Math.max(stat.size, total);
      return {
        content: tooLargeMessage(size, maxSize),
        isBinary: false,
        size,
      };
    }

    const contentBuf = buffer.subarray(0, total);
    // Simple binary detection: check for null bytes
    const isBinary = contentBuf.includes(0);
    const size = Math.max(stat.size, total);

    if (isBinary) {
      return {
        content: `Binary file (${(size / 1024).toFixed(2)}KB)`,
        isBinary: true,
        size,
      };
    }

    return {
      content: contentBuf.toString("utf-8"),
      isBinary: false,
      size,
    };
  } catch (error) {
    throw new Error(
      `Failed to read file: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read attempt.
      }
    }
  }
}

/**
 * Write UTF-8 text content to a file, bounded to `maxSize` (1 MiB by default).
 * Callers are responsible for sandbox containment before calling this.
 */
export function writeFileContent(
  filePath: string,
  content: string,
  options: { maxSize?: number } = {}
): { success: boolean; size: number } {
  const { maxSize = MAX_TEXT_FILE_BYTES } = options; // Default 1MB max

  if (typeof content !== "string") {
    throw new Error("Content must be a string");
  }

  const contentBuffer = Buffer.from(content, "utf-8");

  if (contentBuffer.length > maxSize) {
    throw new Error(
      `Content too large (${(contentBuffer.length / 1024 / 1024).toFixed(2)}MB). Maximum size: ${(maxSize / 1024 / 1024).toFixed(2)}MB`
    );
  }

  try {
    writeFileSync(filePath, content, "utf-8");
    return {
      success: true,
      size: contentBuffer.length,
    };
  } catch (error) {
    throw new Error(
      `Failed to write file: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}
