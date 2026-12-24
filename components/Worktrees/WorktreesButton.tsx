"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitBranch, Trash2, Loader2, AlertTriangle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { useConfirm } from "@/components/ConfirmProvider";
import { useWorktrees, type StoaWorktree } from "@/data/worktrees/queries";
import { worktreesKeys } from "@/data/worktrees/keys";

const baseName = (p: string) => p.split(/[/\\]/).filter(Boolean).pop() || p;

function WorktreeRowItem({
  wt,
  onReclaim,
  reclaiming,
}: {
  wt: StoaWorktree;
  onReclaim: (wt: StoaWorktree) => void;
  reclaiming: boolean;
}) {
  return (
    <div className="border-border flex items-center gap-3 rounded-md border px-3 py-2">
      <GitBranch className="text-muted-foreground h-4 w-4 flex-shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{wt.branch}</span>
          {wt.dirty && (
            <span
              className="bg-muted text-status-waiting inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium"
              title="Uncommitted changes"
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
            <span className="text-foreground"> · in use: {wt.sessionName}</span>
          ) : (
            <span className="text-status-waiting"> · orphan</span>
          )}
        </div>
      </div>
      {!wt.attached && (
        <button
          type="button"
          onClick={() => onReclaim(wt)}
          disabled={reclaiming}
          className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors disabled:opacity-50"
          title="Remove worktree + delete branch"
        >
          {reclaiming ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Trash2 className="h-3.5 w-3.5" />
          )}
          Reclaim
        </button>
      )}
    </div>
  );
}

/**
 * The worktree reclaim panel. Opened from Settings & tools and Ctrl/Cmd+K
 * (components/nav/local-dialogs.tsx); it asks git only while it is open.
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
  const confirm = useConfirm();
  const queryClient = useQueryClient();

  const {
    data: worktrees = [],
    isLoading,
    isError,
  } = useWorktrees({
    enabled: open,
  });

  const reclaim = useMutation({
    mutationFn: async (path: string) => {
      const res = await fetch("/api/worktrees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || "Failed to reclaim worktree");
      return d;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: worktreesKeys.all });
    },
  });

  const onReclaim = async (wt: StoaWorktree) => {
    const ok = await confirm({
      title: `Reclaim ${wt.branch}?`,
      description: (
        <>
          Removes the worktree at <code>{wt.path}</code> and deletes its branch{" "}
          <code>{wt.branch}</code>.
          {wt.dirty && (
            <span className="text-status-waiting mt-1 block font-medium">
              ⚠ This worktree has uncommitted changes — they will be lost.
            </span>
          )}
          <span className="text-muted-foreground mt-1 block">
            This can&apos;t be undone.
          </span>
        </>
      ),
    });
    if (ok) reclaim.mutate(wt.path);
  };

  const orphans = worktrees.filter((w) => !w.attached).length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        className="max-h-[80vh] overflow-hidden sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>Worktrees</DialogTitle>
          <DialogDescription>
            Git worktrees Stoa created. Orphans (no session) can be reclaimed to
            free disk + branches.
            {worktrees.length > 0 &&
              ` ${worktrees.length} total, ${orphans} orphaned.`}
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
          {reclaim.isError && (
            <p className="text-status-error text-sm">
              {(reclaim.error as Error)?.message}
            </p>
          )}
          {worktrees.map((wt) => (
            <WorktreeRowItem
              key={wt.path}
              wt={wt}
              onReclaim={onReclaim}
              reclaiming={reclaim.isPending && reclaim.variables === wt.path}
            />
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
