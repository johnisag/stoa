// @vitest-environment jsdom
/**
 * The New Session form keeps Project and Working Directory in step (the server
 * only accepts a project-bound session inside that project's folder), seeds
 * itself once per open, and never submits a project the server would reject.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ProjectWithDevServers } from "@/lib/projects";
import { getModelOptions, resolveModelForAgent } from "@/lib/model-catalog";
import type { CreateSessionInput } from "@/data/sessions";

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
  isSuccess: false,
  setPendingPrompt: vi.fn(),
}));

vi.mock("@/data/sessions", () => ({
  useCreateSession: () => ({
    mutate: mocks.mutate,
    reset: mocks.reset,
    isPending: false,
    isSuccess: mocks.isSuccess,
    error: null,
  }),
}));

vi.mock("@/stores/initialPrompt", () => ({
  setPendingPrompt: mocks.setPendingPrompt,
}));

import { useNewSessionForm } from "@/components/NewSessionDialog/hooks/useNewSessionForm";

const HOME = "/home/ada";

const project = (id: string, working_directory: string) =>
  ({
    id,
    name: id,
    working_directory,
    agent_type: "codex",
    default_model: "",
    devServers: [],
    startupCommands: [],
  }) as unknown as ProjectWithDevServers;

const ALPHA = project("alpha", "/work/alpha");
const BETA = project("beta", "/work/beta");
const GAMMA = project("gamma", "/work/gamma");
const LIST = [ALPHA, BETA];
const base = { onCreated: vi.fn(), onClose: vi.fn() };

type Form = ReturnType<typeof useNewSessionForm>;
const submit = (form: Form) =>
  act(async () => {
    await form.handleSubmit({
      preventDefault: () => {},
    } as unknown as React.FormEvent);
  });
const submitted = (): CreateSessionInput =>
  mocks.mutate.mock.calls.at(-1)?.[0] as CreateSessionInput;

beforeEach(() => {
  mocks.isSuccess = false;
  mocks.mutate.mockReset();
  mocks.reset.mockReset();
  mocks.setPendingPrompt.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body =
        url === "/api/sessions" ? { homeDir: HOME } : { isGitRepo: false };
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("New Session form: the project follows the working directory", () => {
  it("opens on the first project, in its folder", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    expect(result.current.projectId).toBe("alpha");
    expect(result.current.workingDirectory).toBe("/work/alpha");
  });

  it("switches project when the directory moves into another project's folder", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    act(() => result.current.setWorkingDirectory("/work/beta/lib/src"));
    expect(result.current.projectId).toBe("beta");
  });

  it("drops the project when the directory leaves every project folder", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    act(() => result.current.setWorkingDirectory("/elsewhere/repo"));
    expect(result.current.projectId).toBeNull();
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: null,
      workingDirectory: "/elsewhere/repo",
    });
  });

  it("resolves a ~ path from the folder picker against the home directory", () => {
    const home = [project("stoa", HOME + "/projects/stoa-clean")];
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: home })
    );
    act(() => result.current.setWorkingDirectory("~/projects/other"));
    expect(result.current.projectId).toBeNull();
    act(() => result.current.setWorkingDirectory("~/projects/stoa-clean/app"));
    expect(result.current.projectId).toBe("stoa");
  });

  it("still moves the directory into a project picked from the menu", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    act(() => result.current.handleProjectChange("beta"));
    expect(result.current.projectId).toBe("beta");
    expect(result.current.workingDirectory).toBe("/work/beta");
  });

  it("keeps a hand-picked model while a typed folder briefly leaves the project", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    const fallback = resolveModelForAgent("codex", "");
    const picked =
      getModelOptions("codex").find((option) => option.value !== fallback)
        ?.value ?? "picked-by-hand";
    act(() => result.current.setModel(picked));

    // Retyping the project's own folder: every prefix but the last sits outside it.
    for (const partial of [
      "/w",
      "/wo",
      "/work",
      "/work/",
      "/work/a",
      "/work/alp",
      "/work/alpha",
      "/work/alpha/lib",
    ]) {
      act(() => result.current.setWorkingDirectory(partial));
    }

    expect(result.current.projectId).toBe("alpha");
    expect(result.current.model).toBe(picked);
  });

  it("sends the folder without surrounding spaces", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    act(() => result.current.setWorkingDirectory("  /work/alpha/lib  "));
    expect(result.current.projectId).toBe("alpha");
    await submit(result.current);
    expect(submitted().workingDirectory).toBe("/work/alpha/lib");

    act(() => result.current.setWorkingDirectory(" /work/gamma "));
    expect(result.current.trimmedDirectory).toBe("/work/gamma");
    await submit(result.current);
    expect(submitted().workingDirectory).toBe("/work/gamma");
  });

  it("ignores a late git check for a previous folder", async () => {
    vi.useFakeTimers();
    try {
      const pending = new Map<string, (res: Response) => void>();
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url !== "/api/git/check") {
            return Promise.resolve(
              new Response(JSON.stringify({ homeDir: HOME }), { status: 200 })
            );
          }
          const path = JSON.parse(String(init?.body)).path as string;
          return new Promise<Response>((resolve) => {
            pending.set(path, resolve);
          });
        })
      );

      const { result } = renderHook(() =>
        useNewSessionForm({ ...base, open: true, projects: [ALPHA] })
      );

      act(() => result.current.setWorkingDirectory("/work/parent"));
      act(() => {
        vi.advanceTimersByTime(500);
      });
      act(() => result.current.setWorkingDirectory("/work/parent/repo"));
      act(() => {
        vi.advanceTimersByTime(500);
      });

      await act(async () => {
        pending.get("/work/parent/repo")!(
          new Response(
            JSON.stringify({
              isGitRepo: true,
              branches: ["main"],
              defaultBranch: "main",
            }),
            { status: 200 }
          )
        );
      });
      await act(async () => {
        pending.get("/work/parent")!(
          new Response(
            JSON.stringify({
              isGitRepo: false,
              subRepos: [{ path: "/work/parent/repo", name: "repo" }],
            }),
            { status: 200 }
          )
        );
      });

      expect(result.current.gitInfo?.isGitRepo).toBe(true);
      expect(result.current.useWorktree).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("New Session form: seeding", () => {
  it("does not re-seed when the project list refreshes while open", () => {
    const { result, rerender } = renderHook(
      ({ projects }: { projects: ProjectWithDevServers[] }) =>
        useNewSessionForm({ ...base, open: true, projects }),
      { initialProps: { projects: [ALPHA] } }
    );
    act(() => result.current.setWorkingDirectory("/elsewhere/repo"));
    act(() => result.current.handleProjectChange(null));
    rerender({ projects: [ALPHA, GAMMA] });
    expect(result.current.workingDirectory).toBe("/elsewhere/repo");
    expect(result.current.projectId).toBeNull();
  });

  it("never creates a project inline: an unmatched folder stays project-less on submit", async () => {
    const { result, rerender } = renderHook(
      ({ projects }: { projects: ProjectWithDevServers[] }) =>
        useNewSessionForm({ ...base, open: true, projects }),
      { initialProps: { projects: [ALPHA] } }
    );
    expect("handleCreateProject" in result.current).toBe(false);
    expect("showNewProject" in result.current).toBe(false);

    act(() => result.current.setWorkingDirectory("/work/gamma"));
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/gamma");

    // A folder registered elsewhere while the dialog is open is not auto-bound
    // by the seeding pass; submitting sends no project id the server must check.
    rerender({ projects: [ALPHA, GAMMA] });
    expect(result.current.projectId).toBeNull();
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: null,
      workingDirectory: "/work/gamma",
    });
  });

  it("waits for the project list before seeding", () => {
    const { result, rerender } = renderHook(
      ({ projects }: { projects: ProjectWithDevServers[] }) =>
        useNewSessionForm({ ...base, open: true, projects }),
      { initialProps: { projects: [] as ProjectWithDevServers[] } }
    );
    expect(result.current.projectId).toBeNull();
    rerender({ projects: [ALPHA] });
    expect(result.current.projectId).toBe("alpha");
  });

  it("seeds again on the next open", () => {
    const { result, rerender } = renderHook(
      ({ open }: { open: boolean }) =>
        useNewSessionForm({ ...base, open, projects: [ALPHA] }),
      { initialProps: { open: true } }
    );
    act(() => result.current.handleProjectChange(null));
    rerender({ open: false });
    rerender({ open: true });
    expect(result.current.projectId).toBe("alpha");
  });
});

describe("New Session form: a requested project", () => {
  it("opens on the requested project", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: LIST,
        selectedProjectId: "beta",
      })
    );
    expect(result.current.projectId).toBe("beta");
    expect(result.current.workingDirectory).toBe("/work/beta");
  });

  it("clears a chosen project without moving the folder when given null", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    act(() => result.current.handleProjectChange(null));
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/alpha");
  });

  it("opens on no project when the requested project no longer exists", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
        selectedProjectId: "deleted",
      })
    );
    expect(result.current.projectId).toBeNull();
  });
});

describe("New Session form: submitting", () => {
  it("stays loading after creation succeeds until the form resets", () => {
    mocks.isSuccess = true;
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: [ALPHA] })
    );
    expect(result.current.isLoading).toBe(true);
  });

  it("sends the project whose folder holds the directory", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: "alpha",
      workingDirectory: "/work/alpha",
    });
  });

  it("sends no project once the selected one is gone from the list", async () => {
    const { result, rerender } = renderHook(
      ({ projects }: { projects: ProjectWithDevServers[] }) =>
        useNewSessionForm({ ...base, open: true, projects }),
      { initialProps: { projects: [ALPHA] } }
    );
    rerender({ projects: [] });
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: null,
      workingDirectory: "/work/alpha",
    });
  });

  it("submits neither enableOrchestration nor initialPrompt (controls removed)", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    await submit(result.current);
    expect(submitted()).not.toHaveProperty("enableOrchestration");
    expect(submitted()).not.toHaveProperty("initialPrompt");
  });

  it("still routes a response initialPrompt to setPendingPrompt (project defaults / worktree instructions)", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    mocks.mutate.mockImplementationOnce(
      (_input: unknown, callbacks: { onSuccess: (data: unknown) => void }) => {
        callbacks.onSuccess({
          session: { id: "s-1" },
          initialPrompt: "from the project defaults",
        });
      }
    );
    vi.useFakeTimers();
    try {
      await submit(result.current);
      expect(mocks.setPendingPrompt).toHaveBeenCalledWith(
        "s-1",
        "from the project defaults"
      );
      // Flush the 300ms close delay so the onSuccess timer finishes inside act().
      act(() => {
        vi.advanceTimersByTime(350);
      });
      expect(base.onCreated).toHaveBeenCalledWith("s-1");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("New Session form: the model", () => {
  // Two models from the codex catalog; neither is the agent's default.
  const PICK = "gpt-5.4-nano";
  const PROJECT_DEFAULT = "gpt-5.3-codex";
  const withDefault = (
    baseProject: ProjectWithDevServers,
    default_model: string
  ): ProjectWithDevServers => ({ ...baseProject, default_model });

  it("follows a project's default until a model is picked, then keeps the pick", () => {
    const projects = [ALPHA, withDefault(BETA, PROJECT_DEFAULT)];
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects })
    );
    act(() => result.current.setWorkingDirectory("/work/beta/lib"));
    expect(result.current.model).toBe(PROJECT_DEFAULT);

    act(() => result.current.setModel(PICK));
    act(() => result.current.setWorkingDirectory("/elsewhere/repo"));
    expect(result.current.projectId).toBeNull();
    expect(result.current.model).toBe(PICK);
  });

  it("returns to the default when a project is chosen from the menu", () => {
    // Alpha and beta resolve to the same default, so only forgetting the pick
    // can reset the model there; gamma brings its own default.
    const fallback = resolveModelForAgent("codex", "");
    const projects = [
      ALPHA,
      withDefault(BETA, fallback),
      withDefault(GAMMA, PROJECT_DEFAULT),
    ];
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects })
    );

    act(() => result.current.setModel(PICK));
    act(() => result.current.handleProjectChange("beta"));
    expect(result.current.model).toBe(fallback);

    act(() => result.current.setModel(PICK));
    act(() => result.current.handleProjectChange("gamma"));
    expect(result.current.model).toBe(PROJECT_DEFAULT);
  });

  it("returns to the default when the agent changes", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    act(() => result.current.setModel(PICK));
    act(() => result.current.handleAgentTypeChange("claude"));
    expect(result.current.agentType).toBe("claude");
    expect(result.current.model).toBe(resolveModelForAgent("claude", ""));
  });

  it("returns to the default when the dialog closes", () => {
    const { result, rerender } = renderHook(
      ({ open }: { open: boolean }) =>
        useNewSessionForm({
          ...base,
          open,
          projects: [ALPHA],
        }),
      { initialProps: { open: true } }
    );
    act(() => result.current.setModel(PICK));
    act(() => result.current.handleClose());
    rerender({ open: false });
    rerender({ open: true });
    expect(result.current.model).toBe(resolveModelForAgent("codex", ""));
  });

  it("returns to the default when the seed brings its own agent", () => {
    // Until the project list arrives the agent is still the initial one.
    const { result, rerender } = renderHook(
      ({ projects }: { projects: ProjectWithDevServers[] }) =>
        useNewSessionForm({ ...base, open: true, projects }),
      { initialProps: { projects: [] as ProjectWithDevServers[] } }
    );
    act(() => result.current.setModel(PICK));
    rerender({ projects: [ALPHA] });
    expect(result.current.agentType).toBe("codex");
    expect(result.current.model).toBe(resolveModelForAgent("codex", ""));
  });
});
