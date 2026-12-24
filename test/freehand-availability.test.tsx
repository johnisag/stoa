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
// NewSessionDialog (the removed launch-prompt / orchestration controls), not
// in Radix's popper.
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

function makeForm(agentType: AgentType) {
  return {
    name: "",
    setName: vi.fn(),
    workingDirectory: "~/project",
    setWorkingDirectory: vi.fn(),
    projectId: null,
    agentType,
    model: "",
    setModel: vi.fn(),
    settingsFile: "settings.json",
    setSettingsFile: vi.fn(),
    customSettingsFile: false,
    skipPermissions: false,
    useTmux: true,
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
    handleClose: vi.fn(),
  } as unknown as ReturnType<typeof useNewSessionForm>;
}

describe("NewSessionDialog — removed launch-prompt and orchestration controls", () => {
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

  it("shows neither an Initial Prompt control nor its FreeHand note for FreeHand", () => {
    formState.current = makeForm("freehand");
    renderDialog();
    expect(screen.queryByLabelText(/Initial Prompt/)).toBeNull();
    expect(screen.queryByText(/doesn't accept a launch prompt yet/)).toBeNull();
    expect(screen.queryByText(/Your written prompt is kept/)).toBeNull();
  });

  it("shows no Initial Prompt control for prompt-capable OpenCode either", () => {
    formState.current = makeForm("opencode");
    renderDialog();
    expect(screen.queryByLabelText(/Initial Prompt/)).toBeNull();
    expect(screen.queryByText(/Enter a prompt to send/)).toBeNull();
  });

  it("shows no Enable orchestration control", () => {
    formState.current = makeForm("claude");
    renderDialog();
    expect(screen.queryByLabelText(/Enable orchestration/)).toBeNull();
    expect(screen.queryByText(/spawn_worker/)).toBeNull();
  });

  it("shows no inline project creation or Uncategorized option in Project", () => {
    formState.current = makeForm("claude");
    renderDialog();
    expect(
      screen.queryByRole("button", { name: /create new project/i })
    ).toBeNull();
    expect(screen.queryByPlaceholderText("Project name")).toBeNull();
    expect(screen.queryByText(/uncategorized/i)).toBeNull();
    expect(screen.getByText("Automatic (from working folder)")).toBeTruthy();
  });
});
