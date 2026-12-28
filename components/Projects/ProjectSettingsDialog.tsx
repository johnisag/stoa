"use client";

import { useState, useEffect } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FolderOpen, Loader2 } from "lucide-react";
import { FolderPicker } from "@/components/FolderPicker";
import { useUpdateProject } from "@/data/projects";
import { useDialogOpenerFocus } from "@/hooks/useDialogOpenerFocus";
import { baseName } from "@/lib/path-display";
import type { Project } from "@/lib/projects";

interface ProjectSettingsDialogProps {
  project: Project | null;
  open: boolean;
  onClose: () => void;
  onSave: () => void;
}

export function ProjectSettingsDialog({
  project,
  open,
  onClose,
  onSave,
}: ProjectSettingsDialogProps) {
  const [name, setName] = useState("");
  const [directory, setDirectory] = useState("");
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateProject = useUpdateProject();
  const onCloseAutoFocus = useDialogOpenerFocus(open);

  // Initialize form when project changes
  useEffect(() => {
    if (project) {
      setName(project.name ?? "");
      setDirectory(project.directory ?? "");
    }
    setError(null);
    setShowFolderPicker(false);
  }, [project]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project) return;
    setError(null);

    const trimmedName = (name ?? "").trim();
    const trimmedDirectory = (directory ?? "").trim();
    if (!trimmedName) {
      setError("Project name is required");
      return;
    }
    if (!trimmedDirectory) {
      setError("Folder is required");
      return;
    }

    try {
      await updateProject.mutateAsync({
        projectId: project.id,
        name: trimmedName,
        directory: trimmedDirectory,
      });
      handleClose();
      onSave();
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : "Failed to update project"
      );
    }
  };

  const handleClose = () => {
    setError(null);
    setShowFolderPicker(false);
    onClose();
  };

  if (!project) return null;

  return (
    <>
      <Dialog
        open={open && !showFolderPicker}
        onOpenChange={(o) => !o && handleClose()}
      >
        <DialogContent
          className="max-h-[90vh] max-w-lg overflow-y-auto"
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <DialogHeader>
            <DialogTitle>Project Settings</DialogTitle>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <label
                htmlFor="project-settings-name"
                className="text-sm font-medium"
              >
                Project Name
              </label>
              <Input
                id="project-settings-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="my-awesome-project"
              />
            </div>

            <div className="space-y-2">
              <label
                htmlFor="project-settings-directory"
                className="text-sm font-medium"
              >
                Folder
              </label>
              <div className="flex gap-2">
                <Input
                  id="project-settings-directory"
                  value={directory}
                  onChange={(e) => setDirectory(e.target.value)}
                  placeholder="~/projects/my-app"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label="Browse project folder"
                  title="Browse folders"
                  onClick={() => setShowFolderPicker(true)}
                >
                  <FolderOpen className="h-4 w-4" />
                </Button>
              </div>
              <p className="text-muted-foreground text-xs">
                Grouping only: changing or removing this project never moves or
                deletes sessions or folders. Sessions without a project appear
                under Unfiled sessions.
              </p>
            </div>

            {error && (
              <p role="alert" className="text-sm text-red-500">
                {error}
              </p>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={handleClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={updateProject.isPending}>
                {updateProject.isPending ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : null}
                {updateProject.isPending ? "Saving..." : "Save Changes"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {showFolderPicker && (
        <FolderPicker
          initialPath={directory || "~"}
          onSelect={(path) => {
            setDirectory(path);
            setName((prev) => prev.trim() || baseName(path));
            setShowFolderPicker(false);
          }}
          onClose={() => setShowFolderPicker(false)}
        />
      )}
    </>
  );
}
