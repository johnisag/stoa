"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Search as SearchIcon,
  Loader2,
  FileCode,
  FileText,
  FolderOpen,
  GitBranch,
  Terminal,
  CalendarClock,
  FolderKanban,
  AlertCircle,
  ExternalLink,
  ArrowLeft,
  X,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { baseName, relativePath } from "@/lib/path-display";
import { relativeDisplayPath } from "@/lib/file-utils";
import {
  searchProjects,
  searchSessions,
  searchTasks,
} from "@/lib/session-search";
import { useCodeSearch } from "@/data/code-search";
import { useRecursiveFilesQuery } from "@/data/files";
import { resolveWithinRoot } from "@/components/CodeSearch/path-containment";
import type { Session } from "@/lib/db";
import { SearchViewQueryBoundary } from "./query-boundary";
import type { OpenFileCallback, SearchViewProps } from "./types";
import {
  buildSearchRoots,
  MAX_ENTITY_RESULTS,
  MAX_FILENAME_RESULTS,
  searchFileNames,
  sessionSearchRoot,
  type SearchTab,
} from "./search-utils";

export type { OpenFileCallback, SearchViewProps };

const CONTENT_MIN_QUERY = 3;
const CONTENT_MAX_RESULTS = 100;
const FILENAME_DEPTH = 4;

const TABS: ReadonlyArray<{ key: SearchTab; label: string }> = [
  { key: "content", label: "Content" },
  { key: "filename", label: "File names" },
  { key: "sessions", label: "Sessions" },
  { key: "projects", label: "Projects" },
  { key: "tasks", label: "Tasks" },
];

