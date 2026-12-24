// @vitest-environment jsdom
/**
 * The "From specifications" form (WF-002) and its generation flow
 * (WF-010…014, WF-021/022/027/028), over a mocked fetch:
 *  - project + exactly one source choice (specs.md file OR folder);
 *  - Agents bounds 1–40 gate Generate;
 *  - "same harness and model for everyone" defaults ON; separate profiles
 *    reveal exactly Conductor and Workers;
 *  - harness lists come from lib/pipeline/generation-profiles.ts; a harness
 *    without a launch model flag shows the in-session note, no model field;
 *  - the manifest preview (file count/size/ignored/limits) launches NOTHING —
 *    only Generate POSTs the generate route;
 *  - validating/generating/draft_ready/failed/canceled surface, Generate is
 *    disabled while active, Cancel aborts, and a dirty canvas asks before the
 *    draft replaces it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  ConfirmProvider,
  type ConfirmOptions,
} from "@/components/ConfirmProvider";
import { WorkflowGenerateForm } from "@/components/views/WorkflowsView/WorkflowGenerateForm";
import type { Project } from "@/lib/db/types";
import type { GenerateWorkflowResponse } from "@/lib/pipeline/generation-contract";
import { docWith, step } from "./workflow-fixtures";

// The manifest query + Radix settle slowly under jsdom; give every findBy*
// probe room (CI machines are slow).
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

const project: Project = {
  id: "p1",
  name: "stoa",
  working_directory: "C:\\repos\\stoa",
  agent_type: "claude",
  default_model: "",
  initial_prompt: null,
  expanded: false,
  sort_order: 0,
  created_at: "",
  updated_at: "",
};

const manifest = {
  files: [
    { path: "specs.md", bytes: 2048, sha256: "aa" },
    { path: "docs/more.md", bytes: 1024, sha256: "bb" },
  ],
  totalBytes: 3072,
  ignoredCount: 2,
  digest: "digest-1",
};

const generated: GenerateWorkflowResponse = {
  doc: docWith(step("plan"), step("build", ["plan"])),
  executionDefaults: {
    agentCount: 4,
    sameProfileForAll: true,
    conductor: { agent: "claude", model: null },
    worker: { agent: "claude", model: null },
  },
  manifest,
  generationId: "gen-server-1",
  warnings: ["Ignored 2 unsupported files."],
};

type HandlerResponse = { status: number; body: unknown };

function setupFetch(opts: {
  generate?: HandlerResponse | "gate";
  manifest?: HandlerResponse;
}) {
  let release: (() => void) | null = null;
  const gate =
    opts.generate === "gate"
      ? new Promise<void>((resolve) => {
          release = resolve;
        })
      : null;
  const calls: { url: string; body: unknown }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (url === "/api/command/generate-workflow/manifest") {
      const m = opts.manifest;
      if (m) {
        return {
          ok: m.status < 400,
          status: m.status,
          json: async () => m.body,
        };
      }
      return { ok: true, status: 200, json: async () => ({ manifest }) };
    }
    if (url === "/api/command/generate-workflow") {
      if (gate) {
        await gate;
        // Real fetch rejects an aborted request; mirror that so Cancel works.
        if (init?.signal?.aborted) {
          throw new DOMException("The operation was aborted.", "AbortError");
        }
        return {
          ok: true,
          status: 200,
          json: async () => generated,
        };
      }
      // Reaching here means the gate branch was not taken, so a "gate" value
      // can never be observed; narrow the union for TS.
      const out =
        opts.generate && opts.generate !== "gate"
          ? opts.generate
          : { status: 200, body: generated };
      return {
        ok: out.status < 400,
        status: out.status,
        json: async () => out.body,
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, release: () => release?.() };
}

function renderForm(
  over: {
    dirty?: boolean;
    onApply?: (r: GenerateWorkflowResponse) => void;
    onClose?: () => void;
    initial?: {
      projectId?: string | null;
      source?: { kind: "file" | "folder"; path: string } | null;
    };
  } = {}
) {
  const onApply = over.onApply ?? vi.fn();
  const onClose = over.onClose ?? vi.fn();
  render(
    <WorkflowGenerateForm
      projects={[project]}
      draftId="draft-12345678"
      getFingerprint={() => "fp-1"}
      dirty={over.dirty ?? false}
      confirm={async () => true}
      initial={
        over.initial !== undefined
          ? over.initial
          : {
              projectId: "p1",
              source: { kind: "file", path: "C:\\repos\\stoa\\specs.md" },
            }
      }
      onClose={onClose}
      onApply={onApply}
    />,
    { wrapper: createWrapper() }
  );
  return { onApply, onClose };
}

function generateButton() {
  return screen.getByRole("button", { name: "Generate from specs" });
}

beforeEach(() => {
  setupFetch({});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorkflowGenerateForm", () => {
  it("shows the manifest preview and launches NOTHING but the manifest check (WF-020)", async () => {
    const { calls } = setupFetch({});
    renderForm();
    const previewEl = await screen.findByText(/2 files/);
    expect(previewEl.closest("div")?.textContent).toMatch(/3 KB total/);
    expect(
      screen.getByText(/Limits: 20 files, 64 KB each, 256 KB total/)
    ).toBeTruthy();
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    for (const call of calls) {
      expect(call.url).toBe("/api/command/generate-workflow/manifest");
    }
    expect(
      screen.getByRole("button", { name: "Generate from specs" })
    ).toBeTruthy();
    // Closing without Generate never hits the generate route.
    expect(calls.some((c) => c.url === "/api/command/generate-workflow")).toBe(
      false
    );
  });

  it("shows a source error with its fix and disables Generate", async () => {
    setupFetch({
      manifest: {
        status: 422,
        body: {
          error:
            "specs.md is 130 KB; each specification file is limited to 64 KB.",
          code: "SPEC_FILE_TOO_LARGE",
          path: "specs.md",
        },
      },
    });
    renderForm();
    await waitFor(
      () =>
        expect(document.body.textContent).toMatch(
          /each specification file is limited to 64 KB/
        ),
      { timeout: 3000 }
    );
    expect(screen.getByText(/SPEC_FILE_TOO_LARGE/)).toBeTruthy();
    expect(generateButton()).toHaveProperty("disabled", true);
  });

  it("offers exactly two source kinds; switching clears the source until re-chosen", async () => {
    const { calls } = setupFetch({});
    renderForm();
    await waitFor(() => expect(document.body.textContent).toMatch(/2 files/), {
      timeout: 3000,
    });
    expect(document.body.textContent).toMatch(/2 files/);
    const file = screen.getByLabelText("A specs.md file") as HTMLInputElement;
    const folder = screen.getByLabelText(
      "A specification folder"
    ) as HTMLInputElement;
    expect(file.checked).toBe(true);
    expect(folder.checked).toBe(false);
    fireEvent.click(folder);
    // The folder source is not chosen yet — preview and Generate both stop.
    expect(screen.queryByText(/2 files/)).toBeNull();
    expect(generateButton()).toHaveProperty("disabled", true);
    expect(calls.some((c) => c.url === "/api/command/generate-workflow")).toBe(
      false
    );
    // Back to the file kind: the source itself was cleared with the switch —
    // the operator re-picks through the picker (the server stays the authority).
    fireEvent.click(file);
    expect(screen.queryByText(/2 files/)).toBeNull();
    expect(generateButton()).toHaveProperty("disabled", true);
    expect(calls.some((c) => c.url === "/api/command/generate-workflow")).toBe(
      false
    );
  });

  it("bounds Agents to 1–40 and disables Generate outside them", async () => {
    renderForm();
    await screen.findByText(/2 files/);
    const agents = screen.getByRole("spinbutton", { name: "Agents" });
    fireEvent.change(agents, { target: { value: "0" } });
    expect(screen.getByText(/whole number between 1 and 40/)).toBeTruthy();
    expect(generateButton()).toHaveProperty("disabled", true);
    fireEvent.change(agents, { target: { value: "41" } });
    expect(generateButton()).toHaveProperty("disabled", true);
    fireEvent.change(agents, { target: { value: "40" } });
    await waitFor(() =>
      expect(generateButton()).toHaveProperty("disabled", false)
    );
    fireEvent.change(agents, { target: { value: "1" } });
    await waitFor(() =>
      expect(generateButton()).toHaveProperty("disabled", false)
    );
  });

  it("defaults same-for-all ON with one shared group; off reveals Conductor + Workers", async () => {
    renderForm();
    await screen.findByText(/2 files/);
    const toggle = screen.getByRole("switch", {
      name: /Use the same harness and model for everyone/,
    }) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked") ?? toggle.dataset.state).toMatch(
      /true|checked/
    );
    // ON: exactly one harness/model group, drawn from SAME_FOR_ALL_AGENTS.
    expect(screen.getAllByLabelText("Harness")).toHaveLength(1);
    expect(screen.queryByText("Workers")).toBeNull();
    fireEvent.click(screen.getAllByLabelText("Harness")[0]);
    const sharedOptions = screen
      .getAllByRole("option")
      .map((o) => o.textContent);
    for (const name of ["Claude Code", "Codex"]) {
      expect(
        sharedOptions.some((t) => t?.includes(name)),
        name
      ).toBe(true);
    }

    // OFF: exactly two groups — Conductor and Workers (WF-010).
    fireEvent.click(toggle);
    expect(await screen.findByText("Conductor")).toBeTruthy();
    expect(screen.getByText("Workers")).toBeTruthy();
    expect(screen.getAllByLabelText("Harness")).toHaveLength(2);

    // The Workers harness list comes from WORKER_AGENTS — it includes
    // harnesses that cannot run the one-shot generator.
    const harnesses = screen.getAllByLabelText("Harness");
    fireEvent.click(harnesses[1]);
    const workerOptions = screen
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(workerOptions.some((t) => t?.includes("OpenCode"))).toBe(true);
  });

  it("a worker harness without a launch model flag shows the note, no model field", async () => {
    // jsdom has no scrollIntoView; Radix Select calls it for the focused option.
    Element.prototype.scrollIntoView = vi.fn();
    renderForm();
    await screen.findByText(/2 files/);
    // Separate profiles, then pick OpenCode (picksModelInSession) as worker.
    fireEvent.click(
      screen.getByRole("switch", {
        name: /Use the same harness and model for everyone/,
      })
    );
    await screen.findByText("Workers");
    const harnesses = screen.getAllByLabelText("Harness");
    fireEvent.click(harnesses[1]);
    fireEvent.click(await screen.findByRole("option", { name: "OpenCode" }));
    await waitFor(() => {
      expect(screen.getByText(/Picked inside the session/)).toBeTruthy();
    });
    // No second Model field next to the worker harness.
    expect(screen.getAllByLabelText("Model").length).toBe(1); // conductor only
  });

  it("runs validating → generating → draft_ready and applies only on Apply", async () => {
    // Gate the conductor response so each phase is observable.
    const gated = setupFetch({ generate: "gate" });
    const onApply = vi.fn();
    renderForm({ onApply });
    await screen.findByText(/2 files/);
    fireEvent.click(generateButton());
    // While a request is active the Generate control is disabled (WF-021).
    await screen.findByText("Validating…");
    expect(generateButton()).toHaveProperty("disabled", true);
    await screen.findByText("Generating…");
    expect(generateButton()).toHaveProperty("disabled", true);
    gated.release();
    expect(await screen.findByText(/Draft ready — 2 steps/)).toBeTruthy();
    expect(screen.getByText(/Nothing has run/)).toBeTruthy();
    expect(screen.getByText(/Ignored 2 unsupported files/)).toBeTruthy();
    // Announced for screen readers (UI-010).
    expect(screen.getByRole("status").textContent).toMatch(/ready/i);

    fireEvent.click(
      screen.getByRole("button", { name: "Open draft on canvas" })
    );
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply.mock.calls[0][0].generationId).toBe("gen-server-1");
    expect(onApply.mock.calls[0][0].doc.nodes).toHaveLength(2);
    // Exactly one generate POST carrying the wire contract's fields.
    const generateCalls = gated.calls.filter(
      (c) => c.url === "/api/command/generate-workflow"
    );
    expect(generateCalls).toHaveLength(1);
    expect(generateCalls[0].body).toMatchObject({
      draftId: "draft-12345678",
      projectId: "p1",
      source: { kind: "file", path: "C:\\repos\\stoa\\specs.md" },
      agentCount: 4,
      sameProfileForAll: true,
      conductor: { agent: "claude", model: null },
      worker: { agent: "claude", model: null },
      summary: null,
    });
    const sentBody = generateCalls[0].body as { generationId?: unknown };
    expect(typeof sentBody.generationId).toBe("string");
  });

  it("surfaces a failed generation and allows a NEW explicit attempt", async () => {
    let fail = true;
    setupFetch({
      get generate() {
        return fail
          ? {
              status: 409,
              body: {
                error: "already generating",
                code: "GENERATION_IN_FLIGHT",
              },
            }
          : { status: 200, body: generated };
      },
    });
    renderForm();
    await screen.findByText(/2 files/);
    fireEvent.click(generateButton());
    // The failure shows in BOTH the failure panel and the live-region announce.
    await waitFor(() =>
      expect(document.body.textContent).toMatch(/already generating/)
    );
    expect(document.body.textContent).toMatch(/GENERATION_IN_FLIGHT/);
    // The next Generate is a NEW attempt (enabled again, new id asserted at the hook level).
    await waitFor(() =>
      expect(generateButton()).toHaveProperty("disabled", false)
    );
    fail = false;
    fireEvent.click(generateButton());
    expect(await screen.findByText(/Draft ready — 2 steps/)).toBeTruthy();
  });

  it("Cancel aborts the request and says the canvas is unchanged", async () => {
    const gated = setupFetch({ generate: "gate" });
    renderForm();
    await screen.findByText(/2 files/);
    fireEvent.click(generateButton());
    await screen.findByText("Generating…");
    fireEvent.click(screen.getByRole("button", { name: "Cancel generation" }));
    gated.release();
    await waitFor(() =>
      expect(document.body.textContent).toMatch(/Generation canceled/)
    );
    expect(document.body.textContent).toMatch(/canvas is unchanged/);
    // Announced for screen readers (UI-010).
    expect(screen.getByRole("status").textContent).toMatch(/canceled/i);
    expect(screen.queryByText(/Draft ready/)).toBeNull();
  });

  it("asks before replacing a dirty canvas; declining keeps the ready draft", async () => {
    setupFetch({});
    const onApply = vi.fn();
    const confirm = vi.fn(async (_opts?: ConfirmOptions) => false); // operator declines
    render(
      <WorkflowGenerateForm
        projects={[project]}
        draftId="draft-12345678"
        getFingerprint={() => "fp-1"}
        dirty
        confirm={confirm}
        initial={{
          projectId: "p1",
          source: { kind: "file", path: "specs.md" },
        }}
        onClose={vi.fn()}
        onApply={onApply}
      />,
      { wrapper: createWrapper() }
    );
    await screen.findByText(/2 files/);
    fireEvent.click(generateButton());
    await screen.findByText(/Draft ready — 2 steps/);
    fireEvent.click(
      screen.getByRole("button", { name: "Open draft on canvas" })
    );
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toMatchObject({
      title: "Replace the current draft?",
    });
    expect(onApply).not.toHaveBeenCalled();
    // The draft stays on offer — Apply again with a yes applies it.
    (confirm as ReturnType<typeof vi.fn>).mockClear();
    const yesConfirm = vi.fn(async () => true);
    // Re-render with a confirming operator is the same flow as the happy path
    // (covered above); here we just assert the declined draft is still shown.
    expect(
      screen.getByRole("button", { name: "Open draft on canvas" })
    ).toBeTruthy();
    void yesConfirm;
  });

  it("lists every project in the picker and defaults to the first", () => {
    Element.prototype.scrollIntoView = vi.fn();
    const first: Project = {
      ...project,
      id: "p0",
      name: "First folder",
    };
    render(
      <WorkflowGenerateForm
        projects={[first, project]}
        draftId="draft-12345678"
        getFingerprint={() => "fp-1"}
        dirty={false}
        confirm={async () => true}
        initial={null}
        onClose={vi.fn()}
        onApply={vi.fn()}
      />,
      { wrapper: createWrapper() }
    );
    const trigger = screen.getByRole("combobox", { name: "Project" });
    expect(trigger.textContent).toBe("First folder");
    fireEvent.click(trigger);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "No project",
      "First folder",
      "stoa",
    ]);
  });
});
