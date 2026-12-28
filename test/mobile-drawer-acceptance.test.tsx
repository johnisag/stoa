// @vitest-environment jsdom
/**
 * Acceptance suite for the responsive (mobile) navigation drawer.
 *
 * Contract locked here:
 *  - The drawer is closed on initial phone render, opens from its trigger button,
 *    and closes from the backdrop, an explicit Close control, and Escape.
 *  - While open it exposes modal dialog semantics (role=dialog, aria-modal=true),
 *    traps Tab / Shift+Tab inside itself, and restores focus to the trigger when
 *    closed (Escape, Close control).
 *  - It exposes the SAME five primary navigation destinations as the desktop
 *    sidebar, in order: Projects, Tasks, Search, Files, Git — and omits
 *    the excluded fleet/workspace destinations and duplicate items.
 *  - Moving between mobile layouts (drawer open/closed, mobile viewport resizes)
 *    and across responsive layout changes never creates duplicate concurrent
 *    terminal/session subscriptions and never leaks subscriptions on unmount.
 *
 * Real shell under test: Home (app/page.tsx) -> useViewport -> MobileView ->
 * drawer/SwipeSidebar + SidebarTop + SidebarFooter + MobileTabBar + real
 * PaneLayout/Pane. Only leaf/network/modal bodies are stubbed; the Terminal leaf
 * is replaced by a deterministic subscription-recording handle so jsdom never
 * opens a WebSocket, xterm instance, or PTY attach.
 */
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
import type { ReactNode } from "react";
import Home from "@/app/page";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConfirmProvider } from "@/components/ConfirmProvider";
import { isMacPlatform } from "@/lib/keybindings";
import type { Session } from "@/lib/db";

// ── Subscription / connection recorder shared with mocked modules ────────────

interface SubRecord {
  active: boolean;
  keys: Set<string>;
}

const mocks = vi.hoisted(() => {
  const attachSession = vi.fn();
  const sendCommand = vi.fn();
  const sendInput = vi.fn();
  const liveRecords = new Set<SubRecord>();
  const allRecords: SubRecord[] = [];
  return {
    attachSession,
    sendCommand,
    sendInput,
    liveRecords,
    allRecords,
    reset() {
      attachSession.mockReset();
      sendCommand.mockReset();
      sendInput.mockReset();
      liveRecords.clear();
      allRecords.length = 0;
    },
  };
});

const { MOCK_SESSION, MOCK_PROJECT } = vi.hoisted(() => {
  const MOCK_SESSION = {
    id: "s1",
    name: "agent-one",
    working_directory: "/repo",
    project_id: "p1",
    tmux_name: "tmux-s1",
    agent_type: "claude",
    auto_approve: 0,
    conductor_session_id: null,
  } as unknown as Session;
  const MOCK_PROJECT = {
    id: "p1",
    name: "demo",
    path: "/repo",
    working_directory: "/repo",
  };
  return { MOCK_SESSION, MOCK_PROJECT };
});

const SESSION_SUB_KEY = "tmux-s1";
const MOBILE_WIDTH = 390;
const MOBILE_HEIGHT = 844;

// ── Leaf / network / dialog stubs ────────────────────────────────────────────

// next/dynamic's untranspiled Loadable path swallows forwarded refs onto its
// wrapper instance. Replace it with a thin React.lazy + forwardRef + Suspense
// wrapper (loader() in Pane already resolves to the component itself) so refs,
// remounts and subscription lifecycles behave exactly like direct imports.
vi.mock("next/dynamic", async () => {
  const React = await import("react");
  return {
    default: (loader: () => Promise<unknown>) => {
      const LazyComp = React.lazy(async () => {
        const Comp = (await loader()) as React.ComponentType<
          Record<string, unknown>
        >;
        return { default: Comp };
      });
      return React.forwardRef<unknown, Record<string, unknown>>(
        function DynamicMock(props, ref) {
          return React.createElement(
            React.Suspense,
            { fallback: null },
            React.createElement(
              LazyComp as unknown as React.ComponentType<
                Record<string, unknown> & { ref?: unknown }
              >,
              { ...props, ref }
            )
          );
        }
      );
    },
  };
});

