// @vitest-environment jsdom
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
import {
  SidebarTop,
  type SidebarTopProps,
} from "@/components/SessionList/SidebarTop";
import { formatChord, isMacPlatform } from "@/lib/keybindings";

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

afterEach(cleanup);

type Handler = Exclude<keyof SidebarTopProps, "collapseLabel">;

// The four "Projects and sessions" items, in menu order, with their props.
const PROJECT_ITEMS: [string, Handler][] = [
  ["New project", "onNewProject"],
  ["Open project", "onOpenProject"],
  ["Clone from GitHub", "onCloneFromGithub"],
  ["Kill all sessions", "onKillAll"],
];

// The destination rows, in the V3 §3.2 order, with their props.
const ROWS: [string, Handler][] = [
  ["New conversation", "onNewConversation"],
  ["Search", "onQuickSwitch"],
  ["My Stoa", "onOpenAsk"],
  ["Tasks", "onOpenTasks"],
  ["Workflows", "onOpenWorkflows"],
  ["Runs", "onOpenRuns"],
  ["Projects", "onOpenProjects"],
];

const HANDLERS: Handler[] = [
  "onCollapse",
  "onNewConversation",
  "onQuickSwitch",
  "onOpenAsk",
  "onOpenTasks",
  "onOpenWorkflows",
  "onOpenRuns",
  "onOpenProjects",
  "onNewSession",
  "onNewProject",
  "onOpenProject",
  "onCloneFromGithub",
  "onKillAll",
];

function renderTop(overrides: Partial<SidebarTopProps> = {}) {
  const props: SidebarTopProps = {
    onCollapse: vi.fn(),
    onNewConversation: vi.fn(),
    onQuickSwitch: vi.fn(),
    onOpenAsk: vi.fn(),
    onOpenTasks: vi.fn(),
    onOpenWorkflows: vi.fn(),
    onOpenRuns: vi.fn(),
    onOpenProjects: vi.fn(),
    onNewSession: vi.fn(),
    onNewProject: vi.fn(),
    onOpenProject: vi.fn(),
    onCloneFromGithub: vi.fn(),
    onKillAll: vi.fn(),
    ...overrides,
  };
  const view = render(
    <TooltipProvider>
      <SidebarTop {...props} />
    </TooltipProvider>
  );
  return { props, ...view };
}

const classes = (el: Element) => el.className.split(/\s+/);

