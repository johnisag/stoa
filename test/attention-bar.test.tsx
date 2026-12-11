// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { FleetBar } from "@/components/FleetBar/FleetBar";
import {
  attentionBarState,
  needsAttention,
  rankSessionsByAttention,
} from "@/lib/session-attention";
import type { Session } from "@/lib/db";
import type { SessionStatus } from "@/components/views/types";

afterEach(cleanup);

type Status = SessionStatus["status"];

/** `{ a: "waiting" }` becomes `{ a: { sessionName: "a", status: "waiting" } }`. */
const statuses = (m: Record<string, Status>): Record<string, SessionStatus> =>
  Object.fromEntries(
    Object.entries(m).map(([id, status]) => [id, { sessionName: id, status }])
  );

const ids = (list: { id: string }[]) => list.map((s) => s.id);

// Only the fields the bar reads.
const mk = (id: string) =>
  ({ id, name: `session ${id}` }) as unknown as Session;

describe("attentionBarState", () => {
  it("empty when nobody needs you", () => {
    const state = attentionBarState(
      ["a", "b", "c"].map(mk),
      statuses({ a: "idle", b: "running", c: "dead" }),
      "a"
    );
    expect(state).toEqual({ chips: [], count: 0, visible: false });
  });

  it("hidden when only the session in view needs you", () => {
    const state = attentionBarState(
      ["a", "b"].map(mk),
      statuses({ a: "waiting", b: "idle" }),
      "a"
    );
    expect(ids(state.chips)).toEqual(["a"]);
    expect(state.count).toBe(1);
    expect(state.visible).toBe(false);
  });

  it("visible when another session needs you", () => {
    const state = attentionBarState(
      ["a", "b"].map(mk),
      statuses({ a: "idle", b: "error" }),
      "a"
    );
    expect(ids(state.chips)).toEqual(["b"]);
    expect(state.count).toBe(1);
    expect(state.visible).toBe(true);
  });

  it("counts the session in view too", () => {
    const state = attentionBarState(
      ["a", "b"].map(mk),
      statuses({ a: "waiting", b: "waiting" }),
      "a"
    );
    expect(ids(state.chips)).toEqual(["a", "b"]);
    expect(state.count).toBe(2);
    expect(state.visible).toBe(true);
  });

  it("error and waiting both count, idle, running and dead do not", () => {
    const state = attentionBarState(
      ["i", "r", "d", "w", "e", "no-status"].map(mk),
      statuses({
        i: "idle",
        r: "running",
        d: "dead",
        w: "waiting",
        e: "error",
      }),
      null
    );
    expect(ids(state.chips)).toEqual(["w", "e"]);
    expect(state.count).toBe(2);
    expect(state.visible).toBe(true);
  });

  it("tolerates undefined statuses", () => {
    const empty = { chips: [], count: 0, visible: false };
    expect(attentionBarState(["a", "b"].map(mk), undefined, "a")).toEqual(
      empty
    );
    expect(attentionBarState(["a"].map(mk), undefined)).toEqual(empty);
    expect(attentionBarState([], undefined, null)).toEqual(empty);
  });

  it("keeps the rankSessionsByAttention order", () => {
    // Input order interleaves the tiers, so a plain filter would give e1 first.
    const sessions = ["r", "e1", "w1", "i", "e2", "w2", "d"].map(mk);
    const st = statuses({
      r: "running",
      e1: "error",
      w1: "waiting",
      i: "idle",
      e2: "error",
      w2: "waiting",
      d: "dead",
    });
    const expected = ids(
      rankSessionsByAttention(sessions, st).filter((s) =>
        needsAttention(st[s.id]?.status)
      )
    );
    expect(expected).toEqual(["w1", "w2", "e1", "e2"]);
    expect(ids(attentionBarState(sessions, st, "r").chips)).toEqual(expected);
  });
});

function renderBar(
  sessionIds: string[],
  m: Record<string, Status>,
  activeSessionId?: string
) {
  const onSelect = vi.fn();
  const utils = render(
    <FleetBar
      sessions={sessionIds.map(mk)}
      sessionStatuses={statuses(m)}
      activeSessionId={activeSessionId}
      onSelect={onSelect}
    />
  );
  return { ...utils, onSelect };
}

// Both the desktop strip and the phone button are in the DOM; CSS shows one.
const toolbar = () => screen.getByRole("toolbar");
const phoneButton = () => screen.getByRole("button", { name: /Go to/ });