// Deterministic Terminal stand-in: each mounted instance owns ONE live terminal
// subscription record for its lifetime, invokes onConnected (like the real WS
// onopen callback), and exposes attachSession on its imperative handle so the
// real Pane wires onRegisterTerminal and pty session subscription normally.
vi.mock("@/components/Terminal", async () => {
  const React = await import("react");
  type HandleProps = {
    onConnected?: () => void;
    onDisconnected?: () => void;
    onBeforeUnmount?: (state: unknown) => void;
  };
  const Terminal = React.forwardRef<unknown, HandleProps>(
    function MockTerminal(props, ref) {
      const recordRef = React.useRef<SubRecord | null>(null);
      const connectedRef = React.useRef(props.onConnected);
      connectedRef.current = props.onConnected;

      React.useImperativeHandle(
        ref,
        () => ({
          attachSession: (payload: { key?: string }) => {
            const rec = recordRef.current;
            if (rec?.active && payload?.key) rec.keys.add(payload.key);
            mocks.attachSession(payload);
          },
          sendCommand: mocks.sendCommand,
          sendInput: mocks.sendInput,
          paste: mocks.sendInput,
          focus: () => {},
          hasSelection: () => false,
          getScrollState: () => null,
          restoreScrollState: () => {},
          enterSelectMode: () => {},
          pasteFromClipboard: () => {},
          openFilePicker: () => {},
          attachSelectionToAgent: () => false,
          jumpBlock: () => {},
        }),
        []
      );

      React.useEffect(() => {
        const rec: SubRecord = { active: true, keys: new Set<string>() };
        recordRef.current = rec;
        mocks.liveRecords.add(rec);
        mocks.allRecords.push(rec);
        connectedRef.current?.();
        return () => {
          rec.active = false;
          mocks.liveRecords.delete(rec);
        };
      }, []);

      return React.createElement("div", { "data-testid": "mock-terminal" });
    }
  );
  return { Terminal };
});

// Lightweight Pane children that would otherwise fetch or mount xterm/git trees.
vi.mock("@/components/FileExplorer", async () => {
  const React = await import("react");
  return {
    FileExplorer: () =>
      React.createElement("div", { "data-testid": "file-explorer" }),
  };
});
vi.mock("@/components/FileExplorer/FileExplorerDrawer", () => ({
  FileExplorerDrawer: () => null,
}));
vi.mock("@/components/GitPanel", async () => {
  const React = await import("react");
  return {
    GitPanel: () => React.createElement("div", { "data-testid": "git-panel" }),
  };
});
vi.mock("@/components/GitDrawer", () => ({ GitDrawer: () => null }));
vi.mock("@/components/ShellDrawer", () => ({ ShellDrawer: () => null }));
vi.mock("@/components/ConductorPanel", () => ({ ConductorPanel: () => null }));
vi.mock("@/components/PromptQueueModal", () => ({
  PromptQueueModal: () => null,
}));

vi.mock("@/components/views/TasksView", async () => {
  const React = await import("react");
  return {
    TasksView: () =>
      React.createElement("div", { "data-testid": "tasks-view" }),
  };
});
vi.mock("@/components/views/ProjectsView", async () => {
  const React = await import("react");
  return {
    ProjectsView: () =>
      React.createElement("div", { "data-testid": "projects-view" }),
  };
});

// Keep global dialogs closed/lightweight. QuickSwitcher gets a plain marker
// element (no role=dialog, so it can never be mistaken for the drawer).
vi.mock("@/components/NewSessionDialog", () => ({
  NewSessionDialog: () => null,
}));
vi.mock("@/components/NotificationSettings", () => ({
  NotificationSettings: () => null,
}));
vi.mock("@/components/QuickSwitcher", () => ({
  QuickSwitcher: ({ open }: { open: boolean }) =>
    open ? (
      <div data-testid="quick-switcher-surface">
        <button type="button">Palette item</button>
      </div>
    ) : null,
}));
vi.mock("@/components/ShortcutsHelp", () => ({ ShortcutsHelp: () => null }));
vi.mock("@/components/StoaGuide", () => ({ StoaGuide: () => null }));

// Keep real SessionList, SidebarTop, SidebarFooter, SettingsMenu and MobileTabBar;
// stub only SessionList's inner project cards/dialogs and mutation hook.
vi.mock("@/components/Projects", () => ({
  ProjectsSection: () => null,
  ProjectSettingsDialog: () => null,
}));
vi.mock("@/components/FolderPicker", () => ({ FolderPicker: () => null }));
vi.mock("@/components/SessionList/hooks/useSessionListMutations", () => ({
  useSessionListMutations: () => ({
    handleRefresh: vi.fn(),
    handleDeleteProject: vi.fn(),
    handleRenameProject: vi.fn(),
    handleMoveSessionToProject: vi.fn(),
    handleForkSession: vi.fn(),
    handleDeleteSession: vi.fn(),
    handleRenameSession: vi.fn(),
    handleBulkDelete: vi.fn(async () => {}),
  }),
}));

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    systemTheme: "dark",
    themes: ["dark"],
    setTheme: vi.fn(),
  }),
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    message: vi.fn(),
  }),
}));

