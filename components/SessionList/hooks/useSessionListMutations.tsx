import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useConfirm } from "@/components/ConfirmProvider";
import {
  useDeleteSession,
  useRenameSession,
  useForkSession,
  useMoveSessionToProject,
} from "@/data/sessions";
import { useDeleteProject, useRenameProject } from "@/data/projects";
import { sessionKeys } from "@/data/sessions/keys";
import {
  removeSessionFromCache,
  type SessionsCache,
} from "@/data/sessions/optimistic";
import { createUndoableRunner, UNDO_DELAY_MS } from "@/lib/undoable-action";

// #37: module-scoped so a pending delete survives re-renders/unmounts. The real
// DELETE only fires when the undo window elapses (or the same id is replaced).
const undoableSessionDelete = createUndoableRunner({ delayMs: UNDO_DELAY_MS });

interface UseSessionListMutationsOptions {
  onSelectSession: (sessionId: string) => void;
  /** The currently selected session — deleting IT jumps selection to the next
   * session so the pane doesn't sit on a ghost for the undo window. */
  activeSessionId?: string;
}

export function useSessionListMutations({
  onSelectSession,
  activeSessionId,
}: UseSessionListMutationsOptions) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();

  // Destructure the stable `mutateAsync` from each mutation rather than holding
  // the whole result object. react-query's useMutation returns a fresh object on
  // EVERY render, while `mutateAsync` keeps its identity — so handlers depending
  // on `mutateAsync` stay referentially stable across status polls and SessionCard's
  // React.memo can skip unchanged cards.
  const { mutateAsync: deleteSession } = useDeleteSession();
  const { mutateAsync: renameSession } = useRenameSession();
  const { mutateAsync: forkSession } = useForkSession();
  const { mutateAsync: moveSessionToProject } = useMoveSessionToProject();

  const { mutateAsync: deleteProject } = useDeleteProject();
  const { mutateAsync: renameProject } = useRenameProject();

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      // Double-fire guard: a second delete of the SAME session inside the undo
      // window would flush the first (immediate delete) and leave its twin to
      // 404 later with a misleading error toast.
      if (undoableSessionDelete.pending().includes(`session:${sessionId}`))
        return;
      const cached = queryClient.getQueryData<SessionsCache>(
        sessionKeys.list()
      );
      const session = cached?.sessions.find((s) => s.id === sessionId);
      const name = session?.name;
      const worktreePath = session?.worktree_path;
      const branchName = session?.branch_name;
      if (
        !(await confirm({
          title: "Delete session?",
          description: (
            <span className="block space-y-2">
              <span className="block">
                <strong>{name ? `Session "${name}"` : "This session"}</strong>:
                permanently deleted; its terminal is stopped.
              </span>
              {worktreePath ? (
                <span className="block">
                  Worktree <code className="break-all">{worktreePath}</code>:
                  kept.
                </span>
              ) : null}
              {worktreePath && branchName ? (
                <span className="block">
                  Branch <code>{branchName}</code>: kept.
                </span>
              ) : null}
              <span className="block">Source folders and files: kept.</span>
              <span className="block">You get a few seconds to undo.</span>
            </span>
          ),
          confirmLabel: "Delete",
        }))
      )
        return;
      // #37: hide the row now, hold the real DELETE for the undo window. Undo
      // cancels the pending delete and refetches (the server never saw it);
      // the timeout executes it for real.
      undoableSessionDelete.schedule(
        `session:${sessionId}`,
        () => {
          deleteSession(sessionId).catch(() => {
            toast.error("Failed to delete session");
            queryClient.invalidateQueries({ queryKey: sessionKeys.list() });
          });
        },
        () =>
          queryClient.setQueryData<SessionsCache>(sessionKeys.list(), (old) =>
            removeSessionFromCache(old, sessionId)
          )
      );
      // Deleting the session you're LOOKING AT: move selection to the next one
      // so the pane doesn't render a ghost during the grace window (an Undo
      // simply restores the row; re-selecting it re-attaches).
      if (sessionId === activeSessionId) {
        const next = cached?.sessions.find((s) => s.id !== sessionId);
        if (next) onSelectSession(next.id);
      }
      toast(name ? `Deleted "${name}"` : "Session deleted", {
        duration: UNDO_DELAY_MS,
        action: {
          label: "Undo",
          onClick: () => {
            undoableSessionDelete.cancel(`session:${sessionId}`);
            queryClient.invalidateQueries({ queryKey: sessionKeys.list() });
          },
        },
      });
    },
    [confirm, deleteSession, queryClient, activeSessionId, onSelectSession]
  );

  const handleRenameSession = useCallback(
    async (sessionId: string, newName: string) => {
      await renameSession({ sessionId, newName });
    },
    [renameSession]
  );

  const handleForkSession = useCallback(
    async (sessionId: string) => {
      const forkedSession = await forkSession(sessionId);
      if (forkedSession) onSelectSession(forkedSession.id);
    },
    [forkSession, onSelectSession]
  );

  const handleMoveSessionToProject = useCallback(
    async (sessionId: string, projectId: string | null) => {
      try {
        // Filing never changes cwd: pass no workingDirectory so the session
        // keeps its exact working directory.
        await moveSessionToProject({ sessionId, projectId });
      } catch {
        toast.error("Failed to move session");
      }
    },
    [moveSessionToProject]
  );

  const handleDeleteProject = useCallback(
    async (projectId: string) => {
      if (
        !(await confirm({
          title: "Delete project?",
          description:
            "Only the project grouping is removed: its sessions become Unfiled. " +
            "Source folders, sessions, and worktrees are not deleted.",
          confirmLabel: "Delete",
        }))
      )
        return;
      await deleteProject(projectId);
    },
    [confirm, deleteProject]
  );

  const handleRenameProject = useCallback(
    async (projectId: string, newName: string) => {
      await renameProject({ projectId, newName });
    },
    [renameProject]
  );

  const deleteSessionsByIds = useCallback(
    async (sessionIds: string[]) => {
      let succeeded = 0;
      let failed = 0;

      await Promise.allSettled(
        sessionIds.map(async (sessionId) => {
          try {
            const response = await fetch(`/api/sessions/${sessionId}`, {
              method: "DELETE",
            });
            if (response.ok) {
              succeeded++;
            } else {
              failed++;
            }
          } catch (error) {
            console.error(`Failed to delete session ${sessionId}:`, error);
            failed++;
          }
        })
      );

      queryClient.invalidateQueries({ queryKey: sessionKeys.list() });
      return { succeeded, failed };
    },
    [queryClient]
  );

  // Bulk delete handler (confirmation lives in SelectionToolbar's dialog).
  const handleBulkDelete = useCallback(
    async (sessionIds: string[]) => {
      const count = sessionIds.length;
      const toastId = toast.loading(
        `Deleting ${count} session${count > 1 ? "s" : ""}...`
      );

      const { succeeded, failed } = await deleteSessionsByIds(sessionIds);

      if (failed === 0) {
        toast.success(
          `Deleted ${succeeded} session${succeeded > 1 ? "s" : ""}`,
          { id: toastId }
        );
      } else if (succeeded === 0) {
        toast.error(
          `Failed to delete ${failed} session${failed > 1 ? "s" : ""}`,
          { id: toastId }
        );
      } else {
        toast.warning(
          `Deleted ${succeeded}, failed ${failed} session${failed > 1 ? "s" : ""}`,
          { id: toastId }
        );
      }
    },
    [deleteSessionsByIds]
  );

  // Refresh handler
  const handleRefresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: sessionKeys.list() });
  }, [queryClient]);

  return {
    // Session handlers
    handleDeleteSession,
    handleRenameSession,
    handleForkSession,
    handleMoveSessionToProject,

    // Project handlers
    handleDeleteProject,
    handleRenameProject,

    // Bulk operations
    handleBulkDelete,
    handleRefresh,
  };
}
