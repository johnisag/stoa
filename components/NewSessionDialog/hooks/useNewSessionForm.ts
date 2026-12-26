import { useState, useEffect, useCallback, useRef } from "react";
import {
  dialogAutoApprove,
  getProviderDefinition,
  type AgentType,
} from "@/lib/providers";
import {
  resolveModelForAgent,
  getDefaultModelForAgent,
} from "@/lib/model-catalog";
import type { Project } from "@/lib/projects";
import { findProjectForDirectory } from "@/lib/project-folder";
import { setPendingPrompt } from "@/stores/initialPrompt";
import { useCreateSession } from "@/data/sessions";
import { useHomePath } from "@/hooks/useHomePath";
import {
  type GitInfo,
  SKIP_PERMISSIONS_KEY,
  AGENT_TYPE_KEY,
  RECENT_DIRS_KEY,
  MAX_RECENT_DIRS,
  AGENT_OPTIONS,
  generateFeatureName,
} from "../NewSessionDialog.types";
import {
  effectiveWorktreeMode,
  isNewSessionWorktreeSelectionValid,
} from "../worktree-validation";
import {
  DEFAULT_SETTINGS_FILE,
  isDefaultSettingsFile,
} from "@/lib/settings-file";

interface UseNewSessionFormOptions {
  open: boolean;
  projects: Project[];
  selectedProjectId?: string;
  onCreated: (sessionId: string) => void;
  onClose: () => void;
}