vi.mock("@/data/sessions", () => ({
  useSessionsQuery: () => ({
    data: { sessions: [MOCK_SESSION] },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: { sessions: [MOCK_SESSION] } })),
  }),
}));
vi.mock("@/data/projects", () => ({
  useProjectsQuery: () => ({
    data: [MOCK_PROJECT],
    isPending: false,
    isError: false,
    error: null,
  }),
  useCreateProject: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/data/statuses", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useStatusEventStream: () => {},
  useSessionLiveCwd: () => undefined,
}));
vi.mock("@/data/git/queries", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGitRepoRoot: () => ({ data: "/repo" }),
}));
vi.mock("@/hooks/useSessionStatuses", () => ({
  useSessionStatuses: () => ({ sessionStatuses: {} }),
}));
vi.mock("@/components/nav/local-dialogs", () => ({
  LocalDialogHost: () => null,
}));
// Real SearchView renders when Search opens its view tab; keep tasks query
// hermetic (no /api/tasks fetch or refetch timer) by supplying empty task data.
vi.mock("@/data/tasks/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/data/tasks/queries")>();
  return {
    ...actual,
    useTasksQuery: () => ({ data: undefined }),
  };
});
vi.mock("@/lib/client/backend", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getActiveBackend: vi.fn(async () => "pty"),
  buildSpawnForSession: vi.fn(() => ({
    binary: "claude",
    args: [],
    cwd: "/repo",
  })),
}));

// ── Navigation contract constants (same five as the desktop sidebar) ─────────

const FIVE_DESTINATIONS = [
  "Projects",
  "Tasks",
  "Search",
  "Files",
  "Git",
] as const;

// Fleet / workspace destinations that must not appear in the five-item drawer nav.
const EXCLUDED_DESTINATION_LABELS = [
  "Workflows",
  "Runs",
  "Insight",
  "Dispatch",
  "Verdict Inbox",
  "Fleet Management",
  "Live Wall",
  "Agent Monitor",
  "Activity",
  "Notes",
  "Commands",
  "Sharing",
] as const;

// Non-destination chrome rows that may exist outside the <nav> scope.
const CHROME_CONTROL_NAMES = new Set(["New session", "Projects and sessions"]);
const CLOSE_CONTROL_RE =
  /^(close|close sidebar|close menu|close drawer|close navigation|close sessions sidebar|collapse sidebar)$/i;

const NAV_ROLES = ["button", "link", "menuitem", "tab"] as const;

// ── Accessible-name / DOM helpers ────────────────────────────────────────────

function accessibleName(el: HTMLElement): string {
  const aria = el.getAttribute("aria-label");
  if (aria && aria.trim()) return aria.trim().replace(/\s+/g, " ");
  const clone = el.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll("svg, [aria-hidden='true']")
    .forEach((node) => node.remove());
  return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
}

function isTalliedChrome(el: HTMLElement, name: string): boolean {
  if (el.hasAttribute("data-sidebar-toggle")) return true;
  if (el.hasAttribute("data-settings-trigger")) return true;
  if (el.closest("[data-settings-trigger]")) return true;
  if (CHROME_CONTROL_NAMES.has(name)) return true;
  if (/^settings & tools(\b|$)/i.test(name)) return true;
  if (CLOSE_CONTROL_RE.test(name)) return true;
  return false;
}

/** Primary nav destination elements in DOM order, minus drawer chrome controls. */
function navItemElements(drawer: HTMLElement): HTMLElement[] {
  const scope = drawer.querySelector("nav") ?? drawer;
  return Array.from(
    scope.querySelectorAll<HTMLElement>("button, a[href]")
  ).filter((el) => !isTalliedChrome(el, accessibleName(el)));
}

function primaryNavLabels(drawer: HTMLElement): string[] {
  return navItemElements(drawer).map(accessibleName);
}

/** Finds one of the five destinations inside the drawer by exact accessible name. */
function findDestination(
  drawer: HTMLElement,
  label: string
): HTMLElement | undefined {
  const pattern = new RegExp(`^${label}$`, "i");
  for (const role of NAV_ROLES) {
    const found = within(drawer)
      .queryAllByRole(role, { name: pattern })
      .find((el) => !el.closest("[inert]"));
    if (found) return found as HTMLElement;
  }
  return undefined;
}

