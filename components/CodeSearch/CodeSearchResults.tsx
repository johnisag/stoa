"use client";

import { useCodeSearch } from "@/data/code-search";
import { Loader2, FileCode, Search, AlertCircle } from "lucide-react";
import { useState, useEffect, useMemo, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { baseName, dirName } from "@/lib/path-display";
import type { FormattedMatch } from "@/lib/code-search";

export interface CodeSearchResultsProps {
  workingDirectory: string;
  query: string;
  onSelectFile: (file: string, line: number) => void;
  caseSensitive?: boolean;
  fixedStrings?: boolean;
  filePattern?: string;
  maxResults?: number;
  contextLines?: number;
  enabled?: boolean;
}

/** Render lineText with the first literal match highlighted in a <mark>. */
function highlightMatch(lineText: string, matchText: string): ReactNode {
  if (!matchText) return lineText;
  let idx = lineText.indexOf(matchText);
  if (idx === -1) {
    idx = lineText.toLowerCase().indexOf(matchText.toLowerCase());
  }
  if (idx === -1) return lineText;
  return (
    <>
      {lineText.slice(0, idx)}
      <mark className="rounded bg-yellow-500/30 px-0.5 text-inherit">
        {lineText.slice(idx, idx + matchText.length)}
      </mark>
      {lineText.slice(idx + matchText.length)}
    </>
  );
}

export function CodeSearchResults({
  workingDirectory,
  query,
  onSelectFile,
  caseSensitive = false,
  fixedStrings = false,
  filePattern,
  maxResults = 100,
  contextLines = 0,
  enabled = true,
}: CodeSearchResultsProps) {
  const validRoot =
    Boolean(workingDirectory.trim()) && workingDirectory.trim() !== "~";
  const searchEnabled = enabled && validRoot && query.trim().length > 2;

  const { data, isLoading, isFetching, isError, error } = useCodeSearch(
    workingDirectory,
    query,
    searchEnabled,
    {
      caseSensitive,
      fixedStrings,
      filePattern,
      maxResults,
      contextLines,
    }
  );

  const results = useMemo(() => data?.results ?? [], [data?.results]);
  const [selectedIndex, setSelectedIndex] = useState(0);

  // Reset the highlighted row when the query or root changes — otherwise a
  // stale index from a previous result set can point past the new list.
  useEffect(() => {
    setSelectedIndex(0);
  }, [query, workingDirectory]);

  // Also clamp if a refresh for the SAME query shrinks the result set.
  useEffect(() => {
    setSelectedIndex((i) => Math.min(i, Math.max(0, results.length - 1)));
  }, [results.length]);

  useEffect(() => {
    if (!searchEnabled) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        !searchEnabled ||
        !results.length ||
        e.defaultPrevented ||
        e.isComposing ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey
      ) {
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((i) => Math.min(i + 1, results.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const result = results[selectedIndex];
        if (result) {
          onSelectFile(result.file, result.line);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [searchEnabled, results, selectedIndex, onSelectFile]);

  if (!validRoot) {
    return (
      <div className="text-muted-foreground flex flex-col items-center justify-center p-6 text-center text-sm">
        <FileCode className="mb-2 h-8 w-8 opacity-50" />
        <p>
          Select a project, session, or worktree root to search file contents.
        </p>
      </div>
    );
  }

  if (query.trim().length < 3) {
    return (
      <div className="text-muted-foreground flex flex-col items-center justify-center p-8">
        <Search className="mb-2 h-8 w-8 opacity-50" />
        <p className="text-sm">Type at least 3 characters to search</p>
      </div>
    );
  }

  if (isLoading && results.length === 0) {
    return (
      <div
        className="flex items-center justify-center p-8"
        role="status"
        aria-label="Searching files"
      >
        <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (isError) {
    return (
      <div
        role="alert"
        className="text-destructive flex items-start gap-2 p-4 text-sm"
      >
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          {error instanceof Error ? error.message : "Failed to search code"}
        </span>
      </div>
    );
  }

  if (results.length === 0) {
    return (
      <div className="text-muted-foreground flex flex-col items-center justify-center p-8">
        <FileCode className="mb-2 h-8 w-8 opacity-50" />
        <p className="text-sm">No matches found for &quot;{query}&quot;</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className="text-muted-foreground flex items-center justify-between px-3 py-1.5 text-xs">
        <span>
          {results.length} result{results.length === 1 ? "" : "s"}
          {results.length >= maxResults
            ? ` (first ${maxResults} — refine query)`
            : ""}
        </span>
        {isFetching && <Loader2 className="h-3 w-3 animate-spin" />}
      </div>
      <div className="divide-border flex flex-col divide-y">
        {results.map((result, index) => (
          <SearchResultItem
            key={`${result.file}:${result.line}:${index}`}
            result={result}
            isSelected={index === selectedIndex}
            onClick={() => {
              setSelectedIndex(index);
              onSelectFile(result.file, result.line);
            }}
          />
        ))}
      </div>
    </div>
  );
}

interface SearchResultItemProps {
  result: FormattedMatch;
  isSelected: boolean;
  onClick: () => void;
}

function SearchResultItem({
  result,
  isSelected,
  onClick,
}: SearchResultItemProps) {
  const fileName = baseName(result.file);
  const filePath = /[\\/]/.test(result.file) ? dirName(result.file) : "";

  return (
    <button
      type="button"
      ref={(el) => {
        if (isSelected) el?.scrollIntoView?.({ block: "nearest" });
      }}
      onClick={onClick}
      className={cn(
        "flex min-h-[44px] w-full flex-col gap-1.5 p-3 text-left transition-colors",
        "hover:bg-accent/60",
        isSelected && "bg-accent"
      )}
    >
      <div className="flex w-full items-center gap-2">
        <FileCode className="text-muted-foreground h-4 w-4 flex-shrink-0" />
        <div className="min-w-0 flex-1 truncate">
          <span className="font-medium">{fileName}</span>
          {filePath && (
            <span className="text-muted-foreground text-xs"> · {filePath}</span>
          )}
          <span className="text-muted-foreground text-xs">
            {" "}
            · Line {result.line}
          </span>
        </div>
      </div>

      <code className="bg-muted/50 block w-full overflow-x-auto rounded px-2 py-1.5 font-mono text-xs whitespace-pre">
        {highlightMatch(result.lineText, result.matchText)}
      </code>
    </button>
  );
}
