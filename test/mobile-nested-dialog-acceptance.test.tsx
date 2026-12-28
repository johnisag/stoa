// @vitest-environment jsdom
/**
 * Nested modal ownership acceptance suite: phone drawer (SwipeSidebar) open
 * together with "Settings & tools" local dialogs (Theme / Worktrees) and menus.
 *
 * Uses the real SwipeSidebar, real SettingsMenu / LocalDialogHost, and real
 * Radix DropdownMenu + Dialog primitives (portaled to <body>) so modal focus
 * scopes, Escape layers, and aria-hidden/inert interactions are exercised for
 * real. Only next-themes state and worktree network queries are stubbed.
 *
 * Contract:
 *  - Opening a local dialog from the drawer keeps the drawer open, but the
 *    nested modal dialog owns Tab and Escape (drawer neither traps Tab out of
 *    the dialog nor closes on the dialog's Escape).
 *  - One Escape closes only the nested dialog; a second Escape (back inside the
 *    drawer) closes the drawer and returns focus to its opener.
 *  - When the dialog closes while its Settings trigger is still in a visible,
 *    non-inert drawer, focus returns to that trigger.
 *  - If the drawer (or trigger subtree) closed / became inert / hidden before
 *    the dialog's close focus restore runs, focus falls back to a visible,
 *    connected opener outside inert subtrees — never the inert/hidden trigger,
 *    and never document.body.
 */
import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { SwipeSidebar } from "@/components/mobile/SwipeSidebar";
import { SettingsMenu } from "@/components/nav/SettingsMenu";
import { SessionCard } from "@/components/SessionCard";
import { ProjectCard } from "@/components/Projects/ProjectCard";
import { SelectionToolbar } from "@/components/SessionList/SelectionToolbar";
import { selectionActions, selectionStore } from "@/stores/sessionSelection";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { NavHandlerProps } from "@/components/nav/settings-menu";

const themeSet = vi.fn();

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: "dark-ocean",
    resolvedTheme: "dark",
    setTheme: themeSet,
  }),
  ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/data/worktrees/queries", () => ({
  useWorktrees: () => ({ data: [], isLoading: false, isError: false }),
}));

vi.mock("@/lib/client/backend", () => ({
  getActiveBackend: vi.fn(async () => "pty"),
  launchTmuxSession: vi.fn(async () => {}),
}));
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => true) }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  }),
}));
vi.mock("@/components/SessionDiffModal", () => ({
  SessionDiffModal: () => null,
}));
vi.mock("@/components/PromptQueueModal", () => ({
  PromptQueueModal: () => null,
}));

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  if (typeof window.matchMedia !== "function") {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", {
    value: 390,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, "innerHeight", {
    value: 844,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  selectionActions.clear();
  document.body.style.overflow = "";
  themeSet.mockReset();
});

function DrawerShell({
  open,
  onClose,
  onOpen,
  nav = {},
}: {
  open: boolean;
  onClose: () => void;
  onOpen: () => void;
  nav?: NavHandlerProps;
}) {
  return (
    <>
      <button type="button" aria-label="Open sessions sidebar" onClick={onOpen}>
        Menu
      </button>
      <SwipeSidebar isOpen={open} onClose={onClose} onOpen={onOpen}>
        <div className="flex flex-col">
          <button type="button">Session row</button>
          <SettingsMenu variant="row" {...nav} />
        </div>
      </SwipeSidebar>
    </>
  );
}

function StatefulDrawerShell({
  initialOpen,
  onCloseSpy,
  onOpenSpy,
  nav,
  registerSetOpen,
}: {
  initialOpen: boolean;
  onCloseSpy: () => void;
  onOpenSpy: () => void;
  nav: NavHandlerProps;
  registerSetOpen: (setOpen: (open: boolean) => void) => void;
}) {
  const [open, setOpen] = useState(initialOpen);
  registerSetOpen(setOpen);
  return (
    <DrawerShell
      open={open}
      onClose={() => {
        onCloseSpy();
        setOpen(false);
      }}
      onOpen={() => {
        onOpenSpy();
        setOpen(true);
      }}
      nav={nav}
    />
  );
}

