"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitBranch, Trash2, Loader2, AlertTriangle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useWorktrees, type StoaWorktree } from "@/data/worktrees/queries";
import { worktreesKeys } from "@/data/worktrees/keys";

const baseName = (p: string) => p.split(/[/\\]/).filter(Boolean).pop() || p;

function WorktreeRowItem({
  wt,
  open,
  onToggle,
  disabled,
  toggleRef,
  children,
}: {
  wt: StoaWorktree;
  open: boolean;
  onToggle: () => void;
  disabled: boolean;
  toggleRef?: (el: HTMLButtonElement | null) => void;
  children?: React.ReactNode;
}) {
  const panelId = useId();

  return (
    <div className="border-border space-y-2 rounded-md border px-3 py-2">
      <div className="flex items-center gap-3">
        <GitBranch className="text-muted-foreground h-4 w-4 flex-shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium">{wt.branch}</span>
            {wt.dirty && (
              <span
                className="bg-muted text-status-waiting inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium"
                title="Uncommitted or untracked changes (removal will be refused)"
              >
                <AlertTriangle className="h-3 w-3" /> dirty
              </span>
            )}
            {(wt.ahead > 0 || wt.behind > 0) && (
              <span className="text-muted-foreground text-[10px]">
                {wt.ahead > 0 && `↑${wt.ahead}`}
                {wt.behind > 0 && ` ↓${wt.behind}`}
              </span>
            )}
          </div>
          <div className="text-muted-foreground truncate text-xs">
            {baseName(wt.path)}
            {wt.attached ? (
              <span className="text-foreground">
                {" "}
                · in use: {wt.sessionName}
              </span>
            ) : wt.owned === false ? (
              <span> · not a Stoa-owned worktree (removal unavailable)</span>
            ) : (
              <span> · unused by any session</span>
            )}
          </div>
        </div>
        {!wt.attached && wt.owned !== false && (
          <button
            ref={toggleRef}
            type="button"
            onClick={onToggle}
            disabled={disabled}
            aria-expanded={open}
            aria-controls={panelId}
            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors disabled:opacity-50"
            title="Explicitly remove this Stoa worktree (exact path confirmation required; unsafe content refused)"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Remove
          </button>
        )}
      </div>
      {open && children && <div id={panelId}>{children}</div>}
    </div>
  );
}

function WorktreeConfirmPanel({
  wt,
  removing,
  onCancel,
  onConfirm,
}: {
  wt: StoaWorktree;
  removing: boolean;
  onCancel: () => void;
  onConfirm: (input: {
    path: string;
    confirmation: string;
    deleteBranch: boolean;
  }) => void;
}) {
  const inputId = useId();
  const [confirmText, setConfirmText] = useState("");
  const [deleteBranch, setDeleteBranch] = useState(true);
  const exactMatch = confirmText === wt.path;

  return (
    <div
      role="group"
      aria-label={`Confirm removal of ${wt.path}`}
      className="border-destructive/40 bg-destructive/5 space-y-3 rounded-md border p-3"
    >
      <div className="space-y-1">
        <p className="text-sm font-medium">Remove this worktree permanently?</p>
        <p className="text-muted-foreground text-xs break-all">
          Exact path: <code>{wt.path}</code>
        </p>
        <p className="text-muted-foreground text-xs">
          Only this single Stoa worktree is removed; source folders and other
          worktrees are untouched. Git re-checks ownership, registration,
          cleanliness (including untracked and ignored files), links, and merged
          state immediately before removal and refuses anything unsafe.
        </p>
      </div>

      <div className="space-y-1">
        <label htmlFor={inputId} className="text-xs font-medium">
          Type the exact worktree path to confirm
        </label>
        <Input
          id={inputId}
          value={confirmText}
          onChange={(e) => setConfirmText(e.target.value)}
          placeholder={wt.path}
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-xs"
        />
      </div>

      <label className="flex cursor-pointer items-start gap-2 text-xs">
        <input
          type="checkbox"
          checked={deleteBranch}
          onChange={(e) => setDeleteBranch(e.target.checked)}
          className="border-border accent-primary mt-0.5 h-4 w-4 rounded"
        />
        <span>
          Also delete its branch
          {deleteBranch && (
            <span className="text-muted-foreground block">
              Only Stoa-created <code>feature/</code> branches that are fully
              merged are deleted (non-force git branch -d). Other branches are
              kept.
            </span>
          )}
        </span>
      </label>

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onCancel}
          disabled={removing}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={!exactMatch || removing}
          onClick={() => {
            if (!exactMatch) return;
            onConfirm({
              path: wt.path,
              confirmation: confirmText,
              deleteBranch,
            });
          }}
        >
          {removing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Trash2 className="h-3.5 w-3.5" />
          )}
          Remove worktree
        </Button>
      </div>
    </div>
  );
}

