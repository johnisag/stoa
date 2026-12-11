// @vitest-environment jsdom
import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DesktopTabBar } from "@/components/Pane/DesktopTabBar";
import { ContextMeter } from "@/components/ContextMeter";
import type { Session } from "@/lib/db";

const state = vi.hoisted(() => ({
  costs: undefined as unknown,
  copyText: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/hooks/useSessionCosts", () => ({
  useSessionCosts: () => ({ data: state.costs }),
}));
vi.mock("@/lib/clipboard", () => ({ copyText: state.copyText }));
vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/components/Terminal/SnippetsModal", async () => {
  const { createElement } = await import("react");
  return {
    SnippetsModal: ({ open }: { open: boolean }) =>
      open ? createElement("div", { "data-testid": "snippets-modal" }) : null,
  };
});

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

afterEach(() => {
  cleanup();
  state.costs = undefined;
  vi.clearAllMocks();
});

type Props = Parameters<typeof DesktopTabBar>[0];

const HANDLERS = [
  "onTabSwitch",
  "onTabClose",
  "onTabAdd",
  "onViewModeChange",
  "onGitDrawerToggle",
  "onFilesDrawerToggle",
  "onShellDrawerToggle",
  "onSplitHorizontal",
  "onSplitVertical",
  "onClose",
  "onDetach",
  "onTerminalCopy",
  "onTerminalPaste",
  "onTerminalAttach",
  "onTerminalAttachSelection",
  "onSnippetInsert",
  "onCompose",
] as const satisfies readonly (keyof Props)[];
type Handler = (typeof HANDLERS)[number];

const SESSION_ID = "0123456789abcdef";

const session = (over: Record<string, unknown> = {}) =>
  ({
    id: SESSION_ID,
    name: "session a",
    tmux_name: "stoa-a",
    working_directory: "/repo",
    auto_approve: 0,
    ...over,
  }) as unknown as Session;

function barProps(overrides: Partial<Props> = {}): Props {
  const s = "session" in overrides ? overrides.session : session();
  const handlers = Object.fromEntries(
    HANDLERS.map((h) => [h, vi.fn()])
  ) as unknown as Pick<Props, Handler>;
  return {
    tabs: [
      { id: "t1", sessionId: SESSION_ID, attachedTmux: null },
      { id: "t2", sessionId: null, attachedTmux: "scratch" },
    ],
    activeTabId: "t1",
    session: s,
    sessions: s ? [s] : [],
    viewMode: "terminal",
    isFocused: true,
    isConductor: true,
    workerCount: 2,
    canSplit: true,
    canClose: true,
    hasAttachedTmux: true,
    rightDrawer: null,
    shellDrawerOpen: false,
    showTerminalActions: true,
    showTerminalAttach: true,
    ...handlers,
    ...overrides,
  };
}

function renderBar(overrides: Partial<Props> = {}) {
  const props = barProps(overrides);
  render(
    <TooltipProvider>
      <DesktopTabBar {...props} />
    </TooltipProvider>
  );
  return props;
}

const bar = () => document.querySelector("[data-pane-bar]") as HTMLElement;
const openMore = () =>
  fireEvent.keyDown(screen.getByRole("button", { name: "Pane actions" }), {
    key: "Enter",
  });
const menu = () => screen.getByRole("menu");
const group = (name: string) => within(menu()).getByRole("group", { name });
const has = (el: Element, token: string) => el.classList.contains(token);
// The menu items of a group, asserted by accessible name and in order.
const expectItems = (root: HTMLElement, names: string[]) =>
  expect(within(root).getAllByRole("menuitem")).toEqual(
    names.map((name) => within(root).getByRole("menuitem", { name }))
  );
const PALETTE = /(amber|yellow|blue|green|emerald|violet|red|rose)-[0-9]/;
// Whitespace-free source, so prettier reflow cannot break a pin.
const squash = (code: string) =>
  [...code].filter((c) => c.trim() !== "").join("");

