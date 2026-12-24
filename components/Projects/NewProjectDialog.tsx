"use client";

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Link, GitBranch, FolderPlus, Check } from "lucide-react";
import { useNewProjectForm } from "./hooks/useNewProjectForm";
import type { NewProjectDialogProps } from "./NewProjectDialog.types";
import { CLONE_STEP } from "./NewProjectDialog.types";
import { DirectoryField } from "./DirectoryField";
import {
  CreatingOverlay,
  type StepConfig,
} from "@/components/NewSessionDialog/CreatingOverlay";

const cloneSteps: StepConfig[] = [
  { id: CLONE_STEP.CLONING, label: "Cloning repository", icon: GitBranch },
  { id: CLONE_STEP.CREATING, label: "Creating project", icon: FolderPlus },
  { id: CLONE_STEP.DONE, label: "Done", icon: Check },
];

export function NewProjectDialog({
  open,
  onClose,
  onCreated,
}: NewProjectDialogProps) {
  const form = useNewProjectForm(onClose, onCreated);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && form.handleClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        {form.isCloning && (
          <CreatingOverlay
            isWorktree={false}
            step={form.cloneStep}
            steps={cloneSteps}
            hint="This may take a moment depending on the repository size"
          />
        )}
        <DialogHeader>
          <DialogTitle>Clone from GitHub</DialogTitle>
        </DialogHeader>

        <form onSubmit={form.handleSubmit} className="space-y-4">
          {/* GitHub URL */}
          <div className="space-y-2">
            <label className="text-sm font-medium">Repository URL</label>
            <div className="relative">
              <Input
                value={form.githubUrl}
                onChange={(e) => form.handleGithubUrlChange(e.target.value)}
                placeholder="https://github.com/user/repo"
                autoFocus
              />
              <Link className="text-muted-foreground absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2" />
            </div>
          </div>

          {/* Project Name */}
          <div className="space-y-2">
            <label className="text-sm font-medium">
              Project Name
              <span className="text-muted-foreground ml-1 font-normal">
                (optional, derived from URL)
              </span>
            </label>
            <Input
              value={form.name}
              onChange={(e) => form.setName(e.target.value)}
              placeholder="auto-detected from URL"
            />
          </div>

          {/* Destination directory */}
          <DirectoryField
            label="Clone Into"
            value={form.workingDirectory}
            onChange={form.setWorkingDirectory}
            checkingDir={form.checkingDir}
            isGitRepo={form.isGitRepo}
            recentDirs={form.recentDirs}
          />

          {form.error && <p className="text-sm text-red-500">{form.error}</p>}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={form.handleClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={form.isPending || form.isCloning}>
              {form.isCloning
                ? "Cloning..."
                : form.isPending
                  ? "Creating..."
                  : "Clone & Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
