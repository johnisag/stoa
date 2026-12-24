// @vitest-environment jsdom
/**
 * The designer (WorkflowBuilder) — V3-06 behaviors over a mocked fetch:
 *  - Validate shows per-node errors linked to their node and keeps them until
 *    the next load (WF-032);
 *  - enabling "same profile for everyone" confirms first, lists the affected
 *    nodes, and clears the per-node overrides ONLY after the confirm (WF-013);
 *  - a generated draft is applied only after a dirty-canvas confirm, and
 *    declining keeps the canvas draft (WF-027/028);
 *  - a "prefill the specification-source form" intake opens the generate form
 *    prefilled;
 *  - generation never starts a run — Start stays a separate review.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createElement, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { ConfirmProvider } from "@/components/ConfirmProvider";
import { WorkflowBuilder } from "@/components/views/WorkflowsView/WorkflowBuilder";
import type { PendingDesignerRequest } from "@/lib/workflow-designer-intake";
import { defaults, docWith, savedRow, step } from "./workflow-fixtures";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import type { PipelineStep } from "@/lib/pipeline/types";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

// jsdom + react-query settle slowly; give every findBy* probe room.
configure({ asyncUtilTimeout: 3000 });

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(
      QueryClientProvider,
      { client },
      createElement(ConfirmProvider, null, children)
    );
  };
}

const project = {
  id: "p1",
  name: "stoa",
  working_directory: "/repo",
  agent_type: "claude",
  default_model: "",
  initial_prompt: null,
  expanded: false,
  sort_order: 0,
  created_at: "",
  updated_at: "",
};

function stepOverride(id: string, dependsOn?: string[]): PipelineStep {
  return {
    id,
    agent: "codex",
    model: "gpt-5",
    task: `do ${id}`,
    ...(dependsOn ? { dependsOn } : {}),
  };
}

const cleanSaved = savedRow({
  id: "saved-1",
  name: "Ship the fleet",
  revision: 3,
  doc: docWith(step("a"), step("b", ["a"])),
  executionDefaults: {
    ...defaults(4),
    sameProfileForAll: false,
    conductor: { agent: "claude", model: null },
    worker: { agent: "claude", model: null },
  },
});

const overrideSaved = savedRow({
  id: "saved-2",
  name: "Override rows",
  revision: 2,
  doc: docWith(step("a"), stepOverride("b", ["a"])),
  executionDefaults: {
    ...defaults(4),
    sameProfileForAll: false,
    conductor: { agent: "claude", model: null },
    worker: { agent: "claude", model: null },
  },
});

const manifest = {
  files: [{ path: "specs.md", bytes: 10, sha256: "aa" }],
  totalBytes: 10,
  ignoredCount: 0,
  digest: "digest-1",
};

const generatedDoc: BuilderDoc = docWith(
  step("gen-a"),
  step("gen-b", ["gen-a"])
);
const generated = {
  doc: generatedDoc,
  executionDefaults: defaults(4),
  manifest,
  generationId: "gen-server-9",
  warnings: [],
};

type HandlerResponse = { status: number; body: unknown };

function baseFetch(
  over: Record<string, HandlerResponse> = {},
  projectsList: (typeof project)[] = [project]
) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (over[url]) return respond(over[url]);
    if (url.startsWith("/api/saved-workflows")) {
      if (init?.method === "PATCH") {
        return respond({
          status: 200,
          body: {
            workflow: savedRow({
              id: "saved-1",
              revision: 4,
              name: "Ship the fleet",
            }),
          },
        });
      }
      return respond({
        status: 200,
        body: { workflows: [cleanSaved, overrideSaved] },
      });
    }
    if (url.startsWith("/api/projects"))
      return respond({ status: 200, body: { projects: projectsList } });
    if (url.startsWith("/api/worktrees"))
      return respond({ status: 200, body: { worktrees: [] } });
    if (url === "/api/command/generate-workflow/manifest")
      return respond({ status: 200, body: { manifest } });
    if (url === "/api/command/generate-workflow")
      return respond({ status: 200, body: generated });
    return respond({ status: 200, body: {} });
  });
}

function respond(out: HandlerResponse) {
  return {
    ok: out.status < 400,
    status: out.status,
    json: async () => out.body,
  };
}

function Harness({ intake }: { intake: PendingDesignerRequest | null }) {
  const [open, setOpen] = useState(false);
  return (
    <WorkflowBuilder
      onStarted={vi.fn()}
      onBack={vi.fn()}
      onShowHelp={vi.fn()}
      intake={intake}
      onIntakeConsumed={vi.fn()}
      generateOpen={open}
      onGenerateOpenChange={setOpen}
    />
  );
}

function renderBuilder(
  intake: PendingDesignerRequest | null = null,
  projectsList: (typeof project)[] = [project]
) {
  vi.stubGlobal("fetch", baseFetch({}, projectsList));
  const view = render(<Harness intake={intake} />, {
    wrapper: createWrapper(),
  });
  return view;
}

function rerenderWithIntake(
  view: ReturnType<typeof renderBuilder>,
  intake: PendingDesignerRequest | null
) {
  vi.stubGlobal("fetch", baseFetch());
  view.rerender(<Harness intake={intake} />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("WorkflowBuilder (designer)", () => {
  it("Validate links each error to its node and stays visible until the next load (WF-032)", async () => {
    const cyclic = savedRow({
      id: "saved-1",
      name: "Cyclic",
      revision: 5,
      doc: docWith(step("a", ["b"]), step("b", ["a"])),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith("/api/saved-workflows") && !init?.method)
          return respond({ status: 200, body: { workflows: [cyclic] } });
        if (url.startsWith("/api/projects"))
          return respond({ status: 200, body: { projects: [project] } });
        if (url.startsWith("/api/worktrees"))
          return respond({ status: 200, body: { worktrees: [] } });
        return respond({ status: 200, body: {} });
      })
    );
    render(
      <Harness
        intake={{
          kind: "document",
          doc: cyclic.doc,
          savedWorkflowId: "saved-1",
        }}
      />,
      { wrapper: createWrapper() }
    );
    await screen.findByRole("region", { name: "Workflow builder" });

    // Nothing shows before Validate asks for it.
    expect(screen.queryByText(/dependency cycle/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Validate" }));

    // Each error names its node; the node id is a button that selects it.
    const firstError = await screen.findByText(/dependency cycle/);
    const list = firstError.closest("ul");
    expect(list).toBeTruthy();
    fireEvent.click(
      within(list as HTMLElement).getByRole("button", { name: "a" })
    );
    // Selecting the erroring step opens it in the inspector.
    const inspector = await screen.findByText("Edit step");
    expect(inspector).toBeTruthy();
    const idInput = screen.getByLabelText(/Step id/) as HTMLInputElement;
    expect(idInput.value).toBe("a");
    // The list stays visible across edits (until the next load).
    expect(screen.getByText(/dependency cycle/)).toBeTruthy();
  });

  it("same-for-all asks first, lists affected nodes, and clears only on confirm (WF-013)", async () => {
    // jsdom has no scrollIntoView; Radix Select calls it for the focused option.
    Element.prototype.scrollIntoView = vi.fn();
    renderBuilder(null);
    await screen.findByRole("region", { name: "Workflow builder" });

    fireEvent.click(screen.getByText("Settings"));
    const toggle = screen.getByRole("switch", {
      name: /Use the same harness and model for everyone/,
    });
    // A fresh draft starts same-for-all ON (WF-002 default); turning it off is
    // free — the confirmation is required to turn it ON with overrides present.
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("false")
    );
    // With no overrides yet, switching back on needs no dialog either.
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("true")
    );
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("false")
    );

    // Create an override: a second node on Codex with a model override.
    fireEvent.click(screen.getByRole("button", { name: /Add node/ }));
    await screen.findByText("Edit step");
    const agentSelects = screen.getAllByLabelText("Agent");
    fireEvent.click(agentSelects[agentSelects.length - 1]);
    fireEvent.click(await screen.findByRole("option", { name: "Codex" }));
    // Wait for the agent commit to re-render the inspector before the model.
    await waitFor(() =>
      expect(screen.getByLabelText("Agent").textContent).toMatch(/Codex/)
    );
    // Let the agent listbox fully close before opening the model select.
    await new Promise((r) => setTimeout(r, 50));
    // Codex is free-text: type an override instead of selecting a stale
    // Stoa-owned catalog entry, then commit it on blur.
    const modelFields = screen.getAllByLabelText(/^Model/);
    const modelField = modelFields[modelFields.length - 1];
    fireEvent.change(modelField, { target: { value: "gpt-5.6-sol" } });
    fireEvent.blur(modelField);

    // Turning same-for-all back on now REQUIRES the confirmation, and it must
    // name the affected node. (Settings is still open from above.)
    fireEvent.click(
      screen.getByRole("switch", {
        name: /Use the same harness and model for everyone/,
      })
    );
    await screen.findByText("Use the same profile for everyone?");
    expect(
      screen.getByText(/clears the per-node overrides on: step-2/)
    ).toBeTruthy();

    // Decline: the switch stays off (overrides intact).
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(
        screen.queryByText("Use the same profile for everyone?")
      ).toBeNull()
    );
    expect(
      screen
        .getByRole("switch", {
          name: /Use the same harness and model for everyone/,
        })
        .getAttribute("aria-checked")
    ).toBe("false");

    // Accept: overrides cleared, defaults synced, one shared group remains.
    fireEvent.click(
      screen.getByRole("switch", {
        name: /Use the same harness and model for everyone/,
      })
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Clear overrides" })
    );
    await waitFor(() =>
      expect(
        screen
          .getByRole("switch", {
            name: /Use the same harness and model for everyone/,
          })
          .getAttribute("aria-checked")
      ).toBe("true")
    );
    // The separate Conductor/Workers groups collapsed into one shared group.
    expect(screen.getAllByLabelText("Harness").length).toBe(1);
  });

  it("applies a generated draft only after a dirty-canvas confirm; declining keeps the draft (WF-027/028)", async () => {
    const { rerender } = renderBuilder(null);
    const region = await screen.findByRole("region", {
      name: "Workflow builder",
    });
    expect(region).toBeTruthy();

    // Load the saved workflow, then dirty the canvas with a rename.
    rerenderWithIntake({ rerender } as ReturnType<typeof renderBuilder>, {
      kind: "document",
      doc: cleanSaved.doc,
      savedWorkflowId: "saved-1",
    });
    await screen.findByRole("region", { name: "Workflow builder" });
    const name = screen.getByRole("textbox", { name: "Workflow name" });
    fireEvent.change(name, { target: { value: "Dirty rename" } });
    fireEvent.blur(name);

    // A "prefill the specification-source form" intake opens the form.
    rerenderWithIntake({ rerender } as ReturnType<typeof renderBuilder>, {
      kind: "specs",
      projectId: "p1",
      source: { kind: "file", path: "/repo/specs.md" },
    });
    const formTitle = await screen.findByText("Generate from specifications");
    expect(formTitle).toBeTruthy();
    await waitFor(() =>
      expect(document.body.textContent).toMatch(/1 file · 10 B total/)
    );
    expect(screen.getByText("specs.md")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Generate from specs" })
    );
    await screen.findByText(/Draft ready — 2 steps/);
    fireEvent.click(
      screen.getByRole("button", { name: "Open draft on canvas" })
    );
    // The dirty canvas asks before the draft replaces it.
    expect(await screen.findByText("Replace the current draft?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    // Declined: the ready draft stays on offer for another Apply attempt.
    await waitFor(() =>
      expect(screen.queryByText("Replace the current draft?")).toBeNull()
    );
    expect(
      screen.getByRole("button", { name: "Open draft on canvas" })
    ).toBeTruthy();

    // Close the form — the canvas draft (and its name) survives untouched.
    fireEvent.click(screen.getByRole("button", { name: "Close the form" }));
    await waitFor(() =>
      expect(
        (
          screen.getByRole("textbox", {
            name: "Workflow name",
          }) as HTMLInputElement
        ).value
      ).toBe("Dirty rename")
    );

    // Re-open the prefilled form (specs intake): a fresh form, generate
    // again, and confirm the apply this time — the draft lands on the canvas.
    rerenderWithIntake({ rerender } as ReturnType<typeof renderBuilder>, {
      kind: "specs",
      projectId: "p1",
      source: { kind: "file", path: "/repo/specs.md" },
    });
    await screen.findByText("Generate from specifications");
    await waitFor(() =>
      expect(document.body.textContent).toMatch(/1 file · 10 B total/)
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Generate from specs" })
    );
    await screen.findByText(/Draft ready — 2 steps/);
    fireEvent.click(
      screen.getByRole("button", { name: "Open draft on canvas" })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        (
          screen.getByRole("textbox", {
            name: "Workflow name",
          }) as HTMLInputElement
        ).value
      ).toBe(generatedDoc.name)
    );
    // Generation-only: nothing started — no run, no start review.
    expect(screen.queryByText("Start run")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("Project context picker lists every project", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const first = {
      ...project,
      id: "p0",
      name: "First folder",
    };
    renderBuilder(null, [first, project]);
    await screen.findByRole("region", { name: "Workflow builder" });
    fireEvent.click(screen.getByText("Settings"));
    const label = screen.getByText("Project context")
      .parentElement as HTMLElement;
    fireEvent.click(within(label).getByRole("combobox"));
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
        "No project",
        "First folder",
        "stoa",
      ])
    );
  });
});