describe("DesktopTabBar", () => {
  it("one flat 44 px bar", () => {
    renderBar();
    for (const token of [
      "h-11",
      "border-b",
      "bg-background",
      "overflow-x-auto",
    ])
      expect(has(bar(), token), token).toBe(true);
    expect(has(bar(), "bg-muted")).toBe(false);
    expect(has(bar(), "pt-1")).toBe(false);
    // New tab sits outside the tab strip, so it can't scroll out of reach.
    expect(screen.getByRole("button", { name: "New tab" }).parentElement).toBe(
      bar()
    );
    // The strip keeps a stub in a narrow pane instead of shrinking to 0 px,
    // and hides its scrollbar with the unlayered class Firefox honours.
    const strip = bar().firstElementChild as HTMLElement;
    for (const token of ["min-w-20", "overflow-x-auto", "scrollbar-none"])
      expect(has(strip, token), token).toBe(true);
    expect(has(strip, "min-w-0")).toBe(false);
    expect(has(strip, "[scrollbar-width:none]")).toBe(false);
  });

  it("tabs are buttons that name and mark the current tab", () => {
    let props = renderBar();
    expect(
      screen
        .getByRole("button", { name: "session a" })
        .getAttribute("aria-current")
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "scratch" })
        .hasAttribute("aria-current")
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "scratch" }));
    expect(props.onTabSwitch).toHaveBeenCalledTimes(1);
    expect(props.onTabSwitch).toHaveBeenCalledWith("t2");
    cleanup();

    props = renderBar();
    fireEvent.click(screen.getAllByRole("button", { name: "Close tab" })[1]);
    expect(props.onTabClose).toHaveBeenCalledTimes(1);
    expect(props.onTabClose).toHaveBeenCalledWith("t2");
    expect(props.onTabSwitch).not.toHaveBeenCalled();
    cleanup();

    const long = "x".repeat(60);
    renderBar({ session: session({ name: long }) });
    const label = screen
      .getByRole("button", { name: long })
      .querySelector("span");
    expect(label?.getAttribute("title")).toBe(long);
  });

  it("the focused pane shows on its active tab", () => {
    const tab = (name: string) =>
      screen.getByRole("button", { name }).parentElement as HTMLElement;

    renderBar({ isFocused: true });
    expect(has(tab("session a"), "bg-sidebar-accent")).toBe(true);
    expect(has(tab("session a"), "font-medium")).toBe(true);
    expect(has(tab("scratch"), "text-muted-foreground")).toBe(true);
    cleanup();

    renderBar({ isFocused: false });
    expect(has(tab("session a"), "bg-sidebar-accent/50")).toBe(true);
    expect(has(tab("session a"), "bg-sidebar-accent")).toBe(false);
    expect(has(tab("session a"), "font-medium")).toBe(false);
    expect(has(tab("scratch"), "text-muted-foreground")).toBe(true);
  });

  it("only the frequent actions are on the bar", () => {
    renderBar();
    for (const name of [
      "New tab",
      "Files",
      "Git",
      "Compose prompt",
      "Split right",
      "Pane actions",
    ])
      expect(screen.getByRole("button", { name })).toBeTruthy();
    for (const name of [
      "Snippets",
      "Select text to copy",
      "Add selection to agent",
      "Add selected text to agent",
      "Paste from clipboard",
      "Attach file",
      "Detach from tmux",
      "Split down",
      "Split pane vertically",
      "Close pane",
      "Terminal",
      "Shell",
      "Back to terminal",
      /Workers/,
    ])
      expect(screen.queryByRole("button", { name }), String(name)).toBeNull();

    const tokens = [bar(), ...Array.from(bar().querySelectorAll("*"))].flatMap(
      (el) => Array.from(el.classList)
    );
    for (const token of tokens) {
      expect(token).not.toContain("primary");
      expect(token.startsWith("shadow"), token).toBe(false);
      expect(token).not.toMatch(PALETTE);
    }
  });

  it("the bar's buttons besides the tabs, at rest and in full (D6 order)", () => {
    const barButtons = () => {
      const strip = bar().firstElementChild as HTMLElement;
      return Array.from(bar().querySelectorAll("button"))
        .filter((b) => !strip.contains(b))
        .map((b) => b.getAttribute("aria-label"));
    };

    renderBar();
    expect(barButtons()).toEqual([
      "New tab",
      "Files",
      "Git",
      "Compose prompt",
      "Split right",
      "Pane actions",
    ]);
    cleanup();

    // Off the terminal, with auto-approve on: the shield and Back to terminal
    // join, in their places.
    renderBar({
      session: session({ auto_approve: 1 }),
      viewMode: "files",
      showTerminalActions: false,
    });
    expect(barButtons()).toEqual([
      "New tab",
      expect.stringMatching(/^Auto-approve is on/),
      "Back to terminal",
      "Files",
      "Git",
      "Split right",
      "Pane actions",
    ]);
  });

  it("Files and Git are toggles", () => {
    const props = renderBar({ rightDrawer: "git" });
    expect(
      screen.getByRole("button", { name: "Git" }).getAttribute("aria-pressed")
    ).toBe("true");
    expect(
      screen.getByRole("button", { name: "Files" }).getAttribute("aria-pressed")
    ).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(props.onFilesDrawerToggle).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Git" }));
    expect(props.onGitDrawerToggle).toHaveBeenCalledTimes(1);
  });

  it("no working directory, no drawers", () => {
    renderBar({ session: session({ working_directory: "" }) });
    expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Git" })).toBeNull();
    openMore();
    expect(within(menu()).queryByRole("group", { name: "View" })).toBeNull();
  });

  it("Back to terminal only off the terminal", () => {
    renderBar({ viewMode: "terminal" });
    expect(
      screen.queryByRole("button", { name: "Back to terminal" })
    ).toBeNull();
    cleanup();

    for (const viewMode of ["files", "git", "workers"] as const) {
      const props = renderBar({ viewMode });
      fireEvent.click(screen.getByRole("button", { name: "Back to terminal" }));
      expect(props.onViewModeChange, viewMode).toHaveBeenCalledTimes(1);
      expect(props.onViewModeChange).toHaveBeenCalledWith("terminal");
      cleanup();
    }
  });

  it("Back to terminal leaves focus in the terminal", () => {
    // The button unmounts once used, so the Pane (no mounted harness; its
    // source is pinned) focuses the terminal a frame later instead of letting
    // focus drop to <body>.
    const pane = readFileSync(
      join(process.cwd(), "components", "Pane", "index.tsx"),
      "utf8"
    );
    expect(squash(pane)).toContain(
      squash(
        'onViewModeChange={(mode) => { setViewMode(mode); if (mode === "terminal") requestAnimationFrame(() => terminalRef?.focus()); }}'
      )
    );
  });

  it("the shield shows only when auto-approve is on", () => {
    renderBar({ session: session({ auto_approve: 1 }) });
    expect(
      screen.getByRole("button", { name: /Auto-approve is on/ })
    ).toBeTruthy();
    cleanup();

    renderBar({ session: session({ auto_approve: 0 }) });
    expect(
      screen.queryByRole("button", { name: /Auto-approve is on/ })
    ).toBeNull();
  });

  it("splits follow canSplit", () => {
    let props = renderBar({ canSplit: false });
    expect(
      (screen.getByRole("button", { name: "Split right" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    openMore();
    const down = screen.getByRole("menuitem", { name: "Split down" });
    expect(down.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(down);
    expect(props.onSplitVertical).not.toHaveBeenCalled();
    cleanup();

    props = renderBar({ canSplit: true });
    fireEvent.click(screen.getByRole("button", { name: "Split right" }));
    expect(props.onSplitHorizontal).toHaveBeenCalledTimes(1);
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "Split down" }));
    expect(props.onSplitVertical).toHaveBeenCalledTimes(1);
  });

  it("More holds View, Terminal, Session and Pane, in order", () => {
    renderBar();
    openMore();
    expect(
      within(menu())
        .getAllByRole("group")
        .map((g) => g.getAttribute("aria-label"))
    ).toEqual(["View", "Terminal", "Session", "Pane"]);

    expect(
      within(group("Terminal"))
        .getAllByRole("menuitem")
        .map((item) => item.textContent)
    ).toEqual([
      "Snippets",
      "Select text to copy",
      "Add selection to agent",
      "Paste from clipboard",
      "Attach file",
    ]);

    const tmux = within(group("Session")).getByText("stoa-a");
    expect(tmux.getAttribute("title")).toBe("stoa-a");
    expectItems(group("Session"), ["Copy session ID", "Detach from tmux"]);
    const copy = within(group("Session")).getByRole("menuitem", {
      name: "Copy session ID",
    });
    expect(copy.textContent).toContain("01234567");
    // The tmux name is the group's first line, above its items.
    expect(
      tmux.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    expectItems(group("Pane"), ["Split down", "Close pane"]);

    const view = within(group("View"));
    expect(view.getAllByRole("menuitemcheckbox")).toEqual([
      view.getByRole("menuitemcheckbox", { name: /^Shell drawer/ }),
      view.getByRole("menuitemcheckbox", { name: "Workers (2)" }),
    ]);
  });

  describe("groups and items follow their gates", () => {
    it("showTerminalActions: false hides Terminal and Compose", () => {
      renderBar({ showTerminalActions: false });
      expect(
        screen.queryByRole("button", { name: "Compose prompt" })
      ).toBeNull();
      openMore();
      expect(
        within(menu()).queryByRole("group", { name: "Terminal" })
      ).toBeNull();
    });

    it("showTerminalAttach: false keeps the three terminal-only items", () => {
      renderBar({ showTerminalAttach: false });
      openMore();
      expect(
        within(group("Terminal"))
          .getAllByRole("menuitem")
          .map((item) => item.textContent)
      ).toEqual(["Snippets", "Select text to copy", "Paste from clipboard"]);
    });

    it("isConductor: false has no Workers item", () => {
      renderBar({ isConductor: false });
      openMore();
      expect(within(menu()).queryByText(/Workers/)).toBeNull();
    });

    it("hasAttachedTmux: false has no Detach", () => {
      renderBar({ hasAttachedTmux: false });
      openMore();
      expect(
        within(menu()).queryByRole("menuitem", { name: "Detach from tmux" })
      ).toBeNull();
    });

    it("no session and no tmux: no Session group", () => {
      renderBar({ session: null, hasAttachedTmux: false });
      openMore();
      expect(
        within(menu()).queryByRole("group", { name: "Session" })
      ).toBeNull();
    });

    it("no session but tmux: Session holds only Detach", () => {
      renderBar({ session: null, hasAttachedTmux: true });
      openMore();
      expectItems(group("Session"), ["Detach from tmux"]);
      expect(within(group("Session")).queryByText("stoa-a")).toBeNull();
    });

    it("canClose: false disables Close pane", () => {
      const props = renderBar({ canClose: false });
      openMore();
      const close = screen.getByRole("menuitem", { name: "Close pane" });
      expect(close.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(close);
      expect(props.onClose).not.toHaveBeenCalled();
    });
  });

  it("each control runs only its own handler", () => {
    const rows: {
      role: "menuitem" | "menuitemcheckbox" | "button";
      name: string | RegExp;
      handler: Handler;
      args?: unknown[];
    }[] = [
      {
        role: "menuitem",
        name: "Select text to copy",
        handler: "onTerminalCopy",
      },
      {
        role: "menuitem",
        name: "Add selection to agent",
        handler: "onTerminalAttachSelection",
      },
      {
        role: "menuitem",
        name: "Paste from clipboard",
        handler: "onTerminalPaste",
      },
      { role: "menuitem", name: "Attach file", handler: "onTerminalAttach" },
      { role: "menuitem", name: "Detach from tmux", handler: "onDetach" },
      { role: "menuitem", name: "Split down", handler: "onSplitVertical" },
      { role: "menuitem", name: "Close pane", handler: "onClose" },
      {
        role: "menuitemcheckbox",
        name: /^Shell drawer/,
        handler: "onShellDrawerToggle",
      },
      {
        role: "menuitemcheckbox",
        name: "Workers (2)",
        handler: "onViewModeChange",
        args: ["workers"],
      },
      { role: "button", name: "New tab", handler: "onTabAdd" },
      { role: "button", name: "Files", handler: "onFilesDrawerToggle" },
      { role: "button", name: "Git", handler: "onGitDrawerToggle" },
      { role: "button", name: "Compose prompt", handler: "onCompose" },
      { role: "button", name: "Split right", handler: "onSplitHorizontal" },
    ];
    for (const row of rows) {
      const props = renderBar();
      if (row.role !== "button") openMore();
      fireEvent.click(screen.getByRole(row.role, { name: row.name }));
      for (const h of HANDLERS) {
        expect(props[h], `${String(row.name)}: ${h}`).toHaveBeenCalledTimes(
          h === row.handler ? 1 : 0
        );
      }
      if (row.args)
        expect(props[row.handler]).toHaveBeenCalledWith(...row.args);
      cleanup();
    }

    // Snippets opens the library and calls nothing yet.
    let props = renderBar();
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "Snippets" }));
    for (const h of HANDLERS) expect(props[h], h).not.toHaveBeenCalled();
    expect(screen.getByTestId("snippets-modal")).toBeTruthy();
    cleanup();

    // Workers is a checkbox: unchecking it returns to the terminal.
    props = renderBar({ viewMode: "workers" });
    openMore();
    const workers = screen.getByRole("menuitemcheckbox", {
      name: "Workers (2)",
    });
    expect(workers.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(workers);
    expect(props.onViewModeChange).toHaveBeenCalledTimes(1);
    expect(props.onViewModeChange).toHaveBeenCalledWith("terminal");
  });

  it("Shell drawer shows its state", () => {
    renderBar({ shellDrawerOpen: true });
    openMore();
    expect(
      screen
        .getByRole("menuitemcheckbox", { name: /^Shell drawer/ })
        .getAttribute("aria-checked")
    ).toBe("true");
    cleanup();

    renderBar({ shellDrawerOpen: false });
    openMore();
    expect(
      screen
        .getByRole("menuitemcheckbox", { name: /^Shell drawer/ })
        .getAttribute("aria-checked")
    ).toBe("false");
  });

  it("More shows its open state", () => {
    // Locks "no tooltip around the trigger": a TooltipTrigger would replace
    // the menu's data-state, and the open fill would never show.
    renderBar();
    openMore();
    const trigger = screen.getByRole("button", { name: "Pane actions" });
    expect(trigger.getAttribute("data-state")).toBe("open");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("the pane-focus guard (#433)", () => {
    const focusPane = vi.fn();
    // Mirrors handleFocus in components/Pane/index.tsx.
    render(
      <TooltipProvider>
        <div
          onClickCapture={(e) => {
            if ((e.target as Element).closest("[data-no-pane-focus]")) return;
            focusPane();
          }}
        >
          <DesktopTabBar {...barProps()} />
        </div>
      </TooltipProvider>
    );
    const trigger = screen.getByRole("button", { name: "Pane actions" });
    expect(trigger.hasAttribute("data-no-pane-focus")).toBe(true);
    fireEvent.click(trigger);
    expect(focusPane).not.toHaveBeenCalled();

    openMore();
    const close = screen.getByRole("menuitem", { name: "Close pane" });
    expect(close.hasAttribute("data-no-pane-focus")).toBe(true);
    expect(close.getAttribute("aria-label")).toBe("Close pane");
    fireEvent.click(close);
    expect(focusPane).not.toHaveBeenCalled();

    // Events from the portaled menu still reach the pane's capture handler.
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "Split down" }));
    expect(focusPane).toHaveBeenCalledTimes(1);
  });

  it("Copy session ID copies this pane's session", async () => {
    state.copyText.mockResolvedValue(true);
    renderBar();
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy session ID" }));
    await waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledWith("Session ID copied")
    );
    expect(state.copyText).toHaveBeenCalledWith(SESSION_ID);
    cleanup();

    state.copyText.mockResolvedValue(false);
    renderBar();
    openMore();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy session ID" }));
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Could not copy the session ID"
      )
    );
  });

  it("Add selection to agent keeps the selection", () => {
    renderBar();
    openMore();
    // false = default prevented, so the mousedown doesn't collapse it.
    expect(
      fireEvent.mouseDown(
        screen.getByRole("menuitem", { name: "Add selection to agent" })
      )
    ).toBe(false);
  });
});