function renderDrawerShell(initialOpen = false, nav: NavHandlerProps = {}) {
  const onClose = vi.fn();
  const onOpen = vi.fn();
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  let setOpenExternal: (open: boolean) => void = () => {};
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <StatefulDrawerShell
          initialOpen={initialOpen}
          onCloseSpy={onClose}
          onOpenSpy={onOpen}
          nav={nav}
          registerSetOpen={(fn) => {
            setOpenExternal = fn;
          }}
        />
      </TooltipProvider>
    </QueryClientProvider>
  );
  return {
    onClose,
    onOpen,
    setOpen: (open: boolean) => {
      act(() => setOpenExternal(open));
    },
  };
}

function getDrawerAside(): HTMLElement {
  const aside = document.querySelector("aside");
  if (!aside) throw new Error("drawer <aside> not rendered");
  return aside as HTMLElement;
}

function getDrawerTrigger(): HTMLElement {
  return screen.getByRole("button", { name: "Open sessions sidebar" });
}

function getSettingsTrigger(): HTMLElement {
  return screen.getByRole("button", { name: "Settings & tools" });
}

async function openDrawerFromTrigger(): Promise<HTMLElement> {
  const trigger = getDrawerTrigger();
  act(() => trigger.focus());
  await act(async () => {
    fireEvent.click(trigger);
  });
  await waitFor(() =>
    expect(getDrawerAside().hasAttribute("inert")).toBe(false)
  );
  return trigger;
}

async function openLocalDialog(itemName: string, dialogName: string) {
  const settingsTrigger = getSettingsTrigger();
  act(() => settingsTrigger.focus());
  fireEvent.keyDown(settingsTrigger, { key: "Enter", code: "Enter" });
  const item = await screen.findByRole("menuitem", {
    name: new RegExp(itemName),
  });
  await act(async () => {
    fireEvent.click(item);
  });
  const dialog = await screen.findByRole("dialog", { name: dialogName });
  return { dialog, settingsTrigger };
}

function tabbablesIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, summary, [tabindex]"
    )
  ).filter(
    (el) =>
      el.tabIndex >= 0 &&
      !(el as HTMLButtonElement).disabled &&
      !el.hidden &&
      !el.closest("[hidden], [inert]") &&
      getComputedStyle(el).display !== "none"
  );
}

