"use client";

import type { ComponentType } from "react";
import { AgentsDialog } from "@/components/Agents/AgentsDialog";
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

/**
 * Dialogs whose open state lives in the component that opens them (the Settings
 * & tools menu, the quick switcher), so no view or page state is needed for them
 * (contract D21). A menu item or palette command for an id shows only once the
 * id is registered here.
 */
export const LOCAL_DIALOGS: Partial<Record<LocalDialogId, LocalDialog>> = {
  theme: ThemeDialog,
  worktrees: WorktreesDialog,
  agents: AgentsDialog,
};

export function hasLocalDialog(id: LocalDialogId): boolean {
  return Object.prototype.hasOwnProperty.call(LOCAL_DIALOGS, id);
}

/**
 * Renders every registered dialog, each with open={id === its key}, so a closing
 * dialog keeps its exit animation. Calls onClose when the open one asks to close.
 * The caller decides where focus goes, in onCloseAutoFocus.
 */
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
