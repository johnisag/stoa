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
import { sessionDeepLinkPath } from "@/lib/session-deep-link";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";

const mocks = vi.hoisted(() => ({
  launchTmuxSession: vi.fn(async (_id: string) => {}),
  getActiveBackend: vi.fn(async () => "tmux" as const),
  copyText: vi.fn(async (_text: string) => true),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/lib/client/backend", () => ({
  getActiveBackend: mocks.getActiveBackend,
  launchTmuxSession: mocks.launchTmuxSession,
}));
vi.mock("@/lib/clipboard", () => ({
  copyText: mocks.copyText,
}));
vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: vi.fn(),
  },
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
vi.mock("@/components/PromptQueueModal", () => ({
  PromptQueueModal: () => null,
}));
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
  mocks.launchTmuxSession.mockClear();
  mocks.getActiveBackend.mockClear();
  mocks.copyText.mockClear();
  mocks.toastSuccess.mockClear();
  mocks.toastError.mockClear();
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

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "alpha",
    tmux_name: "stoa-alpha",
    created_at: "2026-01-01 00:00:00",
    updated_at: fiveMinutesAgo(),
    status: "idle",
    working_directory: "/repo",
    current_directory: null,
    project_id: null,
    worktree_id: null,
    worktree_path: null,
    branch_name: null,
    parent_session_id: null,
    claude_session_id: null,
    model: "sonnet",
    agent_type: "claude",
    auto_approve: false,
    approval_mode: "prompt",
    settings_file: null,
    launch_options_json: null,
    task_occurrence_id: null,
    ...overrides,
  };
}

const project = (id: string, name: string, directory: string): Project => ({
  id,
  name,
  directory,
  created_at: "2026-01-01 00:00:00",
  updated_at: "2026-01-01 00:00:00",
});

