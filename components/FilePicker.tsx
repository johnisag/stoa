"use client";

import { useEffect, useState } from "react";
import {
  Folder,
  FileIcon,
  ChevronLeft,
  Loader2,
  ChevronRight,
  Search,
  X,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useDirectoryBrowser } from "@/hooks/useDirectoryBrowser";
import { relativeDisplayPath, type FileNode } from "@/lib/file-utils";

const IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
];

interface FilePickerProps {
  initialPath?: string;
  /** Select a file from the browser (inserts its path). */
  onSelect: (path: string) => void;
  /**
   * Optional bulk-path consumer kept for Terminal's attach handler signature
   * (Terminal passes both `onSelect` and `onSelectMany`).
   */
  onSelectMany?: (paths: string[]) => void;
  onClose: () => void;
}

function isImageFile(node: FileNode) {
  if (node.type !== "file") return false;
  const ext = node.extension?.toLowerCase() || "";
  return IMAGE_EXTENSIONS.includes(ext);
}

/** Segments of `target` below `base` (both separators tolerated), [] at base,
 *  or null when `target` is not inside `base`. */
function segmentsBelow(base: string, target: string): string[] | null {
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
  const b = norm(base);
  const t = norm(target);
  if (!b) return null;
  const winish = base.includes("\\") || target.includes("\\");
  const cb = winish ? b.toLowerCase() : b;
  const ct = winish ? t.toLowerCase() : t;
  if (ct === cb) return [];
  if (!ct.startsWith(cb + "/")) return null;
  return t
    .slice(b.length + 1)
    .split("/")
    .filter(Boolean);
}

/**
 * Workspace-contained file picker used by Terminal's "Attach file" button.
 * Browses only paths inside the server's allowed workspace roots (never file
 * contents), anchored at its initial directory so navigation never dead-ends
 * into out-of-sandbox 403 pages. External uploads and URL-to-temp fetching are
 * not part of this picker (terminal image paste/drop live in Terminal).
 */
