// @vitest-environment jsdom
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ComponentProps } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { SessionCard } from "@/components/SessionCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Session } from "@/lib/db";

const h = vi.hoisted(() => ({
  muted: false,
  mutate: vi.fn(),
  toggleMute: vi.fn(),
}));

vi.mock("@/hooks/useSessionMute", () => ({
  useSessionMute: () => ({ muted: h.muted, toggle: h.toggleMute }),
}));
vi.mock("@/data/sessions/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/data/sessions/queries")>()),
  useRespondToSession: () => ({ mutate: h.mutate, isPending: false }),
}));
// Stream calm owns the dot's shapes and colours (tested in its own file). A
// neutral stub keeps this file about the row's own classes, and still shows
// the row draws its dot through statusGlyph.
vi.mock("@/components/status-glyph", async () => {
  const { createElement } = await import("react");
  return {
    statusGlyph: (s?: string) =>
      createElement("span", {
        "data-testid": "status-dot",
        "data-status": s ?? "none",
      }),
  };
});
// The modals mount only from menu items, and none is opened here.
vi.mock("@/components/SessionDiffModal", () => ({
  SessionDiffModal: () => null,
}));
vi.mock("@/components/PreviewPanel", () => ({ PreviewPanel: () => null }));
vi.mock("@/components/SnapshotTimeline", () => ({
  SnapshotTimeline: () => null,
}));
vi.mock("@/components/PromptQueueModal", () => ({
  PromptQueueModal: () => null,
}));
vi.mock("@/components/SessionSummaryModal", () => ({
  SessionSummaryModal: () => null,
}));
vi.mock("@/components/AutoModeDialog", () => ({ AutoModeDialog: () => null }));

