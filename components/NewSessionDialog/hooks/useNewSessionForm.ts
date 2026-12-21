import { useState, useEffect, useCallback, useRef } from "react";
import {
  dialogAutoApprove,
  getProvider,
  getProviderDefinition,
  type AgentType,
} from "@/lib/providers";
import {
  resolveModelForAgent,
  getDefaultModelForAgent,
  nextModelOnAgentChange,
} from "@/lib/model-catalog";
import type { ProjectWithDevServers } from "@/lib/projects";
import { findProjectForDirectory } from "@/lib/project-folder";
import { setPendingPrompt } from "@/stores/initialPrompt";
import { useCreateSession } from "@/data/sessions";
import { useHomePath } from "@/hooks/useHomePath";
import {
  type GitInfo,
  SKIP_PERMISSIONS_KEY,
  AGENT_TYPE_KEY,
  RECENT_DIRS_KEY,
  USE_TMUX_KEY,
  MAX_RECENT_DIRS,
  AGENT_OPTIONS,
  generateFeatureName,
} from "../NewSessionDialog.types";
import { isNewSessionWorktreeSelectionValid } from "../worktree-validation";
import { launchPromptForAgent } from "@/lib/provider-availability";
import {
  DEFAULT_SETTINGS_FILE,
  isDefaultSettingsFile,
} from "@/lib/settings-file";

interface UseNewSessionFormOptions {
  open: boolean;
  projects: ProjectWithDevServers[];
  selectedProjectId?: string;
  onCreated: (sessionId: string) => void;
  onClose: () => void;
  onCreateProject?: (
    name: string,
    workingDirectory: string,
    agentType: AgentType
  ) => Promise<string | null>;
}

