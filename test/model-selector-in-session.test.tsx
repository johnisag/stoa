// @vitest-environment jsdom
/**
 * OpenCode's main TUI has no model flag, so a model typed into Stoa would never
 * reach the launch. The New Session model field gives way to a note pointing at
 * OpenCode's in-session `/models`; agents that take a launch model keep theirs.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ModelSelector } from "@/components/NewSessionDialog/ModelSelector";
import { IN_SESSION_MODEL_NOTE } from "@/lib/model-catalog";

afterEach(cleanup);

describe("ModelSelector for an agent that picks its model in-session", () => {
  it("shows the /models note instead of a model field for OpenCode", () => {
    render(<ModelSelector agentType="opencode" value="" onChange={() => {}} />);
    expect(screen.getByText(IN_SESSION_MODEL_NOTE)).toBeTruthy();
    expect(IN_SESSION_MODEL_NOTE).toContain("/models");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("keeps the free-text model field for Hermes", () => {
    render(
      <ModelSelector agentType="hermes" value="kimi-k3" onChange={() => {}} />
    );
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect(screen.queryByText(IN_SESSION_MODEL_NOTE)).toBeNull();
  });
});
