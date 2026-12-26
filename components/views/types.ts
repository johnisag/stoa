import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";
import type { TabData, ViewKind } from "@/lib/panes";
import type { RateLimitState } from "@/lib/rate-limit";

export interface SessionStatus {
  sessionName: string;
  status: "idle" | "running" | "waiting" | "error" | "dead";
  lastLine?: string;
  claudeSessionId?: string | null;
  /** Provider rate-limit state (null/absent when not limited). */
  rateLimit?: RateLimitState | null;
  /** True when an ACTUAL prompt is on screen (vs a finished turn that also reads
   * "waiting") — drives the "needs input" vs "ready" notification, not buttons. */
  hasPrompt?: boolean;
  /** #19 verify badge: the last turn-boundary verify verdict for this session
   * (running/pass/fail/error), when it ran, and a short failing-output head. */
  verifyStatus?: string | null;
  verifyRanAt?: string | null;
  verifyOutput?: string | null;
  /**
   * The session's LIVE working directory as reported by the status poll (the
   * backend's pane path, sandbox-checked server-side). Null when unknown or
   * unchanged — consumers fall back to the session's stored working_directory.
   */
  cwd?: string | null;
}

export interface ViewProps {
  sessions: Session[];
  projects: Project[];
  sessionStatuses: Record<string, SessionStatus>;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  activeSession: Session | undefined;
  focusedActiveTab: TabData | null;

  // Dialogs
  showNewSessionDialog: boolean;
  setShowNewSessionDialog: (show: boolean) => void;
  newSessionProjectId: string | null;
  showQuickSwitcher: boolean;
  setShowQuickSwitcher: (show: boolean) => void;

  // Primary destinations (internal IDs in lib/panes.ts)
  onOpenTasks: () => void;
  onOpenProjects: () => void;
  onOpenSessions?: () => void;
  onOpenSearch?: () => void;
  onOpenFiles?: () => void;
  onOpenGit?: () => void;
  onOpenView?: (view: ViewKind) => void;

  onShowShortcuts: () => void;
  onShowGuide: () => void;

  // Handlers
  attachToSession: (session: Session) => void;
  openSessionInNewTab: (session: Session) => void;
  handleNewSessionInProject: (projectId: string) => void;
  handleOpenTerminal: (projectId: string) => void;
  handleSessionCreated: (sessionId: string) => Promise<void>;

  // Pane
  renderPane: (paneId: string) => React.ReactNode;
}
