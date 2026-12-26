export interface CodeSearchKeyOptions {
  maxResults?: number;
  contextLines?: number;
  filePattern?: string;
  caseSensitive?: boolean;
  fixedStrings?: boolean;
}

export const codeSearchKeys = {
  all: ["code-search"] as const,
  available: () => [...codeSearchKeys.all, "available"] as const,
  searches: () => [...codeSearchKeys.all, "searches"] as const,
  search: (path: string, query: string, options: CodeSearchKeyOptions = {}) =>
    [...codeSearchKeys.searches(), path, query, options] as const,
};
