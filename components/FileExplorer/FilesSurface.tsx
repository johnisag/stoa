"use client";

import { useEffect, useId, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { useFileEditor } from "@/hooks/useFileEditor";
import { FileExplorer } from "./FileExplorer";

export interface FilesRootSelection {
  /** Explicit root override (e.g. the selected session's live cwd). */
  workingDirectory?: string | null;
  /** A linked worktree's checkout path. */
  worktreePath?: string | null;
  /** The selected session's working directory (when not in a worktree). */
  sessionWorkingDirectory?: string | null;
  /** The selected project's root working directory. */
  projectWorkingDirectory?: string | null;
}

/**
 * Resolve the filesystem root a Files surface should browse for a selected
 * project / session / worktree. Priority:
 *   explicit workingDirectory → worktreePath → session cwd → project root.
 * Returns undefined when none is set (caller renders an honest empty state).
 */
export function resolveFilesSurfaceRoot(
  selection: FilesRootSelection
): string | undefined {
  for (const candidate of [
    selection.workingDirectory,
    selection.worktreePath,
    selection.sessionWorkingDirectory,
    selection.projectWorkingDirectory,
  ]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

export interface FilesSurfaceProps {
  /**
   * Root directory to browse: the selected project root, session cwd, or
   * worktree checkout path (use `resolveFilesSurfaceRoot` to derive it).
   * Changing this prop switches the root.
   */
  workingDirectory?: string | null;
  /**
   * Optional list of roots the user can switch between inside the surface
   * (e.g. selected session cwd, its worktree, and its project root).
   * Shown as a labelled picker only when more than one option is supplied.
   */
  rootOptions?: Array<{ label: string; path: string }>;
  /** Whether the surface is on screen; pauses background refresh when false. */
  active?: boolean;
  /** Optional "Add to agent" handler for the tree context menu. */
  onAddToAgent?: (path: string) => void;
  /**
   * Optional external request to open a file (e.g. from Search results).
   * Pass a fresh `token` to re-trigger opening the same path (for example
   * after the user closed its tab); changing only path or line also triggers.
   */
  openRequest?: {
    path: string;
    line?: number;
    token?: string | number;
  } | null;
}

/**
 * Self-contained Files surface suitable for a top-level Files navigation
 * destination. Owns its own `useFileEditor` state and renders the lazy file
 * tree, bounded filename search, and text editor/previews rooted at
 * `workingDirectory`. Requires no QueryClient provider.
 */
export function FilesSurface({
  workingDirectory,
  rootOptions,
  active = true,
  onAddToAgent,
  openRequest,
}: FilesSurfaceProps) {
  const selectId = useId();
  const fileEditor = useFileEditor();
  const { openFile, reset, hasUnsavedChanges } = fileEditor;

  const [localRoot, setLocalRoot] = useState(workingDirectory ?? "");
  useEffect(() => {
    setLocalRoot(workingDirectory ?? "");
  }, [workingDirectory]);

  const selectedRoot = localRoot || workingDirectory || "";

  // Drop editor tabs on root switches (unless the user has unsaved edits).
  const prevRootRef = useRef(selectedRoot);
  useEffect(() => {
    if (prevRootRef.current === selectedRoot) return;
    prevRootRef.current = selectedRoot;
    if (!hasUnsavedChanges) reset();
  }, [selectedRoot, hasUnsavedChanges, reset]);

  // Open files requested by an external surface (Search / links).
  const openPath = openRequest?.path;
  const openLine = openRequest?.line;
  const openToken = openRequest?.token;
  const lastOpenKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openPath) return;
    const key = `${String(openToken ?? "")}\0${openPath}\0${String(openLine ?? "")}`;
    if (lastOpenKeyRef.current === key) return;
    lastOpenKeyRef.current = key;
    void openFile(openPath, openLine);
  }, [openPath, openLine, openToken, openFile]);

  if (!selectedRoot) {
    return (
      <div className="bg-background text-muted-foreground flex h-full w-full flex-col items-center justify-center p-8">
        <FolderOpen className="mb-3 h-10 w-10 opacity-50" />
        <p className="text-sm font-medium">No folder selected</p>
        <p className="mt-1 text-center text-xs">
          Select a project, session, or worktree to browse its files.
        </p>
      </div>
    );
  }

  const options = rootOptions ?? [];
  const showRootPicker = options.length > 1;

  return (
    <div className="bg-background flex h-full w-full flex-col overflow-hidden">
      {showRootPicker && (
        <div className="border-border flex items-center gap-2 border-b px-3 py-2">
          <label
            htmlFor={selectId}
            className="text-muted-foreground shrink-0 text-xs font-medium"
          >
            Folder
          </label>
          <select
            id={selectId}
            value={selectedRoot}
            onChange={(e) => setLocalRoot(e.target.value)}
            className="bg-background border-border text-foreground min-w-0 flex-1 rounded border px-2 py-1 text-xs"
          >
            {!options.some((o) => o.path === selectedRoot) && (
              <option value={selectedRoot}>{selectedRoot}</option>
            )}
            {options.map((option) => (
              <option key={option.path} value={option.path}>
                {option.label} — {option.path}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="min-h-0 flex-1">
        <FileExplorer
          workingDirectory={selectedRoot}
          fileEditor={fileEditor}
          onAddToAgent={onAddToAgent}
          active={active}
        />
      </div>
    </div>
  );
}
