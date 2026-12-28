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

const PRIMARY_LABELS = ["Projects", "Tasks", "Search", "Files", "Git"] as const;

type Handler = Exclude<keyof SidebarTopProps, "collapseLabel">;

const PROJECT_ITEMS: [string, Handler][] = [["Open project", "onOpenProject"]];

const PRIMARY_PROPS: Record<(typeof PRIMARY_LABELS)[number], Handler> = {
  Projects: "onOpenProjects",
  Tasks: "onOpenTasks",
  Search: "onOpenSearch",
  Files: "onOpenFiles",
  Git: "onOpenGit",
};

const HANDLERS: Handler[] = [
  "onCollapse",
  "onQuickSwitch",
  "onOpenTasks",
  "onOpenProjects",
  "onOpenSessions",
  "onOpenSearch",
  "onOpenFiles",
  "onOpenGit",
  "onNewSession",
  "onOpenProject",
];

function renderTop(overrides: Partial<SidebarTopProps> = {}) {
  const props: SidebarTopProps = {
    onCollapse: vi.fn(),
    onQuickSwitch: vi.fn(),
    onOpenSessions: vi.fn(),
    onOpenProjects: vi.fn(),
    onOpenTasks: vi.fn(),
    onOpenSearch: vi.fn(),
    onOpenFiles: vi.fn(),
    onOpenGit: vi.fn(),
    onNewSession: vi.fn(),
    onOpenProject: vi.fn(),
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

  it("exactly the five primary destinations in order inside one nav", () => {
    const { container } = renderTop();
    const navs = container.querySelectorAll("nav");
    expect(navs).toHaveLength(1);
    const buttons = Array.from(navs[0].querySelectorAll("button"));
    expect(buttons).toHaveLength(PRIMARY_LABELS.length);
    const byName = PRIMARY_LABELS.map((label) =>
      screen.getByRole("button", { name: label })
    );
    expect(byName).toEqual(buttons);
    for (const row of buttons) {
      expect(classes(row)).toContain("h-11");
      expect(classes(row)).toContain("md:h-8");
      expect(classes(row).join(" ")).toContain("focus-visible:ring");
      expect(row.getAttribute("tabindex")).not.toBe("-1");
    }
  });

  it("has no Sessions nav button; Sessions remains only the section label and never fires onOpenSessions", () => {
    const { props } = renderTop();
    const nav = screen.getByRole("navigation", { name: "Main navigation" });
    expect(within(nav).queryByRole("button", { name: "Sessions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sessions" })).toBeNull();
    const labels = screen.getAllByText("Sessions");
    expect(labels).toHaveLength(1);
    expect(labels[0].tagName).toBe("DIV");
    expect(props.onOpenSessions).not.toHaveBeenCalled();
  });

  it("each destination row calls only its handler", () => {
    for (const label of PRIMARY_LABELS) {
      const { props } = renderTop();
      const own = PRIMARY_PROPS[label];
      fireEvent.click(screen.getByRole("button", { name: label }));
      for (const other of HANDLERS) {
        expect(props[other], `${label} -> ${other}`).toHaveBeenCalledTimes(
          other === own ? 1 : 0
        );
      }
      cleanup();
    }
  });

  it("Search falls back to onQuickSwitch when onOpenSearch is absent", () => {
    const onQuickSwitch = vi.fn();
    renderTop({ onOpenSearch: undefined, onQuickSwitch });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(onQuickSwitch).toHaveBeenCalledTimes(1);
  });

  it("omits all excluded fleet/workspace destinations", () => {
    renderTop();
    for (const label of [
      "Workflows",
      "Runs",
      "Dispatch",
      "Insight",
      "Verdict Inbox",
      "Live Wall",
      "Notes",
      "Commands",
    ]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
  });

  it("Search has no mod+k shortcut hint and keeps Search as its accessible name", () => {
    renderTop();
    const search = screen.getByRole("button", { name: "Search" });
    expect(search.textContent).toBe("Search");
    expect(search.querySelector('[aria-hidden="true"]:not(svg)')).toBeNull();
  });

  it("New session is the first action, before the nav and Sessions label", () => {
    renderTop();
    const nav = document.querySelector("nav")!;
    const label = screen.getByText("Sessions");
    const newSession = screen.getByRole("button", { name: "New session" });
    expect(nav.contains(newSession)).toBe(false);
    expect(
      newSession.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      nav.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(classes(label)).toContain("text-xs");
    expect(classes(label)).toContain("uppercase");
  });

  it("New session row calls onNewSession, and no row without onNewSession", () => {
    const { props, unmount } = renderTop();
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(props.onNewSession).toHaveBeenCalledTimes(1);
    unmount();
    renderTop({ onNewSession: undefined });
    expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Projects and sessions" })
    ).toBeNull();
    // The five primary destinations remain present.
    for (const label of PRIMARY_LABELS) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
  });

  it("the projects menu lists Open project (no New project, clone, or kill-all)", () => {
    renderTop();
    openProjectsMenu();
    const items = screen.getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["Open project"]);
    for (const banned of [/new project/i, /clone/i, /kill all/i]) {
      expect(screen.queryByRole("menuitem", { name: banned })).toBeNull();
    }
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
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const [, prop] of PROJECT_ITEMS) {
      expect(props[prop], prop).not.toHaveBeenCalled();
    }
  });

  it("reopening the menu drops a choice that has not run yet", async () => {
    const { props } = renderTop();
    openProjectsMenu();
    fireEvent.click(
      screen
        .getAllByRole("menuitem")
        .find((el) => el.textContent === "Open project")!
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
    expect(trigger.getAttribute("title")).toBe("Open project");
  });

  it("the New session row keeps its fill while the pointer is on the trigger", () => {
    renderTop();
    const row = screen.getByRole("button", { name: "New session" });
    expect(classes(row)).toContain("group-hover:bg-sidebar-accent/60");
    expect(classes(row.parentElement!)).toContain("group");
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
