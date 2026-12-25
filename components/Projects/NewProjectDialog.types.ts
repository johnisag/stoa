export const CLONE_STEP = {
  IDLE: "idle",
  CLONING: "cloning",
  CREATING: "creating",
  DONE: "done",
} as const;

export type CloneStep = (typeof CLONE_STEP)[keyof typeof CLONE_STEP];

export interface NewProjectDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (projectId: string) => void;
}

export const RECENT_DIRS_KEY = "stoa:recentDirectories";
export const MAX_RECENT_DIRS = 5;

export function extractRepoName(url: string): string | null {
  const match = url.match(
    /(?:github\.com[/:][\w.-]+\/([\w.-]+?)(?:\.git)?|^([\w.-]+)\.git)$/
  );
  return match ? match[1] || match[2] || null : null;
}
