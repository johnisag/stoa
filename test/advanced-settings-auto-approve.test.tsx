// @vitest-environment jsdom
/**
 * Cline's TUI auto-approves every tool call by default, and the New Session
 * dialog launches it that way, so the box must read as ON (with the warning),
 * never "not supported". Agents with a real flag keep the normal toggle.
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
      enableOrchestration={false}
      onEnableOrchestrationChange={() => {}}
      budgetUsd=""
      onBudgetUsdChange={() => {}}
    />
  );
  return screen.getByLabelText(/Auto-approve tool calls/) as HTMLInputElement;
}

describe("AdvancedSettings auto-approve box", () => {
  it("shows Cline's own auto-approve as on, disabled, with the warning", () => {
    const box = renderFor("cline");
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
    expect(
      screen.getByText(
        /Cline's own setting, on by default; Shift\+Tab toggles it/
      )
    ).toBeTruthy();
    expect(screen.queryByText("(not supported)")).toBeNull();
    expect(screen.getByText(/without asking you first/)).toBeTruthy();
  });

  it("keeps 'not supported' and no warning for an agent without either", () => {
    const box = renderFor("prime");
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
});
