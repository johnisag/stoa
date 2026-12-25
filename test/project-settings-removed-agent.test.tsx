// @vitest-environment jsdom
/**
 * Project Settings never renders or submits Default Agent / Default Model (New
 * Session is the only agent/model surface): its partial update leaves stored
 * defaults untouched. A project saved with a removed agent (Cline) still renders
 * safely, and the Initial Prompt help note reads the project's own provider
 * (with getProvider's Claude fallback for removed/legacy agents).
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Component, type ReactNode } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectSettingsDialog } from "@/components/Projects/ProjectSettingsDialog";
import type { ProjectWithRepositories } from "@/lib/projects";

const mocks = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
}));

vi.mock("@/data/projects", () => ({
  useUpdateProject: () => ({
    mutateAsync: mocks.mutateAsync,
    isPending: false,
  }),
}));

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

class Boundary extends Component<
  { onError: (e: Error) => void; children?: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function makeProject(
  agentType: string | null,
  defaultModel = ""
): ProjectWithRepositories {
  return {
    id: "p-" + agentType,
    name: agentType + " project",
    working_directory: "~/work",
    agent_type: agentType,
    default_model: defaultModel,
    initial_prompt: "keep this prompt",
    verify_command: null,
    expanded: true,
    sort_order: 0,
    is_uncategorized: false,
    created_at: "2026-12-11",
    updated_at: "2026-12-11",
    devServers: [],
    startupCommands: [],
    repositories: [],
  } as unknown as ProjectWithRepositories;
}

function mount(project: ProjectWithRepositories) {
  const errors: Error[] = [];
  const onSave = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Boundary onError={(e) => errors.push(e)}>
        <ProjectSettingsDialog
          project={project}
          open
          onClose={() => {}}
          onSave={onSave}
        />
      </Boundary>
    </QueryClientProvider>
  );
  return { errors, onSave, client };
}

beforeEach(() => {
  mocks.mutateAsync.mockReset();
  mocks.mutateAsync.mockResolvedValue({});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        devServer: { id: "ds_mock" },
        startupCommand: { id: "sc_mock" },
        repository: { id: "repo_mock" },
      })
    )
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Project Settings agent/model removal and removed-agent fallback", () => {
  it("renders a removed-agent project safely with no agent/model controls and saves a partial update", async () => {
    const { errors, onSave } = mount(makeProject("cline", "old-model"));
    await waitFor(() =>
      expect(screen.getByDisplayValue("cline project")).toBeTruthy()
    );
    expect(errors.map((e) => e.message)).toEqual([]);
    expect(screen.queryByText("Default Agent")).toBeNull();
    expect(screen.queryByText("Default Model")).toBeNull();
    expect(screen.queryByText(/doesn't accept a launch prompt yet/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(mocks.mutateAsync).toHaveBeenCalledTimes(1);
    const payload = mocks.mutateAsync.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(payload).toMatchObject({
      projectId: "p-cline",
      name: "cline project",
      workingDirectory: "~/work",
      initialPrompt: "keep this prompt",
    });
    expect(payload).not.toHaveProperty("agentType");
    expect(payload).not.toHaveProperty("defaultModel");
    expect(errors.map((e) => e.message)).toEqual([]);
  });

  it("keeps a legacy project with a null agent from crashing", async () => {
    const { errors } = mount(makeProject(null, "opus"));
    await waitFor(() =>
      expect(screen.getByDisplayValue("null project")).toBeTruthy()
    );
    expect(errors.map((e) => e.message)).toEqual([]);
    expect(screen.queryByText("Default Model")).toBeNull();
  });

  it("derives the Initial Prompt help note from project.agent_type", async () => {
    const { errors } = mount(makeProject("freehand", ""));
    await waitFor(() =>
      expect(
        screen.getByText(/doesn't accept a launch prompt yet/)
      ).toBeTruthy()
    );
    expect(
      screen.getByText(/Note: FreeHand doesn't accept a launch prompt yet/)
    ).toBeTruthy();
    expect(errors.map((e) => e.message)).toEqual([]);
  });

  it("invalidates the project list after the dev-server POST on save", async () => {
    const project = makeProject("claude");
    const { errors, onSave, client } = mount(project);
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    await waitFor(() =>
      expect(screen.getByDisplayValue("claude project")).toBeTruthy()
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    fireEvent.change(screen.getByPlaceholderText("Server name"), {
      target: { value: "Web" },
    });
    fireEvent.change(screen.getByPlaceholderText("npm run dev"), {
      target: { value: "npm run dev" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(errors.map((e) => e.message)).toEqual([]);

    const expectedFilter = { queryKey: ["projects", "list"] };
    expect(invalidateSpy).toHaveBeenCalledWith(expectedFilter);
    const invalidateCallIndex = invalidateSpy.mock.calls.findIndex(
      (args) => JSON.stringify(args[0]) === JSON.stringify(expectedFilter)
    );
    const invalidateOrder =
      invalidateSpy.mock.invocationCallOrder[invalidateCallIndex];

    const fetchMock = vi.mocked(fetch);
    const postCallIndex = fetchMock.mock.calls.findIndex(
      ([url, init]) =>
        url === `/api/projects/${project.id}/dev-servers` &&
        init?.method === "POST"
    );
    expect(postCallIndex).toBeGreaterThanOrEqual(0);
    const postOrder = fetchMock.mock.invocationCallOrder[postCallIndex];
    expect(invalidateOrder).toBeGreaterThan(postOrder);
  });

  it("shows a rejected dev-server error instead of closing as saved", async () => {
    const project = makeProject("claude");
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (
        url === `/api/projects/${project.id}/dev-servers` &&
        init?.method === "POST"
      ) {
        return Response.json(
          { error: "Shell metacharacter not allowed in command: &" },
          { status: 400 }
        );
      }
      return Response.json({});
    });
    const { errors, onSave } = mount(project);
    await waitFor(() =>
      expect(screen.getByDisplayValue("claude project")).toBeTruthy()
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    fireEvent.change(screen.getByPlaceholderText("Server name"), {
      target: { value: "Web" },
    });
    fireEvent.change(screen.getByPlaceholderText("npm run dev"), {
      target: { value: "cd web && npm run dev" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() =>
      expect(
        screen.getByText("Shell metacharacter not allowed in command: &")
      ).toBeTruthy()
    );
    expect(onSave).not.toHaveBeenCalled();
    expect(errors.map((e) => e.message)).toEqual([]);
  });

  it("updates an already-created dev server on retry instead of posting it twice", async () => {
    const project = makeProject("claude");
    let startupAttempts = 0;
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (
        url === `/api/projects/${project.id}/dev-servers` &&
        init?.method === "POST"
      ) {
        return Response.json({ devServer: { id: "pds_1" } }, { status: 201 });
      }
      if (
        url === `/api/projects/${project.id}/dev-servers/pds_1` &&
        init?.method === "PATCH"
      ) {
        return Response.json({ devServer: { id: "pds_1" } });
      }
      if (
        url === `/api/projects/${project.id}/startup-commands` &&
        init?.method === "POST"
      ) {
        startupAttempts += 1;
        return startupAttempts === 1
          ? Response.json(
              { error: "Shell metacharacter not allowed in command: &" },
              { status: 400 }
            )
          : Response.json({ startupCommand: { id: "sc_1" } }, { status: 201 });
      }
      return Response.json({});
    });
    const { errors, onSave } = mount(project);
    await waitFor(() =>
      expect(screen.getByDisplayValue("claude project")).toBeTruthy()
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    fireEvent.change(screen.getByPlaceholderText("Server name"), {
      target: { value: "Web" },
    });
    fireEvent.change(screen.getByPlaceholderText("npm run dev"), {
      target: { value: "npm run dev" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[1]);
    fireEvent.change(screen.getByPlaceholderText("Step name (e.g. Build)"), {
      target: { value: "Build" },
    });
    fireEvent.change(screen.getByPlaceholderText("npm run build"), {
      target: { value: "npm run build && echo ok" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(
        screen.getByText("Shell metacharacter not allowed in command: &")
      ).toBeTruthy()
    );
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

    const calls = fetchMock.mock.calls.filter(
      ([url]) =>
        typeof url === "string" &&
        url.startsWith(`/api/projects/${project.id}/`)
    );
    const devServerPosts = calls.filter(
      ([url, init]) =>
        url === `/api/projects/${project.id}/dev-servers` &&
        init?.method === "POST"
    );
    expect(devServerPosts).toHaveLength(1);
    const firstDevPostIndex = calls.findIndex(
      ([url, init]) =>
        url === `/api/projects/${project.id}/dev-servers` &&
        init?.method === "POST"
    );
    const devPatchIndex = calls.findIndex(
      ([url, init]) =>
        url === `/api/projects/${project.id}/dev-servers/pds_1` &&
        init?.method === "PATCH"
    );
    expect(devPatchIndex).toBeGreaterThan(firstDevPostIndex);
    expect(errors.map((e) => e.message)).toEqual([]);
  });
});
