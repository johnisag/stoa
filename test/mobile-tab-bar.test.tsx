// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MobileTabBar } from "@/components/Pane/MobileTabBar";
import type { Session } from "@/lib/db";

vi.mock("@/data/verdict-inbox/useAttentionCount", () => ({
  useAttentionCount: () => 0,
}));
vi.mock("@/lib/client/backend", () => ({
  getActiveBackend: () => Promise.resolve("pty"),
}));
vi.mock("@/components/ContextMeter", () => ({ ContextMeter: () => null }));

beforeAll(() => {
  // Radix Popper measures its anchor; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(cleanup);

const session = (id: string) =>
  ({
    id,
    name: `session ${id}`,
    project_id: null,
    working_directory: "/repo",
    auto_approve: 0,
  }) as unknown as Session;

const sessions = [session("a"), session("b"), session("c")];

function renderBar(overrides: Partial<Parameters<typeof MobileTabBar>[0]>) {
  return render(
    <MobileTabBar
      session={sessions[1]}
      sessions={sessions}
      projects={[]}
      viewMode="terminal"
      isConductor={false}
      workerCount={0}
      onViewModeChange={vi.fn()}
      onSelectSession={vi.fn()}
      {...overrides}
    />
  );
}

describe("MobileTabBar", () => {
  it("names its icon-only controls and exposes the pressed view mode", () => {
    renderBar({ onMenuClick: vi.fn(), viewMode: "git" });
    expect(screen.getByRole("button", { name: "Open sidebar" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Previous session" })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next session" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Git" }).getAttribute("aria-pressed")
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Terminal" })
        .getAttribute("aria-pressed")
    ).toBe("false");
  });

  it("lists Quick switch and every wired fleet destination in the Fleet menu", () => {
    const onLiveWall = vi.fn();
    const onQuickSwitch = vi.fn();
    renderBar({
      onInsightClick: vi.fn(),
      onDispatchClick: vi.fn(),
      onWorkflowsClick: vi.fn(),
      onVerdictInboxClick: vi.fn(),
      onFleetBoardClick: vi.fn(),
      onFleetManagementClick: vi.fn(),
      onLiveWallClick: onLiveWall,
      onAgentMonitorClick: vi.fn(),
      onActivityClick: vi.fn(),
      onAskStoaClick: vi.fn(),
      onQuickSwitchClick: onQuickSwitch,
    });

    fireEvent.keyDown(screen.getByRole("button", { name: "Fleet" }), {
      key: "Enter",
    });
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent)
    ).toEqual([
      "Quick switch",
      "Insight",
      "Dispatch",
      "Workflows",
      "Verdict Inbox",
      "Fleet Board",
      "Fleet Management",
      "Live Wall",
      "Agent Monitor",
      "Activity",
      "Ask Stoa",
    ]);

    fireEvent.click(screen.getByRole("menuitem", { name: "Live Wall" }));
    expect(onLiveWall).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByRole("button", { name: "Fleet" }), {
      key: "Enter",
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Quick switch" }));
    expect(onQuickSwitch).toHaveBeenCalledTimes(1);
  });

  it("omits unwired destinations and the launcher when nothing is wired", () => {
    renderBar({});
    expect(screen.queryByRole("button", { name: "Fleet" })).toBeNull();
  });
});
