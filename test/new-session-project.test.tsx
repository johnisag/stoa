// @vitest-environment jsdom
/**
 * Clean-slate New Session form contract:
 * - Project defaults to Automatic (`projectId: null`) with Working directory
 *   pre-filled from the requested project else first project else `~`; choosing
 *   an explicit project pre-fills its folder, and Automatic never rewrites cwd.
 * - Explicit project selection is kept only inside that project's folder (the
 *   server only accepts a project-bound session inside its project folder).
 * - Seeds once per open and never submits a project the server would reject.
 * - No retired `enableOrchestration`, `initialPrompt` request field, or
 *   `workspaceRepos` fields are sent; response `initialPrompt` still routes to
 *   `setPendingPrompt`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { Project } from "@/lib/projects";
import {
  getDefaultModelForAgent,
  getModelOptions,
  resolveModelForAgent,
} from "@/lib/model-catalog";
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
import { AGENT_OPTIONS } from "@/components/NewSessionDialog/NewSessionDialog.types";

const HOME = "/home/ada";

const project = (id: string, directory: string): Project => ({
  id,
  name: id,
  directory,
  created_at: "",
  updated_at: "",
});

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

describe("New Session agent options", () => {
  it("offers all nine agent harnesses plus plain Terminal (shell)", () => {
    expect(AGENT_OPTIONS.map((option) => option.value)).toEqual([
      "claude",
      "codex",
      "hermes",
      "kilo",
      "kimi",
      "prime",
      "opencode",
      "freehand",
      "qwen",
      "shell",
    ]);
    expect(
      AGENT_OPTIONS.find((option) => option.value === "shell")?.label
    ).toBe("Terminal");
  });
});

describe("New Session form: Automatic project and working directory", () => {
  it("opens on Automatic with the first project's folder pre-filled", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/alpha");
  });

  it("stays Automatic as the folder moves between projects, leaving inference to the server", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    act(() => result.current.setWorkingDirectory("/work/beta/lib/src"));
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/beta/lib/src");
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: null,
      workingDirectory: "/work/beta/lib/src",
    });
  });

  it("drops an explicit project to Automatic when the directory leaves its folder", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    act(() => result.current.handleProjectChange("alpha"));
    act(() => result.current.setWorkingDirectory("/elsewhere/repo"));
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/elsewhere/repo");
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: null,
      workingDirectory: "/elsewhere/repo",
    });
  });

  it("drops an explicit project when the directory moves into another project's folder", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    act(() => result.current.handleProjectChange("alpha"));
    act(() => result.current.setWorkingDirectory("/work/beta/lib/src"));
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/beta/lib/src");
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: null,
      workingDirectory: "/work/beta/lib/src",
    });
  });

  it("checks containment of a ~ folder path against the home directory", () => {
    const home = [project("stoa", HOME + "/projects/stoa-clean")];
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: home })
    );
    act(() => result.current.handleProjectChange("stoa"));
    act(() => result.current.setWorkingDirectory("~/projects/stoa-clean/app"));
    expect(result.current.projectId).toBe("stoa");
    act(() => result.current.setWorkingDirectory("~/projects/other"));
    expect(result.current.projectId).toBeNull();
  });

  it("moves the directory into a project picked from the menu", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects: LIST })
    );
    act(() => result.current.handleProjectChange("beta"));
    expect(result.current.projectId).toBe("beta");
    expect(result.current.workingDirectory).toBe("/work/beta");
  });

  it("keeps a hand-picked model while typing subfolders inside the chosen project", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    const fallback = resolveModelForAgent("claude", "");
    const picked =
      getModelOptions("claude").find((option) => option.value !== fallback)
        ?.value ?? "opus";
    act(() => result.current.setModel(picked));
    act(() => result.current.setWorkingDirectory("/work/alpha/lib/src"));
    expect(result.current.projectId).toBeNull(); // Automatic stays Automatic
    expect(result.current.model).toBe(picked);
  });

  it("keeps a hand-picked model when an explicit project drops to Automatic", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
        selectedProjectId: "alpha",
      })
    );
    const fallback = resolveModelForAgent("claude", "");
    const picked =
      getModelOptions("claude").find((option) => option.value !== fallback)
        ?.value ?? "opus";
    act(() => result.current.setModel(picked));

    for (const partial of ["/w", "/wo", "/work", "/work/a"]) {
      act(() => result.current.setWorkingDirectory(partial));
    }

    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/a");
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
    expect(result.current.projectId).toBeNull();
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: null,
      workingDirectory: "/work/alpha/lib",
    });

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
          new Response(JSON.stringify({ isGitRepo: false }), { status: 200 })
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
      ({ projects }: { projects: Project[] }) =>
        useNewSessionForm({ ...base, open: true, projects }),
      { initialProps: { projects: [ALPHA] } }
    );
    act(() => result.current.setWorkingDirectory("/elsewhere/repo"));
    act(() => result.current.handleProjectChange(null));
    rerender({ projects: [ALPHA, GAMMA] });
    expect(result.current.workingDirectory).toBe("/elsewhere/repo");
    expect(result.current.projectId).toBeNull();
  });

  it("does not overwrite a folder picked while the project list is still loading", () => {
    const { result, rerender } = renderHook(
      ({ projects }: { projects: Project[] }) =>
        useNewSessionForm({ ...base, open: true, projects }),
      { initialProps: { projects: [] as Project[] } }
    );
    act(() => result.current.setWorkingDirectory("/picked/early"));
    rerender({ projects: [ALPHA] });
    expect(result.current.workingDirectory).toBe("/picked/early");
    expect(result.current.projectId).toBeNull();
  });

  it("never creates a project inline: an unmatched folder stays project-less on submit", async () => {
    const { result, rerender } = renderHook(
      ({ projects }: { projects: Project[] }) =>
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

  it("waits for the project list before pre-filling the working directory", () => {
    const { result, rerender } = renderHook(
      ({ projects }: { projects: Project[] }) =>
        useNewSessionForm({ ...base, open: true, projects }),
      { initialProps: { projects: [] as Project[] } }
    );
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("~");
    rerender({ projects: [ALPHA] });
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/alpha");
  });

  it("seeds again on the next open", () => {
    const { result, rerender } = renderHook(
      ({ open }: { open: boolean }) =>
        useNewSessionForm({ ...base, open, projects: [ALPHA] }),
      { initialProps: { open: true } }
    );
    act(() => result.current.handleProjectChange("alpha"));
    act(() => result.current.setWorkingDirectory("/work/alpha/sub"));
    expect(result.current.projectId).toBe("alpha");
    rerender({ open: false });
    rerender({ open: true });
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/alpha");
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
    act(() => result.current.handleProjectChange("alpha"));
    expect(result.current.projectId).toBe("alpha");
    act(() => result.current.handleProjectChange(null));
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/alpha");
  });

  it("opens on Automatic when the requested project no longer exists", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
        selectedProjectId: "deleted",
      })
    );
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/alpha");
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

  it("sends an explicit project with a subfolder cwd inside its folder", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
        selectedProjectId: "alpha",
      })
    );
    act(() => result.current.setWorkingDirectory("/work/alpha/lib"));
    await submit(result.current);
    expect(submitted()).toMatchObject({
      projectId: "alpha",
      workingDirectory: "/work/alpha/lib",
    });
  });

  it("sends no project once the selected one is gone from the list", async () => {
    const { result, rerender } = renderHook(
      ({ projects }: { projects: Project[] }) =>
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

  it("submits plain shell sessions without model, settings file, auto-approve, or worktree", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    act(() => result.current.setModel("sonnet"));
    act(() => result.current.handleAgentTypeChange("shell"));
    await submit(result.current);
    expect(submitted()).toMatchObject({
      agentType: "shell",
      model: "",
      settingsFile: null,
      autoApprove: false,
      useWorktree: false,
      projectId: null,
      workingDirectory: "/work/alpha",
    });
  });
});

describe("New Session form: the model", () => {
  const PICK = "opus";

  it("follows the agent default until a model is picked, then keeps the pick across project changes", () => {
    const projects = [ALPHA, BETA];
    const { result } = renderHook(() =>
      useNewSessionForm({ ...base, open: true, projects })
    );
    const fallback = getDefaultModelForAgent("claude");
    expect(result.current.model).toBe(fallback);

    act(() => result.current.setModel(PICK));
    act(() => result.current.setWorkingDirectory("/elsewhere/repo"));
    expect(result.current.projectId).toBeNull();
    expect(result.current.model).toBe(PICK);

    act(() => result.current.handleProjectChange("beta"));
    expect(result.current.model).toBe(PICK);
  });

  it("drops a picked model when the agent changes and resets to the new agent default", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    act(() => result.current.setModel(PICK));
    act(() => result.current.handleAgentTypeChange("codex"));
    expect(result.current.agentType).toBe("codex");
    expect(result.current.model).toBe(resolveModelForAgent("codex", ""));
  });

  it("resolves free-text models for free-text agents on submit", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [ALPHA],
      })
    );
    act(() => result.current.handleAgentTypeChange("hermes"));
    expect(result.current.model).toBe(getDefaultModelForAgent("hermes"));
    act(() => result.current.setModel("provider/custom-model"));
    await submit(result.current);
    expect(submitted()).toMatchObject({
      agentType: "hermes",
      model: "provider/custom-model",
    });
  });

  it("returns to the agent default when the dialog closes", () => {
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
    expect(result.current.model).toBe(resolveModelForAgent("claude", ""));
  });
});
