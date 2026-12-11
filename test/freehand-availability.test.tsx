// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useFreehandAvailability } from "@/hooks/useFreehandAvailability";
import { EMPTY_READINESS } from "@/lib/readiness";
import { AgentSelector } from "@/components/NewSessionDialog/AgentSelector";
import { NewSessionDialog } from "@/components/NewSessionDialog";
import type { AgentType } from "@/lib/providers";
import type { useNewSessionForm } from "@/components/NewSessionDialog/hooks/useNewSessionForm";

// Lightweight stand-in for Radix Select: Radix relies on pointer-capture APIs
// jsdom doesn't implement, while the behavior under test lives in AgentSelector
// (the reset effect + disabled/hint wiring), not in Radix's popper.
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
    disabled,
    children,
  }: {
    value: string;
    disabled?: boolean;
    children: ReactNode;
  }) => (
    <option value={value} disabled={disabled}>
      {children}
    </option>
  ),
}));

const formState = vi.hoisted(() => ({
  current: null as unknown as ReturnType<typeof useNewSessionForm>,
}));

vi.mock("@/components/NewSessionDialog/hooks/useNewSessionForm", () => ({
  useNewSessionForm: () => formState.current,
}));

function deferredReadiness() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((res) => {
    resolve = res;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => promise)
  );
  return { resolve };
}

function stubReadiness(freehandAvailable: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ...EMPTY_READINESS, freehandAvailable }))
  );
}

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
    budgetUsd: "",
    setBudgetUsd: vi.fn(),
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

describe("useFreehandAvailability", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("starts in loading while readiness is in flight, then resolves available", async () => {
    const pending = deferredReadiness();
    const { result } = renderHook(() => useFreehandAvailability());
    expect(result.current).toBe("loading");

    pending.resolve(
      Response.json({ ...EMPTY_READINESS, freehandAvailable: true })
    );
    await waitFor(() => expect(result.current).toBe("available"));
  });

  it("probes the ungated /api/backend, not the localhost-only /api/readiness", () => {
    deferredReadiness();
    renderHook(() => useFreehandAvailability());
    // A phone/Tailscale client gets 403 from /api/readiness, which would
    // disable FreeHand on the very hosts that support it.
    expect(fetch).toHaveBeenCalledWith("/api/backend");
  });

  it("resolves windows when the host reports FreeHand unavailable", async () => {
    stubReadiness(false);
    const { result } = renderHook(() => useFreehandAvailability());
    expect(result.current).toBe("loading");
    await waitFor(() => expect(result.current).toBe("windows"));
  });

  it("resolves error on network failure and on a non-OK HTTP status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new Error("offline")))
    );
    const rejected = renderHook(() => useFreehandAvailability());
    await waitFor(() => expect(rejected.result.current).toBe("error"));
    rejected.unmount();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 }))
    );
    const httpError = renderHook(() => useFreehandAvailability());
    await waitFor(() => expect(httpError.result.current).toBe("error"));
  });
});

describe("AgentSelector — FreeHand selection guard", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("does NOT clobber a saved FreeHand selection while readiness is loading", async () => {
    const pending = deferredReadiness();
    const onChange = vi.fn();
    render(<AgentSelector value="freehand" onChange={onChange} />);
    expect((screen.getByLabelText("Agent") as HTMLSelectElement).value).toBe(
      "freehand"
    );
    expect(onChange).not.toHaveBeenCalled();

    // Resolving as available on macOS/Linux keeps the selection intact too.
    pending.resolve(
      Response.json({ ...EMPTY_READINESS, freehandAvailable: true })
    );
    await waitFor(() =>
      expect(
        screen.getByText(/FreeHand — Microsoft's minimal agent harness/)
          .textContent
      ).not.toContain("checking")
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps a saved FreeHand selection when the readiness fetch fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new Error("offline")))
    );
    const onChange = vi.fn();
    render(<AgentSelector value="freehand" onChange={onChange} />);
    await screen.findByText(/availability check failed/);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("falls back to Claude only after native Windows is confirmed", async () => {
    stubReadiness(false);
    const onChange = vi.fn();
    render(<AgentSelector value="freehand" onChange={onChange} />);
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("claude"));
    expect(
      screen.getByText(/unavailable on native Windows \(use WSL2\)/)
    ).toBeTruthy();
    expect(
      (screen.getByRole("option", { name: /FreeHand/ }) as HTMLOptionElement)
        .disabled
    ).toBe(true);
  });
});

describe("NewSessionDialog — FreeHand launch-prompt gating", () => {
  beforeEach(() => {
    stubReadiness(true);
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
