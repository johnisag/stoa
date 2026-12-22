// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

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

// The Projects destination (V3 §3.1) hosts the EXISTING project-management
// surface in a full pane: ProjectsSection plus its New project / Open project
// / Clone from GitHub actions — composed, no new project backend.
const captured = { projects: null as Record<string, unknown> | null };

vi.mock("@/data/sessions", () => ({
  useSessionsQuery: () => ({
    data: {
      sessions: [
        {
          id: "s1",
          name: "alpha",
          project_id: "p1",
          conductor_session_id: null,
        },
      ],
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
    data: [
      { id: "p1", name: "repo", working_directory: "/repo", expanded: true },
    ],
    isPending: false,
    isError: false,
    refetch: vi.fn(),
    isFetching: false,
  }),
  useCreateProject: () => ({ mutate: vi.fn(), isPending: false }),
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
  NewProjectDialog: () => null,
  ProjectSettingsDialog: () => null,
}));
vi.mock("@/components/FolderPicker", () => ({
  FolderPicker: () => null,
}));
vi.mock("@/components/DevServers", () => ({
  ServerLogsModal: () => null,
}));

import { ProjectsView } from "@/components/views/ProjectsView";

describe("ProjectsView", () => {
  afterEach(() => {
    cleanup();
    captured.projects = null;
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

  it("offers New project in the header and closes through its button", () => {
    const onClose = vi.fn();
    render(
      <ProjectsView sessions={[]} onSelectSession={vi.fn()} onClose={onClose} />
    );
    expect(screen.getByRole("button", { name: "New project" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close Projects" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the pane header controls carry the 44 px phone hit area", () => {
    render(
      <ProjectsView sessions={[]} onSelectSession={vi.fn()} onClose={vi.fn()} />
    );
    const close = screen
      .getByRole("button", { name: "Close Projects" })
      .className.split(/\s+/);
    for (const token of ["h-11", "w-11", "md:h-8", "md:w-8"]) {
      expect(close, token).toContain(token);
    }
    const newProject = screen
      .getByRole("button", { name: "New project" })
      .className.split(/\s+/);
    expect(newProject).toContain("h-11");
    expect(newProject).toContain("md:h-8");
  });
});
