"use client";

import type { ComponentType } from "react";
import { ThemeDialog } from "@/components/ThemeDialog";
import { WorktreesDialog } from "@/components/Worktrees/WorktreesButton";
import type { LocalDialogId } from "./settings-menu";

type LocalDialog = ComponentType<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Passed to the dialog's DialogContent. Radix runs it once the closed
   *  dialog has unmounted and stopped hiding the rest of the app. */
  onCloseAutoFocus?: (event: Event) => void;
}>;

/** Retained settings utilities (Theme and Worktrees; never primary nav items). */
export const LOCAL_DIALOGS: Record<LocalDialogId, LocalDialog> = {
  theme: ThemeDialog,
  worktrees: WorktreesDialog,
};

export function LocalDialogHost({
  id,
  onClose,
  onCloseAutoFocus,
}: {
  id: LocalDialogId | null;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const entries = Object.entries(LOCAL_DIALOGS) as [
    LocalDialogId,
    LocalDialog,
  ][];
  return (
    <>
      {entries.map(([key, Dialog]) => (
        <Dialog
          key={key}
          open={id === key}
          onOpenChange={(open) => {
            if (!open) onClose();
          }}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      ))}
    </>
  );
}