function openProjectsMenu() {
  const trigger = screen.getByRole("button", { name: "Projects and sessions" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  return { trigger, menu: screen.getByRole("menu") };
}

describe("SidebarTop", () => {
  it("a 44 px header with the wordmark", () => {
    renderTop();
    const wordmark = screen.getByText("Stoa");
    const header = classes(wordmark.parentElement!);
    expect(header).toContain("h-11");
    expect(header).toContain("border-b");
  });

  it("collapse: named, touch-sized, calls onCollapse", () => {
    const { props } = renderTop();
    const button = screen.getByRole("button", { name: "Collapse sidebar" });
    for (const token of ["h-11", "w-11", "md:h-7", "md:w-7"]) {
      expect(classes(button)).toContain(token);
    }
    expect(button.hasAttribute("data-sidebar-toggle")).toBe(true);
    fireEvent.click(button);
    expect(props.onCollapse).toHaveBeenCalledTimes(1);
  });

  it("no collapse button without onCollapse", () => {
    const { container } = renderTop({ onCollapse: undefined });
    expect(
      screen.queryByRole("button", { name: "Collapse sidebar" })
    ).toBeNull();
    expect(container.querySelector("[data-sidebar-toggle]")).toBeNull();
  });

  it("collapseLabel names it", () => {
    renderTop({ collapseLabel: "Close sidebar" });
    const button = screen.getByRole("button", { name: "Close sidebar" });
    expect(button.hasAttribute("data-sidebar-toggle")).toBe(true);
    expect(
      screen.queryByRole("button", { name: "Collapse sidebar" })
    ).toBeNull();
  });

  it("seven destination rows in the V3 order, one fixed height", () => {
    renderTop();
    const rows = ROWS.map(([name]) => screen.getByRole("button", { name }));
    for (let i = 1; i < rows.length; i++) {
      expect(
        rows[i - 1].compareDocumentPosition(rows[i]) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
    for (const row of rows) {
      expect(classes(row)).toContain("h-11");
      expect(classes(row)).toContain("md:h-8");
    }
  });

  it("each row calls only its handler", () => {
    for (const [name, prop] of ROWS) {
      const { props } = renderTop();
      fireEvent.click(screen.getByRole("button", { name }));
      for (const other of HANDLERS) {
        expect(props[other], `${name} -> ${other}`).toHaveBeenCalledTimes(
          other === prop ? 1 : 0
        );
      }
      cleanup();
    }
  });

  it("a row without a handler is not rendered", () => {
    renderTop({
      onCollapse: undefined,
      onNewConversation: undefined,
      onOpenAsk: undefined,
      onOpenTasks: undefined,
      onOpenWorkflows: undefined,
      onOpenRuns: undefined,
      onOpenProjects: undefined,
      onNewSession: undefined,
    });
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain("Search");
    expect(
      screen.queryByRole("button", { name: "Projects and sessions" })
    ).toBeNull();
  });

  it("Search shows the shortcut hint outside its name", () => {
    renderTop();
    const search = screen.getByRole("button", { name: "Search" });
    const hint = search.querySelector('[aria-hidden="true"]:not(svg)');
    expect(hint).not.toBeNull();
    expect(hint!.textContent).toBe(formatChord("mod+k", isMacPlatform()));
    expect(classes(hint!)).toContain("hidden");
    expect(classes(hint!)).toContain("md:inline");
  });

  it("the Sessions section starts after the destinations and is led by New session", () => {
    renderTop();
    const label = screen.getByText("Sessions");
    const projectsRow = screen.getByRole("button", { name: "Projects" });
    const newSession = screen.getByRole("button", { name: "New session" });
    expect(
      projectsRow.compareDocumentPosition(label) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      label.compareDocumentPosition(newSession) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    // The section header is quiet text, not a heading-sized tile (UI-003).
    expect(classes(label)).toContain("text-xs");
    expect(classes(label)).toContain("uppercase");
  });

  it("the projects menu lists four actions", () => {
    renderTop();
    const { menu } = openProjectsMenu();
    const items = screen.getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(
      PROJECT_ITEMS.map(([label]) => label)
    );
    expect(items[items.length - 1].getAttribute("data-variant")).toBe(
      "destructive"
    );
    expect(within(menu).getByRole("separator")).toBeTruthy();
    for (const item of items) {
      expect(classes(item)).toContain("min-h-11");
      expect(classes(item)).toContain("md:min-h-7");
    }
  });

  it("each action runs after the menu closes, and only its own", async () => {
    const { props } = renderTop();
    for (const [label, prop] of PROJECT_ITEMS) {
      vi.clearAllMocks();
      openProjectsMenu();
      const item = screen
        .getAllByRole("menuitem")
        .find((el) => el.textContent === label)!;
      fireEvent.click(item);
      // R-DEFER: the item only records the action; nothing runs on the click.
      expect(props[prop], label).not.toHaveBeenCalled();
      await waitFor(() => expect(props[prop]).toHaveBeenCalledTimes(1));
      for (const [, other] of PROJECT_ITEMS) {
        if (other !== prop) expect(props[other], label).not.toHaveBeenCalled();
      }
      expect(screen.queryByRole("menu")).toBeNull();
    }
  });

  it("Escape runs nothing and gives focus back to the trigger", async () => {
    const { props } = renderTop();
    const { trigger, menu } = openProjectsMenu();
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("menu")).toBeNull();
    // Give a deferred action every chance to run: none may.
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const [, prop] of PROJECT_ITEMS) {
      expect(props[prop], prop).not.toHaveBeenCalled();
    }
  });

  it("reopening the menu drops a choice that has not run yet", async () => {
    // In a browser the menu stays mounted for its exit animation; reopened in
    // that window, the first close never runs its action. jsdom has no
    // animation, so reopen before the deferred action's tick instead.
    const { props } = renderTop();
    openProjectsMenu();
    fireEvent.click(
      screen
        .getAllByRole("menuitem")
        .find((el) => el.textContent === "New project")!
    );
    const { menu } = openProjectsMenu();
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const [, prop] of PROJECT_ITEMS) {
      expect(props[prop], prop).not.toHaveBeenCalled();
    }
  });

  it("the trigger names its actions in a plain title", () => {
    renderTop();
    const trigger = screen.getByRole("button", {
      name: "Projects and sessions",
    });
    expect(trigger.getAttribute("title")).toBe(
      "New project, open project, clone, kill all"
    );
  });

  it("the New session row keeps its fill while the pointer is on the trigger", () => {
    renderTop();
    // The trigger is the row's sibling, so the group carries the hover fill.
    const row = screen.getByRole("button", { name: "New session" });
    expect(classes(row)).toContain("group-hover:bg-sidebar-accent/60");
    expect(classes(row.parentElement!)).toContain("group");
    // The other rows share the class but sit in no group, so it never fires.
    for (const [name] of ROWS) {
      expect(screen.getByRole("button", { name }).closest(".group"), name).toBe(
        null
      );
    }
  });

  it("the trigger is revealed without moving the row", () => {
    renderTop();
    const trigger = screen.getByRole("button", {
      name: "Projects and sessions",
    });
    for (const token of [
      "absolute",
      "md:opacity-0",
      "md:group-hover:opacity-100",
      "md:group-has-[:focus-visible]:opacity-100",
      "md:focus-visible:opacity-100",
      "md:data-[state=open]:opacity-100",
      "md:pointer-coarse:opacity-100",
    ]) {
      expect(classes(trigger)).toContain(token);
    }
    const parent = classes(trigger.parentElement!);
    expect(parent).toContain("group");
    expect(parent).toContain("relative");
  });

  it("calm at rest", () => {
    const { container } = renderTop();
    const html = container.innerHTML;
    for (const banned of [
      "primary",
      "amber-",
      "yellow-",
      "blue-",
      "green-",
      "emerald-",
      "violet-",
      "red-",
      "rose-",
      "shadow-",
      "bg-sidebar-background",
      "animate-",
    ]) {
      expect(html, banned).not.toContain(banned);
    }
  });
});
