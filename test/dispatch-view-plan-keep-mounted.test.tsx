// @vitest-environment jsdom
/**
 * Switching Dispatch tabs or opening Help must not unmount PlanConsole: the
 * planner session id and edited drafts live only in its state.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DispatchView } from "@/components/views/DispatchView";

vi.mock("@/data/dispatch/queries", () => ({
  usePendingQuery: () => ({ data: [] }),
  useBoardQuery: () => ({ data: [] }),
  useDispatchReposQuery: () => ({ data: [] }),
  useStartPlan: () => ({ mutateAsync: vi.fn(), isPending: false }),
  usePlanPoll: () => ({ data: undefined }),
  useApprovePlan: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCancelPlan: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("@/components/views/DispatchView/AllocationConsole", () => ({
  AllocationConsole: () => <div data-testid="allocation-console" />,
}));
vi.mock("@/components/views/DispatchView/Backlog", () => ({
  Backlog: () => <div data-testid="backlog-panel" />,
}));
vi.mock("@/components/views/DispatchView/InFlightBoard", () => ({
  InFlightBoard: () => <div data-testid="in-flight-board" />,
}));
vi.mock("@/components/views/DispatchView/DispatchHelp", () => ({
  DispatchHelp: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="dispatch-help">
      <button onClick={onClose}>Close help</button>
    </div>
  ),
}));

const SPEC_PLACEHOLDER = /Paste a spec, or describe a milestone/;
const SPEC_TEXT = "Split auth and billing into independent tasks";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
});

describe("DispatchView plan persistence", () => {
  it("keeps the typed spec across tab switches and Help toggles", () => {
    render(<DispatchView />);

    fireEvent.click(screen.getByRole("tab", { name: "Plan" }));
    const textarea = screen.getByPlaceholderText(
      SPEC_PLACEHOLDER
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: SPEC_TEXT } });
    expect(textarea.value).toBe(SPEC_TEXT);

    // Switch away to Backlog and back to Plan.
    fireEvent.click(screen.getByRole("tab", { name: "Backlog" }));
    expect(screen.getByTestId("backlog-panel")).toBeTruthy();
    expect(textarea.isConnected).toBe(true);

    fireEvent.click(screen.getByRole("tab", { name: "Plan" }));
    expect(
      (screen.getByPlaceholderText(SPEC_PLACEHOLDER) as HTMLTextAreaElement)
        .value
    ).toBe(SPEC_TEXT);

    // Open Help and close it with the header toggle.
    fireEvent.click(screen.getByRole("button", { name: "How Dispatch works" }));
    expect(screen.getByTestId("dispatch-help")).toBeTruthy();
    expect(textarea.isConnected).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "How Dispatch works" }));
    expect(screen.queryByTestId("dispatch-help")).toBeNull();
    expect(
      (screen.getByPlaceholderText(SPEC_PLACEHOLDER) as HTMLTextAreaElement)
        .value
    ).toBe(SPEC_TEXT);
    expect(textarea.value).toBe(SPEC_TEXT);
  });
});
