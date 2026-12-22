// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { fleetNavEntry, NavIconButton } from "@/components/nav/fleet-nav";

// V3 §3.1: the Runs destination = the Fleet Board recomposed — the existing
// lanes stay attention-first at the top, and a compact "Workflow runs" section
// below reuses the Workflows view's RunsList + RunDetail (no second engine).
const state = vi.hoisted(() => ({
  runs: [
    {
      id: "wf-run-1",
      name: "Nightly sweep",
      status: "running",
      createdAt: new Date().toISOString(),
      steps: { pending: 2, running: 1, succeeded: 1, failed: 0, skipped: 0 },
    },
    {
      id: "wf-run-2",
      name: "Old batch",
      status: "succeeded",
      createdAt: new Date().toISOString(),
      steps: { pending: 0, running: 0, succeeded: 3, failed: 0, skipped: 0 },
    },
  ],
  onOpenSession: vi.fn(),
}));

vi.mock("@/data/fleet-board/useFleetBoard", () => ({
  useFleetBoard: () => ({
    lanes: {
      queued: [],
      working: [],
      in_review: [],
      verified: [],
      merged: [],
      failed: [],
    },
    repoById: new Map(),
    total: 0,
    needsMeCount: 0,
    elicitationCount: 0,
    elicitationError: false,
    elicitationFetching: false,
    fleetError: false,
    fleetFetching: false,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
    refetchFleetRuns: vi.fn(),
    refetchElicitations: vi.fn(),
  }),
}));
vi.mock("@/data/pipelines/queries", () => ({
  useListRuns: () => ({
    data: { pages: [{ runs: state.runs }] },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    isFetchingNextPage: false,
  }),
}));
vi.mock("@/components/views/WorkflowsView/RunDetail", () => ({
  RunDetail: ({
    runId,
    onBack,
  }: {
    runId: string;
    onBack: () => void;
    open?: boolean;
    onOpenSession?: (id: string) => void;
    sessions?: unknown[];
  }) => (
    <div>
      <span data-testid="run-detail">{runId}</span>
      <button type="button" onClick={onBack}>
        back
      </button>
    </div>
  ),
}));
vi.mock("@/components/views/FleetBoardView/FleetCard", () => ({
  FleetCard: () => null,
}));
vi.mock("@/components/views/FleetBoardView/FleetBoardHelp", () => ({
  FleetBoardHelp: () => null,
}));

import { FleetBoardView } from "@/components/views/FleetBoardView";

const LANES = [
  "queued",
  "working",
  "in_review",
  "verified",
  "merged",
  "failed",
];

describe("Runs view (Fleet Board recomposed)", () => {
  afterEach(() => {
    cleanup();
    state.onOpenSession.mockClear();
  });

  it("labels the destination Runs and keeps the board's attention line", () => {
    render(
      <TooltipProvider>
        <FleetBoardView sessions={[]} />
      </TooltipProvider>
    );
    expect(screen.getByText("Runs")).toBeTruthy();
    expect(screen.getByText(/0 on the board/)).toBeTruthy();
    expect(screen.queryByText("Fleet Board")).toBeNull();
    expect(screen.getByRole("button", { name: "How Runs works" })).toBeTruthy();
  });

  it("surfaces the workflow-runs section with the active-run count", () => {
    render(
      <TooltipProvider>
        <FleetBoardView sessions={[]} />
      </TooltipProvider>
    );
    const section = screen.getByTestId("workflow-runs-section");
    expect(section).toBeTruthy();
    expect(screen.getByText("Workflow runs")).toBeTruthy();
    expect(screen.getByText("1 active")).toBeTruthy();
    // Every run row is listed.
    expect(screen.getByText("Nightly sweep")).toBeTruthy();
    expect(screen.getByText("Old batch")).toBeTruthy();
  });

  it("opens a run's detail in place and returns to the list", () => {
    render(
      <TooltipProvider>
        <FleetBoardView sessions={[]} onOpenSession={state.onOpenSession} />
      </TooltipProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: /Nightly sweep/ }));
    expect(screen.getByTestId("run-detail").textContent).toBe("wf-run-1");
    fireEvent.click(screen.getByRole("button", { name: "back" }));
    expect(screen.queryByTestId("run-detail")).toBeNull();
    expect(screen.getByText("Nightly sweep")).toBeTruthy();
  });

  it("section headers carry the 44 px phone hit area on their icon buttons", () => {
    render(
      <TooltipProvider>
        <FleetBoardView sessions={[]} onClose={vi.fn()} />
      </TooltipProvider>
    );
    for (const name of ["How Runs works", "Close Runs"]) {
      const classes = screen
        .getByRole("button", { name })
        .className.split(/\s+/);
      for (const token of ["h-11", "w-11", "md:h-8", "md:w-8"]) {
        expect(classes, `${name}: ${token}`).toContain(token);
      }
    }
  });

  it("renders the empty board without losing the workflow runs", () => {
    render(
      <TooltipProvider>
        <FleetBoardView sessions={[]} />
      </TooltipProvider>
    );
    expect(
      screen.getByText("Fleet idle — create a Fleet run or dispatch a task.")
    ).toBeTruthy();
    expect(screen.getByTestId("workflow-runs-section")).toBeTruthy();
  });

  it("the shared pane-header icon button keeps a 44 px phone hit area (UI-007)", () => {
    // NavIconButton is THE control behind every pane view header (Dispatch,
    // Verdict Inbox, Workflows, Runs): 44 px below 768 px, 32 px desktop row.
    render(
      <TooltipProvider>
        <NavIconButton
          entry={fleetNavEntry("dispatch")}
          onClick={() => {}}
          variant="header"
        />
      </TooltipProvider>
    );
    const classes = screen
      .getByRole("button", { name: "Dispatch (GitHub issues to agents)" })
      .className.split(/\s+/);
    for (const token of ["h-11", "w-11", "md:h-8", "md:w-8"]) {
      expect(classes, token).toContain(token);
    }
  });
});

// Keep the lane ids honest: the section composes with the real LANES list.
describe("Runs view lanes", () => {
  it("mocks cover the real lane ids the board buckets", async () => {
    const { LANES: realLanes } = await import("@/lib/fleet-board/lanes");
    expect(realLanes.map((l) => l.id)).toEqual(LANES);
  });
});