/**
 * The worktrees panel. Removal is explicit-only and fail-closed: exact-path
 * typed confirmation, and the server refuses dirty, untracked, ignored,
 * unmerged/ahead, locked, in-use, link-escaped, or unowned worktrees.
 */
export function WorktreesDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const queryClient = useQueryClient();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const toggleRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusTogglePath = useRef<string | null>(null);

  // Closing WorktreeConfirmPanel unmounts the focused Cancel/submit button.
  // Restore focus synchronously after commit (before Radix FocusScope's
  // MutationObserver sees activeElement === body and focuses the container).
  // Only while this dialog is open, so dialog close still runs onCloseAutoFocus
  // and returns focus to the Settings & tools opener.
  useLayoutEffect(() => {
    const path = focusTogglePath.current;
    if (path === null) return;
    focusTogglePath.current = null;
    if (!open) return;
    const toggle = toggleRefs.current.get(path);
    if (toggle && toggle.isConnected) toggle.focus();
  });

  const {
    data: worktrees = [],
    isLoading,
    isError,
  } = useWorktrees({
    enabled: open,
  });

  const remove = useMutation({
    mutationFn: async (input: {
      path: string;
      confirmation: string;
      deleteBranch: boolean;
    }) => {
      const res = await fetch("/api/worktrees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: input.path,
          confirm: true,
          confirmation: input.confirmation,
          deleteBranch: input.deleteBranch,
        }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || "Failed to remove worktree");
      return d as { branchDeleted: boolean; warning?: string };
    },
    onSuccess: (_data, variables) => {
      focusTogglePath.current = variables.path;
      setSelectedPath(null);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: worktreesKeys.all });
    },
  });

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      focusTogglePath.current = null;
      setSelectedPath(null);
      remove.reset();
    }
    onOpenChange(next);
  };

  const inUseCount = worktrees.filter((w) => w.attached).length;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        className="max-h-[80vh] overflow-hidden sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>Worktrees</DialogTitle>
          <DialogDescription>
            Stoa-managed worktrees. Removal is always an explicit action and
            only removes a clean, fully merged, unused Stoa-owned worktree —
            unsafe content is refused, never force-deleted.
            {worktrees.length > 0 &&
              ` ${worktrees.length} total, ${worktrees.length - inUseCount} unused.`}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[60vh] space-y-2 overflow-y-auto pr-1">
          {isLoading && (
            <div className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
              <Loader2 className="h-4 w-4 animate-spin" /> Scanning worktrees…
            </div>
          )}
          {isError && (
            <p className="text-status-error py-6 text-sm">
              Failed to load worktrees.
            </p>
          )}
          {!isLoading && !isError && worktrees.length === 0 && (
            <p className="text-muted-foreground py-6 text-sm">
              No worktrees yet. Create one from New Session → “Use a git
              worktree”.
            </p>
          )}
          {remove.isError && (
            <p role="alert" className="text-status-error text-sm">
              {(remove.error as Error)?.message}
            </p>
          )}
          {remove.data?.warning && (
            <p role="status" className="text-status-waiting text-sm">
              {remove.data.warning}
            </p>
          )}
          {worktrees.map((wt) => {
            const isOpen =
              selectedPath === wt.path && !wt.attached && wt.owned !== false;
            return (
              <WorktreeRowItem
                key={wt.path}
                wt={wt}
                open={isOpen}
                disabled={remove.isPending}
                toggleRef={(el) => {
                  if (el) toggleRefs.current.set(wt.path, el);
                  else toggleRefs.current.delete(wt.path);
                }}
                onToggle={() => {
                  remove.reset();
                  setSelectedPath(isOpen ? null : wt.path);
                }}
              >
                {isOpen ? (
                  <WorktreeConfirmPanel
                    wt={wt}
                    removing={remove.isPending}
                    onCancel={() => {
                      focusTogglePath.current = wt.path;
                      setSelectedPath(null);
                    }}
                    onConfirm={(input) => remove.mutate(input)}
                  />
                ) : undefined}
              </WorktreeRowItem>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
