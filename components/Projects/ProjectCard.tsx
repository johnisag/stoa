"use client";

import { useState, useRef, useEffect } from "react";
import { cn } from "@/lib/utils";
import {
  ChevronRight,
  Folder,
  FolderOpen,
  MoreHorizontal,
  Settings,
  Plus,
  Trash2,
  Pencil,
  Terminal,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { Project } from "@/lib/projects";

interface ProjectCardProps {
  project: Project;
  expanded?: boolean;
  /** Id of the collapsible session panel this card's disclosure controls. */
  contentId?: string;
  sessionCount: number;
  onToggleExpanded?: (expanded: boolean) => void;
  onEdit?: () => void;
  onNewSession?: () => void;
  onOpenTerminal?: () => void;
  onDelete?: () => void;
  onRename?: (newName: string) => void;
}

export function ProjectCard({
  project,
  expanded = true,
  contentId,
  sessionCount,
  onToggleExpanded,
  onEdit,
  onNewSession,
  onOpenTerminal,
  onDelete,
  onRename,
}: ProjectCardProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState(project.name);
  const inputRef = useRef<HTMLInputElement>(null);
  const justStartedEditingRef = useRef(false);

  const summary = `${project.name} · ${sessionCount} ${sessionCount === 1 ? "session" : "sessions"}`;
  const hasActions =
    onEdit || onNewSession || onOpenTerminal || onDelete || onRename;

  useEffect(() => {
    if (isEditing && inputRef.current) {
      const input = inputRef.current;
      // Mark that we just started editing to ignore immediate blur
      justStartedEditingRef.current = true;
      // Small timeout to ensure input is fully mounted
      setTimeout(() => {
        input.focus();
        input.select();
        // Clear the flag after focus is established
        setTimeout(() => {
          justStartedEditingRef.current = false;
        }, 100);
      }, 0);
    }
  }, [isEditing]);

  const handleRename = () => {
    // Ignore blur events that happen immediately after starting to edit
    if (justStartedEditingRef.current) return;

    if (editName.trim() && editName !== project.name && onRename) {
      onRename(editName.trim());
    }
    setIsEditing(false);
  };

  // A closing menu hands focus back (Actions to its trigger, the context menu to what had it
  // before) after the rename input took it; while renaming, both leave focus where it is.
  const keepRenameFocus = (e: Event) => {
    if (isEditing) e.preventDefault();
  };

  const handleClick = () => {
    if (isEditing) return;
    onToggleExpanded?.(!expanded);
  };

  const renderMenuItems = (isContextMenu: boolean) => {
    const MenuItem = isContextMenu ? ContextMenuItem : DropdownMenuItem;
    const MenuSeparator = isContextMenu
      ? ContextMenuSeparator
      : DropdownMenuSeparator;

    return (
      <>
        {onNewSession && (
          <MenuItem onClick={() => onNewSession()}>
            <Plus className="mr-2 h-3 w-3" />
            New session
          </MenuItem>
        )}
        {onOpenTerminal && (
          <MenuItem onClick={() => onOpenTerminal()}>
            <Terminal className="mr-2 h-3 w-3" />
            Open terminal
          </MenuItem>
        )}
        {onEdit && (
          <MenuItem onClick={() => onEdit()}>
            <Settings className="mr-2 h-3 w-3" />
            Project settings
          </MenuItem>
        )}
        {onRename && (
          <MenuItem onClick={() => setIsEditing(true)}>
            <Pencil className="mr-2 h-3 w-3" />
            Rename
          </MenuItem>
        )}
        {onDelete && (
          <>
            <MenuSeparator />
            <MenuItem
              onClick={() => onDelete()}
              className="text-status-error focus:text-status-error"
            >
              <Trash2 className="mr-2 h-3 w-3" />
              Delete project
            </MenuItem>
          </>
        )}
      </>
    );
  };

  // A project group header: chevron + folder + name toggle the session group.
  // The click handler sits on the button only: on the row too, one click would
  // toggle twice.
  const cardContent = (
    <div className="group flex h-11 w-full items-center gap-1 rounded-md px-2 md:h-7">
      {isEditing ? (
        <input
          ref={inputRef}
          type="text"
          aria-label="Project name"
          value={editName}
          onChange={(e) => setEditName(e.target.value)}
          onBlur={handleRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleRename();
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              setEditName(project.name);
              setIsEditing(false);
            }
          }}
          onClick={(e) => e.stopPropagation()}
          className="bg-background ring-ring/60 h-6 min-w-0 flex-1 rounded-sm px-1 text-sm ring-1 outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={handleClick}
          aria-expanded={expanded}
          aria-controls={contentId}
          title={summary}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/60 flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md text-left text-sm font-medium transition-colors outline-none focus-visible:ring-2"
        >
          <ChevronRight
            className={cn(
              "text-muted-foreground h-3.5 w-3.5 shrink-0 transition-transform duration-200",
              expanded ? "rotate-90" : ""
            )}
          />
          {expanded ? (
            <FolderOpen className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
          ) : (
            <Folder className="text-muted-foreground h-3.5 w-3.5 shrink-0" />
          )}
          {/* Project name at text-sm like other menu labels, medium weight + folder icon to read as a group. */}
          <span className="text-foreground min-w-0 flex-1 truncate text-sm">
            {project.name}
          </span>
          {/* The count shows only while collapsed; the title reads it out. */}
          {!expanded && (
            <span
              aria-hidden="true"
              className="text-muted-foreground shrink-0 text-xs tabular-nums"
            >
              {sessionCount}
            </span>
          )}
        </button>
      )}

      {/* Actions menu */}
      {hasActions && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              aria-label="Project actions"
              data-project-actions=""
              className="text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring/60 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md transition-[color,background-color,opacity] outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 md:pointer-coarse:opacity-100"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            onClick={(e) => e.stopPropagation()}
            onCloseAutoFocus={keepRenameFocus}
          >
            {renderMenuItems(false)}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );

  // Wrap with context menu if actions are available
  if (hasActions) {
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>{cardContent}</ContextMenuTrigger>
        <ContextMenuContent onCloseAutoFocus={keepRenameFocus}>
          {renderMenuItems(true)}
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  return cardContent;
}
