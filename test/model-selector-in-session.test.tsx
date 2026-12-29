// @vitest-environment jsdom
/**
 * OpenCode's main TUI has no model flag, so a model typed into Stoa would never
 * reach the launch. The New Session model field gives way to a note pointing at
 * OpenCode's in-session `/models`; agents that take a launch model keep theirs.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  ModelSelector,
  SETTINGS_FILE_MODEL_NOTE,
} from "@/components/NewSessionDialog/ModelSelector";
import {
  FREEHAND_MODEL_PLACEHOLDER,
  IN_SESSION_MODEL_NOTE,
} from "@/lib/model-catalog";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ModelSelector for an agent that picks its model in-session", () => {
  it("shows the /models note instead of a model field for OpenCode", () => {
    render(<ModelSelector agentType="opencode" value="" onChange={() => {}} />);
    expect(screen.getByText(IN_SESSION_MODEL_NOTE)).toBeTruthy();
    expect(IN_SESSION_MODEL_NOTE).toContain("/models");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("steps aside for a custom Claude Code settings file, which decides the model", () => {
    // `--model` outranks the model a settings file configures.
    render(
      <ModelSelector
        agentType="claude"
        value="sonnet"
        onChange={() => {}}
        decidedBySettingsFile
      />
    );
    expect(screen.getByText(SETTINGS_FILE_MODEL_NOTE)).toBeTruthy();
    expect(SETTINGS_FILE_MODEL_NOTE).toContain("/model");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("keeps the dropdown for Claude Code on the default settings", () => {
    render(
      <ModelSelector agentType="claude" value="sonnet" onChange={() => {}} />
    );
    expect(screen.getByRole("combobox")).toBeTruthy();
    expect(screen.queryByText(SETTINGS_FILE_MODEL_NOTE)).toBeNull();
  });

  it("offers provider and model dropdowns (no free-text box) for Hermes", () => {
    render(
      <ModelSelector
        agentType="hermes"
        value="zai:glm-5.4"
        onChange={() => {}}
      />
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByLabelText("Provider").textContent).toContain("Z.AI");
    expect(screen.getByLabelText("Model").textContent).toContain("GLM 5.4");
  });

  it("shows FreeHand's Kimi/GLM/Alibaba prefixes and active-connection default", () => {
    render(<ModelSelector agentType="freehand" value="" onChange={() => {}} />);
    // Locked to the SHARED constant: every dialog must offer the same examples.
    // The datalist suggestions promote the input to role "combobox".
    expect(screen.getByRole("combobox")).toHaveProperty(
      "placeholder",
      FREEHAND_MODEL_PLACEHOLDER
    );
    expect(FREEHAND_MODEL_PLACEHOLDER).toContain("ali:auto");
    expect(
      screen.getByText(/Keys come from FreeHand's credential store/)
    ).toBeTruthy();
  });

  it("keeps a free-text input for Codex, with datalist suggestions on fetch success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          models: [{ value: "gpt-5.5", label: "GPT-5.5" }],
        }),
      }))
    );
    const { container } = render(
      <ModelSelector agentType="codex" value="gpt-5.5" onChange={() => {}} />
    );
    // Free-text input (no Radix dropdown)…
    const input = screen.getByRole("textbox") as HTMLInputElement;
    expect(input).toHaveProperty("value", "gpt-5.5");
    expect(input.placeholder).toContain("blank for Codex's configured default");
    expect(screen.queryByRole("combobox")).toBeNull();
    // …and the suggestions arrive once fetched, wired via the `list` attribute.
    await waitFor(() => {
      expect(container.querySelector("datalist option")).toBeTruthy();
    });
    expect(container.querySelector("datalist option")).toHaveProperty(
      "value",
      "gpt-5.5"
    );
    expect(input.list).toBe(container.querySelector("datalist"));
  });

  it("degrades to a plain Codex input when the suggestions fetch fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 403 }))
    );
    const { container } = render(
      <ModelSelector agentType="codex" value="" onChange={() => {}} />
    );
    expect(screen.getByRole("textbox")).toBeTruthy();
    // No suggestions → no dangling datalist reference.
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith("/api/codex-models");
    });
    expect(container.querySelector("datalist")).toBeNull();
    expect(
      (screen.getByRole("textbox") as HTMLInputElement).getAttribute("list")
    ).toBeNull();
  });
});