function isOffscreenClosed(el: HTMLElement): boolean {
  if (el.hasAttribute("inert") || el.closest("[inert]")) return true;
  if (el.hidden || el.closest("[hidden]")) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el.getAttribute("data-state") === "closed") return true;
  const cls = el.getAttribute("class") ?? "";
  if (cls.includes("-translate-x-full") && !cls.includes("translate-x-0")) {
    return true;
  }
  return false;
}

/** Returns the currently open drawer surface, or null when closed. */
function queryOpenDrawer(): HTMLElement | null {
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"]')
  ).filter(
    (el) =>
      !isOffscreenClosed(el) &&
      !el.closest("[data-testid='quick-switcher-surface']")
  );
  if (dialogs.length > 0) {
    const modal = dialogs.find(
      (el) => el.getAttribute("aria-modal") === "true"
    );
    return modal ?? dialogs[0];
  }

  // Fallback so non-dialog current markup is still found and tested on its
  // behavior (focus trap / Escape / labels) rather than erroring in setup.
  if (window.innerWidth < 768) {
    const asides = Array.from(
      document.querySelectorAll<HTMLElement>(
        "aside, [data-drawer], nav[data-state='open']"
      )
    ).filter((el) => !isOffscreenClosed(el));
    if (asides.length > 0) return asides[0];
  }
  return null;
}

function isDrawerClosed(): boolean {
  return queryOpenDrawer() === null;
}

function queryDrawerTrigger(): HTMLElement | null {
  const patterns = [
    /^(open )?(sessions sidebar|sessions drawer|navigation menu|navigation|nav menu|drawer)$/i,
    /^(open )?(menu|sidebar)$/i,
  ];
  for (const name of patterns) {
    const match = screen
      .queryAllByRole("button", { name })
      .find(
        (el) =>
          !el.closest("[inert]") &&
          !el.closest("[data-testid='quick-switcher-surface']")
      );
    if (match) return match as HTMLElement;
  }
  const explicit = document.querySelector<HTMLElement>(
    "[data-drawer-trigger]:not([inert])"
  );
  return explicit;
}

function queryDrawerCloseButton(drawer: HTMLElement): HTMLElement | null {
  for (const name of [
    /^(close sidebar|close menu|close drawer|close navigation)$/i,
    CLOSE_CONTROL_RE,
    /^close$/i,
  ]) {
    const match = within(drawer)
      .queryAllByRole("button", { name })
      .find((el) => !(el as HTMLButtonElement).disabled);
    if (match) return match as HTMLElement;
  }
  return null;
}

function queryBackdrop(drawer: HTMLElement): HTMLElement | null {
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(
      "[data-drawer-overlay], [data-slot='dialog-overlay'], .fixed.inset-0"
    )
  ).filter(
    (el) =>
      el !== drawer &&
      !el.contains(drawer) &&
      !drawer.contains(el) &&
      !el.closest("[data-testid='quick-switcher-surface']") &&
      !(el.getAttribute("class") ?? "").includes("pointer-events-none") &&
      !(el.getAttribute("class") ?? "").includes("opacity-0")
  );
  return candidates[0] ?? null;
}

function getTabbables(root: HTMLElement | Document): HTMLElement[] {
  const nodes = Array.from(
    root.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, summary, [tabindex]"
    )
  );
  return nodes.filter((el) => {
    if (el.tabIndex < 0) return false;
    if ((el as HTMLButtonElement).disabled) return false;
    if (el instanceof HTMLInputElement && el.type === "hidden") return false;
    if (el.hidden || el.closest("[hidden]")) return false;
    if (el.closest("[inert]")) return false;
    if (getComputedStyle(el).display === "none") return false;
    return true;
  });
}

/** Performs the browser's default sequential focus step (no user-event needed). */
function moveNativeFocus(shiftKey: boolean): void {
  const all = getTabbables(document);
  if (all.length === 0) return;
  const active = document.activeElement;
  const index = all.indexOf(active as HTMLElement);
  let next: HTMLElement | undefined;
  if (index !== -1) {
    next = all[(index + (shiftKey ? -1 : 1) + all.length) % all.length];
  } else if (active && active !== document.body) {
    const following = all.filter(
      (el) =>
        (active.compareDocumentPosition(el) &
          Node.DOCUMENT_POSITION_FOLLOWING) !==
        0
    );
    const preceding = all.filter(
      (el) =>
        (active.compareDocumentPosition(el) &
          Node.DOCUMENT_POSITION_PRECEDING) !==
        0
    );
    next = shiftKey
      ? (preceding[preceding.length - 1] ?? all[all.length - 1])
      : (following[0] ?? all[0]);
  } else {
    next = shiftKey ? all[all.length - 1] : all[0];
  }
  next?.focus();
}

