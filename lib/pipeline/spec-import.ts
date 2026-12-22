/**
 * Sandboxed filesystem reader for workflow specification imports (WF-003
 * through WF-007): turns a client-supplied locator — one file or one folder —
 * into a verified manifest plus decoded UTF-8 text.
 *
 * The locator is only a hint; the registered project directory is the sole
 * authority. Both sides are canonicalized with realpath, the containment
 * comparison runs on canonical native paths, every link (symlink, junction,
 * reparse point) is rejected rather than followed, and regular-file checks
 * plus the spec-manifest bounds gate the result. Filesystem access goes
 * through `fs`/`path` only — never a shell. Returned text is still untrusted:
 * sanitization happens later in the prompt builder (WF-005), not here.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { db, queries } from "../db";
import type { Project } from "../db/types";
import { expandHome } from "../platform";
import { computeSpecManifestDigest, specFileSha256 } from "./spec-hash";
import {
  SPEC_FILE_EXTENSIONS,
  SPEC_IMPORT_LIMITS,
  SpecImportError,
  assertSpecImportBounds,
  compareCodePoints,
  toPosixDisplayPath,
  type SpecManifest,
  type SpecSourceChoice,
} from "./spec-manifest";

export type { SpecSourceChoice };

export interface SpecImportResult {
  /** Sorted by code point; bounds already asserted. */
  manifest: SpecManifest;
  /** Same order as the manifest; decoded UTF-8 text, not yet sanitized. */
  contents: Array<{ path: string; text: string }>;
}

/** The slice of `fs.Stats` the reader needs; plain objects satisfy it, so
 * race tests can script stat results without the real filesystem. */
