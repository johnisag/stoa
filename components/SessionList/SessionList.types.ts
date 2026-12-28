import type { RateLimitState } from "@/lib/rate-limit";

export interface SessionStatus {
  sessionName: string;
  status: "idle" | "running" | "waiting" | "error" | "dead";
  lastLine?: string;
  /** Provider rate-limit state off the rendered screen (null/absent when not limited). */
  rateLimit?: RateLimitState | null;
  /** True when an actual prompt is on screen (vs a finished turn reading waiting). */
  hasPrompt?: boolean;
}

export interface SessionListProps {
  activeSessionId?: string;
  sessionStatuses?: Record<string, SessionStatus>;
  onSelect: (sessionId: string) => void;
  onOpenInTab?: (sessionId: string) => void;
  onNewSessionInProject?: (projectId: string) => void;
  onOpenTerminal?: (projectId: string) => void;
  /** Collapse the desktop sidebar, or close the phone drawer. */
  onCollapse?: () => void;
  /** The collapse button's name (default "Collapse sidebar"). */
  collapseLabel?: string;
  /** Optional disclosure attributes for the desktop Collapse sidebar button. */
  collapseAriaExpanded?: boolean;
  collapseAriaControls?: string;
  /** Open the New session dialog. */
  onNewSession?: () => void;
  /** Open the Ctrl/Cmd+K palette (fallback for Search when onOpenSearch is absent). */
  onQuickSwitch?: () => void;
  /** Primary destinations (also supplied via PrimaryNavProvider context). */
  onOpenSessions?: () => void;
  onOpenProjects?: () => void;
  onOpenTasks?: () => void;
  onOpenSearch?: () => void;
  onOpenFiles?: () => void;
  onOpenGit?: () => void;
}