function useDebouncedValue(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

function highlightText(text: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const idx = text.toLowerCase().indexOf(needle.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded bg-yellow-500/30 px-0.5 text-inherit">
        {text.slice(idx, idx + needle.length)}
      </mark>
      {text.slice(idx + needle.length)}
    </>
  );
}

interface FileContentResponse {
  content: string;
  isBinary: boolean;
  size: number;
  path: string;
  error?: string;
}

async function fetchFileContent(
  filePath: string,
  signal?: AbortSignal
): Promise<FileContentResponse> {
  const res = await fetch(
    `/api/files/content?path=${encodeURIComponent(filePath)}`,
    { signal }
  );
  const data = (await res.json()) as FileContentResponse;
  if (!res.ok || data.error) {
    throw new Error(data.error || "Failed to read file");
  }
  return data;
}

function ErrorNotice({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="text-destructive flex items-start gap-2 p-4 text-sm"
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
      <span>{message}</span>
    </div>
  );
}

function LoadingNotice({ label }: { label: string }) {
  return (
    <div
      className="text-muted-foreground flex items-center justify-center gap-2 p-8 text-sm"
      role="status"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
      <span>{label}</span>
    </div>
  );
}

function EmptyNotice({ icon, message }: { icon: ReactNode; message: string }) {
  return (
    <div className="text-muted-foreground flex flex-col items-center justify-center gap-2 px-6 py-10 text-center text-sm">
      <div className="opacity-50">{icon}</div>
      <p>{message}</p>
    </div>
  );
}

function SearchViewInner({
  sessions = [],
  projects = [],
  tasks = [],
  initialRootPath,
  selectedProjectId,
  selectedSessionId,
  initialTab = "content",
  initialQuery = "",
  onOpenFile,
  onOpenSession,
  onOpenProject,
  onOpenTask,
  onClose,
}: SearchViewProps) {
  const rootSelectId = useId();
  const [activeTab, setActiveTab] = useState<SearchTab>(initialTab);
  const [query, setQuery] = useState(initialQuery);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [filePattern, setFilePattern] = useState("");

  const rootOptions = useMemo(
    () =>
      buildSearchRoots({
        projects,
        sessions,
        initialRootPath,
        selectedProjectId,
        selectedSessionId,
      }),
    [projects, sessions, initialRootPath, selectedProjectId, selectedSessionId]
  );

  const [root, setRoot] = useState<string>(() => rootOptions[0]?.path ?? "");

  // Adopt the default root if none was selected yet, or follow an explicit
  // initialRootPath prop change from the host (e.g. user switched session).
  useEffect(() => {
    if (initialRootPath && initialRootPath !== root) {
      const match = rootOptions.find(
        (o) => o.path.toLowerCase() === initialRootPath.toLowerCase()
      );
      setRoot(match?.path ?? initialRootPath);
      setPreview(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialRootPath]);

  useEffect(() => {
    if (!root && rootOptions.length > 0) {
      setRoot(rootOptions[0].path);
    }
  }, [root, rootOptions]);

  const [preview, setPreview] = useState<{ path: string; line: number } | null>(
    null
  );
  const debouncedQuery = useDebouncedValue(query, 250);
  const debouncedFilePattern = useDebouncedValue(filePattern.trim(), 300);

  const contentSearch = useCodeSearch(
    root,
    debouncedQuery,
    activeTab === "content" && Boolean(root),
    {
      caseSensitive,
      fixedStrings: !useRegex,
      filePattern: debouncedFilePattern || undefined,
      maxResults: CONTENT_MAX_RESULTS,
      contextLines: 0,
    }
  );

  const fileTreeQuery = useRecursiveFilesQuery(
    root,
    activeTab === "filename" && Boolean(root),
    FILENAME_DEPTH
  );

  const fileMatches = useMemo(() => {
    if (!root) return { matches: [], total: 0 };
    return searchFileNames(
      fileTreeQuery.data?.files ?? [],
      root,
      query,
      MAX_FILENAME_RESULTS
    );
  }, [fileTreeQuery.data, root, query]);

  const sessionMatches = useMemo(
    () => searchSessions(sessions, query, MAX_ENTITY_RESULTS),
    [sessions, query]
  );
  const projectMatches = useMemo(
    () => searchProjects(projects, query, MAX_ENTITY_RESULTS),
    [projects, query]
  );
  const taskMatches = useMemo(
    () => searchTasks(tasks, query, MAX_ENTITY_RESULTS),
    [tasks, query]
  );

  const targetPreviewPath = preview?.path ?? "";
  const previewQuery = useQuery({
    queryKey: ["search-view", "file-preview", targetPreviewPath],
    queryFn: ({ signal }) => fetchFileContent(targetPreviewPath, signal),
    enabled: Boolean(targetPreviewPath),
    staleTime: 10000,
  });

  const openVerifiedFile = useCallback(
    (absCandidate: string, line: number) => {
      if (!root) return;
      const verified = resolveWithinRoot(root, absCandidate);
      if (!verified) return;
      setPreview({ path: verified, line: Math.max(1, line) });
      onOpenFile?.(verified, Math.max(1, line));
    },
    [root, onOpenFile]
  );

  const searchInRoot = (nextRoot: string) => {
    setRoot(nextRoot);
    setQuery("");
    setPreview(null);
    setActiveTab("content");
  };

  const inputMeta: Record<SearchTab, { label: string; placeholder: string }> = {
    content: {
      label: "Search file contents",
      placeholder: "Search file contents (min 3 characters)…",
    },
    filename: {
      label: "Search file names",
      placeholder: "Filter file names across subfolders…",
    },
    sessions: {
      label: "Search sessions",
      placeholder: "Search sessions by name, path, branch, agent…",
    },
    projects: {
      label: "Search projects",
      placeholder: "Search projects by name or folder…",
    },
    tasks: {
      label: "Search tasks",
      placeholder: "Search scheduled tasks by name…",
    },
  };

  const isFileTab = activeTab === "content" || activeTab === "filename";
  const resultsPanelClass = preview && isFileTab ? "hidden lg:flex" : "flex";
  const previewPanelClass = preview ? "flex" : "hidden";

  return (
    <div className="bg-background text-foreground flex h-full min-h-0 w-full flex-col overflow-hidden">
      <div className="border-border space-y-3 border-b p-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <SearchIcon className="h-4 w-4" />
            <span>Search</span>
          </h2>
          {onClose && (
            <button
              type="button"
              aria-label="Close search"
              onClick={onClose}
              className="hover:bg-accent rounded p-1.5"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Approved root selector */}
        <div className="flex flex-col gap-1">
          <label
            htmlFor={rootSelectId}
            className="text-muted-foreground text-xs font-medium"
          >
            Search root (approved project, session, or worktree)
          </label>
          <select
            id={rootSelectId}
            aria-label="Search root"
            value={root}
            onChange={(e) => {
              setRoot(e.target.value);
              setPreview(null);
            }}
            className="border-input bg-background focus:ring-ring h-9 w-full rounded-md border px-2 text-sm focus:ring-1 focus:outline-none"
          >
            <option value="">No approved root selected</option>
            {root && !rootOptions.some((o) => o.path === root) && (
              <option value={root}>{root}</option>
            )}
            {rootOptions.map((opt) => (
              <option key={opt.path} value={opt.path}>
                {opt.label} — {opt.path}
              </option>
            ))}
          </select>
        </div>

        {/* Scope tabs */}
        <div
          role="tablist"
          aria-label="Search scope"
          className="border-border flex gap-1 overflow-x-auto rounded-lg border p-1"
        >
          {TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={cn(
                "min-h-[36px] shrink-0 rounded-md px-3 text-xs font-medium transition-colors",
                activeTab === tab.key
                  ? "bg-sidebar-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50"
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Query input */}
        <div className="relative">
          <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
          <Input
            type="text"
            aria-label={inputMeta[activeTab].label}
            placeholder={inputMeta[activeTab].placeholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-10 pr-9 pl-9"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search query"
              onClick={() => setQuery("")}
              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 rounded p-1"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {activeTab === "content" && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              aria-pressed={caseSensitive}
              onClick={() => setCaseSensitive((v) => !v)}
              className={cn(
                "rounded-md border px-2.5 py-1 font-medium transition-colors",
                caseSensitive
                  ? "bg-accent border-foreground/30 text-foreground"
                  : "border-border text-muted-foreground hover:bg-accent/50"
              )}
            >
              Match case
            </button>
            <button
              type="button"
              aria-pressed={useRegex}
              onClick={() => setUseRegex((v) => !v)}
              title="Use regular expression matching (off = literal text search)"
              className={cn(
                "rounded-md border px-2.5 py-1 font-medium transition-colors",
                useRegex
                  ? "bg-accent border-foreground/30 text-foreground"
                  : "border-border text-muted-foreground hover:bg-accent/50"
              )}
            >
              Regex
            </button>
            <input
              type="search"
              aria-label="File glob filter"
              placeholder="Glob filter (e.g. *.ts)"
              value={filePattern}
              onChange={(e) => setFilePattern(e.target.value)}
              className="border-input bg-background h-7 min-w-[10rem] flex-1 rounded-md border px-2 text-xs focus:outline-none sm:max-w-[14rem]"
            />
          </div>
        )}
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Results list */}
        <div
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col overflow-y-auto lg:w-1/2 lg:flex-none",
            resultsPanelClass
          )}
        >
          {isFileTab && (
            <>
              {!root ? (
                <EmptyNotice
                  icon={<FolderOpen className="h-8 w-8" />}
                  message="Choose a project, session, or worktree root above to search files."
                />
              ) : activeTab === "content" ? (
                <>
                  {debouncedQuery.trim().length < CONTENT_MIN_QUERY ? (
                    <EmptyNotice
                      icon={<SearchIcon className="h-8 w-8" />}
                      message={`Type at least ${CONTENT_MIN_QUERY} characters to search file contents.`}
                    />
                  ) : contentSearch.isLoading && !contentSearch.data ? (
                    <LoadingNotice label="Searching file contents…" />
                  ) : contentSearch.isError ? (
                    <ErrorNotice
                      message={
                        contentSearch.error instanceof Error
                          ? contentSearch.error.message
                          : "Failed to search file contents"
                      }
                    />
                  ) : (contentSearch.data?.results.length ?? 0) === 0 ? (
                    <EmptyNotice
                      icon={<FileCode className="h-8 w-8" />}
                      message={`No content matches for "${debouncedQuery.trim()}".`}
                    />
                  ) : (
                    <>
                      <div className="text-muted-foreground flex items-center justify-between px-3 py-2 text-xs">
                        <span>
                          {contentSearch.data!.results.length} match
                          {contentSearch.data!.results.length === 1 ? "" : "es"}
                          {contentSearch.data!.results.length >=
                          CONTENT_MAX_RESULTS
                            ? ` (showing first ${CONTENT_MAX_RESULTS} — refine your search)`
                            : ""}
                        </span>
                        {contentSearch.isFetching && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                      </div>
                      <ul className="divide-border divide-y">
                        {contentSearch.data!.results.map((item, idx) => {
                          const base = contentSearch.data!.path || root;
                          const abs = resolveWithinRoot(base, item.file);
                          if (!abs) return null; // containment guard
                          const displayRel = relativeDisplayPath(base, abs);
                          return (
                            <li key={`${abs}:${item.line}:${idx}`}>
                              <button
                                type="button"
                                onClick={() => openVerifiedFile(abs, item.line)}
                                className={cn(
                                  "hover:bg-accent/50 flex min-h-[44px] w-full flex-col gap-1 px-3 py-2 text-left transition-colors",
                                  preview?.path === abs && "bg-accent/60"
                                )}
                              >
                                <span className="flex w-full items-center gap-2 text-xs">
                                  <FileCode className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
                                  <span
                                    className="truncate font-medium"
                                    title={displayRel}
                                  >
                                    {displayRel}
                                  </span>
                                  <span className="text-muted-foreground shrink-0">
                                    Line {item.line}
                                  </span>
                                </span>
                                <code className="bg-muted/40 w-full overflow-hidden rounded px-2 py-1 font-mono text-xs text-ellipsis whitespace-nowrap">
                                  {highlightText(item.lineText, item.matchText)}
                                </code>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  )}
                </>
              ) : fileTreeQuery.isLoading ? (
                <LoadingNotice label="Loading files…" />
              ) : fileTreeQuery.error ? (
                <ErrorNotice message={fileTreeQuery.error.message} />
              ) : fileMatches.matches.length === 0 ? (
                <EmptyNotice
                  icon={<FileText className="h-8 w-8" />}
                  message={
                    query.trim()
                      ? `No file names matching "${query.trim()}".`
                      : "No files found in this folder."
                  }
                />
              ) : (
                <>
                  <div className="text-muted-foreground px-3 py-2 text-xs">
                    {fileMatches.total > fileMatches.matches.length
                      ? `Showing ${fileMatches.matches.length} of ${fileMatches.total} matching files — refine your search`
                      : `${fileMatches.total} file${fileMatches.total === 1 ? "" : "s"}`}
                    {fileTreeQuery.isFetching ? " · updating…" : ""}
                  </div>
                  <ul className="divide-border divide-y">
                    {fileMatches.matches.map((m) => (
                      <li key={m.path}>
                        <button
                          type="button"
                          onClick={() => openVerifiedFile(m.path, 1)}
                          className={cn(
                            "hover:bg-accent/50 flex min-h-[44px] w-full items-center gap-2 px-3 py-2 text-left transition-colors",
                            preview?.path === m.path && "bg-accent/60"
                          )}
                        >
                          <FileText className="text-muted-foreground h-4 w-4 shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">
                              {m.name}
                            </span>
                            <span
                              className="text-muted-foreground block truncate text-xs"
                              title={m.rel}
                            >
                              {m.rel}
                            </span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}

          {activeTab === "sessions" && (
            <>
              {sessionMatches.length === 0 ? (
                <EmptyNotice
                  icon={<Terminal className="h-8 w-8" />}
                  message={
                    query.trim()
                      ? `No sessions matching "${query.trim()}".`
                      : "No sessions available."
                  }
                />
              ) : (
                <ul className="divide-border divide-y">
                  {sessionMatches.map((s: Session) => {
                    const cwd = sessionSearchRoot(s);
                    return (
                      <li
                        key={s.id}
                        className="flex items-stretch gap-1 px-2 py-1.5"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            onOpenSession
                              ? onOpenSession(s.id)
                              : searchInRoot(cwd)
                          }
                          className="hover:bg-accent/50 flex min-h-[44px] min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 text-left"
                        >
                          {s.worktree_path ? (
                            <GitBranch className="text-muted-foreground h-4 w-4 shrink-0" />
                          ) : (
                            <Terminal className="text-muted-foreground h-4 w-4 shrink-0" />
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">
                              {s.name || "Unnamed session"}
                            </span>
                            <span className="text-muted-foreground block truncate text-xs">
                              {baseName(cwd)}
                              {s.branch_name
                                ? ` · ${s.branch_name}`
                                : ""} · {s.agent_type || "claude"}
                            </span>
                          </span>
                        </button>
                        {cwd && (
                          <button
                            type="button"
                            onClick={() => searchInRoot(cwd)}
                            aria-label={`Search files in ${s.name || s.id}`}
                            className="text-muted-foreground hover:bg-accent/50 hover:text-foreground self-center rounded p-2 text-xs"
                          >
                            <SearchIcon className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}

          {activeTab === "projects" && (
            <>
              {projectMatches.length === 0 ? (
                <EmptyNotice
                  icon={<FolderKanban className="h-8 w-8" />}
                  message={
                    query.trim()
                      ? `No projects matching "${query.trim()}".`
                      : "No projects registered."
                  }
                />
              ) : (
                <ul className="divide-border divide-y">
                  {projectMatches.map((p) => (
                    <li
                      key={p.id}
                      className="flex items-stretch gap-2 px-2 py-1.5"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          onOpenProject
                            ? onOpenProject(p.id)
                            : searchInRoot(p.directory)
                        }
                        className="hover:bg-accent/50 flex min-h-[44px] min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 text-left"
                      >
                        <FolderKanban className="text-muted-foreground h-4 w-4 shrink-0" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">
                            {p.name}
                          </span>
                          <span
                            className="text-muted-foreground block truncate text-xs"
                            title={p.directory}
                          >
                            {p.directory}
                          </span>
                        </span>
                      </button>
                      {p.directory && (
                        <button
                          type="button"
                          onClick={() => searchInRoot(p.directory)}
                          className="text-muted-foreground hover:bg-accent hover:text-foreground self-center rounded-md px-2.5 py-1.5 text-xs font-medium"
                        >
                          Search files
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}

          {activeTab === "tasks" && (
            <>
              {taskMatches.length === 0 ? (
                <EmptyNotice
                  icon={<CalendarClock className="h-8 w-8" />}
                  message={
                    query.trim()
                      ? `No tasks matching "${query.trim()}".`
                      : "No scheduled tasks."
                  }
                />
              ) : (
                <ul className="divide-border divide-y">
                  {taskMatches.map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        disabled={!onOpenTask}
                        onClick={() => onOpenTask?.(t.id)}
                        className="hover:bg-accent/50 flex min-h-[44px] w-full items-center gap-3 px-4 py-2.5 text-left transition-colors disabled:cursor-default disabled:opacity-75"
                      >
                        <CalendarClock className="text-muted-foreground h-4 w-4 shrink-0" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">
                            {t.name}
                          </span>
                          <span className="text-muted-foreground block text-xs">
                            {t.enabled === false ? "Paused" : "Enabled"}
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>

        {/* Responsive file preview: full-width on mobile (with Back), side-by-side on desktop */}
        {preview && isFileTab && (
          <aside
            aria-label="File preview"
            className={cn(
              "border-border bg-background min-w-0 flex-1 flex-col overflow-hidden lg:flex lg:w-1/2 lg:flex-none lg:border-l",
              previewPanelClass
            )}
          >
            <div className="border-border flex items-center gap-2 border-b p-2">
              <button
                type="button"
                aria-label="Back to results"
                onClick={() => setPreview(null)}
                className="hover:bg-accent rounded p-1.5 lg:hidden"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
              <div className="min-w-0 flex-1">
                <p
                  className="truncate text-xs font-medium"
                  title={preview.path}
                >
                  {relativePath(preview.path, root)}
                </p>
                <p className="text-muted-foreground text-[11px]">
                  Line {preview.line}
                </p>
              </div>
              {onOpenFile && (
                <button
                  type="button"
                  onClick={() => onOpenFile(preview.path, preview.line)}
                  className="hover:bg-accent inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>Open in editor</span>
                </button>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-auto">
              {previewQuery.isLoading ? (
                <LoadingNotice label="Loading preview…" />
              ) : previewQuery.isError ? (
                <ErrorNotice
                  message={
                    previewQuery.error instanceof Error
                      ? previewQuery.error.message
                      : "Failed to read file"
                  }
                />
              ) : previewQuery.data?.isBinary ? (
                <EmptyNotice
                  icon={<FileCode className="h-8 w-8" />}
                  message={`Binary file (${(previewQuery.data.size / 1024).toFixed(2)} KB) — text preview is not available.`}
                />
              ) : previewQuery.data &&
                previewQuery.data.content.startsWith("File too large (") ? (
                <EmptyNotice
                  icon={<AlertCircle className="h-8 w-8" />}
                  message={previewQuery.data.content}
                />
              ) : previewQuery.data ? (
                <FilePreviewLines
                  content={previewQuery.data.content}
                  line={preview.line}
                />
              ) : null}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

/** Bounded line window around the target line (max ~200 rows rendered). */
function FilePreviewLines({
  content,
  line,
}: {
  content: string;
  line: number;
}) {
  const lines = useMemo(() => content.split("\n"), [content]);
  const target = Math.min(Math.max(1, line), Math.max(1, lines.length));
  const start = Math.max(1, target - 50);
  const end = Math.min(lines.length, target + 150);
  const targetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    targetRef.current?.scrollIntoView?.({ block: "center" });
  }, [target, content]);

  const rows = [];
  for (let n = start; n <= end; n++) {
    rows.push(
      <div
        key={n}
        ref={n === target ? targetRef : undefined}
        className={cn(
          "flex min-w-max px-3 font-mono text-xs leading-5",
          n === target ? "bg-accent/70" : ""
        )}
      >
        <span className="text-muted-foreground mr-3 w-10 shrink-0 text-right select-none">
          {n}
        </span>
        <span className="whitespace-pre">{lines[n - 1] || " "}</span>
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label={`File content around line ${target}`}
      className="py-2"
    >
      {start > 1 && (
        <p className="text-muted-foreground px-3 pb-2 text-xs">
          Showing lines {start}–{end} of {lines.length} (windowed around match)
        </p>
      )}
      {rows}
      {end < lines.length && (
        <p className="text-muted-foreground px-3 pt-2 text-xs">
          Showing {end - start + 1} of {lines.length} lines — use Open in editor
          for full file
        </p>
      )}
    </div>
  );
}

export { SearchViewQueryBoundary };

export function SearchView(props: SearchViewProps) {
  return (
    <SearchViewQueryBoundary>
      <SearchViewInner {...props} />
    </SearchViewQueryBoundary>
  );
}

export default SearchView;