async function pressEscape(
  target: HTMLElement,
  init: KeyboardEventInit = {}
): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(target, {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
      ...init,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("mobile drawer + Settings & tools nested modal ownership", () => {
  it("Theme dialog stays portaled outside the open drawer, owns Tab/Escape, and returns focus to the visible Settings trigger", async () => {
    renderDrawerShell(false);
    const opener = await openDrawerFromTrigger();
    const settingsTrigger = getSettingsTrigger();
    const drawer = getDrawerAside();
    expect(drawer.getAttribute("aria-modal")).toBe("true");

    const { dialog } = await openLocalDialog("Theme", "Theme");
    expect(document.body.contains(dialog)).toBe(true);
    expect(drawer.contains(dialog)).toBe(false);
    expect(drawer.hasAttribute("inert")).toBe(false);
    expect(dialog.getAttribute("data-state")).toBe("open");
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Tab from a middle control inside the dialog must not be hijacked by the
    // drawer's document keydown trap.
    const middle = within(dialog).getByRole("button", {
      name: /Match the system/,
    });
    act(() => middle.focus());
    const notPrevented = fireEvent.keyDown(middle, {
      key: "Tab",
      code: "Tab",
    });
    expect(notPrevented, "drawer must not preventDefault dialog Tab").toBe(
      true
    );
    expect(document.activeElement).toBe(middle);
    expect(drawer.contains(document.activeElement)).toBe(false);

    // Boundary Tab and Shift+Tab stay inside the dialog's own Radix FocusScope.
    const items = tabbablesIn(dialog);
    expect(items.length).toBeGreaterThan(2);
    const last = items[items.length - 1];
    act(() => last.focus());
    fireEvent.keyDown(last, { key: "Tab", code: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(drawer.contains(document.activeElement)).toBe(false);

    const first = tabbablesIn(dialog)[0];
    act(() => first.focus());
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(drawer.contains(document.activeElement)).toBe(false);

    // First Escape closes ONLY the Theme dialog; drawer stays open and focus
    // comes back to the visible Settings trigger inside it.
    act(() => middle.focus());
    await pressEscape(middle);

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Theme" })).toBeNull()
    );
    expect(drawer.hasAttribute("inert")).toBe(false);
    expect(drawer.getAttribute("aria-modal")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(settingsTrigger));

    // Second Escape, now with focus back in the drawer, closes the drawer.
    await pressEscape(settingsTrigger);
    await waitFor(() => expect(drawer.hasAttribute("inert")).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("Escape on the portaled Settings menu closes only the menu, not the drawer", async () => {
    const { onClose } = renderDrawerShell(false);
    await openDrawerFromTrigger();
    const drawer = getDrawerAside();

    const settingsTrigger = getSettingsTrigger();
    act(() => settingsTrigger.focus());
    fireEvent.keyDown(settingsTrigger, { key: "Enter", code: "Enter" });
    const menu = await screen.findByRole("menu");
    expect(drawer.contains(menu)).toBe(false);

    await pressEscape(menu);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(drawer.hasAttribute("inert")).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(settingsTrigger));
  });

  it("drawer closed underneath an open local dialog keeps dialog focus, then restores to visible drawer opener outside inert drawer", async () => {
    const { setOpen, onClose } = renderDrawerShell(false);
    const opener = await openDrawerFromTrigger();
    const drawer = getDrawerAside();
    const { dialog, settingsTrigger } = await openLocalDialog("Theme", "Theme");

    expect(dialog.contains(document.activeElement)).toBe(true);
    // Parent closes the drawer while the nested modal dialog is still open.
    act(() => setOpen(false));

    expect(drawer.hasAttribute("inert")).toBe(true);
    expect(settingsTrigger.closest("[inert]")).not.toBeNull();
    expect(dialog.isConnected).toBe(true);
    expect(document.activeElement).not.toBe(opener);
    expect(
      dialog.contains(document.activeElement) ||
        document.activeElement === dialog
    ).toBe(true);

    const activeInside = document.activeElement as HTMLElement;
    await pressEscape(activeInside);

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Theme" })).toBeNull()
    );
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(document.activeElement).not.toBe(settingsTrigger);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement!.closest("[inert]")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Worktrees local dialog also opens from the drawer without closing or being closed by its own Escape", async () => {
    const { onClose } = renderDrawerShell(false);
    await openDrawerFromTrigger();
    const drawer = getDrawerAside();
    const { dialog } = await openLocalDialog("Worktrees", "Worktrees");
    expect(drawer.contains(dialog)).toBe(false);
    expect(drawer.hasAttribute("inert")).toBe(false);

    const activeInside =
      dialog.contains(document.activeElement) && document.activeElement
        ? (document.activeElement as HTMLElement)
        : dialog;
    await pressEscape(activeInside);

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Worktrees" })).toBeNull()
    );
    expect(drawer.hasAttribute("inert")).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Settings trigger inside a display:none host after dialog open falls back to visible external opener on dialog close", async () => {
    const external = document.createElement("button");
    external.type = "button";
    external.setAttribute("aria-label", "Open sessions sidebar");
    external.textContent = "External drawer opener";
    document.body.appendChild(external);

    const host = document.createElement("div");
    document.body.appendChild(host);
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <TooltipProvider>
            <SettingsMenu variant="row" />
          </TooltipProvider>
        </QueryClientProvider>,
        { container: host }
      );
      const trigger = within(host).getByRole("button", {
        name: "Settings & tools",
      });

      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key: "Enter", code: "Enter" });
      const item = await screen.findByRole("menuitem", { name: /Theme/ });
      await act(async () => {
        fireEvent.click(item);
      });
      const dialog = await screen.findByRole("dialog", { name: "Theme" });
      expect(dialog.contains(document.activeElement)).toBe(true);

      // Host disappears visually (display:none) while keeping trigger connected.
      host.style.display = "none";
      const activeInside = document.activeElement as HTMLElement;
      await pressEscape(activeInside);

      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Theme" })).toBeNull()
      );
      await waitFor(() => expect(document.activeElement).toBe(external));
      expect(document.activeElement).not.toBe(trigger);
    } finally {
      cleanup();
      host.remove();
      external.remove();
    }
  });
});

