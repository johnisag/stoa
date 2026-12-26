// @vitest-environment jsdom
/**
 * Clean Project Settings edits ONLY name and directory (clean `projects` table:
 * id, name, directory, created_at, updated_at). Grouping/folder edits never
 * carry agent/model/initialPrompt/devServer fields and never touch session cwd.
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
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectSettingsDialog } from "@/components/Projects/ProjectSettingsDialog";
import type { Project } from "@/lib/projects";

const mocks = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
}));

vi.mock("@/data/projects", () => ({
  useUpdateProject: () => ({
    mutateAsync: mocks.mutateAsync,
    isPending: false,
  }),
}));

vi.mock("@/components/FolderPicker", () => ({
  FolderPicker: ({
    onSelect,
    onClose,
  }: {
    onSelect: (p: string) => void;
    onClose: () => void;
  }) => (
    <div data-testid="folder-picker">
      <button type="button" onClick={() => onSelect("~/work/picked")}>
        Pick
      </button>
      <button type="button" onClick={onClose}>
        Close
      </button>
    </div>
  ),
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

function makeProject(over: Partial<Project> = {}): Project {
  return {
    id: "p1",
    name: "My project",
    directory: "~/work",
    created_at: "2026-12-11",
    updated_at: "2026-12-11",
    ...over,
  };
}

function mount(project: Project | null) {
  const onSave = vi.fn();
  const onClose = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ProjectSettingsDialog
        project={project}
        open
        onClose={onClose}
        onSave={onSave}
      />
    </QueryClientProvider>
  );
  return { onSave, onClose, client };
}

beforeEach(() => {
  mocks.mutateAsync.mockReset();
  mocks.mutateAsync.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ProjectSettingsDialog clean name and folder editing", () => {
  it("renders name and folder only and submits the clean partial payload", async () => {
    const { onSave, onClose } = mount(makeProject());
    await waitFor(() =>
      expect(screen.getByDisplayValue("My project")).toBeTruthy()
    );
    expect(screen.getByDisplayValue("~/work")).toBeTruthy();
    expect(screen.queryByText("Default Agent")).toBeNull();
    expect(screen.queryByText("Default Model")).toBeNull();
    expect(screen.queryByText("Initial Prompt")).toBeNull();

    fireEvent.change(screen.getByLabelText("Project Name"), {
      target: { value: "  Renamed  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(mocks.mutateAsync).toHaveBeenCalledWith({
      projectId: "p1",
      name: "Renamed",
      directory: "~/work",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders null safely", () => {
    mount(null);
    expect(screen.queryByText("Project Settings")).toBeNull();
  });

  it("rejects blank name and folder without calling mutateAsync", async () => {
    const { onSave } = mount(makeProject());
    fireEvent.change(screen.getByLabelText("Project Name"), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "Project name is required"
    );

    fireEvent.change(screen.getByLabelText("Project Name"), {
      target: { value: "Name" },
    });
    fireEvent.change(screen.getByLabelText("Folder"), {
      target: { value: " " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    expect(screen.getByRole("alert").textContent).toBe("Folder is required");
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows a rejected update error without closing or calling onSave", async () => {
    mocks.mutateAsync.mockRejectedValueOnce(new Error("folder not found"));
    const { onSave, onClose } = mount(makeProject());
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("folder not found")
    );
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("updates the folder field from the folder picker", async () => {
    mount(makeProject());
    fireEvent.click(
      screen.getByRole("button", { name: "Browse project folder" })
    );
    fireEvent.click(screen.getByText("Pick"));
    await waitFor(() =>
      expect(screen.getByDisplayValue("~/work/picked")).toBeTruthy()
    );
  });
});