export interface SpecImportFileStat {
  size: number;
  mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Injectable fs so race tests can script stat/read/list behavior. */
export interface SpecImportFs {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<SpecImportFileStat>;
  readFile(path: string): Promise<Uint8Array>;
  readdir(path: string): Promise<string[]>;
}

const defaultFs: SpecImportFs = {
  realpath: (p) => fsp.realpath(p),
  lstat: (p) => fsp.lstat(p),
  readFile: (p) => fsp.readFile(p),
  readdir: (p) => fsp.readdir(p),
};

/** A stray node_modules must never be scanned entry by entry. */
const MAX_WALK_ENTRIES = 20000;

const DECODER = new TextDecoder("utf-8", { fatal: true });

interface CollectedFile {
  native: string;
  display: string;
  size: number;
}

interface ReadFileRecord {
  path: string;
  bytes: number;
  sha256: string;
  text: string;
}

/** Rule 1: validate the locator before any filesystem access. */
function assertLocator(source: SpecSourceChoice): void {
  const kind = (source as { kind?: unknown } | null | undefined)?.kind;
  const value = (source as { path?: unknown } | null | undefined)?.path;
  const usable =
    (kind === "file" || kind === "folder") &&
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    path.isAbsolute(value);
  if (!usable) {
    throw new SpecImportError(
      "SPEC_PATH_INVALID",
      "The specification source must be a single file or folder given as a non-empty absolute path."
    );
  }
}

/** Display form of a project-relative path; filesystem calls always take the
 * native path — this is for the manifest and error messages only. */
function displayPath(projectReal: string, native: string): string {
  return toPosixDisplayPath(path.relative(projectReal, native));
}

/** The project directory itself or something inside it, compared on
 * canonical native paths. An empty relative result is the root itself; an
 * absolute relative result is another Windows drive. */
function isInsideProject(projectReal: string, real: string): boolean {
  const rel = path.relative(projectReal, real);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function isSupportedExtension(name: string): boolean {
  return (SPEC_FILE_EXTENSIONS as readonly string[]).includes(
    path.extname(name).toLowerCase()
  );
}

/** Whole-source bounds never truncate, and a per-file stat check keeps a huge
 * file from ever being read into memory. */
function assertFileFits(display: string, size: number): void {
  assertSpecImportBounds([{ path: display, bytes: size }]);
}

async function lstatOr(
  native: string,
  display: string,
  deps: SpecImportFs
): Promise<SpecImportFileStat> {
  try {
    return await deps.lstat(native);
  } catch {
    throw new SpecImportError(
      "SPEC_UNREADABLE",
      `"${display}" could not be read.`,
      display
    );
  }
}

function assertReadTarget(stat: SpecImportFileStat, display: string): void {
  if (stat.isSymbolicLink()) {
    throw new SpecImportError(
      "SPEC_LINK_REJECTED",
      `"${display}" is a link (symlink or junction); links are never followed during an import.`,
      display
    );
  }
  if (!stat.isFile()) {
    throw new SpecImportError(
      "SPEC_NOT_REGULAR_FILE",
      `"${display}" is not a regular file; remove it from the specification folder.`,
      display
    );
  }
}

function assertDirectoryTarget(
  stat: SpecImportFileStat,
  display: string
): void {
  if (stat.isSymbolicLink()) {
    throw new SpecImportError(
      "SPEC_LINK_REJECTED",
      `"${display}" is a link (symlink or junction); links are never followed during an import.`,
      display
    );
  }
  if (!stat.isDirectory()) {
    throw new SpecImportError(
      "SPEC_NOT_REGULAR_FILE",
      `"${display}" is no longer a folder; retry the import.`,
      display
    );
  }
}

async function readVerifiedFile(
  native: string,
  display: string,
  deps: SpecImportFs
): Promise<ReadFileRecord> {
  let before: SpecImportFileStat;
  try {
    before = await deps.lstat(native);
  } catch {
    throw new SpecImportError(
      "SPEC_UNREADABLE",
      `"${display}" could not be read.`,
      display
    );
  }
  assertReadTarget(before, display);
  let raw: Uint8Array;
  try {
    raw = await deps.readFile(native);
  } catch {
    throw new SpecImportError(
      "SPEC_UNREADABLE",
      `"${display}" could not be read.`,
      display
    );
  }
  const bytes = raw.byteLength;
  const sha256 = specFileSha256(raw);
  let text: string;
  try {
    text = DECODER.decode(raw);
  } catch {
    throw new SpecImportError(
      "SPEC_NOT_UTF8",
      `"${display}" is not valid UTF-8; save specification files as UTF-8.`,
      display
    );
  }
  // The file may have been rewritten between the stat and the read, and a
  // same-size rewrite hides from mtime checks — so re-stat and re-read once.
  let after: SpecImportFileStat;
  try {
    after = await deps.lstat(native);
  } catch {
    throw new SpecImportError(
      "SPEC_UNREADABLE",
      `"${display}" could not be read.`,
      display
    );
  }
  assertReadTarget(after, display);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    throw new SpecImportError(
      "SPEC_CHANGED",
      `"${display}" changed while it was being read; retry the import.`,
      display
    );
  }
  let reread: Uint8Array;
  try {
    reread = await deps.readFile(native);
  } catch {
    throw new SpecImportError(
      "SPEC_UNREADABLE",
      `"${display}" could not be read.`,
      display
    );
  }
  if (specFileSha256(reread) !== sha256) {
    throw new SpecImportError(
      "SPEC_CHANGED",
      `"${display}" changed while it was being read; retry the import.`,
      display
    );
  }
  return { path: display, bytes, sha256, text };
}

/** Deterministic depth-first walk in code-point order. Links are rejected per
 * entry and never descended into; the entry cap stops a pathological tree. */
async function walkFolder(
  root: string,
  projectReal: string,
  deps: SpecImportFs
): Promise<{ files: CollectedFile[]; ignoredCount: number; tooMany: boolean }> {
  const files: CollectedFile[] = [];
  let ignoredCount = 0;
  let seen = 0;
  // Explicit stack instead of recursion, so a deep tree cannot exhaust it.
  const pending: string[] = [root];

  while (pending.length > 0) {
    const dir = pending.pop() as string;
    const dirDisplay = displayPath(projectReal, dir);
    // A checked folder can itself be replaced by a link before enumeration.
    // Validate on both sides of readdir so no outside entry is ingested.
    assertDirectoryTarget(await lstatOr(dir, dirDisplay, deps), dirDisplay);
    let names: string[];
    try {
      names = await deps.readdir(dir);
    } catch {
      throw new SpecImportError(
        "SPEC_UNREADABLE",
        `"${dirDisplay}" could not be read.`,
        dirDisplay
      );
    }
    assertDirectoryTarget(await lstatOr(dir, dirDisplay, deps), dirDisplay);
    names.sort(compareCodePoints);
    const subfolders: string[] = [];
    for (const name of names) {
      seen += 1;
      if (seen > MAX_WALK_ENTRIES) {
        throw new SpecImportError(
          "SPEC_TOO_MANY_FILES",
          `The specification folder holds more than ${MAX_WALK_ENTRIES} entries; import a smaller folder.`
        );
      }
      const native = path.join(dir, name);
      const display = displayPath(projectReal, native);
      const stat = await lstatOr(native, display, deps);
      if (stat.isSymbolicLink()) {
        throw new SpecImportError(
          "SPEC_LINK_REJECTED",
          `"${display}" is a link (symlink or junction); links are never followed during an import.`,
          display
        );
      }
      if (stat.isDirectory()) {
        subfolders.push(native);
        continue;
      }
      if (!stat.isFile()) {
        throw new SpecImportError(
          "SPEC_NOT_REGULAR_FILE",
          `"${display}" is not a regular file; remove it from the specification folder.`,
          display
        );
      }
      if (!isSupportedExtension(name)) {
        ignoredCount += 1;
        continue;
      }
      assertFileFits(display, stat.size);
      files.push({ native, display, size: stat.size });
      if (files.length > SPEC_IMPORT_LIMITS.maxFiles) {
        // The bounds check reports the overrun; stop scanning here.
        return { files, ignoredCount, tooMany: true };
      }
    }
    // Reversed push keeps the pop order depth-first and alphabetical.
    for (let i = subfolders.length - 1; i >= 0; i -= 1) {
      pending.push(subfolders[i]);
    }
  }
  return { files, ignoredCount, tooMany: false };
}

/** The reader proper: locator validation, realpath sandboxing, kind checks,
 * the bounded walk, verified reads, then the whole-source bounds. */
export async function readSpecificationSource(
  input: { projectRoot: string; source: SpecSourceChoice },
  deps: SpecImportFs = defaultFs
): Promise<SpecImportResult> {
  assertLocator(input.source);

  let projectReal: string;
  try {
    projectReal = await deps.realpath(input.projectRoot);
  } catch (error) {
    if (isMissingPath(error)) {
      throw new SpecImportError(
        "SPEC_NOT_FOUND",
        "The project's working directory no longer exists; register the project again."
      );
    }
    throw new SpecImportError(
      "SPEC_UNREADABLE",
      "The project's working directory could not be resolved."
    );
  }

  const locator = path.resolve(input.source.path);
  // Keep the caller's locator for locator-specific errors. The manifest uses
  // sourceReal below so /var→/private/var and Windows 8.3 aliases cannot turn
  // a project-relative display path into ../../…
  const locatorDisplay = displayPath(path.resolve(input.projectRoot), locator);
  let sourceReal: string;
  try {
    sourceReal = await deps.realpath(locator);
  } catch (error) {
    if (isMissingPath(error)) {
      throw new SpecImportError(
        "SPEC_NOT_FOUND",
        `The specification source "${locatorDisplay}" does not exist.`,
        locatorDisplay
      );
    }
    throw new SpecImportError(
      "SPEC_UNREADABLE",
      `The specification source "${locatorDisplay}" could not be resolved.`,
      locatorDisplay
    );
  }

  if (!isInsideProject(projectReal, sourceReal)) {
    throw new SpecImportError(
      "SPEC_OUTSIDE_PROJECT",
      `The specification source "${locatorDisplay}" resolves outside the project; choose a file or folder inside it.`,
      locatorDisplay
    );
  }

  // lstat the locator itself: a link is rejected before anything follows it,
  // even when its target happens to stay inside the project.
  const located = await lstatOr(locator, locatorDisplay, deps);
  if (located.isSymbolicLink()) {
    throw new SpecImportError(
      "SPEC_LINK_REJECTED",
      `"${locatorDisplay}" is a link (symlink or junction); links are never followed during an import.`,
      locatorDisplay
    );
  }

  const display = displayPath(projectReal, sourceReal);
  const selected: CollectedFile[] = [];
  let ignoredCount = 0;

  if (input.source.kind === "file") {
    if (!located.isFile()) {
      throw new SpecImportError(
        "SPEC_NOT_REGULAR_FILE",
        located.isDirectory()
          ? `"${display}" is a folder; choose a single Markdown file or import the folder.`
          : `"${display}" is not a regular file; choose a Markdown file.`,
        display
      );
    }
    const ext = path.extname(sourceReal).toLowerCase();
    if (ext !== ".md" && ext !== ".markdown") {
      throw new SpecImportError(
        "SPEC_UNSUPPORTED_TYPE",
        `"${display}" is not a Markdown file; a single-file import accepts .md or .markdown.`,
        display
      );
    }
    assertFileFits(display, located.size);
    selected.push({ native: sourceReal, display, size: located.size });
  } else {
    if (!located.isDirectory()) {
      throw new SpecImportError(
        "SPEC_NOT_REGULAR_FILE",
        located.isFile()
          ? `"${display}" is a file; choose a specification folder.`
          : `"${display}" is not a folder; choose a specification folder.`,
        display
      );
    }
    const walk = await walkFolder(sourceReal, projectReal, deps);
    ignoredCount = walk.ignoredCount;
    if (walk.tooMany) {
      // Report the count bound without reading any file; sizes here only
      // matter if the count check somehow passed, which it cannot.
      assertSpecImportBounds(
        walk.files.map((file) => ({ path: file.display, bytes: file.size }))
      );
    }
    selected.push(...walk.files);
  }

  const records: ReadFileRecord[] = [];
  for (const file of selected) {
    records.push(await readVerifiedFile(file.native, file.display, deps));
  }
  records.sort((a, b) => compareCodePoints(a.path, b.path));
  assertSpecImportBounds(records);

  const files = records.map((record) => ({
    path: record.path,
    bytes: record.bytes,
    sha256: record.sha256,
  }));
  return {
    manifest: {
      files,
      totalBytes: records.reduce((sum, record) => sum + record.bytes, 0),
      ignoredCount,
      digest: computeSpecManifestDigest(files),
    },
    contents: records.map((record) => ({
      path: record.path,
      text: record.text,
    })),
  };
}

/** Resolves the registered project's directory, then imports. An unknown
 * project id fails naming the id, never a path outside the project. */
export async function importSpecificationSource(input: {
  projectId: string;
  source: SpecSourceChoice;
}): Promise<SpecImportResult> {
  assertLocator(input.source);
  const project = queries.getProject(db).get(input.projectId) as
    Pick<Project, "id" | "working_directory"> | undefined;
  if (!project || !project.working_directory) {
    throw new SpecImportError(
      "SPEC_NOT_FOUND",
      `Unknown project "${input.projectId}"; register the project before importing a specification.`
    );
  }
  return readSpecificationSource({
    projectRoot: expandHome(project.working_directory),
    source: input.source,
  });
}