describe("mobile drawer inline rename, selection, and IME Escape layers", () => {
  const session = {
    id: "s1",
    name: "alpha",
    tmux_name: "stoa-alpha",
    created_at: "2026-01-01 00:00:00",
    updated_at: new Date().toISOString(),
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
  } as unknown as Session;
  const project = {
    id: "p1",
    name: "Demo project",
    directory: "/repo",
  } as unknown as Project;

  function renderWithCards(children: React.ReactNode) {
    const onClose = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <SwipeSidebar isOpen onClose={onClose} onOpen={vi.fn()}>
            {children}
          </SwipeSidebar>
        </TooltipProvider>
      </QueryClientProvider>
    );
    return { onClose, aside: getDrawerAside() };
  }

  it("real SelectionToolbar + rename input: Escape cancels rename first, then clears selection, then closes drawer", async () => {
    selectionActions.selectAll(["s1", "s2"]);
    const onRename = vi.fn();
    const { onClose, aside } = renderWithCards(
      <>
        <SelectionToolbar
          allSessionIds={["s1", "s2"]}
          onDeleteSessions={vi.fn(async () => {})}
        />
        <SessionCard
          session={session}
          tmuxStatus="idle"
          onSelect={vi.fn()}
          onRename={onRename}
        />
      </>
    );
    expect(screen.getByText("2 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Rename alpha" }));
    const input = await screen.findByRole("textbox", { name: "Session name" });
    fireEvent.change(input, { target: { value: "renamed-draft" } });
    act(() => input.focus());

    // Escape 1: cancels rename only (input handles + prevents default; neither
    // selection nor drawer is touched).
    await pressEscape(input);
    expect(screen.queryByRole("textbox", { name: "Session name" })).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
    expect(selectionStore.selectedIds.size).toBe(2);
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.hasAttribute("inert")).toBe(false);

    // Escape 2: selection clears via real SelectionToolbar; drawer stays open.
    const rowButton = aside.querySelector<HTMLElement>("[data-row-primary]")!;
    act(() => rowButton.focus());
    await pressEscape(rowButton);
    expect(selectionStore.selectedIds.size).toBe(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.hasAttribute("inert")).toBe(false);

    // Escape 3: nothing inner left to consume it, so drawer closes.
    await pressEscape(rowButton);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("real ProjectCard inline rename Escape cancels project rename without closing the drawer", async () => {
    const onProjectRename = vi.fn();
    const { onClose, aside } = renderWithCards(
      <ProjectCard
        project={project}
        sessionCount={1}
        onRename={onProjectRename}
      />
    );

    const actionsBtn = screen.getByRole("button", {
      name: "Project actions",
    });
    act(() => actionsBtn.focus());
    fireEvent.keyDown(actionsBtn, { key: "Enter", code: "Enter" });
    const renameItem = await screen.findByRole("menuitem", {
      name: "Rename",
    });
    await act(async () => {
      fireEvent.click(renameItem);
    });

    const input = await screen.findByRole("textbox", { name: "Project name" });
    fireEvent.change(input, { target: { value: "Other name" } });
    act(() => input.focus());
    await pressEscape(input);

    expect(screen.queryByRole("textbox", { name: "Project name" })).toBeNull();
    expect(onProjectRename).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.hasAttribute("inert")).toBe(false);
  });

  it("IME composition Escape on rename input neither cancels rename nor clears selection nor closes drawer", async () => {
    selectionActions.selectAll(["s1"]);
    const { onClose, aside } = renderWithCards(
      <>
        <SelectionToolbar
          allSessionIds={["s1"]}
          onDeleteSessions={vi.fn(async () => {})}
        />
        <SessionCard
          session={session}
          tmuxStatus="idle"
          onSelect={vi.fn()}
          onRename={vi.fn()}
        />
      </>
    );

    fireEvent.click(screen.getByRole("button", { name: "Rename alpha" }));
    const input = await screen.findByRole("textbox", { name: "Session name" });
    act(() => input.focus());

    await pressEscape(input, { isComposing: true, keyCode: 229 });

    expect(screen.getByRole("textbox", { name: "Session name" })).toBeTruthy();
    expect(selectionStore.selectedIds.size).toBe(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.hasAttribute("inert")).toBe(false);
  });
});
