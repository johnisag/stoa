import type { ProjectWithDevServers } from "@/lib/projects";
import { getProvider } from "@/lib/providers";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// Select value for folder-derived projects: projects are registered from their
// working folder, never created inline. "auto" cannot collide with a project id.
const AUTO_PROJECT_VALUE = "auto";

interface ProjectSelectorProps {
  projects: ProjectWithDevServers[];
  projectId: string | null;
  onProjectChange: (projectId: string | null) => void;
  workingDirectory: string;
}

export function ProjectSelector({
  projects,
  projectId,
  onProjectChange,
  workingDirectory,
}: ProjectSelectorProps) {
  const selectedProject = projects.find((p) => p.id === projectId);

  return (
    <div className="space-y-2">
      <label className="text-sm font-medium">Project</label>
      <Select
        value={selectedProject ? selectedProject.id : AUTO_PROJECT_VALUE}
        // Inside a form Radix also reports "" when the value changes to an id
        // with no rendered option. No item has that value, so ignore it — ""
        // is never a menu choice.
        onValueChange={(v) => {
          if (!v) return;
          onProjectChange(v === AUTO_PROJECT_VALUE ? null : v);
        }}
      >
        <SelectTrigger className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={AUTO_PROJECT_VALUE}>
            Automatic (from working folder)
          </SelectItem>
          {projects.map((project) => (
            <SelectItem key={project.id} value={project.id}>
              {project.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {/* wrap-anywhere: a long path has no break points, and without one it sets the
          dialog's minimum width, which pushed the phone sheet off the screen. */}
      {selectedProject ? (
        <p className="text-muted-foreground text-xs wrap-anywhere">
          Project folder: {selectedProject.working_directory} · default agent{" "}
          {getProvider(selectedProject.agent_type).id}
        </p>
      ) : (
        <p className="text-muted-foreground text-xs wrap-anywhere">
          {workingDirectory && workingDirectory !== "~"
            ? `Project set automatically from folder: ${workingDirectory}`
            : "Project set automatically from the working folder"}
        </p>
      )}
    </div>
  );
}
