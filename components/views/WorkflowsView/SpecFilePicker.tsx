"use client";

import {
  ChevronLeft,
  ChevronRight,
  FileText,
  Home,
  Search,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useDirectoryBrowser } from "@/hooks/useDirectoryBrowser";
import { SPEC_FILE_EXTENSIONS } from "@/lib/pipeline/spec-manifest";
import { cn } from "@/lib/utils";

/**
 * The file half of the specification source picker (WF-002): browse the host
 * through the existing authenticated /api/files boundary and pick ONE
 * Markdown/text file. Only server-listed paths can be chosen — the server
 * remains the authority on what is a valid, importable source. Rendered as a
 * Radix modal so it layers over the generate dialog.
 */
export function SpecFilePicker({
  initialPath,
  onSelect,
  onClose,
}: {
  initialPath?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}) {
  const supported = new Set<string>(SPEC_FILE_EXTENSIONS);
  const {
    currentPath,
    filteredFiles,
    loading,
    error,
    search,
    setSearch,
    pathSegments,
    navigateTo,
    navigateUp,
    navigateHome,
    pathForSegment,
    separator,
  } = useDirectoryBrowser({
    initialPath,
    // Directories navigate INTO; supported regular files are selectable.
    filter: (f) =>
      f.type === "directory" ||
      supported.has(`.${(f.extension ?? "").toLowerCase()}`),
    browse: true,
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex h-[85vh] max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="space-y-1 p-3 pr-12 text-left">
          <DialogTitle className="text-sm font-medium">
            Choose a specification file
          </DialogTitle>
          <p className="text-muted-foreground truncate text-xs">
            One Markdown file (.md, .markdown, .txt)
          </p>
        </DialogHeader>

        <div className="px-3 pb-2">
          <div className="relative">
            <Search className="text-muted-foreground absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2" />
            <Input
              type="text"
              placeholder="Search this folder…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-9 pl-9"
            />
          </div>
        </div>

        <div className="flex items-center gap-1 overflow-x-auto px-3 pb-2">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={navigateHome}
            className="h-8 w-8 shrink-0"
            title="Home"
          >
            <Home className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={navigateUp}
            className="h-8 w-8 shrink-0"
            title="Go up"
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <div className="text-muted-foreground flex items-center gap-0.5 overflow-x-auto text-xs">
            <button
              onClick={() => navigateTo(separator === "\\" ? "" : "/")}
              className="hover:text-foreground shrink-0 transition-colors"
              title="Top level"
            >
              {separator === "\\" ? "Drives" : "/"}
            </button>
            {pathSegments.map((segment, i) => (
              <button
                key={i}
                onClick={() => navigateTo(pathForSegment(i))}
                className="hover:text-foreground flex shrink-0 items-center transition-colors"
              >
                <span className="max-w-[100px] truncate">{segment}</span>
                {i < pathSegments.length - 1 && (
                  <ChevronRight className="mx-0.5 h-3 w-3" />
                )}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <p className="text-muted-foreground p-6 text-center text-sm">
              Loading…
            </p>
          ) : error ? (
            <p className="text-muted-foreground p-6 text-center text-sm">
              {error}
            </p>
          ) : filteredFiles.length === 0 ? (
            <p className="text-muted-foreground p-6 text-center text-sm">
              {search ? "No matching files" : "Nothing here"}
            </p>
          ) : (
            <div className="space-y-0.5 px-2 pt-1">
              {filteredFiles.map((node) =>
                node.type === "directory" ? (
                  <button
                    key={node.path}
                    onClick={() => navigateTo(node.path)}
                    className="hover:bg-muted/50 flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left"
                  >
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {node.name}
                    </span>
                    <ChevronRight className="text-muted-foreground h-4 w-4 shrink-0" />
                  </button>
                ) : (
                  <button
                    key={node.path}
                    onClick={() => onSelect(node.path)}
                    className={cn(
                      "hover:bg-muted/50 flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left"
                    )}
                  >
                    <FileText className="text-muted-foreground h-4 w-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {node.name}
                    </span>
                  </button>
                )
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