export function useNewSessionForm({
  open,
  projects,
  selectedProjectId,
  onCreated,
  onClose,
}: UseNewSessionFormOptions) {
  // React Query mutation
  const createSession = useCreateSession();
  const { homePath } = useHomePath();

  // Form state
  const [name, setName] = useState("");
  const [workingDirectory, setWorkingDirectoryRaw] = useState("~");
  // A pasted path often carries surrounding spaces, which the server would
  // treat as part of the folder name.
  const trimmedDirectory =
    (typeof workingDirectory === "string" ? workingDirectory.trim() : "") ||
    "~";
  // projectId === null means Automatic (from working folder): the server infers
  // the deepest containing project (and registers an uncovered agent folder)
  // without rewriting the requested cwd.
  const [projectId, setProjectId] = useState<string | null>(null);
  const [agentType, setAgentType] = useState<AgentType>("claude");
  // Per-session model. Defaults from the selected agent; the picker overrides
  // it. Blank selects Stoa's/provider's default for free-text agents.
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

  // UI state
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showDirectoryPicker, setShowDirectoryPicker] = useState(false);

  // Creation step for loading overlay
  const [creationStep, setCreationStep] = useState<
    "creating" | "worktree" | "setup" | "done"
  >("creating");

  // Recent directories
  const [recentDirs, setRecentDirs] = useState<string[]>([]);

  // The selected agent's default model — the per-session model's starting point.
  const defaultModel = getDefaultModelForAgent(agentType);

  // The model follows the agent default until the user picks one. A pick
  // survives edits to the working folder; choosing an agent or closing the
  // dialog returns to the default.
  useEffect(() => {
    setModelState(pickedModel ?? defaultModel);
  }, [agentType, defaultModel, pickedModel]);

  const setModel = useCallback((value: string) => {
    setPickedModel(value);
    setModelState(value);
  }, []);

  // Check if working directory is a git repo
  const checkGitRepo = useCallback(
    async (path: string, signal: AbortSignal) => {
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
          signal,
        });
        const data = await res.json();
        if (signal.aborted) return;
        if (!res.ok || data.error) {
          throw new Error(data.error || "Failed to check git repository");
        }
        setGitInfo(data);
        if (data.defaultBranch) {
          setBaseBranch(data.defaultBranch);
        }
        if (data.isGitRepo) {
          setUseWorktree(true);
          setFeatureName(generateFeatureName());
        } else {
          setUseWorktree(false);
          setFeatureName("");
        }
      } catch {
        if (signal.aborted) return;
        setGitInfo(null);
        setUseWorktree(false);
        setFeatureName("");
      } finally {
        if (!signal.aborted) setCheckingGit(false);
      }
    },
    []
  );

  // Debounce git check
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      checkGitRepo(trimmedDirectory, controller.signal);
    }, 500);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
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
    try {
      const saved = localStorage.getItem(RECENT_DIRS_KEY);
      if (saved) {
        const parsed: unknown = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          setRecentDirs(
            parsed.filter((entry): entry is string => typeof entry === "string")
          );
        }
      }
    } catch {
      // Ignore parse errors
    }
  }, []);

  // Seed the form once per open: the explicit project the caller asked for,
  // else Automatic with the first project's folder pre-filled (or `~`).
  // Later list refreshes must not overwrite what the user picks.
  const seededRef = useRef(false);
  const userEditedDirRef = useRef(false);
  useEffect(() => {
    if (!open) {
      seededRef.current = false;
      userEditedDirRef.current = false;
      return;
    }
    // An empty list is still loading: seed once real projects arrive, unless
    // the user already picked or typed a folder in the meantime.
    if (seededRef.current || projects.length === 0) return;
    seededRef.current = true;
    if (userEditedDirRef.current) return;
    const requested = selectedProjectId
      ? (projects.find((p) => p.id === selectedProjectId) ?? null)
      : null;
    const fallbackDir = projects[0]?.directory || "~";
    seededRef.current = true;
    if (requested) {
      setProjectId(requested.id);
      setWorkingDirectoryRaw(requested.directory || fallbackDir);
    } else {
      setProjectId(null);
      setWorkingDirectoryRaw(fallbackDir);
    }
  }, [open, selectedProjectId, projects, userEditedDirRef]);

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
      const list = Array.isArray(prev) ? prev : [];
      const filtered = list.filter((d) => d !== dir);
      const updated = [dir, ...filtered].slice(0, MAX_RECENT_DIRS);
      localStorage.setItem(RECENT_DIRS_KEY, JSON.stringify(updated));
      return updated;
    });
  }, []);

  // Handlers
  const handleProjectChange = useCallback(
    (newProjectId: string | null) => {
      userEditedDirRef.current = true;
      setProjectId(newProjectId);
      if (newProjectId) {
        const project = projects.find((p) => p.id === newProjectId);
        if (project?.directory) {
          // Choosing an explicit project pre-fills its folder (PRJ-5). Picking
          // Automatic (null) leaves the typed working directory untouched.
          setWorkingDirectoryRaw(project.directory);
        }
      }
    },
    [projects]
  );

  // An explicit project stays selected while the edited folder is inside its
  // root; leaving that root (or Automatic mode) keeps projectId null so the
  // server derives grouping from the folder (deepest containing project).
  const setWorkingDirectory = useCallback(
    (dir: string) => {
      userEditedDirRef.current = true;
      setWorkingDirectoryRaw(dir);
      const target = (dir || "").trim() || "~";
      setProjectId((currentId) => {
        if (!currentId) return null;
        const current = projects.find((p) => p.id === currentId);
        if (!current?.directory) return null;
        return findProjectForDirectory(target, [current], homePath)
          ? current.id
          : null;
      });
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
    if (value === "shell") {
      // Plain shells default to Unfiled and never use worktree/auto-approve.
      setProjectId(null);
      setSkipPermissions(false);
      localStorage.setItem(SKIP_PERMISSIONS_KEY, "false");
    }
  };

  // Worktrees are for agent sessions in a git repo; plain shells default to None.
  const effectiveUseWorktree =
    agentType !== "shell" && useWorktree && Boolean(gitInfo?.isGitRepo);
  const resolvedWorktreeMode = effectiveWorktreeMode(worktreeMode, gitInfo);

  const worktreeSelectionValid = isNewSessionWorktreeSelectionValid({
    useWorktree: effectiveUseWorktree,
    worktreeMode,
    featureName,
    existingWorktreePath,
    gitInfo,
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

    // Worktree sessions show step progression (worktrees are created).
    let stepTimer: ReturnType<typeof setTimeout> | undefined;
    if (effectiveUseWorktree) {
      setCreationStep("worktree");
      // Progress to "setup" step after 2s (worktree creation is usually fast)
      stepTimer = setTimeout(() => {
        setCreationStep("setup");
      }, 2000);
    }

    const resolvedModel = resolveModelForAgent(agentType, model);

    createSession.mutate(
      {
        name: name.trim() || undefined,
        workingDirectory: trimmedDirectory,
        // Only a project the list still holds: the server rejects any other id.
        // null = Automatic (deepest containing project from workingDirectory).
        projectId: projects.find((p) => p.id === projectId)?.id ?? null,
        model: resolvedModel,
        agentType,
        settingsFile:
          agentType === "claude" ? settingsFile.trim() || null : null,
        useWorktree: effectiveUseWorktree,
        featureName:
          effectiveUseWorktree && resolvedWorktreeMode === "new"
            ? featureName.trim()
            : null,
        baseBranch:
          effectiveUseWorktree && resolvedWorktreeMode === "new"
            ? baseBranch
            : null,
        existingWorktreePath:
          effectiveUseWorktree && resolvedWorktreeMode === "existing"
            ? existingWorktreePath
            : null,
        existingWorktreeBranch:
          effectiveUseWorktree && resolvedWorktreeMode === "existing"
            ? existingWorktreeBranch || null
            : null,
        // Same rule the Advanced Settings box shows: only an agent with a bypass
        // flag can launch with auto-approve on. Interactive New Session sends no
        // initial prompt field and no multi-repo or orchestration options.
        autoApprove: dialogAutoApprove(agentType, skipPermissions),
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

  const resetForm = () => {
    userEditedDirRef.current = false;
    setName("");
    setWorkingDirectoryRaw("~");
    setProjectId(null);
    setPickedModel(null);
    setSettingsFile(DEFAULT_SETTINGS_FILE);
    setUseWorktree(false);
    setWorktreeMode("new");
    setFeatureName("");
    setExistingWorktreePath("");
    setExistingWorktreeBranch("");
    setGitInfo(null);
    setAdvancedOpen(false);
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
    // The folder as the server should see it (no surrounding spaces).
    trimmedDirectory,
    projectId,
    agentType,
    model,
    setModel,
    settingsFile,
    setSettingsFile,
    customSettingsFile,
    skipPermissions,
    // Worktree
    useWorktree,
    setUseWorktree,
    effectiveUseWorktree,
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
    // UI
    advancedOpen,
    setAdvancedOpen,
    showDirectoryPicker,
    setShowDirectoryPicker,
    // Submission
    isLoading: createSession.isPending || Boolean(createSession.isSuccess),
    creationStep,
    error: createSession.error?.message ?? null,
    // Recent
    recentDirs,
    // Handlers
    handleProjectChange,
    handleSkipPermissionsChange,
    handleAgentTypeChange,
    handleSubmit,
    handleClose,
  };
}
