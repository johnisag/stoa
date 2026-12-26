"use client";

import { useState } from "react";
import {
  ChevronRight,
  Plus,
  Minus,
  FileText,
  FilePlus,
  FileX,
  ArrowRight,
  Loader2,
  AlertCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useCommitDetail } from "@/data/git/queries";
import type { CommitSummary, CommitFile } from "@/lib/git-history";

interface CommitItemProps {
  commit: CommitSummary;
  workingDir: string;
  onFileClick: (hash: string, file: CommitFile) => void;
  isLast?: boolean;
}

export function CommitItem({
  commit,
  workingDir,
  onFileClick,
  isLast = false,
}: CommitItemProps) {
  const [expanded, setExpanded] = useState(false);

  // Only fetch detail when expanded
  const {
    data: detail,
    isLoading,
    isError,
    error,
  } = useCommitDetail(workingDir, expanded ? commit.hash : null);

  const authorInitial = commit.author.charAt(0).toUpperCase() || "?";

  return (
    <div className="relative flex">
      {/* Commit timeline rail (visualizes linear history on this checkout's HEAD) */}
      <div className="flex w-8 flex-col items-center">
        <div className="bg-primary/70 ring-primary/15 mt-4 h-2.5 w-2.5 shrink-0 rounded-full ring-4" />
        {!isLast && <div className="bg-border/70 w-px flex-1" />}
      </div>

      <div className="border-border/30 min-w-0 flex-1 border-b pb-1 last:border-b-0">
        {/* Commit summary row */}
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className={cn(
            "hover:bg-muted/50 flex w-full items-center gap-3 rounded-md p-3 text-left transition-colors",
            expanded && "bg-muted/30"
          )}
        >
          <ChevronRight
            className={cn(
              "text-muted-foreground h-4 w-4 flex-shrink-0 transition-transform",
              expanded && "rotate-90"
            )}
          />

          {/* Author avatar */}
          <div className="bg-primary/20 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full">
            <span className="text-primary text-xs font-medium">
              {authorInitial}
            </span>
          </div>

          {/* Commit info */}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground shrink-0 font-mono text-xs">
                {commit.shortHash}
              </span>
              <span className="truncate text-sm">{commit.subject}</span>
            </div>
            <div className="text-muted-foreground mt-0.5 flex items-center gap-2 text-xs">
              <span className="truncate">{commit.author}</span>
              <span>·</span>
              <span className="shrink-0">{commit.relativeTime}</span>
            </div>
          </div>

          {/* Stats badge */}
          <div className="flex flex-shrink-0 items-center gap-1 text-xs">
            {commit.additions > 0 && (
              <span className="flex items-center text-green-500">
                <Plus className="h-3 w-3" />
                {commit.additions}
              </span>
            )}
            {commit.deletions > 0 && (
              <span className="flex items-center text-red-500">
                <Minus className="h-3 w-3" />
                {commit.deletions}
              </span>
            )}
          </div>
        </button>

        {/* Expanded file list */}
        {expanded && (
          <div className="pr-3 pb-3 pl-12">
            {commit.body.trim() && (
              <pre className="bg-muted/30 text-muted-foreground mb-2 overflow-x-auto rounded p-2 font-mono text-xs whitespace-pre-wrap">
                {commit.body.trim()}
              </pre>
            )}
            {isLoading ? (
              <div className="flex items-center justify-center py-4">
                <Loader2 className="text-muted-foreground h-4 w-4 animate-spin" />
              </div>
            ) : isError ? (
              <p
                role="alert"
                className="flex items-center gap-1.5 py-2 text-xs text-red-500"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                {error instanceof Error
                  ? error.message
                  : "Failed to load commit files"}
              </p>
            ) : detail?.files?.length ? (
              <div className="space-y-1">
                {detail.files.map((file) => (
                  <FileRow
                    key={file.path}
                    file={file}
                    onClick={() => onFileClick(commit.hash, file)}
                  />
                ))}
              </div>
            ) : (
              <p className="text-muted-foreground py-2 text-sm">
                No files changed
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

interface FileRowProps {
  file: CommitFile;
  onClick: () => void;
}

function FileRow({ file, onClick }: FileRowProps) {
  const StatusIcon = getStatusIcon(file.status);

  return (
    <button
      type="button"
      onClick={onClick}
      className="hover:bg-muted/70 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors"
    >
      <StatusIcon
        className={cn("h-4 w-4 flex-shrink-0", getStatusColor(file.status))}
      />
      <span className="min-w-0 flex-1 truncate text-sm">
        {file.oldPath ? (
          <span className="flex items-center gap-1">
            <span className="text-muted-foreground truncate">
              {file.oldPath}
            </span>
            <ArrowRight className="h-3 w-3 shrink-0" />
            <span className="truncate">{file.path}</span>
          </span>
        ) : (
          file.path
        )}
      </span>
      <div className="flex flex-shrink-0 items-center gap-1 text-xs">
        {file.additions > 0 && (
          <span className="text-green-500">+{file.additions}</span>
        )}
        {file.deletions > 0 && (
          <span className="text-red-500">-{file.deletions}</span>
        )}
      </div>
    </button>
  );
}

function getStatusIcon(status: CommitFile["status"]) {
  switch (status) {
    case "added":
      return FilePlus;
    case "deleted":
      return FileX;
    case "renamed":
      return ArrowRight;
    default:
      return FileText;
  }
}

function getStatusColor(status: CommitFile["status"]): string {
  switch (status) {
    case "added":
      return "text-green-500";
    case "deleted":
      return "text-red-500";
    case "renamed":
      return "text-yellow-500";
    default:
      return "text-muted-foreground";
  }
}