beforeAll(() => {
  // Radix Popper measures its anchor; jsdom has no ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

beforeEach(() => {
  h.muted = false;
  h.mutate.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Props = ComponentProps<typeof SessionCard>;

/** SQLite's naive UTC form, about five and a half minutes ago ("5m"). */
const fiveMinutesAgo = () =>
  new Date(Date.now() - 5.5 * 60_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");

function makeSession(overrides: Record<string, unknown> = {}): Session {
  return {
    id: "s1",
    name: "alpha",
    tmux_name: "stoa-alpha",
    updated_at: fiveMinutesAgo(),
    working_directory: "/repo",
    parent_session_id: null,
    project_id: null,
    agent_type: "claude",
    auto_approve: 0,
    branch_name: null,
    pr_url: null,
    pr_number: null,
    pr_status: null,
    conductor_session_id: null,
    ...overrides,
  } as unknown as Session;
}

const PR = {
  pr_number: 12,
  pr_status: "open",
  pr_url: "https://example.com/pull/12",
};

// Every input that used to be its own badge, at once (mute comes from the hook).
const everyBadge = (): Partial<Props> => ({
  session: makeSession({ auto_approve: 1, parent_session_id: "p1", ...PR }),
  verifyStatus: "fail",
  verifyOutput: "1 test failed",
  verifyRanAt: "2026-12-11 11:59:00",
  rateLimited: true,
  rateLimitResetAt: Date.now() + 5 * 60_000,
  conflictCount: 3,
});

function renderCard(props: Partial<Props> = {}) {
  const onSelect = vi.fn();
  const onToggleSelect = vi.fn();
  const onRename = vi.fn();
  const card = (p: Partial<Props>) => (
    <TooltipProvider>
      <SessionCard
        session={makeSession()}
        tmuxStatus="idle"
        onSelect={onSelect}
        onToggleSelect={onToggleSelect}
        onRename={onRename}
        {...p}
      />
    </TooltipProvider>
  );
  const utils = render(card(props));
  const row = utils.container.querySelector<HTMLElement>("[data-session-row]");
  if (!row) throw new Error("no [data-session-row]");
  const rerenderCard = (p: Partial<Props>) => utils.rerender(card(p));
  return { ...utils, row, onSelect, onToggleSelect, onRename, rerenderCard };
}

/** The card ignores an Enter or a blur in the first 100 ms of a rename. */
const pastRenameGuard = () => new Promise((r) => setTimeout(r, 150));

// The class attribute, not className: an svg's className is not a string.
const tokens = (el: Element) =>
  (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

const CASES: { name: string; props: () => Partial<Props>; muted?: boolean }[] =
  [
    { name: "idle", props: () => ({ tmuxStatus: "idle" }) },
    {
      name: "running",
      props: () => ({ tmuxStatus: "running", lastLine: "Compiling" }),
    },
    {
      name: "waiting",
      props: () => ({ tmuxStatus: "waiting", hasPrompt: true }),
    },
    { name: "error", props: () => ({ tmuxStatus: "error" }) },
    { name: "dead", props: () => ({ tmuxStatus: "dead" }) },
    { name: "active", props: () => ({ isActive: true }) },
    {
      name: "selected",
      props: () => ({ isSelected: true, isInSelectMode: true }),
    },
    { name: "select mode", props: () => ({ isInSelectMode: true }) },
    { name: "every badge", props: everyBadge, muted: true },
  ];

function openMenu() {
  fireEvent.keyDown(screen.getByRole("button", { name: "Session actions" }), {
    key: "Enter",
  });
  return screen.getByRole("menu");
}

const menuItemTexts = () =>
  screen.getAllByRole("menuitem").map((item) => item.textContent?.trim());

/** Every open menu item is 44 px on phones and 28 px on desktop. */
const expectTouchHeight = () => {
  for (const item of screen.getAllByRole("menuitem")) {
    expect(tokens(item), item.textContent ?? "").toEqual(
      expect.arrayContaining(["min-h-11", "md:min-h-7", "md:py-1"])
    );
  }
};

const SHIELD = "Auto-approve is on — this agent runs tool calls without asking";

describe("SessionCard row", () => {
  it("the row is one fixed height in every state", () => {
    const expectFixedHeight = (row: HTMLElement, name: string) => {
      const t = tokens(row);
      expect(t, name).toContain("h-11");
      expect(t, name).toContain("md:h-8");
      expect(
        t.filter((x) => x.startsWith("min-h-") || x.startsWith("py-")),
        name
      ).toEqual([]);
    };
    for (const c of CASES) {
      h.muted = !!c.muted;
      const { row } = renderCard(c.props());
      expectFixedHeight(row, c.name);
      cleanup();
    }
    // Editing swaps the name for an input inside the same row.
    const { row } = renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Rename alpha" }));
    expect(screen.getByRole("textbox", { name: "Session name" })).toBeTruthy();
    expectFixedHeight(row, "editing");
  });

  it("no hue at rest", () => {
    for (const c of CASES) {
      h.muted = !!c.muted;
      renderCard(c.props());
      const html = document.body.innerHTML;
      expect(html, c.name).not.toMatch(
        /(amber|yellow|blue|green|emerald|violet|purple|red|rose)-\d/
      );
      expect(html, c.name).not.toContain("bg-primary");
      cleanup();
    }
  });

  it("draws its dot through statusGlyph", () => {
    const { row } = renderCard({ tmuxStatus: "waiting" });
    expect(
      row.querySelector('[data-row-primary] [data-status="waiting"]')
    ).toBeTruthy();
    cleanup();
    // No status entry yet reads as stopped, as before.
    const { row: unknown } = renderCard({ tmuxStatus: undefined });
    expect(unknown.querySelector('[data-status="dead"]')).toBeTruthy();
  });

  it("one signal icon", () => {
    h.muted = true;
    const { container, onSelect } = renderCard(everyBadge());
    const signals = container.querySelectorAll("[data-row-signal]");
    expect(signals).toHaveLength(1);
    const signal = screen.getByRole("button", {
      name: (name) =>
        name.includes("Verify failed") && name.includes("Notifications muted"),
    });
    expect(signal).toBe(signals[0]);
    // The status dot is still drawn, with the row's status (idle here).
    expect(screen.getByTestId("status-dot").getAttribute("data-status")).toBe(
      "idle"
    );
    // Reading the signal does not select the row.
    fireEvent.click(signal);
    expect(onSelect).not.toHaveBeenCalled();
    // On touch it is no target at any width (its tooltip never opens there),
    // so a tap falls through to the row.
    expect(tokens(signal)).toEqual(
      expect.arrayContaining([
        "max-md:pointer-events-none",
        "md:pointer-coarse:pointer-events-none",
      ])
    );
    cleanup();

    h.muted = false;
    const plain = renderCard();
    expect(plain.container.querySelectorAll("[data-row-signal]")).toHaveLength(
      0
    );
  });

  it("signal by exception", () => {
    const icon = (container: HTMLElement) =>
      tokens(container.querySelector("[data-row-signal] svg")!);

    // Info lines only (a pull request, a muted session): nothing on the row,
    // the lines are in More.
    h.muted = true;
    const info = renderCard({
      session: makeSession({ pr_number: 12, pr_status: "open" }),
    });
    expect(info.container.querySelector("[data-row-signal]")).toBeNull();
    const menu = openMenu();
    expect(within(menu).getByText("Pull request #12: open")).toBeTruthy();
    expect(within(menu).getByText("Notifications muted")).toBeTruthy();
    cleanup();
    h.muted = false;

    // Warn is grey: amber means needs you only.
    const warn = renderCard({ conflictCount: 2 });
    expect(icon(warn.container)).toContain("text-muted-foreground");
    expect(icon(warn.container)).not.toContain("text-status-waiting");
    cleanup();

    const danger = renderCard({ verifyStatus: "fail" });
    expect(icon(danger.container)).toContain("text-status-error");
  });

  it("the menu's line dots: red for danger, grey for warn", () => {
    // Amber means needs you only: a warn line's dot is grey like the row's
    // warn icon, and an info line's dot is fainter still.
    renderCard({
      session: makeSession({ pr_number: 12, pr_status: "open" }),
      verifyStatus: "fail",
      conflictCount: 2,
    });
    const menu = openMenu();
    const dot = (line: RegExp) =>
      tokens(within(menu).getByText(line).querySelector("span")!);
    expect(dot(/^Verify failed/)).toContain("bg-status-error");
    expect(dot(/^2 sessions share/)).toContain("bg-muted-foreground");
    expect(dot(/^2 sessions share/)).not.toContain("bg-status-waiting");
    expect(dot(/^Pull request #12/)).toContain("bg-muted-foreground/50");
  });

  it("reset time is kept", () => {
    // The clock times ride on every copy of a line: the signal's name, its
    // tooltip, and the menu (the only path on a phone).
    const rateLimitResetAt = Date.now() + 5 * 60_000;
    const reset = `Rate limited, resets in about 5m · ${new Date(rateLimitResetAt).toLocaleTimeString()}`;
    const verify = `Verify could not run · ${new Date("2026-12-11T11:59:00Z").toLocaleTimeString()}`;
    const { container } = renderCard({
      rateLimited: true,
      rateLimitResetAt,
      verifyStatus: "error",
      verifyRanAt: "2026-12-11 11:59:00",
    });
    const signal = container.querySelector("[data-row-signal]")!;
    expect(signal.getAttribute("aria-label")).toBe(`${verify}. ${reset}`);

    fireEvent.focus(signal); // opens the tooltip
    expect(document.body.textContent).toContain(reset);
    expect(document.body.textContent).toContain(verify);

    const menu = openMenu();
    expect(menu.textContent).toContain(reset);
    expect(menu.textContent).toContain(verify);
  });

  it("a click inside the signal's tooltip does not open the session", () => {
    const { container, onSelect } = renderCard({
      verifyStatus: "fail",
      verifyOutput: "expected 1 to be 2",
    });
    // Keyboard focus opens the tooltip; it is portaled out of the row.
    fireEvent.focus(container.querySelector("[data-row-signal]")!);
    const [output] = screen.getAllByText("expected 1 to be 2");
    expect(container.contains(output)).toBe(false);
    fireEvent.click(output);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("the shield stays", () => {
    renderCard({ session: makeSession({ auto_approve: 1 }) });
    expect(screen.getByRole("button", { name: SHIELD })).toBeTruthy();
    cleanup();

    const { container } = renderCard({
      session: makeSession({ auto_approve: 1 }),
      verifyStatus: "fail",
    });
    const shield = screen.getByRole("button", { name: SHIELD });
    expect(shield.nextElementSibling).toBe(
      container.querySelector("[data-row-signal]")
    );
  });

  it("the worker tag can shrink", () => {
    // At the narrowest sidebar a hovered worker row leaves the name no room;
    // a tag that cannot shrink would then paint over the shield.
    renderCard({ session: makeSession({ conductor_session_id: "c1" }) });
    const tag = tokens(screen.getByText("claude"));
    expect(tag).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    expect(tag).not.toContain("shrink-0");
  });

  it("detail", () => {
    renderCard({ tmuxStatus: "waiting", hasPrompt: true });
    expect(screen.getByText("needs you")).toBeTruthy();
    cleanup();

    renderCard({ tmuxStatus: "error" });
    expect(screen.getByText("failed")).toBeTruthy();
    cleanup();

    renderCard({ tmuxStatus: "idle" });
    expect(screen.getByText("5m")).toBeTruthy();
    expect(screen.queryByText("needs you")).toBeNull();
    expect(screen.queryByText("failed")).toBeNull();
  });

  it("keyboard reachable", () => {
    const { row, onSelect, onToggleSelect } = renderCard();
    const primary = row.querySelector<HTMLElement>("[data-row-primary]");
    expect(primary?.tagName).toBe("BUTTON");
    expect(primary?.hasAttribute("aria-current")).toBe(false);
    expect(primary?.getAttribute("title")).toBe("alpha · idle");

    fireEvent.click(primary!);
    expect(onSelect).toHaveBeenCalledWith("s1");
    expect(onToggleSelect).not.toHaveBeenCalled();

    fireEvent.click(primary!, { shiftKey: true });
    expect(onToggleSelect).toHaveBeenCalledWith("s1", false);
    expect(onSelect).toHaveBeenCalledTimes(1);
    cleanup();

    const active = renderCard({
      isActive: true,
      tmuxStatus: "running",
      lastLine: "  Compiling  ",
    });
    const current = active.row.querySelector("[data-row-primary]");
    expect(current?.getAttribute("aria-current")).toBe("true");
    // The live preview moved from a second line into the title.
    expect(current?.getAttribute("title")).toBe("alpha · running · Compiling");
  });

  it("stop", () => {
    for (const status of ["idle", "running", "waiting", "error"] as const) {
      renderCard({ tmuxStatus: status });
      expect(
        screen.getByRole("button", { name: "Stop alpha" }),
        status
      ).toBeTruthy();
      cleanup();
    }
    renderCard({ tmuxStatus: "dead" });
    expect(screen.queryByRole("button", { name: "Stop alpha" })).toBeNull();
    cleanup();

    const { onSelect } = renderCard({ tmuxStatus: "running" });
    fireEvent.click(screen.getByRole("button", { name: "Stop alpha" }));
    expect(h.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutate).toHaveBeenCalledWith(
      { sessionId: "s1", action: "stop" },
      expect.objectContaining({ onError: expect.any(Function) })
    );
    expect(onSelect).not.toHaveBeenCalled();
    // Hidden at once after the tap (re-armed by the next status change).
    expect(screen.queryByRole("button", { name: "Stop alpha" })).toBeNull();
  });

  it("rename", () => {
    const { row, onSelect, onRename } = renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Rename alpha" }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(row.querySelector("[data-row-primary]")).toBeNull();

    const input = screen.getByRole("textbox", { name: "Session name" });
    expect((input as HTMLInputElement).value).toBe("alpha");
    fireEvent.change(input, { target: { value: "beta" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByRole("textbox")).toBeNull();
    expect(row.querySelector("[data-row-primary]")?.textContent).toContain(
      "alpha"
    );
    expect(onRename).not.toHaveBeenCalled();
  });

  it("rename starts from the current name", () => {
    for (const path of ["hover", "menu"] as const) {
      const { rerenderCard } = renderCard();
      // Renamed elsewhere (another device) after this card mounted.
      rerenderCard({ session: makeSession({ name: "beta" }) });
      if (path === "hover") {
        fireEvent.click(screen.getByRole("button", { name: "Rename beta" }));
      } else {
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
      }
      const input = screen.getByRole("textbox", { name: "Session name" });
      expect((input as HTMLInputElement).value, path).toBe("beta");
      cleanup();
    }
  });

  it("keyboard rename and stop hand focus back to the row", async () => {
    const { row, onRename } = renderCard({ tmuxStatus: "running" });
    const primary = () => row.querySelector("[data-row-primary]");

    // Escape: the focused input unmounts, and focus lands on the row.
    fireEvent.click(screen.getByRole("button", { name: "Rename alpha" }));
    let input = screen.getByRole("textbox", { name: "Session name" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).toBe(primary());

    // Enter commits the new name and does the same.
    fireEvent.click(screen.getByRole("button", { name: "Rename alpha" }));
    input = screen.getByRole("textbox", { name: "Session name" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    await pastRenameGuard();
    fireEvent.change(input, { target: { value: "beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRename).toHaveBeenCalledWith("s1", "beta");
    expect(document.activeElement).toBe(primary());

    // Stop vanishes when pressed; focus moves to the row, not to <body>.
    const stop = screen.getByRole("button", { name: "Stop alpha" });
    act(() => stop.focus());
    fireEvent.click(stop);
    expect(screen.queryByRole("button", { name: "Stop alpha" })).toBeNull();
    expect(document.activeElement).toBe(primary());
  });

  it("a click elsewhere ends the rename and leaves focus there", async () => {
    renderCard();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Rename alpha" }));
      const input = screen.getByRole("textbox", { name: "Session name" });
      await waitFor(() => expect(document.activeElement).toBe(input));
      await pastRenameGuard();
      act(() => outside.focus());
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("menu carries the touch path", () => {
    h.muted = true;
    const projects = [
      {
        id: "p1",
        name: "Other project",
        working_directory: "/repo-b",
        devServers: [],
      },
    ] as unknown as Props["projects"];
    renderCard({
      session: makeSession({ auto_approve: 1, ...PR }),
      verifyStatus: "fail",
      projects,
      onMoveToProject: vi.fn(),
    });
    const menu = openMenu();

    const items = menuItemTexts();
    expect(items).toContain("Stop session");
    expect(items).toContain("Open pull request #12");
    expect(items).not.toContain("Export");
    for (const line of [
      "Auto-approve is on: this agent runs tool calls without asking",
      "Verify failed",
      "Pull request #12: open",
      "Notifications muted",
    ]) {
      expect(within(menu).getByText(line)).toBeTruthy();
    }

    // Touch height on every item, a surviving submenu's items included.
    fireEvent.keyDown(
      screen.getByRole("menuitem", { name: "Move to project..." }),
      {
        key: "ArrowRight",
      }
    );
    expect(menuItemTexts()).toContain("Other project");
    expectTouchHeight();

    fireEvent.click(screen.getByRole("menuitem", { name: "Stop session" }));
    expect(h.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutate).toHaveBeenCalledWith(
      { sessionId: "s1", action: "stop" },
      expect.anything()
    );
    cleanup();

    // The context menu renders the same items, at the same height.
    const { row } = renderCard({ session: makeSession(PR) });
    fireEvent.contextMenu(row);
    expect(menuItemTexts()).toContain("Stop session");
    expectTouchHeight();
  });

  it("the menus wrap long lines and scroll on a short screen", () => {
    // Radix sizes a menu to its longest line: unwrapped, the shared-checkout
    // advice makes it about 800 px wide, off a phone. With 44 px items the
    // long-press menu and a long Move list outgrow a phone's height, so they
    // scroll, as More already does.
    const projects = [
      { id: "p1", name: "Other project", devServers: [] },
    ] as unknown as Props["projects"];
    for (const path of ["More", "context menu"] as const) {
      const { row } = renderCard({
        conflictCount: 3,
        projects,
        onMoveToProject: vi.fn(),
      });
      if (path === "More") openMenu();
      else fireEvent.contextMenu(row);
      const scroll = [
        path === "More"
          ? "max-h-(--radix-dropdown-menu-content-available-height)"
          : "max-h-(--radix-context-menu-content-available-height)",
        "overflow-y-auto",
      ];
      expect(tokens(screen.getByRole("menu")), path).toEqual(
        expect.arrayContaining(["max-w-xs", ...scroll])
      );

      fireEvent.keyDown(
        screen.getByRole("menuitem", { name: "Move to project..." }),
        { key: "ArrowRight" }
      );
      const sub = screen
        .getByRole("menuitem", { name: "Other project" })
        .closest('[role="menu"]');
      expect(tokens(sub!), `${path} submenu`).toEqual(
        expect.arrayContaining(scroll)
      );
      cleanup();
    }
  });

  it("moves to the destination folder and offers an explicit unfile action", () => {
    const onMoveToProject = vi.fn();
    const projects = [
      { id: "p1", name: "First", working_directory: "/repo-a", devServers: [] },
      {
        id: "p2",
        name: "Second",
        working_directory: "/repo-b",
        devServers: [],
      },
    ] as unknown as Props["projects"];
    renderCard({
      session: makeSession({ project_id: "p1" }),
      projects,
      onMoveToProject,
    });

    openMenu();
    fireEvent.keyDown(
      screen.getByRole("menuitem", { name: "Move to project..." }),
      {
        key: "ArrowRight",
      }
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Second" }));
    expect(onMoveToProject).toHaveBeenCalledWith("s1", "p2", "/repo-b");
    cleanup();

    onMoveToProject.mockClear();
    renderCard({
      session: makeSession({ project_id: "p1" }),
      projects,
      onMoveToProject,
    });
    openMenu();
    fireEvent.keyDown(
      screen.getByRole("menuitem", { name: "Move to project..." }),
      {
        key: "ArrowRight",
      }
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Unfile and move to home" })
    );
    expect(onMoveToProject).toHaveBeenCalledWith("s1", null, "~");
  });

  it("choosing from More does not select the row", () => {
    // The menu is portalled, but React bubbles its clicks to the row; the
    // content's click guard keeps a choice from also opening the session.
    // Stop comes first: while renaming, the row ignores clicks anyway.
    const { onSelect } = renderCard({ tmuxStatus: "running" });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop session" }));
    expect(h.mutate).toHaveBeenCalledTimes(1);

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(screen.getByRole("textbox", { name: "Session name" })).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("choosing Rename from a menu keeps focus in the input", async () => {
    // A closing menu returns focus: More to its trigger, the context menu to
    // what was focused before it opened. In a browser that comes after the
    // exit animation, past the 100 ms blur guard, and the blur would end the
    // rename at once. jsdom has no animation, so here the return comes inside
    // the guard and shows only as an input that lost its focus.
    for (const path of ["More", "context menu"] as const) {
      const { row } = renderCard();
      if (path === "More") {
        openMenu();
      } else {
        // Focus on a part of the row that stays mounted while renaming.
        act(() =>
          screen.getByRole("button", { name: "Session actions" }).focus()
        );
        fireEvent.contextMenu(row);
      }
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
      const input = screen.getByRole("textbox", { name: "Session name" });
      await pastRenameGuard();
      expect(document.activeElement, path).toBe(input);
      cleanup();
    }
  });

  it("the menu does not start on Stop", () => {
    // A menu opened from the keyboard focuses its first item, so a second
    // Enter there must not kill the session: Stop sits with Delete at the end.
    renderCard({ session: makeSession(PR), onDelete: vi.fn() });
    openMenu();
    const items = menuItemTexts();
    expect(items[0]).not.toBe("Stop session");
    expect(items.slice(-2)).toEqual(["Stop session", "Delete session"]);
  });

  it("menu opens the pull request, and offers no Stop for a stopped session", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    renderCard({ session: makeSession(PR), tmuxStatus: "dead" });
    openMenu();
    expect(menuItemTexts()).not.toContain("Stop session");

    fireEvent.click(
      screen.getByRole("menuitem", { name: "Open pull request #12" })
    );
    expect(open).toHaveBeenCalledWith(
      "https://example.com/pull/12",
      "_blank",
      "noopener,noreferrer"
    );
  });

  it("does not repeat the PR link when the Create PR item already opens it", () => {
    renderCard({
      session: makeSession({ branch_name: "feat/x", ...PR }),
      onCreatePR: vi.fn(),
    });
    openMenu();
    const items = menuItemTexts();
    expect(items).toContain("Open PR");
    expect(items.some((text) => text?.startsWith("Open pull request"))).toBe(
      false
    );
  });

  it("offers the PR link only for a web URL", () => {
    renderCard({
      session: makeSession({ ...PR, pr_url: "javascript:alert(1)" }),
    });
    openMenu();
    expect(
      menuItemTexts().some((text) => text?.startsWith("Open pull request"))
    ).toBe(false);
  });

  it("actions are revealed, not laid out", () => {
    renderCard();
    const more = screen.getByRole("button", { name: "Session actions" });
    expect(tokens(more)).toEqual(
      expect.arrayContaining([
        "md:opacity-0",
        "md:focus-visible:opacity-100",
        "md:data-[state=open]:opacity-100",
      ])
    );
    expect(tokens(more.parentElement!)).toContain("md:w-0");
  });
});
