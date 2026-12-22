"use client";

import {
  ArrowLeft,
  CircleDot,
  HelpCircle,
  MoreHorizontal,
  Play,
  Redo2,
  Sparkles,
  Undo2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/**
 * The designer's single top bar (workflows.md 6.1): Back, workflow name, save
 * state, Undo, Redo, "Generate from specs", "Validate", "Start", and ONE help
 * affordance — plus one overflow menu for everything else (save/save-copy/
 * delete/tidy/import/paste/export/copy-JSON/history/shortcuts). Presentational:
 * every action arrives as a callback; the overflow content arrives as a slot.
 * Wraps (not scrolls) at 320px; labels hide on phones while icons keep 44px
 * touch targets via the shared Button sizes (UI-007).
 */
export function WorkflowTopBar({
  name,
  dirty,
  saving,
  saved,
  canUndo,
  canRedo,
  canValidate,
  canStart,
  generating,
  onNameChange,
  onNameCommit,
  onBack,
  onUndo,
  onRedo,
  onGenerate,
  onValidate,
  onStart,
  onHelp,
  menu,
}: {
  /** Live workflow name (edited inline here, committed on blur). */
  name: string;
  dirty: boolean;
  saving: boolean;
  /** A saved row is loaded (false = an unsaved new draft). */
  saved: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canValidate: boolean;
  canStart: boolean;
  /** A generation is in flight — Generate is disabled (WF-021). */
  generating: boolean;
  onNameChange: (name: string) => void;
  onNameCommit: () => void;
  onBack: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onGenerate: () => void;
  onValidate: () => void;
  onStart: () => void;
  onHelp: () => void;
  /** The ONE overflow menu's items, rendered inside the ⋯ dropdown. */
  menu: React.ReactNode;
}) {
  return (
    <div className="flex flex-shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1.5">
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        aria-label="Back to saved workflows"
        title="Back to saved workflows"
        onClick={onBack}
      >
        <ArrowLeft className="h-3.5 w-3.5" />
      </Button>

      <label className="min-w-0 flex-1 basis-40 sm:basis-52">
        <span className="sr-only">Workflow name</span>
        <input
          value={name}
          maxLength={120}
          onChange={(e) => onNameChange(e.target.value)}
          onBlur={onNameCommit}
          placeholder="Name this workflow"
          aria-label="Workflow name"
          className="placeholder:text-muted-foreground hover:bg-accent/50 focus:bg-accent/50 h-8 w-full truncate rounded border-none bg-transparent px-1 text-sm font-medium outline-none"
        />
      </label>

      {/* Save state: quiet until unsaved (UI-003 — status color only for state). */}
      <span
        className="text-muted-foreground flex flex-shrink-0 items-center gap-1 text-xs"
        aria-live="polite"
      >
        {saving ? (
          "Saving…"
        ) : dirty ? (
          <>
            <CircleDot className="h-3.5 w-3.5 text-amber-500" aria-hidden />
            <span className="hidden md:inline">Unsaved</span>
            <span className="sr-only">Unsaved changes</span>
          </>
        ) : (
          <>
            <span
              className="bg-muted-foreground/40 h-2 w-2 rounded-full"
              aria-hidden
            />
            <span className="hidden md:inline">{saved ? "Saved" : "New"}</span>
            <span className="sr-only">
              {saved ? "All changes saved" : "Not saved yet"}
            </span>
          </>
        )}
      </span>

      <span className="bg-border mx-0.5 hidden h-5 w-px sm:block" aria-hidden />

      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        aria-label="Undo"
        title="Undo"
        disabled={!canUndo}
        onClick={onUndo}
      >
        <Undo2 className="h-3.5 w-3.5" />
      </Button>
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        aria-label="Redo"
        title="Redo"
        disabled={!canRedo}
        onClick={onRedo}
      >
        <Redo2 className="h-3.5 w-3.5" />
      </Button>

      <span className="bg-border mx-0.5 hidden h-5 w-px sm:block" aria-hidden />

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onGenerate}
        disabled={generating}
        aria-label="Generate from specs"
        title={
          generating
            ? "A generation is already running"
            : "Generate a draft from specification files"
        }
      >
        <Sparkles className="mr-1.5 h-3.5 w-3.5" />
        <span className="hidden sm:inline">Generate from specs</span>
        <span className="sm:hidden">Generate</span>
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onValidate}
        disabled={!canValidate}
        title="Validate the graph and list any errors"
      >
        Validate
      </Button>
      <Button
        type="button"
        size="sm"
        onClick={onStart}
        disabled={!canStart}
        title="Start — review and run the saved revision"
      >
        <Play className="mr-1.5 h-3.5 w-3.5" />
        Start
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="How Workflows work"
        title="How Workflows work"
        onClick={onHelp}
      >
        <HelpCircle className="h-4 w-4" />
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="More actions"
            title="More actions"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="max-h-80 w-56 overflow-y-auto"
        >
          {menu}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
