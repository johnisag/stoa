// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { NewSessionDialog } from "@/components/NewSessionDialog";
import type { AgentType } from "@/lib/providers";
import type { useNewSessionForm } from "@/components/NewSessionDialog/hooks/useNewSessionForm";

// Lightweight stand-in for Radix Select: Radix relies on pointer-capture APIs
// jsdom doesn't implement, while the behavior under test lives in
// NewSessionDialog (the launch-prompt gating), not in Radix's popper.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    children: ReactNode;
  }) => (
    <select
      aria-label="Agent"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({
    value,
    children,
  }: {
    value: string;
    disabled?: boolean;
    children: ReactNode;
  }) => <option value={value}>{children}</option>,
}));

const formState = vi.hoisted(() => ({
  current: null as unknown as ReturnType<typeof useNewSessionForm>,
}));

vi.mock("@/components/NewSessionDialog/hooks/useNewSessionForm", () => ({
  useNewSessionForm: () => formState.current,
}));

function makeForm(agentType: AgentType, initialPrompt = "") {
  return {
    name: "",
    setName: vi.fn(),
    workingDirectory: "~/project",
    setWorkingDirectory: vi.fn(),
    projectId: null,
    agentType,
    model: "",
    setModel: vi.fn(),
    skipPermissions: false,
    enableOrchestration: false,
    setEnableOrchestration: vi.fn(),
    useTmux: true,
    initialPrompt,
    setInitialPrompt: vi.fn(),
    useWorktree: false,
    setUseWorktree: vi.fn(),
    worktreeMode: "new",
    setWorktreeMode: vi.fn(),
    featureName: "",
    setFeatureName: vi.fn(),
    baseBranch: "main",
    setBaseBranch: vi.fn(),
    existingWorktreePath: "",
    setExistingWorktree: vi.fn(),
    worktreeSelectionValid: true,
    gitInfo: null,
    checkingGit: false,
    subRepos: [],
    selectedSubRepos: [],
    toggleSubRepo: vi.fn(),
    isWorkspace: false,
    allSubReposSelected: false,
    toggleAllSubRepos: vi.fn(),
    showNewProject: false,
    setShowNewProject: vi.fn(),
    newProjectName: "",
    setNewProjectName: vi.fn(),
    creatingProject: false,
    advancedOpen: false,
    setAdvancedOpen: vi.fn(),
    showDirectoryPicker: false,
    setShowDirectoryPicker: vi.fn(),
    isLoading: false,
    creationStep: "creating",
    error: null,
    recentDirs: [],
    handleProjectChange: vi.fn(),
    handleSkipPermissionsChange: vi.fn(),
    handleAgentTypeChange: vi.fn(),
    handleUseTmuxChange: vi.fn(),
    handleSubmit: vi.fn(),
    handleCreateProject: vi.fn(),
    handleClose: vi.fn(),
  } as unknown as ReturnType<typeof useNewSessionForm>;
}

describe("NewSessionDialog — FreeHand launch-prompt gating", () => {
  beforeEach(() => {
    // SettingsFileSelector probes /api/claude-settings on mount; keep it offline.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ files: [] }))
    );
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function renderDialog() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={client}>
        <NewSessionDialog
          open
          projects={[]}
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      </QueryClientProvider>
    );
  }

  it("replaces the prompt textarea with an explicit note for FreeHand", () => {
    formState.current = makeForm("freehand", "keep me");
    renderDialog();
    expect(screen.queryByLabelText(/Initial Prompt/)).toBeNull();
    expect(screen.getByText(/doesn't accept a launch prompt yet/)).toBeTruthy();
    expect(
      screen.getByText(/Your written prompt is kept if you switch back/)
    ).toBeTruthy();
    // The typed prompt stays in form state (not wiped on agent switch).
    expect(formState.current.initialPrompt).toBe("keep me");
    expect(formState.current.setInitialPrompt).not.toHaveBeenCalled();
  });

  it("shows the prompt textarea for prompt-capable OpenCode", () => {
    formState.current = makeForm("opencode");
    renderDialog();
    expect(screen.getByLabelText(/Initial Prompt/)).toBeTruthy();
    expect(screen.queryByText(/doesn't accept a launch prompt yet/)).toBeNull();
  });
});