export function useNewSessionForm({
  open,
  projects,
  selectedProjectId,
  onCreated,
  onClose,
  onCreateProject,
}: UseNewSessionFormOptions) {
  // React Query mutation
  const createSession = useCreateSession();
  const { homePath } = useHomePath();

  // Form state
  const [name, setName] = useState("");
  const [workingDirectory, setWorkingDirectoryRaw] = useState("~");
  // A pasted path often carries surrounding spaces, which the server would
  // treat as part of the folder name.
  const trimmedDirectory = workingDirectory.trim() || "~";
  const [projectId, setProjectId] = useState<string | null>(null);
  const [agentType, setAgentType] = useState<AgentType>("claude");
  // Per-session model. Defaults from the selected project / agent; the picker
  // overrides it. Blank selects Stoa's provider default when one exists (Hermes
  // is explicitly `kimi-k3`), otherwise the provider's configured default.
  const [model, setModelState] = useState<string>(() =>
    getDefaultModelForAgent("claude")
  );
  // The model the user picked, or null while `model` follows the default.
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  // Claude Code's `--settings <file>` (a name in ~/.claude). Deliberately NOT
  // persisted: a new session must never start on another provider unasked.
  const [settingsFile, setSettingsFile] = useState(DEFAULT_SETTINGS_FILE);
  // A settings file other than the default decides the model too, so the model
  // picker steps aside for it.
  const customSettingsFile =
    agentType === "claude" &&
    settingsFile.trim() !== "" &&
    !isDefaultSettingsFile(settingsFile);
  const [skipPermissions, setSkipPermissions] = useState(false);
  // Conductor: writes the orchestration MCP into the session so it can
  // spawn_worker. Plain toggle (no persistence, unlike skipPermissions).
  const [enableOrchestration, setEnableOrchestration] = useState(false);
  const [useTmux, setUseTmux] = useState(true);
  const [initialPrompt, setInitialPrompt] = useState("");
  // #21: lifetime USD budget cap as raw input text ("" = no budget).
  const [budgetUsd, setBudgetUsd] = useState("");

  // Worktree state
  const [useWorktree, setUseWorktree] = useState(false);
  // "new" = create a worktree+branch; "existing" = attach to a worktree already
  // on disk (recover a deleted session's work).
  const [worktreeMode, setWorktreeMode] = useState<"new" | "existing">("new");
  const [featureName, setFeatureName] = useState("");
  const [baseBranch, setBaseBranch] = useState("main");
  const [existingWorktreePath, setExistingWorktreePath] = useState("");
  const [existingWorktreeBranch, setExistingWorktreeBranch] = useState("");
  const setExistingWorktree = (path: string, branch: string) => {
    setExistingWorktreePath(path);
    setExistingWorktreeBranch(branch);
  };
  const [gitInfo, setGitInfo] = useState<GitInfo | null>(null);
  const [checkingGit, setCheckingGit] = useState(false);
  // Multi-repo workspace: which discovered sub-repos (by path) to spin a worktree
  // for. Active only when the chosen root is NOT a git repo but holds sub-repos.
  const [selectedSubRepos, setSelectedSubRepos] = useState<string[]>([]);
  const toggleSubRepo = useCallback((repoPath: string) => {
    setSelectedSubRepos((prev) =>
      prev.includes(repoPath)
        ? prev.filter((p) => p !== repoPath)
        : [...prev, repoPath]
    );
  }, []);

  // UI state
  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showDirectoryPicker, setShowDirectoryPicker] = useState(false);

  // Creation step for loading overlay
  const [creationStep, setCreationStep] = useState<
    "creating" | "worktree" | "setup" | "done"
  >("creating");

  // Recent directories
  const [recentDirs, setRecentDirs] = useState<string[]>([]);

  // The selected project's default model — the per-session model's starting point.
  const defaultModel = resolveModelForAgent(
    agentType,
    projects.find((p) => p.id === projectId)?.default_model
  );

  // The model follows the agent/project default until the user picks one. A
  // pick survives edits to the working folder, which can change the project;
  // choosing an agent, choosing a project from the menu, or closing the dialog
  // returns to the default.
  useEffect(() => {
    setModelState(pickedModel ?? defaultModel);
  }, [agentType, defaultModel, pickedModel]);

  const setModel = useCallback((value: string) => {
    setPickedModel(value);
    setModelState(value);
  }, []);

  // Check if working directory is a git repo
  const checkGitRepo = useCallback(async (path: string) => {
    setWorktreeMode("new");
    setExistingWorktreePath("");
    setExistingWorktreeBranch("");
    if (!path || path === "~") {
      setGitInfo(null);
      setUseWorktree(false);
      setFeatureName("");
      return;
    }

    setCheckingGit(true);
    try {
      const res = await fetch("/api/git/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || "Failed to check git repository");
      }
      setGitInfo(data);
      if (data.defaultBranch) {
        setBaseBranch(data.defaultBranch);
      }
      setSelectedSubRepos([]); // reset selection whenever the directory changes
      if (data.isGitRepo) {
        setUseWorktree(true);
        setFeatureName(generateFeatureName());
      } else if (Array.isArray(data.subRepos) && data.subRepos.length > 0) {
        // A non-git root holding sibling repos → a multi-repo workspace. Seed a
        // feature name (used for every repo's branch); the user picks the repos.
        setUseWorktree(false);
        setFeatureName(generateFeatureName());
      } else {
        setUseWorktree(false);
        setFeatureName("");
      }
    } catch {
      setGitInfo(null);
      setUseWorktree(false);
      setFeatureName("");
      setSelectedSubRepos([]);
    } finally {
      setCheckingGit(false);
    }
  }, []);

  // Debounce git check
  useEffect(() => {
    const timer = setTimeout(() => {
      checkGitRepo(trimmedDirectory);
    }, 500);
    return () => clearTimeout(timer);
  }, [workingDirectory, trimmedDirectory, checkGitRepo]);

  // Load preferences from localStorage
  useEffect(() => {
    const savedSkipPerms = localStorage.getItem(SKIP_PERMISSIONS_KEY);
    if (savedSkipPerms !== null) {
      setSkipPermissions(savedSkipPerms === "true");
    }
    const savedAgentType = localStorage.getItem(AGENT_TYPE_KEY);
    if (
      savedAgentType &&
      AGENT_OPTIONS.some((opt) => opt.value === savedAgentType)
    ) {
      setAgentType(savedAgentType as AgentType);
    }
    const savedUseTmux = localStorage.getItem(USE_TMUX_KEY);
    if (savedUseTmux !== null) {
      setUseTmux(savedUseTmux === "true");
    }
    try {
      const saved = localStorage.getItem(RECENT_DIRS_KEY);
      if (saved) {
        setRecentDirs(JSON.parse(saved));
      }
    } catch {
      // Ignore parse errors
    }
  }, []);

  // Seed the form once per open: the project the caller asked for, else the
  // first one. Later list refreshes must not overwrite what the user picks.
  const seededRef = useRef(false);
  useEffect(() => {
    if (!open) {
      seededRef.current = false;
      return;
    }
    // An empty list is still loading: the seeded Uncategorized row always exists.
    if (seededRef.current || projects.length === 0) return;
    const requested = selectedProjectId
      ? projects.find((p) => p.id === selectedProjectId)
      : projects.find((p) => !p.is_uncategorized);
    seededRef.current = true;
    // A requested id that is gone, or the Uncategorized placeholder, is no project.
    if (requested && !requested.is_uncategorized) {
      setProjectId(requested.id);
      setWorkingDirectoryRaw(requested.working_directory);
      // A project may name an agent Stoa no longer has (Cline): fall back
      // to Claude, since every provider lookup below throws on it.
      setPickedModel(null);
      setAgentType(getProvider(requested.agent_type).id);
    }
  }, [open, selectedProjectId, projects]);

  useEffect(() => {
    if (!skipPermissions) {
      return;
    }

    if (getProviderDefinition(agentType).autoApproveFlag) {
      return;
    }

    setSkipPermissions(false);
    localStorage.setItem(SKIP_PERMISSIONS_KEY, "false");
  }, [agentType, skipPermissions]);

  // Save directory to recent list
  const addRecentDirectory = useCallback((dir: string) => {
    if (!dir || dir === "~") return;
    setRecentDirs((prev) => {
      const filtered = prev.filter((d) => d !== dir);
      const updated = [dir, ...filtered].slice(0, MAX_RECENT_DIRS);
      localStorage.setItem(RECENT_DIRS_KEY, JSON.stringify(updated));
      return updated;
    });
  }, []);

  // Handlers
  const handleProjectChange = useCallback(
    (newProjectId: string | null) => {
      // A project chosen here brings its own default model along.
      setPickedModel(null);
      setProjectId(newProjectId);
      if (newProjectId) {
        const project = projects.find((p) => p.id === newProjectId);
        if (project && !project.is_uncategorized) {
          setWorkingDirectoryRaw(project.working_directory);
          // A project may name an agent Stoa no longer has (Cline): fall back
          // to Claude, since every provider lookup below throws on it.
          setAgentType(getProvider(project.agent_type).id);
        }
      }
    },
    [projects]
  );

  // The project is the registered folder the working directory sits in, so
  // editing the directory re-derives it: the server rejects a project-bound
  // session whose folder lies outside that project.
  const setWorkingDirectory = useCallback(
    (dir: string) => {
      setWorkingDirectoryRaw(dir);
      setProjectId(
        findProjectForDirectory(dir, projects, homePath)?.id ?? null
      );
    },
    [projects, homePath]
  );

  const handleSkipPermissionsChange = (checked: boolean) => {
    setSkipPermissions(checked);
    localStorage.setItem(SKIP_PERMISSIONS_KEY, String(checked));
  };

  const handleAgentTypeChange = (value: AgentType) => {
    // A model picked for another agent does not carry over.
    setPickedModel(null);
    setAgentType(value);
    localStorage.setItem(AGENT_TYPE_KEY, value);
  };

  const handleUseTmuxChange = (checked: boolean) => {
    setUseTmux(checked);
    localStorage.setItem(USE_TMUX_KEY, String(checked));
  };

  // Multi-repo workspace: a non-git root with sibling repos, and the user picked
  // at least one. The chosen repos each get a worktree under one workspace dir.
  const subRepos = gitInfo?.subRepos ?? [];
  const isWorkspace =
    !gitInfo?.isGitRepo && subRepos.length > 0 && selectedSubRepos.length > 0;
  // Bulk select/clear — the motivating case is a folder of many (e.g. 16) repos.
  const allSubReposSelected =
    subRepos.length > 0 && selectedSubRepos.length === subRepos.length;
  const toggleAllSubRepos = () =>
    setSelectedSubRepos(allSubReposSelected ? [] : subRepos.map((r) => r.path));
  const worktreeSelectionValid = isNewSessionWorktreeSelectionValid({
    useWorktree,
    worktreeMode,
    featureName,
    existingWorktreePath,
    gitInfo,
    isWorkspace,
  });

  useEffect(() => {
    if (
      worktreeMode !== "existing" ||
      !existingWorktreePath ||
      gitInfo?.worktrees?.some(
        (worktree) =>
          worktree.path === existingWorktreePath && !worktree.attached
      )
    ) {
      return;
    }
    setExistingWorktreePath("");
    setExistingWorktreeBranch("");
  }, [existingWorktreePath, gitInfo, worktreeMode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    createSession.reset(); // Clear any previous errors

    if (!worktreeSelectionValid) return;

    setCreationStep("creating");

    // Worktree + workspace sessions show step progression (worktrees are created).
    let stepTimer: NodeJS.Timeout | undefined;
    if (useWorktree || isWorkspace) {
      setCreationStep("worktree");
      // Progress to "setup" step after 2s (worktree creation is usually fast)
      stepTimer = setTimeout(() => {
        setCreationStep("setup");
      }, 2000);
    }

    const resolvedModel = resolveModelForAgent(agentType, model);
    // Resolve the picked repo paths to { path, name } for the workspace builder.
    const workspaceRepos = isWorkspace
      ? subRepos
          .filter((r) => selectedSubRepos.includes(r.path))
          .map((r) => ({ path: r.path, name: r.name }))
      : null;

    createSession.mutate(
      {
        name: name.trim() || undefined,
        workingDirectory: trimmedDirectory,
        // Only a project the list still holds: the server rejects any other id.
        projectId:
          projects.find((p) => p.id === projectId && !p.is_uncategorized)?.id ??
          null,
        model: resolvedModel,
        agentType,
        settingsFile: agentType === "claude" ? settingsFile.trim() : null,
        useWorktree: isWorkspace ? false : useWorktree,
        featureName:
          isWorkspace || (useWorktree && worktreeMode === "new")
            ? featureName.trim()
            : null,
        baseBranch: useWorktree && worktreeMode === "new" ? baseBranch : null,
        existingWorktreePath:
          useWorktree && worktreeMode === "existing"
            ? existingWorktreePath
            : null,
        existingWorktreeBranch:
          useWorktree && worktreeMode === "existing"
            ? existingWorktreeBranch || null
            : null,
        workspaceRepos,
        // Same rule the Advanced Settings box shows: only an agent with a bypass
        // flag can launch with auto-approve on.
        autoApprove: dialogAutoApprove(agentType, skipPermissions),
        enableOrchestration,
        useTmux,
        initialPrompt: launchPromptForAgent(agentType, initialPrompt),
        // #21: a finite positive number or nothing (invalid input = no budget).
        budgetUsd:
          budgetUsd.trim() &&
          Number.isFinite(Number(budgetUsd)) &&
          Number(budgetUsd) > 0
            ? Number(budgetUsd)
            : null,
      },
      {
        onSuccess: (data) => {
          if (stepTimer) clearTimeout(stepTimer);
          setCreationStep("done");
          if (data.initialPrompt) {
            setPendingPrompt(data.session.id, data.initialPrompt);
          }
          addRecentDirectory(trimmedDirectory);
          // Small delay to show "done" state before closing
          setTimeout(() => {
            resetForm();
            onCreated(data.session.id);
          }, 300);
        },
        onError: () => {
          if (stepTimer) clearTimeout(stepTimer);
          setCreationStep("creating");
        },
      }
    );
  };

  const handleCreateProject = async () => {
    if (!newProjectName.trim() || !onCreateProject || trimmedDirectory === "~")
      return;
    setCreatingProject(true);
    try {
      const newId = await onCreateProject(
        newProjectName.trim(),
        trimmedDirectory,
        agentType
      );
      if (newId) {
        setProjectId(newId);
        setShowNewProject(false);
        setNewProjectName("");
      }
    } finally {
      setCreatingProject(false);
    }
  };

  const resetForm = () => {
    setName("");
    setWorkingDirectoryRaw("~");
    setProjectId(null);
    setPickedModel(null);
    setSettingsFile(DEFAULT_SETTINGS_FILE);
    setUseWorktree(false);
    setWorktreeMode("new");
    setFeatureName("");
    setSelectedSubRepos([]);
    setExistingWorktreePath("");
    setExistingWorktreeBranch("");
    setInitialPrompt("");
    setBudgetUsd("");
    setEnableOrchestration(false);
    setShowNewProject(false);
    setNewProjectName("");
    setCreationStep("creating");
    createSession.reset();
  };

  const handleClose = () => {
    resetForm();
    onClose();
  };

  return {
    // Form values
    name,
    setName,
    workingDirectory,
    setWorkingDirectory,
    // The folder as the server should see it (for the inline project create).
    trimmedDirectory,
    projectId,
    agentType,
    model,
    setModel,
    settingsFile,
    setSettingsFile,
    customSettingsFile,
    skipPermissions,
    enableOrchestration,
    setEnableOrchestration,
    useTmux,
    initialPrompt,
    setInitialPrompt,
    budgetUsd,
    setBudgetUsd,
    // Worktree
    useWorktree,
    setUseWorktree,
    worktreeMode,
    setWorktreeMode,
    featureName,
    setFeatureName,
    baseBranch,
    setBaseBranch,
    existingWorktreePath,
    setExistingWorktree,
    worktreeSelectionValid,
    gitInfo,
    checkingGit,
    // Multi-repo workspace
    subRepos,
    selectedSubRepos,
    toggleSubRepo,
    isWorkspace,
    allSubReposSelected,
    toggleAllSubRepos,
    // UI
    showNewProject,
    setShowNewProject,
    newProjectName,
    setNewProjectName,
    creatingProject,
    advancedOpen,
    setAdvancedOpen,
    showDirectoryPicker,
    setShowDirectoryPicker,
    // Submission
    isLoading: createSession.isPending,
    creationStep,
    error: createSession.error?.message ?? null,
    // Recent
    recentDirs,
    // Handlers
    handleProjectChange,
    handleSkipPermissionsChange,
    handleAgentTypeChange,
    handleUseTmuxChange,
    handleSubmit,
    handleCreateProject,
    handleClose,
  };
}