// Every signal input SessionCard passes to rowSignals, at once (auto-approve
// keeps its own shield and is not a signal line).
const everySignal = (): Partial<Props> => ({
  session: makeSession({
    auto_approve: true,
    parent_session_id: "p1",
  }),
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

const CASES: { name: string; props: () => Partial<Props> }[] = [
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
  { name: "every signal", props: everySignal },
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

  it("one signal icon folds rate limit, shared checkout and fork in severity order", () => {
    const { container, onSelect } = renderCard(everySignal());
    const signals = container.querySelectorAll("[data-row-signal]");
    expect(signals).toHaveLength(1);
    const signal = signals[0] as HTMLElement;
    const label = signal.getAttribute("aria-label") ?? "";
    expect(label).toContain("Rate limited, resets in about 5m");
    expect(label).toContain(
      "3 sessions share this working directory; their edits can overwrite each other."
    );
    expect(label).toContain("Forked session");
    expect(label.indexOf("Rate limited")).toBeLessThan(
      label.indexOf("3 sessions share")
    );
    expect(label.indexOf("3 sessions share")).toBeLessThan(
      label.indexOf("Forked session")
    );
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

    const plain = renderCard();
    expect(plain.container.querySelectorAll("[data-row-signal]")).toHaveLength(
      0
    );
  });

  it("signal by exception: info-only lines stay off the row and live in the menu, warn stays grey", () => {
    const icon = (container: HTMLElement) =>
      tokens(container.querySelector("[data-row-signal] svg")!);

    // Info-only lines (a fork, or a branch name) draw no signal icon; menu carries them.
    const info = renderCard({
      session: makeSession({ parent_session_id: "p1", branch_name: "feat/x" }),
    });
    expect(info.container.querySelector("[data-row-signal]")).toBeNull();
    const menu = openMenu();
    expect(within(menu).getByText("Forked session")).toBeTruthy();
    expect(within(menu).getByText("feat/x")).toBeTruthy();
    cleanup();

    // Warn is grey: amber means needs you only.
    const warn = renderCard({ conflictCount: 2 });
    expect(icon(warn.container)).toContain("text-muted-foreground");
    expect(icon(warn.container)).not.toContain("text-status-waiting");
    expect(icon(warn.container)).not.toContain("text-status-error");
    cleanup();

    const rate = renderCard({ rateLimited: true });
    expect(icon(rate.container)).toContain("text-muted-foreground");
  });

  it("the menu's line dots: grey for warn, fainter grey for info", () => {
    // Amber means needs you only: a warn line's dot is grey like the row's
    // warn icon, and an info line's dot is fainter still.
    renderCard({
      rateLimited: true,
      conflictCount: 2,
      session: makeSession({ parent_session_id: "p1" }),
    });
    const menu = openMenu();
    const dot = (line: RegExp | string) =>
      tokens(within(menu).getByText(line).querySelector("span")!);
    expect(dot(/^Rate limited/)).toContain("bg-muted-foreground");
    expect(dot(/^Rate limited/)).not.toContain("bg-status-waiting");
    expect(dot(/^2 sessions share/)).toContain("bg-muted-foreground");
    expect(dot(/^2 sessions share/)).not.toContain("bg-status-waiting");
    expect(dot("Forked session")).toContain("bg-muted-foreground/50");
  });

  it("reset time is kept on the signal label, tooltip, and menu line", () => {
    // The clock time rides on every copy of the rate-limit line: the signal's
    // name, its tooltip, and the menu (the only path on a phone).
    const rateLimitResetAt = Date.now() + 5 * 60_000;
    const reset = `Rate limited, resets in about 5m · ${new Date(rateLimitResetAt).toLocaleTimeString()}`;
    const { container } = renderCard({
      rateLimited: true,
      rateLimitResetAt,
    });
    const signal = container.querySelector("[data-row-signal]")!;
    expect(signal.getAttribute("aria-label")).toBe(reset);

    fireEvent.focus(signal); // opens the tooltip
    expect(document.body.textContent).toContain(reset);

    const menu = openMenu();
    expect(menu.textContent).toContain(reset);
  });

  it("a click inside the signal's tooltip does not open the session", () => {
    const rateLimitResetAt = Date.now() + 5 * 60_000;
    const resetLine = `Rate limited, resets in about 5m · ${new Date(rateLimitResetAt).toLocaleTimeString()}`;
    const { container, onSelect } = renderCard({
      rateLimited: true,
      rateLimitResetAt,
    });
    // Keyboard focus opens the tooltip; it is portaled out of the row.
    fireEvent.focus(container.querySelector("[data-row-signal]")!);
    const [line] = screen.getAllByText(resetLine);
    expect(container.contains(line)).toBe(false);
    fireEvent.click(line);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("the shield stays", () => {
    renderCard({ session: makeSession({ auto_approve: true }) });
    expect(screen.getByRole("button", { name: SHIELD })).toBeTruthy();
    cleanup();

    const { container } = renderCard({
      session: makeSession({ auto_approve: true }),
      rateLimited: true,
    });
    const shield = screen.getByRole("button", { name: SHIELD });
    expect(shield.nextElementSibling).toBe(
      container.querySelector("[data-row-signal]")
    );
  });

  it("the session name truncates and can shrink", () => {
    const longName = "a-very-long-session-name-that-must-truncate";
    renderCard({ session: makeSession({ name: longName }) });
    const nameSpan = tokens(screen.getByText(longName));
    expect(nameSpan).toEqual(
      expect.arrayContaining(["min-w-0", "truncate", "flex-1"])
    );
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

  it("relaunch is offered for stopped sessions and never as a Stop button", async () => {
    for (const status of ["idle", "running", "waiting", "error"] as const) {
      renderCard({ tmuxStatus: status });
      expect(screen.queryByRole("button", { name: "Stop alpha" })).toBeNull();
      openMenu();
      expect(menuItemTexts()).not.toContain("Relaunch session");
      cleanup();
    }

    renderCard({ tmuxStatus: "dead" });
    openMenu();
    expect(menuItemTexts()).not.toContain("Stop session");
    const item = screen.getByRole("menuitem", { name: "Relaunch session" });
    fireEvent.click(item);

    await waitFor(() =>
      expect(mocks.launchTmuxSession).toHaveBeenCalledWith("s1")
    );
    await waitFor(() => expect(mocks.getActiveBackend).toHaveBeenCalled());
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

  it("keyboard rename hands focus back to the row", async () => {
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

  it("menu carries the touch path and clean grouping/fork/delete items", () => {
    const onDelete = vi.fn();
    const onFork = vi.fn();
    const projects = [project("p1", "Other project", "/repo-b")];
    const { onSelect } = renderCard({
      session: makeSession({
        auto_approve: true,
        parent_session_id: "parent-1",
        branch_name: "feat/touch",
      }),
      rateLimited: true,
      rateLimitResetAt: Date.now() + 5 * 60_000,
      projects,
      onMoveToProject: vi.fn(),
      onDelete,
      onFork,
    });
    const menu = openMenu();

    const items = menuItemTexts();
    expect(items).toContain("Open session");
    expect(items).toContain("Fork session");
    expect(items).toContain("Delete session");
    expect(items).not.toContain("Export");
    for (const line of [
      "Auto-approve is on: this agent runs tool calls without asking",
      /^Rate limited, resets in about 5m/,
      "Forked session",
      "feat/touch",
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

    fireEvent.click(screen.getByRole("menuitem", { name: "Delete session" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledWith("s1");
    expect(onSelect).not.toHaveBeenCalled();
    cleanup();

    // The context menu renders the same items, at the same height.
    const { row } = renderCard({
      session: makeSession({ parent_session_id: "parent-1" }),
      onDelete: vi.fn(),
      onFork,
    });
    fireEvent.contextMenu(row);
    expect(menuItemTexts()).toContain("Delete session");
    expect(menuItemTexts()).toContain("Fork session");
    expectTouchHeight();
  });

  it("the menus wrap long lines and scroll on a short screen", () => {
    // Radix sizes a menu to its longest line: unwrapped, the shared-checkout
    // advice makes it about 800 px wide, off a phone. With 44 px items the
    // long-press menu and a long Move list outgrow a phone's height, so they
    // scroll, as More already does.
    const projects = [project("p1", "Other project", "/repo-b")];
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

  it("moves grouping without overriding cwd and offers an explicit Unfile session action", () => {
    const onMoveToProject = vi.fn();
    const projects = [
      project("p1", "First", "/repo-a"),
      project("p2", "Second", "/repo-b"),
    ];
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
    // Two arguments only: no workingDirectory override is sent from the card.
    expect(onMoveToProject).toHaveBeenCalledWith("s1", "p2");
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
    fireEvent.click(screen.getByRole("menuitem", { name: "Unfile session" }));
    expect(onMoveToProject).toHaveBeenCalledWith("s1", null);
  });

  it("choosing from More does not select the row", () => {
    // The menu is portalled, but React bubbles its clicks to the row; the
    // content's click guard keeps a choice from also opening the session.
    const onDelete = vi.fn();
    const { onSelect } = renderCard({
      tmuxStatus: "running",
      onDelete,
    });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete session" }));
    expect(onDelete).toHaveBeenCalledWith("s1");
    expect(onSelect).not.toHaveBeenCalled();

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

  it("the menu does not start on a destructive item", () => {
    // A menu opened from the keyboard focuses its first item, so a second
    // Enter there must not delete the session: Delete sits at the end.
    renderCard({ onDelete: vi.fn() });
    openMenu();
    const items = menuItemTexts();
    expect(items[0]).toBe("Open session");
    expect(items[items.length - 1]).toBe("Delete session");
    expect(items).not.toContain("Stop session");
  });

  it("fork is offered for agent sessions and never for a plain shell", () => {
    const onFork = vi.fn();
    const { onSelect } = renderCard({ onFork });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Fork session" }));
    expect(onFork).toHaveBeenCalledWith("s1");
    expect(onSelect).not.toHaveBeenCalled();
    cleanup();

    renderCard({
      session: makeSession({ agent_type: "shell", model: null }),
      onFork: vi.fn(),
    });
    openMenu();
    expect(menuItemTexts()).not.toContain("Fork session");
  });

  it("copy deep link copies the session deep link without selecting the row", async () => {
    const { onSelect } = renderCard();
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy deep link" }));
    await waitFor(() =>
      expect(mocks.copyText).toHaveBeenCalledWith(
        `${window.location.origin}${sessionDeepLinkPath("s1")}`
      )
    );
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Deep link copied")
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("offers Open in new tab only when a tab handler is provided", () => {
    renderCard();
    openMenu();
    expect(menuItemTexts()).not.toContain("Open in new tab");
    cleanup();

    const onOpenInTab = vi.fn();
    const { onSelect } = renderCard({ onOpenInTab });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in new tab" }));
    expect(onOpenInTab).toHaveBeenCalledWith("s1");
    expect(onSelect).not.toHaveBeenCalled();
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
