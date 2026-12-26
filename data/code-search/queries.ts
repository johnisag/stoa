import { useQuery } from "@tanstack/react-query";
import { codeSearchKeys, type CodeSearchKeyOptions } from "./keys";
import type { FormattedMatch } from "@/lib/code-search";

export type { CodeSearchKeyOptions };

export interface CodeSearchOptions extends CodeSearchKeyOptions {
  /** Minimum trimmed query length before a search runs (default 3). */
  minQueryLength?: number;
}

export interface AvailabilityResponse {
  available: boolean;
}

export interface SearchResponse {
  results: FormattedMatch[];
  query: string;
  path: string;
  count: number;
  maxResults?: number;
  error?: string;
}

async function fetchRipgrepAvailability(
  signal?: AbortSignal
): Promise<boolean> {
  const res = await fetch("/api/code-search/available", { signal });
  if (!res.ok) throw new Error("Failed to check ripgrep availability");
  const data: AvailabilityResponse = await res.json();
  return data.available;
}

async function fetchCodeSearch(
  path: string,
  query: string,
  options: CodeSearchOptions = {},
  signal?: AbortSignal
): Promise<SearchResponse> {
  const params = new URLSearchParams({
    path,
    query,
    maxResults: String(options.maxResults ?? 100),
    contextLines: String(options.contextLines ?? 2),
  });
  if (options.caseSensitive) params.set("caseSensitive", "true");
  if (options.fixedStrings) params.set("fixedStrings", "true");
  if (
    options.filePattern &&
    options.filePattern.trim() &&
    options.filePattern !== "*"
  ) {
    params.set("filePattern", options.filePattern.trim());
  }

  const res = await fetch(`/api/code-search?${params.toString()}`, { signal });
  const data = (await res.json()) as SearchResponse;

  if (!res.ok) {
    throw new Error(data.error || "Failed to search code");
  }

  return data;
}

export function useRipgrepAvailable() {
  return useQuery({
    queryKey: codeSearchKeys.available(),
    queryFn: ({ signal }) => fetchRipgrepAvailability(signal),
    staleTime: Infinity, // Bundled ripgrep doesn't change during runtime.
    gcTime: Infinity,
  });
}

export function useCodeSearch(
  path: string,
  query: string,
  enabled = false,
  options: CodeSearchOptions = {}
) {
  const minQueryLength = options.minQueryLength ?? 3;
  const trimmedQuery = query.trim();
  const validRoot = Boolean(path.trim()) && path.trim() !== "~";
  const { minQueryLength: _ignored, ...keyOptions } = options;

  return useQuery({
    queryKey: codeSearchKeys.search(path, query, keyOptions),
    queryFn: ({ signal }) => fetchCodeSearch(path, query, options, signal),
    enabled: enabled && validRoot && trimmedQuery.length >= minQueryLength,
    staleTime: 15000,
    gcTime: 60000,
    // Keep showing the previous result set while a new query is in flight so
    // the list doesn't flash/spinner-flicker on every keystroke.
    placeholderData: (previousData) => previousData,
  });
}
