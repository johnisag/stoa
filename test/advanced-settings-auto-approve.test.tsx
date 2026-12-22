// @vitest-environment jsdom
/**
 * The auto-approve box shows (and the dialog submits) the user's toggle only
 * for an agent with a bypass flag; an agent without one reads "not supported".
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AdvancedSettings } from "@/components/NewSessionDialog/AdvancedSettings";
import type { AgentType } from "@/lib/providers";

afterEach(cleanup);

function renderFor(agentType: AgentType, skipPermissions = false) {
  render(
    <AdvancedSettings
      open
      onOpenChange={() => {}}
      agentType={agentType}
      useTmux={false}
      onUseTmuxChange={() => {}}
      skipPermissions={skipPermissions}
      onSkipPermissionsChange={() => {}}
    />
  );
  return screen.getByLabelText(/Auto-approve tool calls/) as HTMLInputElement;
}

describe("AdvancedSettings auto-approve box", () => {
  it("keeps 'not supported' and no warning for an agent without a bypass flag", () => {
    const box = renderFor("prime", true);
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(true);
    expect(screen.getByText("(not supported)")).toBeTruthy();
    expect(screen.queryByText(/without asking you first/)).toBeNull();
  });

  it("leaves a flag-backed agent's toggle to the user", () => {
    expect(renderFor("claude").checked).toBe(false);
    cleanup();
    const box = renderFor("claude", true);
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(false);
    expect(screen.getByText(/without asking you first/)).toBeTruthy();
  });

  it("has no session budget field or cap explanation", () => {
    renderFor("claude");
    expect(screen.queryByLabelText(/budget/i)).toBeNull();
    expect(screen.queryByText(/STOA_BUDGET_PARK/)).toBeNull();
    expect(screen.queryByText(/no budget/i)).toBeNull();
    expect(screen.queryByText(/80%/)).toBeNull();
  });

  it("has no Enable orchestration control", () => {
    renderFor("claude");
    expect(screen.queryByLabelText(/Enable orchestration/)).toBeNull();
    expect(screen.queryByText(/spawn_worker/)).toBeNull();
  });
});