describe("FleetBar", () => {
  it("renders nothing when nothing needs you", () => {
    const { container } = renderBar(
      ["a", "b"],
      { a: "idle", b: "running" },
      "a"
    );
    expect(container.innerHTML).toBe("");
  });

  it("never says All caught up", () => {
    const cases: [string[], Record<string, Status>, string | undefined][] = [
      [["a", "b"], { a: "idle", b: "running" }, "a"],
      [["a", "b"], { a: "idle", b: "running" }, undefined],
      [["a"], { a: "dead" }, undefined],
      [[], {}, undefined],
      [["a", "b"], { a: "waiting", b: "idle" }, "a"],
      [["a", "b", "c"], { a: "waiting", b: "idle", c: "running" }, "b"],
    ];
    for (const [sessionIds, m, active] of cases) {
      renderBar(sessionIds, m, active);
      expect(screen.queryByText(/caught up/i)).toBeNull();
      // No idle or running totals either.
      expect(screen.queryByText(/\d+ (idle|running)/)).toBeNull();
      cleanup();
    }
  });

  it("says 1 needs you / 2 need you", () => {
    renderBar(["a", "b"], { a: "waiting", b: "idle" }, "b");
    expect(within(toolbar()).getByText("1 needs you")).toBeTruthy();
    expect(toolbar().getAttribute("aria-label")).toBe(
      "Sessions that need you: 1 needs you"
    );
    cleanup();

    renderBar(["a", "b"], { a: "waiting", b: "error" });
    expect(within(toolbar()).getByText("2 need you")).toBeTruthy();
    expect(within(phoneButton()).getByText("2 need you")).toBeTruthy();
  });

  it("a chip selects its session", () => {
    const { onSelect } = renderBar(
      ["a", "b"],
      { a: "waiting", b: "error" },
      "a"
    );
    fireEvent.click(
      within(toolbar()).getByRole("button", { name: "session b, failed" })
    );
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  it("marks the chip of the session in view", () => {
    const { container } = renderBar(
      ["a", "b"],
      { a: "waiting", b: "error" },
      "a"
    );
    const current = container.querySelectorAll('[aria-current="true"]');
    expect(current).toHaveLength(1);
    expect(current[0].getAttribute("aria-label")).toBe("session a, needs you");
  });

  it("hovering a chip does not look like the chip in view", () => {
    renderBar(["a", "b"], { a: "waiting", b: "error" }, "a");
    const [current, other] = within(toolbar())
      .getAllByRole("button")
      .map((chip) => Array.from(chip.classList));
    // The chip in view keeps its full fill on hover; the others get a lighter one.
    expect(current).toContain("bg-sidebar-accent");
    expect(current.filter((c) => c.startsWith("hover:"))).toEqual([]);
    expect(other).toContain("hover:bg-sidebar-accent/60");
    expect(other).not.toContain("bg-sidebar-accent");
    expect(other).not.toContain("hover:bg-sidebar-accent");
  });

  it("the strip scrolls sideways without a scrollbar", () => {
    // A desktop scrollbar would leave the 24 px chips too little of the 32 px
    // strip and add a vertical bar. The app's unlayered class, not a bracketed
    // utility: that one loses to the unlayered thin-scrollbar rule in Firefox.
    renderBar(["a", "b"], { a: "waiting", b: "error" });
    const classes = Array.from(toolbar().classList);
    expect(classes).toContain("overflow-x-auto");
    expect(classes).toContain("scrollbar-none");
    expect(classes).not.toContain("[scrollbar-width:none]");
    expect(classes).not.toContain("[&::-webkit-scrollbar]:hidden");
  });

  it("the strip is for desktop and the button for phones", () => {
    // jsdom applies no CSS, so these classes are the only lock on the split.
    renderBar(["a", "b"], { a: "waiting", b: "error" });
    const strip = Array.from(toolbar().classList);
    expect(strip).toContain("hidden");
    expect(strip).toContain("md:flex");
    expect(strip).toContain("h-8");
    const button = Array.from(phoneButton().classList);
    expect(button).toContain("md:hidden");
    expect(button).toContain("h-11");
  });

  it("the phone button goes to the session after the one in view", () => {
    // Ranked chips: a, c (waiting), then b (error). a is in view, so c is next.
    const { onSelect } = renderBar(
      ["a", "b", "c"],
      { a: "waiting", b: "error", c: "waiting" },
      "a"
    );
    const button = phoneButton();
    expect(button.getAttribute("aria-label")).toBe(
      "3 need you. Go to session c"
    );
    fireEvent.click(button);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("c");
  });

  it("the phone button cycles through every session that needs you", () => {
    // Three waiting sessions in rank order: each tap goes to the one after the
    // session in view, wrapping round; from an idle session (D) it starts at A.
    const m: Record<string, Status> = {
      A: "waiting",
      B: "waiting",
      C: "waiting",
      D: "idle",
    };
    for (const [active, target] of [
      ["A", "B"],
      ["B", "C"],
      ["C", "A"],
      ["D", "A"],
    ]) {
      const { onSelect } = renderBar(["A", "B", "C", "D"], m, active);
      fireEvent.click(phoneButton());
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith(target);
      cleanup();
    }
  });

  it("renders nothing when the only one is in view", () => {
    const { container } = renderBar(
      ["a", "b"],
      { a: "waiting", b: "idle" },
      "a"
    );
    expect(container.innerHTML).toBe("");
  });
});