/** Dispatches a real cancelable Tab keydown (so traps that preventDefault win),
 * then runs native sequential focus movement if it was not prevented. */
function pressTab(shiftKey = false): void {
  act(() => {
    const active =
      (document.activeElement as HTMLElement | null) ?? document.body;
    const notPrevented = fireEvent.keyDown(active, {
      key: "Tab",
      code: "Tab",
      charCode: 9,
      keyCode: 9,
      which: 9,
      shiftKey,
    });
    if (notPrevented) moveNativeFocus(shiftKey);
  });
}

async function pressEscape(): Promise<void> {
  await act(async () => {
    const active =
      (document.activeElement as HTMLElement | null) ?? document.body;
    fireEvent.keyDown(active, {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
      which: 27,
    });
    await Promise.resolve();
  });
}

// ── Shell mounting and viewport control ──────────────────────────────────────

function setViewport(width: number, height = MOBILE_HEIGHT): void {
  Object.defineProperty(window, "innerWidth", {
    value: width,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, "innerHeight", {
    value: height,
    configurable: true,
    writable: true,
  });
}

function seedSinglePaneWorkspace(): void {
  const paneId = "pane-1";
  const tabId = "tab-1";
  window.localStorage.setItem(
    "stoa-pane-state",
    JSON.stringify({
      layout: { type: "leaf", paneId },
      focusedPaneId: paneId,
      panes: {
        [paneId]: {
          tabs: [
            {
              id: tabId,
              sessionId: MOCK_SESSION.id,
              attachedTmux: null,
            },
          ],
          activeTabId: tabId,
        },
      },
    })
  );
}

function renderShell(initialWidth = MOBILE_WIDTH): ReturnType<typeof render> {
  setViewport(initialWidth, initialWidth < 768 ? MOBILE_HEIGHT : 800);
  seedSinglePaneWorkspace();
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ConfirmProvider>
          <Home />
        </ConfirmProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
  return view;
}

async function resizeTo(width: number): Promise<void> {
  await act(async () => {
    setViewport(width, width < 768 ? MOBILE_HEIGHT : 800);
    window.dispatchEvent(new Event("resize"));
    await Promise.resolve();
  });
}

async function openDrawerViaTrigger(): Promise<{
  trigger: HTMLElement;
  drawer: HTMLElement;
}> {
  const trigger = await waitFor(() => {
    const el = queryDrawerTrigger();
    expect(
      el,
      "expected a mobile drawer trigger button (e.g. Open sessions sidebar / Menu)"
    ).not.toBeNull();
    return el!;
  });
  act(() => {
    trigger.focus();
  });
  await act(async () => {
    fireEvent.click(trigger);
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(
      queryOpenDrawer(),
      "drawer should open when its trigger is activated"
    ).not.toBeNull();
  });
  return { trigger, drawer: queryOpenDrawer()! };
}

/** Closes an open drawer via its close control or backdrop (not Escape), so
 * tests for unrelated criteria don't depend on Escape already working. */
async function closeDrawerWithoutEscape(drawer: HTMLElement): Promise<void> {
  const closeBtn = queryDrawerCloseButton(drawer);
  if (closeBtn) {
    await act(async () => {
      closeBtn.focus();
      fireEvent.click(closeBtn);
      await Promise.resolve();
    });
  } else {
    const backdrop = queryBackdrop(drawer);
    expect(
      backdrop,
      "drawer should have a close button or clickable backdrop"
    ).not.toBeNull();
    await act(async () => {
      fireEvent.click(backdrop!);
      await Promise.resolve();
    });
  }
  await waitFor(() => {
    expect(isDrawerClosed(), "drawer should close").toBe(true);
  });
}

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
  window.localStorage.clear();
  mocks.reset();
  // Make Tailwind's display:none utility effective in jsdom for tabbable queries.
  if (!document.getElementById("test-tailwind-hidden-rule")) {
    const style = document.createElement("style");
    style.id = "test-tailwind-hidden-rule";
    style.textContent = ".hidden { display: none !important; }";
    document.head.appendChild(style);
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  document.body.style.overflow = "";
  mocks.reset();
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe("mobile responsive drawer: opening and closing", () => {
  it("starts closed on a phone and opens from the drawer trigger button", async () => {
    renderShell(MOBILE_WIDTH);
    await screen.findByRole("button", { name: "Open sessions sidebar" });
    expect(
      queryOpenDrawer(),
      "responsive drawer should be closed before opening"
    ).toBeNull();

    const { drawer } = await openDrawerViaTrigger();
    expect(drawer.isConnected).toBe(true);
    expect(isOffscreenClosed(drawer)).toBe(false);
  });

  it("closes when its backdrop is clicked and releases the page scroll lock", async () => {
    renderShell(MOBILE_WIDTH);
    const { drawer } = await openDrawerViaTrigger();
    expect(document.body.style.overflow).toBe("hidden");

    const backdrop = queryBackdrop(drawer);
    expect(
      backdrop,
      "expected a backdrop behind the open drawer"
    ).not.toBeNull();
    await act(async () => {
      fireEvent.click(backdrop!);
      await Promise.resolve();
    });
    await waitFor(() => expect(isDrawerClosed()).toBe(true));
    expect(document.body.style.overflow).not.toBe("hidden");
  });

  it("closes from its Close control and restores focus to the trigger", async () => {
    renderShell(MOBILE_WIDTH);
    const { trigger, drawer } = await openDrawerViaTrigger();
    const closeBtn = queryDrawerCloseButton(drawer);
    expect(closeBtn, "drawer needs an accessible Close button").not.toBeNull();

    await act(async () => {
      closeBtn!.focus();
      fireEvent.click(closeBtn!);
      await Promise.resolve();
    });
    await waitFor(() => expect(isDrawerClosed()).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe("mobile responsive drawer: modal semantics, focus trap, Escape", () => {
  it("exposes the open drawer as a modal dialog (role=dialog, aria-modal=true)", async () => {
    renderShell(MOBILE_WIDTH);
    const { drawer } = await openDrawerViaTrigger();
    expect(
      drawer.getAttribute("role"),
      "a modal drawer must use role='dialog' (not only an aside/complementary)"
    ).toBe("dialog");
    expect(drawer.getAttribute("aria-modal")).toBe("true");
  });

  it("moves focus into the drawer and traps Tab and Shift+Tab inside it", async () => {
    renderShell(MOBILE_WIDTH);
    const { drawer } = await openDrawerViaTrigger();

    // Focus must be inside on open, or pulled inside on the first Tab from trigger.
    if (!drawer.contains(document.activeElement)) {
      pressTab();
    }
    expect(
      drawer.contains(document.activeElement),
      "Tab from the trigger must enter the open drawer, not the background page"
    ).toBe(true);

    const focusables = getTabbables(drawer);
    expect(
      focusables.length,
      "drawer should contain focusable controls"
    ).toBeGreaterThan(0);

    // Full forward cycle plus extra steps: focus must never leave the drawer.
    for (let i = 0; i < focusables.length + 3; i++) {
      pressTab();
      expect(
        drawer.contains(document.activeElement),
        `Tab press #${i + 1} escaped the drawer to ${
          (document.activeElement as HTMLElement)?.outerHTML?.slice(0, 120) ??
          String(document.activeElement)
        }`
      ).toBe(true);
    }

    // Boundary checks: Tab on the last element wraps inside; Shift+Tab on first too.
    const last = getTabbables(drawer).at(-1)!;
    act(() => last.focus());
    pressTab();
    expect(
      drawer.contains(document.activeElement),
      "Tab from the last control must wrap to the start of the drawer"
    ).toBe(true);

    const first = getTabbables(drawer)[0];
    act(() => first.focus());
    pressTab(true);
    expect(
      drawer.contains(document.activeElement),
      "Shift+Tab from the first control must wrap to the end of the drawer"
    ).toBe(true);
  });

  it("closes on Escape and returns focus to the trigger button", async () => {
    renderShell(MOBILE_WIDTH);
    const { trigger, drawer } = await openDrawerViaTrigger();

    // Ensure focus genuinely lives inside the drawer before Escape.
    const inside = getTabbables(drawer)[0] ?? drawer;
    act(() => inside.focus());
    expect(drawer.contains(document.activeElement)).toBe(true);

    await pressEscape();
    await waitFor(() => {
      expect(
        isDrawerClosed(),
        "Escape should close the responsive drawer"
      ).toBe(true);
    });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("closed drawer is inert / not exposed as an open surface, and body scroll is restored", async () => {
    renderShell(MOBILE_WIDTH);
    const { drawer } = await openDrawerViaTrigger();
    await closeDrawerWithoutEscape(drawer);
    expect(isDrawerClosed()).toBe(true);
    for (const el of document.querySelectorAll("aside")) {
      expect(
        isOffscreenClosed(el as HTMLElement),
        "a still-mounted closed drawer must be inert / hidden"
      ).toBe(true);
    }
    expect(document.body.style.overflow).not.toBe("hidden");
  });
});

describe("mobile responsive drawer: five primary destinations, no excluded ones", () => {
  it("exposes exactly the five shared destinations in order: Projects, Tasks, Search, Files, Git, with no Sessions nav item", async () => {
    renderShell(MOBILE_WIDTH);
    const { drawer } = await openDrawerViaTrigger();
    expect(primaryNavLabels(drawer)).toEqual([...FIVE_DESTINATIONS]);

    for (const label of FIVE_DESTINATIONS) {
      const item = findDestination(drawer, label);
      expect(
        item,
        `destination "${label}" must be a focusable control`
      ).toBeDefined();
      expect(item!.tabIndex).not.toBe(-1);
    }

    const nav = drawer.querySelector("nav") as HTMLElement;
    expect(within(nav).queryByRole("button", { name: "Sessions" })).toBeNull();
  });

  it("keeps the same five destinations after closing and reopening the drawer", async () => {
    renderShell(MOBILE_WIDTH);
    const first = await openDrawerViaTrigger();
    const firstLabels = primaryNavLabels(first.drawer);
    expect(firstLabels).toEqual([...FIVE_DESTINATIONS]);

    await closeDrawerWithoutEscape(first.drawer);
    expect(isDrawerClosed()).toBe(true);

    const second = await openDrawerViaTrigger();
    expect(primaryNavLabels(second.drawer)).toEqual(firstLabels);
    expect(primaryNavLabels(second.drawer)).toEqual([...FIVE_DESTINATIONS]);
  });

  it("omits all excluded fleet and workspace destinations from the drawer", async () => {
    renderShell(MOBILE_WIDTH);
    const { drawer } = await openDrawerViaTrigger();

    const offenders: string[] = [];
    for (const label of EXCLUDED_DESTINATION_LABELS) {
      const pattern = new RegExp(`^${label}(?:$|[,(])`, "i");
      const found = NAV_ROLES.flatMap((role) =>
        within(drawer).queryAllByRole(role, { name: pattern })
      );
      if (found.length > 0) offenders.push(label);
    }
    expect(
      offenders,
      "excluded destinations must not appear as navigation controls inside the drawer"
    ).toEqual([]);
  });

  it("opens Tasks from the drawer, activates it and closes the drawer", async () => {
    renderShell(MOBILE_WIDTH);
    const { drawer } = await openDrawerViaTrigger();
    const tasks = findDestination(drawer, "Tasks");
    expect(tasks).toBeDefined();
    await act(async () => {
      fireEvent.click(tasks!);
      await Promise.resolve();
    });
    await waitFor(() => expect(isDrawerClosed()).toBe(true));
    await screen.findByTestId("tasks-view");
  });

  it("opens Projects from the drawer and closes the drawer", async () => {
    renderShell(MOBILE_WIDTH);
    const { drawer } = await openDrawerViaTrigger();
    const projects = findDestination(drawer, "Projects");
    expect(projects).toBeDefined();
    await act(async () => {
      fireEvent.click(projects!);
      await Promise.resolve();
    });
    await waitFor(() => expect(isDrawerClosed()).toBe(true));
    await screen.findByTestId("projects-view");
  });

  it("opens the Search view scope surface from the drawer, never QuickSwitcher, closes and restores trigger focus", async () => {
    renderShell(MOBILE_WIDTH);
    const { trigger, drawer } = await openDrawerViaTrigger();
    const search = findDestination(drawer, "Search");
    expect(search).toBeDefined();
    expect(search!.textContent).toBe("Search");
    await act(async () => {
      fireEvent.click(search!);
      await Promise.resolve();
    });
    await waitFor(() => expect(isDrawerClosed()).toBe(true));
    const tablist = await screen.findByRole("tablist", {
      name: "Search scope",
    });
    for (const tab of [
      "Content",
      "File names",
      "Sessions",
      "Projects",
      "Tasks",
    ]) {
      expect(within(tablist).getByRole("tab", { name: tab })).toBeTruthy();
    }
    expect(screen.queryByTestId("quick-switcher-surface")).toBeNull();
    expect(document.body.style.overflow).not.toBe("hidden");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(document.activeElement?.closest("[inert]")).toBeNull();
  });

  it("keeps Mod+K as the separate QuickSwitcher entry without opening the Search view", async () => {
    renderShell(MOBILE_WIDTH);
    const isMac = isMacPlatform();
    const event = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: !isMac,
      metaKey: isMac,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      document.body.dispatchEvent(event);
      await Promise.resolve();
    });
    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("quick-switcher-surface")).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "Search scope" })).toBeNull();
  });
});

describe("mobile layouts: no duplicate terminal/session subscriptions", () => {
  it("keeps exactly one active subscription through drawer toggles and mobile-only resizes, with no re-attach churn or leak", async () => {
    const view = renderShell(MOBILE_WIDTH);
    await waitFor(() =>
      expect(
        mocks.attachSession.mock.calls.some(
          ([payload]) =>
            (payload as { key?: string } | undefined)?.key === SESSION_SUB_KEY
        )
      ).toBe(true)
    );
    await waitFor(() => expect(mocks.liveRecords.size).toBe(1));

    const baselineSubscriptions = mocks.allRecords.length;
    const baselineAttaches = mocks.attachSession.mock.calls.length;

    const expectStableSingleSubscription = (label: string) => {
      expect(
        mocks.liveRecords.size,
        `${label}: exactly one live terminal subscription`
      ).toBe(1);
      const forSession = Array.from(mocks.liveRecords).filter((rec) =>
        rec.keys.has(SESSION_SUB_KEY)
      ).length;
      expect(forSession, `${label}: subscriptions for ${SESSION_SUB_KEY}`).toBe(
        1
      );
      expect(
        mocks.allRecords.length,
        `${label}: must not create a replacement terminal subscription`
      ).toBe(baselineSubscriptions);
      expect(
        mocks.attachSession.mock.calls.length,
        `${label}: must not re-subscribe/attach the session again`
      ).toBe(baselineAttaches);
    };

    // Staying within mobile layouts (< 768px): rotate / resize and toggle drawer.
    for (const width of [390, 360, 430, 740, 375]) {
      await resizeTo(width);
      expectStableSingleSubscription(`resize to ${width}`);

      const { drawer } = await openDrawerViaTrigger();
      expectStableSingleSubscription(`drawer open at ${width}`);

      await closeDrawerWithoutEscape(drawer);
      expectStableSingleSubscription(`drawer closed at ${width}`);
    }

    view.unmount();
    expect(
      mocks.liveRecords.size,
      "all terminal/session subscriptions must be cleaned up on unmount"
    ).toBe(0);
  });

  it("keeps the SAME terminal subscription and socket across mobile/desktop crossings with no re-attach churn or orphans", async () => {
    const view = renderShell(MOBILE_WIDTH);
    await waitFor(() =>
      expect(
        mocks.attachSession.mock.calls.some(
          ([payload]) =>
            (payload as { key?: string } | undefined)?.key === SESSION_SUB_KEY
        )
      ).toBe(true)
    );
    await waitFor(() => expect(mocks.liveRecords.size).toBe(1));
    await waitFor(() =>
      expect(Array.from(mocks.liveRecords)[0]?.keys.has(SESSION_SUB_KEY)).toBe(
        true
      )
    );
    const baselineSubscriptions = mocks.allRecords.length;
    const baselineAttaches = mocks.attachSession.mock.calls.length;

    for (const width of [1024, 390, 768, 390, 1280, 375, 390]) {
      await resizeTo(width);
      // Never two concurrent Terminal instances for the same session, and never
      // a replacement Terminal/WebSocket subscription when crossing 768px.
      expect(
        mocks.liveRecords.size,
        `live terminal subscriptions at width ${width}`
      ).toBe(1);
      expect(
        mocks.allRecords.length,
        `total subscriptions created after crossing to ${width} must equal baseline`
      ).toBe(baselineSubscriptions);
      expect(
        mocks.attachSession.mock.calls.length,
        `attachSession calls after crossing to ${width} must equal baseline`
      ).toBe(baselineAttaches);

      await waitFor(() => {
        const forSession = Array.from(mocks.liveRecords).filter((rec) =>
          rec.keys.has(SESSION_SUB_KEY)
        ).length;
        expect(
          forSession,
          `session ${SESSION_SUB_KEY} subscriptions at width ${width}`
        ).toBe(1);
      });

      // Layout flips must not clone pane tabs or change logical session identity.
      const saved = JSON.parse(
        window.localStorage.getItem("stoa-pane-state") ?? "{}"
      ) as {
        panes?: Record<
          string,
          { tabs: Array<{ id: string; sessionId: string | null }> }
        >;
      };
      const pane = saved.panes?.["pane-1"];
      expect(pane?.tabs).toHaveLength(1);
      expect(pane?.tabs[0]).toMatchObject({
        id: "tab-1",
        sessionId: MOCK_SESSION.id,
      });
    }

    view.unmount();
    expect(mocks.liveRecords.size).toBe(0);
  });
});
