// @vitest-environment jsdom
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";

beforeAll(() => {
  // Radix measures its scroll/anchor elements; jsdom has no ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

// The Projects destination hosts ProjectsSection in a full pane, with Open
// project and Clone from GitHub actions — projects come from folders, never a
// New-project dialog.
const { captured, mocks, data } = vi.hoisted(() => {
  const captured: {
    projects: Record<string, unknown> | null;
    cloneDialog: Record<string, unknown> | null;
    folderPicker: Record<string, unknown> | null;
  } = { projects: null, cloneDialog: null, folderPicker: null };
  const mocks = {
    createProjectMutate: vi.fn(),
    createProjectMock: vi.fn(),
  };
  const data = {
    sessions: [
      {
        id: "s1",
        name: "alpha",
        project_id: "p1",
        conductor_session_id: null,
      },
    ] as Array<Record<string, unknown>>,
    projects: [
      { id: "p1", name: "repo", working_directory: "/repo", expanded: true },
    ] as Array<Record<string, unknown>>,
  };
  mocks.createProjectMock.mockReturnValue({
    mutate: mocks.createProjectMutate,
    isPending: false,
  });
  return { captured, mocks, data };
});

vi.mock("@/data/sessions", () => ({
  useSessionsQuery: () => ({
    data: {
      sessions: data.sessions,
      groups: [],
      homeDir: "/home/x",
      isWindows: false,
    },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    isFetching: false,
  }),
}));
vi.mock("@/data/projects", () => ({
  useProjectsQuery: () => ({
    data: data.projects,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
    isFetching: false,
  }),
  useCreateProject: mocks.createProjectMock,
}));
vi.mock("@/data/dev-servers", () => ({
  useDevServersQuery: () => ({ data: [] }),
}));
vi.mock("@/components/SessionList/hooks/useSessionListMutations", () => ({
  useSessionListMutations: () => ({
    summarizingSessionId: null,
    handleRefresh: vi.fn(),
    handleToggleProject: vi.fn(),
    handleDeleteProject: vi.fn(),
    handleRenameProject: vi.fn(),
    handleMoveSessionToProject: vi.fn(),
    handleForkSession: vi.fn(),
    handleSummarize: vi.fn(),
    handleDeleteSession: vi.fn(),
    handleRenameSession: vi.fn(),
    handleStopDevServer: vi.fn(),
    handleRestartDevServer: vi.fn(),
    handleRemoveDevServer: vi.fn(),
  }),
}));
vi.mock("@/components/Projects", () => ({
  ProjectsSection: (props: Record<string, unknown>) => {
    captured.projects = props;
    return <div data-testid="projects-section" />;
  },
  NewProjectDialog: (props: Record<string, unknown>) => {
    captured.cloneDialog = props;
    return null;
  },
  ProjectSettingsDialog: () => null,
}));
vi.mock("@/components/FolderPicker", () => ({
  FolderPicker: (props: Record<string, unknown>) => {
    captured.folderPicker = props;
    return <div data-testid="folder-picker" />;
  },
}));
vi.mock("@/components/DevServers", () => ({
  ServerLogsModal: () => null,
}));

import { ProjectsView } from "@/components/views/ProjectsView";

describe("ProjectsView", () => {
  beforeEach(() => {
    data.sessions = [
      {
        id: "s1",
        name: "alpha",
        project_id: "p1",
        conductor_session_id: null,
      },
    ];
    data.projects = [
      { id: "p1", name: "repo", working_directory: "/repo", expanded: true },
    ];
    mocks.createProjectMutate.mockReset();
    mocks.createProjectMock.mockClear();
  });

  afterEach(() => {
    cleanup();
    captured.projects = null;
    captured.cloneDialog = null;
    captured.folderPicker = null;
  });

  it("titles the view and hosts ProjectsSection with the live data", () => {
    render(
      <ProjectsView sessions={[]} onSelectSession={vi.fn()} onClose={vi.fn()} />
    );
    expect(screen.getByText("Projects")).toBeTruthy();
    expect(screen.getByTestId("projects-section")).toBeTruthy();
    expect(captured.projects?.sessions).toEqual([
      expect.objectContaining({ id: "s1" }),
    ]);
    expect(captured.projects?.projects).toEqual([
      expect.objectContaining({ id: "p1" }),
    ]);
    expect(captured.projects).not.toHaveProperty("groups");
  });

  it("threads the per-project actions through from the pane", () => {
    const onNewSessionInProject = vi.fn();
    const onOpenTerminal = vi.fn();
    render(
      <ProjectsView
        sessions={[]}
        onSelectSession={vi.fn()}
        onNewSessionInProject={onNewSessionInProject}
        onOpenTerminal={onOpenTerminal}
      />
    );
    expect(captured.projects?.onNewSession).toBe(onNewSessionInProject);
    expect(captured.projects?.onOpenTerminal).toBe(onOpenTerminal);
    const select = captured.projects?.onSelectSession as (id: string) => void;
    select("s1");
    // (the pane's own handler runs the attach; here just verify it's the one passed)
    expect(typeof select).toBe("function");
  });

  it("offers Open project and Clone from GitHub (never New project) and closes", () => {
    const onClose = vi.fn();
    render(
      <ProjectsView sessions={[]} onSelectSession={vi.fn()} onClose={onClose} />
    );
    expect(screen.queryByRole("button", { name: "New project" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Clone from GitHub" }));
    expect(captured.cloneDialog?.open).toBe(true);
    expect(captured.cloneDialog).not.toHaveProperty("mode");
    act(() => {
      (captured.cloneDialog?.onCreated as (id: string) => void)("p-clone");
    });
    expect(captured.cloneDialog?.open).toBe(false);

    expect(screen.queryByTestId("folder-picker")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open project" }));
    expect(screen.getByTestId("folder-picker")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close Projects" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Open project POSTs only name and folder so server agent/model defaults apply", () => {
    render(<ProjectsView sessions={[]} onSelectSession={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Open project" }));
    (captured.folderPicker?.onSelect as (path: string) => void)(
      "/work/new-repo"
    );
    expect(mocks.createProjectMutate).toHaveBeenCalledTimes(1);
    const payload = mocks.createProjectMutate.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(payload).toEqual({
      name: "new-repo",
      workingDirectory: "/work/new-repo",
    });
    expect(payload).not.toHaveProperty("agentType");
    expect(payload).not.toHaveProperty("defaultModel");
  });

  it("the pane header controls carry the 44 px phone hit area", () => {
    render(
      <ProjectsView sessions={[]} onSelectSession={vi.fn()} onClose={vi.fn()} />
    );
    for (const name of [
      "Close Projects",
      "Open project",
      "Clone from GitHub",
    ]) {
      const tokens = screen
        .getByRole("button", { name })
        .className.split(/\s+/);
      for (const token of ["h-11", "md:h-8"]) {
        expect(tokens, `${name} ${token}`).toContain(token);
      }
      if (name === "Close Projects") {
        expect(tokens, name).toContain("w-11");
        expect(tokens, name).toContain("md:w-8");
      }
    }
  });

  it("keeps unfiled sessions visible when no projects exist", () => {
    data.projects = [];
    data.sessions = [
      {
        id: "unfiled",
        name: "home session",
        project_id: null,
        conductor_session_id: null,
      },
    ];
    render(<ProjectsView sessions={[]} onSelectSession={vi.fn()} />);

    expect(screen.getByTestId("projects-section")).toBeTruthy();
    expect(captured.projects?.sessions).toEqual([
      expect.objectContaining({ id: "unfiled", project_id: null }),
    ]);
    expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
  });

  it("empty state leads to New session, not project creation", () => {
    data.sessions = [];
    data.projects = [];
    const onNewSessionInProject = vi.fn();
    render(
      <ProjectsView
        sessions={[]}
        onSelectSession={vi.fn()}
        onNewSessionInProject={onNewSessionInProject}
      />
    );
    expect(screen.queryByTestId("projects-section")).toBeNull();
    expect(screen.queryByRole("button", { name: /new project/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(onNewSessionInProject).toHaveBeenCalledWith("");
  });
});