export function FilePicker({
  initialPath,
  onSelect,
  onClose,
}: FilePickerProps) {
  const {
    currentPath,
    filteredFiles,
    loading,
    error,
    search,
    setSearch,
    searchingRecursively,
    recursiveLoading,
    recursiveError,
    recursiveMatchCount,
    recursiveResultCap,
    pathSegments,
    navigateTo,
    navigateUp,
    pathForSegment,
    retry,
  } = useDirectoryBrowser({ initialPath, recursiveSearch: true });

  // Anchor breadcrumbs/Up to the first successfully loaded directory so users
  // cannot climb above a sandboxed workspace root. Track the last known-good
  // directory so the error screen's back action always lands somewhere valid.
  const [basePath, setBasePath] = useState("");
  const [lastGoodPath, setLastGoodPath] = useState("");
  useEffect(() => {
    if (loading || error || !currentPath) return;
    setLastGoodPath(currentPath);
    setBasePath((prev) => prev || currentPath);
  }, [loading, error, currentPath]);

  const subSegments = basePath ? segmentsBelow(basePath, currentPath) : null;
  const atBase = subSegments !== null && subSegments.length === 0;
  const segmentOffset =
    subSegments !== null ? pathSegments.length - subSegments.length : 0;
  const rootLabel = basePath
    ? basePath.split(/[\\/]/).filter(Boolean).pop() || basePath
    : "";

  const handleItemClick = (node: FileNode) => {
    if (node.type === "directory") {
      navigateTo(node.path);
    } else if (node.type === "file") {
      onSelect(node.path);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Select file"
      className="bg-background fixed inset-0 z-50 flex flex-col"
    >
      {/* Header */}
      <div className="border-border bg-background/95 flex items-center gap-2 border-b p-3 backdrop-blur-sm">
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          aria-label="Close file picker"
          className="h-9 w-9"
        >
          <X className="h-5 w-5" />
        </Button>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium">Select File</h3>
          <p className="text-muted-foreground truncate text-xs">
            {currentPath}
          </p>
        </div>
      </div>

      {/* Navigation bar (anchored at basePath; never escapes the sandbox) */}
      <div className="border-border flex items-center gap-1 overflow-x-auto border-b px-3 py-2">
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={navigateUp}
          disabled={atBase || subSegments === null}
          className="h-8 w-8 shrink-0"
          title={atBase ? "Already at starting folder" : "Go up"}
          aria-label="Go up"
        >
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <div className="text-muted-foreground flex items-center gap-0.5 overflow-x-auto text-xs">
          {basePath && (
            <button
              type="button"
              onClick={() => navigateTo(basePath)}
              className="hover:text-foreground max-w-[140px] shrink-0 truncate transition-colors"
              title={basePath}
            >
              {rootLabel}
            </button>
          )}
          {subSegments !== null &&
            subSegments.map((segment, i) => (
              <button
                type="button"
                key={`${segment}-${i}`}
                onClick={() => navigateTo(pathForSegment(segmentOffset + i))}
                className="hover:text-foreground flex shrink-0 items-center transition-colors"
              >
                <ChevronRight className="mx-0.5 h-3 w-3" />
                <span className="max-w-[100px] truncate">{segment}</span>
              </button>
            ))}
        </div>
      </div>

      {/* Search */}
      <div className="px-3 py-2">
        <div className="relative">
          <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2" />
          <Input
            type="text"
            placeholder="Search files..."
            aria-label="Search files"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-9 pl-9"
          />
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto">
        {loading ? (
          <div className="flex h-32 items-center justify-center">
            <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
          </div>
        ) : error ? (
          <div className="text-muted-foreground flex h-32 flex-col items-center justify-center gap-2 p-4">
            <p className="text-center text-sm">{error}</p>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={retry}>
                Retry
              </Button>
              {lastGoodPath && lastGoodPath !== currentPath && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => navigateTo(lastGoodPath)}
                >
                  Back to folder
                </Button>
              )}
            </div>
          </div>
        ) : filteredFiles.length === 0 ? (
          <div className="text-muted-foreground flex h-32 items-center justify-center">
            <p className="text-sm">
              {search ? "No matching files" : "Empty directory"}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2 p-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {filteredFiles.map((node) => {
              const isImg = isImageFile(node);
              const isDir = node.type === "directory";

              return (
                <button
                  key={node.path}
                  type="button"
                  onClick={() => handleItemClick(node)}
                  className={cn(
                    "flex flex-col items-center gap-2 rounded-lg border p-3 text-center transition-colors",
                    "hover:bg-muted/50 hover:border-primary/50 cursor-pointer",
                    isImg && "border-primary/30 bg-primary/5"
                  )}
                >
                  {isDir ? (
                    <Folder className="text-primary/70 h-10 w-10" />
                  ) : (
                    <div className="bg-muted/50 flex h-10 w-10 items-center justify-center rounded">
                      <FileIcon className="text-muted-foreground h-6 w-6" />
                    </div>
                  )}
                  <span
                    className="w-full truncate text-xs"
                    title={
                      searchingRecursively
                        ? relativeDisplayPath(currentPath, node.path)
                        : node.name
                    }
                  >
                    {searchingRecursively && node.type === "file"
                      ? relativeDisplayPath(currentPath, node.path)
                      : node.name}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer hint */}
      <div className="border-border border-t p-3 text-center">
        <p className="text-muted-foreground text-xs">
          {recursiveLoading
            ? "Searching subfolders…"
            : searchingRecursively
              ? recursiveMatchCount != null &&
                recursiveMatchCount > recursiveResultCap
                ? `Showing top ${recursiveResultCap} of ${recursiveMatchCount} matches — refine your search`
                : "Showing fuzzy matches across subfolders — clear search to browse"
              : recursiveError
                ? "Subtree search unavailable — showing current folder matches"
                : "Select a file, or type to fuzzy-search this folder + subfolders"}
        </p>
      </div>
    </div>
  );
}
