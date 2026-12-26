import type { Session } from "@/lib/db";
import type { SearchProject, SearchTab, SearchTask } from "./search-utils";

/**
 * Called with a verified ABSOLUTE file path inside the selected search root and
 * a 1-based line number. Wire this to Pane's file editor open action (e.g.
 * `fileOpenActions.requestOpen(path, line)` or `fileEditor.openFile(path, line)`).
 */
export type OpenFileCallback = (path: string, line: number) => void;

export interface SearchViewProps {
  /** Sessions for the Sessions tab and root choices. */
  sessions?: Session[];
  /** Projects for the Projects tab and root choices. */
  projects?: SearchProject[];
  /** Scheduled tasks for the Tasks tab (e.g. flattenSchedulePages output). */
  tasks?: SearchTask[];
  /** Initial approved root directory (project, session cwd, or worktree). */
  initialRootPath?: string;
  /** Preselect the root of this project when `initialRootPath` is not given. */
  selectedProjectId?: string | null;
  /** Preselect the root of this session when `initialRootPath` is not given. */
  selectedSessionId?: string | null;
  /** Initial scope tab (default "content"). */
  initialTab?: SearchTab;
  /** Initial query text. */
  initialQuery?: string;
  /** Open a file at a line in Pane (or a caller-provided editor). */
  onOpenFile?: OpenFileCallback;
  /** Open a session in Pane. */
  onOpenSession?: (sessionId: string) => void;
  /** Open the Projects view (optionally deep-linking the project). */
  onOpenProject?: (projectId: string) => void;
  /** Open the Tasks view focused on a task (see lib/tasks-intake.ts). */
  onOpenTask?: (taskId: string) => void;
  /** Optional close affordance (used when hosted on mobile / in a pane). */
  onClose?: () => void;
}
