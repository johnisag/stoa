import type { AgentType } from "@/lib/providers";
import type { ProjectWithDevServers } from "@/lib/projects";

// LocalStorage keys
export const SKIP_PERMISSIONS_KEY = "stoa:skipPermissions";
export const AGENT_TYPE_KEY = "stoa:defaultAgentType";
export const RECENT_DIRS_KEY = "stoa:recentDirectories";
export const USE_TMUX_KEY = "stoa:useTmux";
export const MAX_RECENT_DIRS = 5;

// Random feature name generator
const ADJECTIVES = [
  "swift",
  "blue",
  "bright",
  "calm",
  "cool",
  "dark",
  "fast",
  "gold",
  "green",
  "happy",
  "iron",
  "jade",
  "keen",
  "light",
  "loud",
  "mint",
  "neat",
  "nice",
  "pink",
  "pure",
  "quick",
  "red",
  "sage",
  "sharp",
  "slim",
  "soft",
  "warm",
];

const NOUNS = [
  "falcon",
  "river",
  "storm",
  "tiger",
  "wave",
  "cloud",
  "flame",
  "forest",
  "garden",
  "harbor",
  "island",
  "jungle",
  "lake",
  "meadow",
  "ocean",
  "peak",
  "phoenix",
  "rain",
  "shadow",
  "spark",
  "star",
  "stone",
  "sun",
  "thunder",
  "tree",
  "valley",
  "wind",
  "wolf",
];

export function generateFeatureName(): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  return `${adj}-${noun}`;
}

// An existing worktree offered for "attach" at New Session.
export interface ExistingWorktree {
  path: string;
  branch: string;
  head: string;
  isStoa: boolean;
  attached: boolean;
}

// A git repo discovered UNDER a non-git root (the multi-repo workspace case).
export interface SubRepo {
  path: string;
  name: string;
  depth: number;
}

// Git info from API
export interface GitInfo {
  isGitRepo: boolean;
  branches: string[];
  defaultBranch: string | null;
  currentBranch: string | null;
  worktrees?: ExistingWorktree[];
  /** Sibling git repos found ≤2 levels under a NON-git root — offer a workspace. */
  subRepos?: SubRepo[];
}

// Agent type options
export const AGENT_OPTIONS: {
  value: AgentType;
  label: string;
  description: string;
}[] = [
  { value: "claude", label: "Claude Code", description: "Anthropic's CLI" },
  { value: "codex", label: "Codex", description: "OpenAI's CLI" },
  {
    value: "hermes",
    label: "Hermes Agent",
    description: "Nous Research harness",
  },
  {
    value: "kilo",
    label: "Kilo Code",
    description: "Kilo Code — open-source agentic CLI",
  },
  {
    value: "kimi",
    label: "Kimi Code",
    description: "Kimi Code — Moonshot AI's coding agent",
  },
  {
    value: "prime",
    label: "Prime Agent",
    description: "Prime Agent — PrimeIntellect self-improving RLM agent",
  },
  {
    value: "opencode",
    label: "OpenCode",
    description: "OpenCode — Anomaly open-source coding agent",
  },
  {
    value: "freehand",
    label: "FreeHand",
    description: "FreeHand — Microsoft's minimal agent harness",
  },
  {
    value: "cline",
    label: "Cline",
    description: "Cline — open-source autonomous coding agent",
  },
];

// Props for main dialog
export interface NewSessionDialogProps {
  open: boolean;
  projects: ProjectWithDevServers[];
  selectedProjectId?: string;
  /** #17: seed the Initial Prompt field when the dialog opens (a shared
   *  text/URL from the Web Share Target redirect). */
  promptSeed?: string | null;
  onClose: () => void;
  onCreated: (sessionId: string) => void;
  onCreateProject?: (
    name: string,
    workingDirectory: string,
    agentType: AgentType
  ) => Promise<string | null>;
}

// Form state
export interface NewSessionFormState {
  name: string;
  workingDirectory: string;
  projectId: string | null;
  agentType: AgentType;
  skipPermissions: boolean;
  useTmux: boolean;
  initialPrompt: string;
  // Worktree
  useWorktree: boolean;
  featureName: string;
  baseBranch: string;
  // Git
  gitInfo: GitInfo | null;
  checkingGit: boolean;
  // UI
  showNewProject: boolean;
  newProjectName: string;
  creatingProject: boolean;
  advancedOpen: boolean;
  // Submission
  isLoading: boolean;
  error: string | null;
  // Recent
  recentDirs: string[];
}
