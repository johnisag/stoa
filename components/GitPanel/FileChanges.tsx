"use client";

import { useState, useRef, useCallback } from "react";
import {
  File,
  Plus,
  Minus,
  Edit3,
  ArrowRight,
  ChevronRight,
  Check,
  MoreVertical,
  Undo2,
  SquarePen,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { baseName, dirName } from "@/lib/path-display";
import type { GitFile } from "@/lib/git-status";

interface FileChangesProps {
  files: GitFile[];
  title: string;
  emptyMessage?: string;
  onFileClick: (file: GitFile) => void;
  onStage?: (file: GitFile) => void;
  onUnstage?: (file: GitFile) => void;
  onStageAll?: () => void;
  onUnstageAll?: () => void;
  onDiscard?: (file: GitFile) => void;
  /** Open a non-deleted file in the host's editor/files view. */
  onOpenFile?: (file: GitFile) => void;
  isStaged?: boolean;
}

const SWIPE_THRESHOLD = 80;

export function FileChanges({
  files,
  title,
  onFileClick,
  onStage,
  onUnstage,
  onStageAll,
  onUnstageAll,
  onDiscard,
  onOpenFile,
  isStaged = false,
}: FileChangesProps) {
  const [expanded, setExpanded] = useState(true);

  if (files.length === 0) {
    return null;
  }

  const showAllButton = files.length > 1 && (onStageAll || onUnstageAll);

  return (
    <section className="mb-3" aria-label={title}>
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="text-muted-foreground hover:text-foreground flex items-center gap-2 text-sm font-medium transition-colors"
        >
          <ChevronRight
            className={cn(
              "h-4 w-4 transition-transform",
              expanded && "rotate-90"
            )}
          />
          <span>{title}</span>
        </button>
        <span className="bg-muted ml-auto rounded-full px-2 py-0.5 text-xs">
          {files.length}
        </span>
        {showAllButton && (
          <button
            type="button"
            aria-label={isStaged ? "Unstage all" : "Stage all"}
            title={isStaged ? "Unstage all" : "Stage all"}
            onClick={(e) => {
              e.stopPropagation();
              if (isStaged) onUnstageAll?.();
              else onStageAll?.();
            }}
            className="text-muted-foreground hover:text-foreground flex items-center gap-1 text-xs transition-colors"
          >
            {isStaged ? (
              <Minus className="h-3 w-3" />
            ) : (
              <Plus className="h-3 w-3" />
            )}
            All
          </button>
        )}
      </div>

      {expanded && (
        <div className="space-y-0.5">
          {files.map((file) => (
            <FileItem
              key={`${isStaged ? "staged" : "unstaged"}:${file.status}:${file.path}`}
              file={file}
              onClick={() => onFileClick(file)}
              onStage={onStage ? () => onStage(file) : undefined}
              onUnstage={onUnstage ? () => onUnstage(file) : undefined}
              onDiscard={onDiscard ? () => onDiscard(file) : undefined}
              onOpenFile={
                onOpenFile && file.status !== "deleted"
                  ? () => onOpenFile(file)
                  : undefined
              }
              onSwipeLeft={isStaged ? () => onUnstage?.(file) : undefined}
              onSwipeRight={!isStaged ? () => onStage?.(file) : undefined}
              isStaged={isStaged}
            />
          ))}
        </div>
      )}
    </section>
  );
}

interface FileItemProps {
  file: GitFile;
  onClick: () => void;
  onStage?: () => void;
  onUnstage?: () => void;
  onDiscard?: () => void;
  onOpenFile?: () => void;
  onSwipeLeft?: () => void;
  onSwipeRight?: () => void;
  isStaged: boolean;
}

function FileItem({
  file,
  onClick,
  onStage,
  onUnstage,
  onDiscard,
  onOpenFile,
  onSwipeLeft,
  onSwipeRight,
  isStaged,
}: FileItemProps) {
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [isSwiping, setIsSwiping] = useState(false);
  const startXRef = useRef(0);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    startXRef.current = e.touches[0].clientX;
    setIsSwiping(true);
  }, []);

  const handleTouchMove = useCallback(
    (e: React.TouchEvent) => {
      if (!isSwiping) return;

      const currentX = e.touches[0].clientX;
      const diff = currentX - startXRef.current;

      if (diff > 0 && !onSwipeRight) return;
      if (diff < 0 && !onSwipeLeft) return;

      const maxSwipe = 100;
      const resistedDiff =
        diff > 0 ? Math.min(diff, maxSwipe) : Math.max(diff, -maxSwipe);

      setSwipeOffset(resistedDiff);
    },
    [isSwiping, onSwipeLeft, onSwipeRight]
  );

  const handleTouchEnd = useCallback(() => {
    setIsSwiping(false);

    if (swipeOffset > SWIPE_THRESHOLD && onSwipeRight) {
      onSwipeRight();
    } else if (swipeOffset < -SWIPE_THRESHOLD && onSwipeLeft) {
      onSwipeLeft();
    }

    setSwipeOffset(0);
  }, [swipeOffset, onSwipeLeft, onSwipeRight]);

  const statusIcon = getStatusIcon(file.status);
  const statusColor = getStatusColor(file.status);
  const fileName = baseName(file.path);
  const filePath = /[\\/]/.test(file.path) ? dirName(file.path) : "";

  return (
    <div
      className="group relative overflow-hidden"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      {/* Swipe action indicators */}
      <div className="absolute inset-0 flex">
        {onSwipeRight && (
          <div
            className={cn(
              "flex items-center justify-start bg-green-500/20 pl-4",
              swipeOffset > 0 ? "flex-1" : "w-0"
            )}
            style={{ width: swipeOffset > 0 ? `${swipeOffset}px` : 0 }}
          >
            {swipeOffset > SWIPE_THRESHOLD / 2 && (
              <Plus className="h-5 w-5 text-green-500" />
            )}
          </div>
        )}

        <div className="flex-1" />

        {onSwipeLeft && (
          <div
            className={cn(
              "flex items-center justify-end bg-yellow-500/20 pr-4",
              swipeOffset < 0 ? "flex-1" : "w-0"
            )}
            style={{
              width: swipeOffset < 0 ? `${Math.abs(swipeOffset)}px` : 0,
            }}
          >
            {swipeOffset < -SWIPE_THRESHOLD / 2 && (
              <Minus className="h-5 w-5 text-yellow-500" />
            )}
          </div>
        )}
      </div>

      {/* File row */}
      <div
        className={cn(
          "relative flex w-full items-center gap-2 px-3 py-2 text-sm",
          "min-h-[44px] transition-colors",
          "bg-background hover:bg-accent/50"
        )}
        style={{
          transform: `translateX(${swipeOffset}px)`,
          transition: isSwiping ? "none" : "transform 0.2s ease-out",
        }}
      >
        <button
          type="button"
          onClick={onClick}
          title={file.path}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <span className={cn("flex-shrink-0", statusColor)}>{statusIcon}</span>
          <div className="min-w-0 flex-1">
            <span className="block truncate">{fileName}</span>
            {filePath && (
              <span className="text-muted-foreground block truncate text-xs">
                {filePath}
              </span>
            )}
          </div>
        </button>

        {/* Action buttons */}
        <div className="flex items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
          {isStaged
            ? onUnstage && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnstage();
                  }}
                  className="hover:bg-accent flex h-7 w-7 items-center justify-center rounded text-yellow-500 transition-colors"
                  title="Unstage"
                >
                  <Minus className="h-4 w-4" />
                </button>
              )
            : onStage && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onStage();
                  }}
                  className="hover:bg-accent flex h-7 w-7 items-center justify-center rounded text-green-500 transition-colors"
                  title="Stage"
                >
                  <Plus className="h-4 w-4" />
                </button>
              )}

          {onOpenFile && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenFile();
              }}
              className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-7 w-7 items-center justify-center rounded transition-colors"
              title="Open in editor"
              aria-label="Open in editor"
            >
              <SquarePen className="h-3.5 w-3.5" />
            </button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="File actions"
                onClick={(e) => e.stopPropagation()}
                className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-7 w-7 items-center justify-center rounded transition-colors"
              >
                <MoreVertical className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {isStaged
                ? onUnstage && (
                    <DropdownMenuItem onClick={onUnstage}>
                      <Minus className="mr-2 h-4 w-4" />
                      Unstage
                    </DropdownMenuItem>
                  )
                : onStage && (
                    <DropdownMenuItem onClick={onStage}>
                      <Plus className="mr-2 h-4 w-4" />
                      Stage
                    </DropdownMenuItem>
                  )}
              {onOpenFile && (
                <DropdownMenuItem onClick={onOpenFile}>
                  <SquarePen className="mr-2 h-4 w-4" />
                  Open in editor
                </DropdownMenuItem>
              )}
              {onDiscard && !isStaged && (
                <DropdownMenuItem
                  onClick={onDiscard}
                  className="text-red-500 focus:text-red-500"
                >
                  <Undo2 className="mr-2 h-4 w-4" />
                  Discard Changes
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {isStaged && (
          <Check className="h-4 w-4 flex-shrink-0 text-green-500 group-hover:hidden" />
        )}

        <ArrowRight className="text-muted-foreground h-4 w-4 flex-shrink-0 group-hover:hidden" />
      </div>
    </div>
  );
}

function getStatusIcon(status: GitFile["status"]) {
  switch (status) {
    case "modified":
      return <Edit3 className="h-4 w-4" />;
    case "added":
    case "untracked":
      return <Plus className="h-4 w-4" />;
    case "deleted":
      return <Minus className="h-4 w-4" />;
    case "renamed":
      return <ArrowRight className="h-4 w-4" />;
    default:
      return <File className="h-4 w-4" />;
  }
}

function getStatusColor(status: GitFile["status"]): string {
  switch (status) {
    case "modified":
      return "text-yellow-500";
    case "added":
    case "untracked":
      return "text-green-500";
    case "deleted":
      return "text-red-500";
    case "renamed":
      return "text-blue-500";
    default:
      return "text-muted-foreground";
  }
}
