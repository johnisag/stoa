import type { Session } from "@/lib/db";
import { baseName } from "@/lib/path-display";
import { fuzzyScore } from "@/lib/session-search";
import {
  flattenFileNodes,
  relativeDisplayPath,
  type FileNode,
} from "@/lib/file-utils";
import {
  isWindowsLikePath,
  resolveWithinRoot,
} from "@/components/CodeSearch/path-containment";

export type SearchTab =
  "content" | "filename" | "sessions" | "projects" | "tasks";

export interface SearchProject {
  id: string;
  name: string;
  directory: string;
}

export interface SearchTask {
  id: string;
  name: string;
  enabled?: boolean;
  nextRunAt?: string | null;
}

export interface SearchRootOption {
  path: string;
  label: string;
  kind: "project" | "session" | "worktree" | "custom";
  sourceId?: string;
}

export const MAX_FILENAME_RESULTS = 100;
export const MAX_ENTITY_RESULTS = 50;

export function isAbsoluteLikePath(p: string): boolean {
  return (
    Boolean(p) &&
    (p.startsWith("/") || p.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(p))
  );
}

function rootKey(p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return isWindowsLikePath(p) ? norm.toLowerCase() : norm;
}

/** The exact cwd of a session (its worktree path for worktree sessions). */
export function sessionSearchRoot(session: Session): string {
  return session.working_directory || session.worktree_path || "";
}

/**
 * Build the approved root choices offered by SearchView from registered
 * projects and sessions (plus an explicit caller-supplied root).
 * Never emits `"~"` or relative paths. Deduplicates normalized paths.
 */
export function buildSearchRoots(options: {
  projects?: SearchProject[];
  sessions?: Session[];
  initialRootPath?: string;
  selectedProjectId?: string | null;
  selectedSessionId?: string | null;
}): SearchRootOption[] {
  const {
    projects = [],
    sessions = [],
    initialRootPath,
    selectedProjectId,
    selectedSessionId,
  } = options;
  const out: SearchRootOption[] = [];
  const seen = new Set<string>();

  const add = (
    p: string | null | undefined,
    label: string,
    kind: SearchRootOption["kind"],
    sourceId?: string
  ) => {
    if (!p || !p.trim() || p.includes("\0") || p === "~") return;
    const trimmed = p.trim();
    if (!isAbsoluteLikePath(trimmed)) return;
    const key = rootKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      path: trimmed,
      label: label || baseName(trimmed),
      kind,
      sourceId,
    });
  };

  if (initialRootPath) {
    add(initialRootPath, baseName(initialRootPath), "custom");
  }

  const orderedProjects = [...projects].sort((a, b) => {
    if (a.id === selectedProjectId) return -1;
    if (b.id === selectedProjectId) return 1;
    return 0;
  });
  for (const p of orderedProjects) {
    add(p.directory, p.name, "project", p.id);
  }

  const orderedSessions = [...sessions].sort((a, b) => {
    if (a.id === selectedSessionId) return -1;
    if (b.id === selectedSessionId) return 1;
    return 0;
  });
  for (const s of orderedSessions) {
    const rootPath = sessionSearchRoot(s);
    if (!rootPath) continue;
    add(
      rootPath,
      s.worktree_path
        ? `${s.name || baseName(rootPath)} (worktree)`
        : s.name || baseName(rootPath),
      s.worktree_path ? "worktree" : "session",
      s.id
    );
  }

  return out;
}

export interface FileNameMatch {
  path: string;
  name: string;
  rel: string;
  score: number;
}

/**
 * Rank file nodes returned by the EXISTING bounded recursive `/api/files`
 * listing (the same data source FilePicker/useDirectoryBrowser uses). Files
 * only; directories and lexically out-of-root paths are dropped.
 */
export function searchFileNames(
  nodes: FileNode[],
  root: string,
  query: string,
  limit = MAX_FILENAME_RESULTS
): { matches: FileNameMatch[]; total: number } {
  const cap = Math.max(0, Math.floor(limit));
  const q = query.trim();
  const scored: FileNameMatch[] = [];

  for (const node of flattenFileNodes(nodes)) {
    if (node.type !== "file") continue;
    const abs = resolveWithinRoot(root, node.path);
    if (!abs) continue;
    const rel = relativeDisplayPath(root, abs);
    if (!q) {
      scored.push({ path: abs, name: node.name, rel, score: 0 });
      continue;
    }
    const byName = fuzzyScore(q, node.name);
    const byRel = fuzzyScore(q, rel);
    const score = Math.max(byName ?? -Infinity, byRel ?? -Infinity);
    if (score === -Infinity) continue;
    scored.push({ path: abs, name: node.name, rel, score });
  }

  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  return { matches: scored.slice(0, cap), total: scored.length };
}