describe("ContextMeter", () => {
  const renderMeter = (costs: unknown) => {
    state.costs = costs;
    return render(
      <TooltipProvider>
        <ContextMeter sessionId="a" />
      </TooltipProvider>
    );
  };
  const reading = (cost: Record<string, unknown>) => ({
    sessions: { a: cost },
  });

  it("hidden without a reading", () => {
    for (const costs of [
      undefined,
      { sessions: {} },
      reading({ supported: false, contextTokens: 500, model: null }),
      reading({ supported: true, contextTokens: 0, model: null }),
    ]) {
      const { container } = renderMeter(costs);
      expect(container.innerHTML, JSON.stringify(costs)).toBe("");
      cleanup();
    }
  });

  it("quiet below 70%", () => {
    renderMeter(
      reading({
        supported: true,
        contextTokens: 40000,
        contextWindow: 100000,
        model: null,
      })
    );
    const meter = screen.getByLabelText("Context window 40% full");
    expect(meter.textContent).toBe("40%");
    expect(has(meter, "text-muted-foreground")).toBe(true);
    expect(has(meter, "text-[11px]")).toBe(true);
    expect(has(meter, "rounded-full")).toBe(false);
    expect(Array.from(meter.classList).some((c) => c.startsWith("bg-"))).toBe(
      false
    );
  });

  it("amber from 70%, red from 90%", () => {
    const base = { supported: true, contextWindow: 100000, model: null };
    renderMeter(reading({ ...base, contextTokens: 75000 }));
    expect(
      has(
        screen.getByLabelText("Context window 75% full"),
        "text-status-waiting"
      )
    ).toBe(true);
    cleanup();

    renderMeter(reading({ ...base, contextTokens: 95000 }));
    expect(
      has(screen.getByLabelText("Context window 95% full"), "text-status-error")
    ).toBe(true);
  });

  it("untracked is a muted question mark", () => {
    renderMeter(
      reading({
        trackable: true,
        supported: false,
        contextTokens: 0,
        model: null,
      })
    );
    const meter = screen.getByLabelText("Context window tracking unavailable");
    expect(meter.textContent).toBe("?");
    expect(has(meter, "text-muted-foreground")).toBe(true);
  });
});

describe("pane bar source (contract rule 4)", () => {
  it("no hue or depth at rest", () => {
    for (const file of [
      ["components", "Pane", "DesktopTabBar.tsx"],
      ["components", "ContextMeter.tsx"],
    ]) {
      const src = readFileSync(join(process.cwd(), ...file), "utf8");
      const name = file.join("/");
      expect(src, name).not.toContain("primary");
      expect(src, name).not.toMatch(PALETTE);
      expect(src, name).not.toContain("shadow-");
      expect(src, name).not.toContain("animate-");
    }
  });
});
