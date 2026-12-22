/**
 * Specification manifest — the pure half of a workflow source import. A
 * manifest lists exactly which specification files a generation read (path,
 * size, SHA-256) and carries one canonical digest, so a later import can tell
 * whether the source changed. Importing never truncates: a source past a bound
 * is rejected whole. No node builtins here, so the designer can import the
 * limits and types; digests live in spec-hash.ts and filesystem access in
 * spec-import.ts.
 */

export const SPEC_IMPORT_LIMITS = {
  maxFiles: 20,
  maxFileBytes: 64 * 1024,
  maxTotalBytes: 256 * 1024,
} as const;

/** Folder imports accept these extensions, case-insensitively. */
export const SPEC_FILE_EXTENSIONS = [".md", ".markdown", ".txt"] as const;

export interface SpecManifestEntry {
  /** Project-relative POSIX display path. Native paths are never display paths. */
  path: string;
  bytes: number;
  /** Hex SHA-256 of the file's raw bytes. */
  sha256: string;
}

export interface SpecManifest {
  /** Sorted by path, by code point. */
  files: SpecManifestEntry[];
  totalBytes: number;
  /** Ordinary files a folder import skipped because of their type. */
  ignoredCount: number;
  /** Canonical digest of the ordered path/digest entries. */
  digest: string;
}

/** The client's locator: exactly one source — a single file or one folder. */
export type SpecSourceChoice =
  { kind: "file"; path: string } | { kind: "folder"; path: string };

export type SpecImportErrorCode =
  | "SPEC_PATH_INVALID"
  | "SPEC_NOT_FOUND"
  | "SPEC_OUTSIDE_PROJECT"
  | "SPEC_LINK_REJECTED"
  | "SPEC_NOT_REGULAR_FILE"
  | "SPEC_UNSUPPORTED_TYPE"
  | "SPEC_EMPTY"
  | "SPEC_TOO_MANY_FILES"
  | "SPEC_FILE_TOO_LARGE"
  | "SPEC_TOTAL_TOO_LARGE"
  | "SPEC_NOT_UTF8"
  | "SPEC_UNREADABLE"
  | "SPEC_CHANGED";

/** A rejected import. `message` names the rule and the fix; `path` is a
 * project-relative display path. Never file contents. */
export class SpecImportError extends Error {
  readonly code: SpecImportErrorCode;
  readonly path: string | null;

  constructor(
    code: SpecImportErrorCode,
    message: string,
    path: string | null = null
  ) {
    super(message);
    this.name = "SpecImportError";
    this.code = code;
    this.path = path;
  }
}

/** Code-point order — never `localeCompare`, which is locale- and ICU-dependent. */
export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The display form of a project-relative path: forward slashes, as-is otherwise. */
export function toPosixDisplayPath(relativeNativePath: string): string {
  return relativeNativePath.split(/[\\/]/).join("/");
}

/** Reject a source that is empty or past any import bound. Whole-source: no
 * file is ever dropped to make a source fit. */
export function assertSpecImportBounds(
  files: readonly Pick<SpecManifestEntry, "path" | "bytes">[]
): void {
  const { maxFiles, maxFileBytes, maxTotalBytes } = SPEC_IMPORT_LIMITS;
  if (files.length === 0) {
    throw new SpecImportError(
      "SPEC_EMPTY",
      "The specification source has no supported files. Choose a Markdown file or a folder containing .md, .markdown or .txt files."
    );
  }
  if (files.length > maxFiles) {
    throw new SpecImportError(
      "SPEC_TOO_MANY_FILES",
      `The specification source has ${files.length} files; at most ${maxFiles} are imported. Choose a smaller folder or a single file.`
    );
  }
  const oversized = files.find((file) => file.bytes > maxFileBytes);
  if (oversized) {
    throw new SpecImportError(
      "SPEC_FILE_TOO_LARGE",
      `${oversized.path} is ${oversized.bytes} bytes; each specification file is limited to ${maxFileBytes}. Split it into smaller files.`,
      oversized.path
    );
  }
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  if (total > maxTotalBytes) {
    throw new SpecImportError(
      "SPEC_TOTAL_TOO_LARGE",
      `The specification source is ${total} bytes in total; at most ${maxTotalBytes} are imported. Choose fewer files.`,
      null
    );
  }
}
