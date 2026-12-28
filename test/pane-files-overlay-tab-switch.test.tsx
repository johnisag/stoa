// @vitest-environment jsdom
/**
 * Regression: Pane's transient Files overlay (`viewMode === "files"`) used to
 * reset only when `activeSession?.id` changed. On session-less view tabs
 * (Search/Projects/Tasks all have sessionId === null), switching tabs never
 * reset viewMode — so after Search result -> Files overlay -> clicking
 * Projects/Tasks/Search, the overlay stayed on top and hid the selected tab.
 *
 * Mounts the REAL Pane, PaneProvider, DesktopTabBar, FileExplorer, and
 * useFileEditor. Mocks sit at the server boundary (fetch) and at heavy leaf
 * terminals / sibling view bodies (so jsdom opens no PTY sockets and renders
 * only marker DOM for sibling views).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Session } from "@/lib/db";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PaneProvider } from "@/contexts/PaneContext";
import { Pane } from "@/components/Pane";

const mocks = vi.hoisted(() => ({
  terminalMounts: 0,
  terminalUnmounts: 0,
  nextInstanceId: 0,
}));

// next/dynamic's untranspiled Loadable path swallows refs; thin lazy wrapper.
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

vi.mock("@/components/Terminal", async () => {
  const React = await import("react");
  const Terminal = React.forwardRef<unknown, Record<string, unknown>>(
    function MockTerminal(_props, _ref) {
      const instanceRef = React.useRef<number>(0);
      if (instanceRef.current === 0) {
        instanceRef.current = ++mocks.nextInstanceId;
      }
      React.useEffect(() => {
        mocks.terminalMounts += 1;
        return () => {
          mocks.terminalUnmounts += 1;
        };
      }, []);
      return React.createElement("div", {
        "data-testid": "mock-terminal",
        "data-instance": String(instanceRef.current),
      });
    }
  );
  return { Terminal };
});

// Sibling view leaf bodies are irrelevant to overlay visibility — markers only.
// Search's marker invokes Pane's real `onOpenFile` handler just like a result.
vi.mock("@/components/views/SearchView", () => ({
  SearchViewContainer: ({
    onOpenFile,
  }: {
    onOpenFile?: (path: string, line?: number) => void;
  }) => (
    <div data-testid="search-view">
      <button onClick={() => onOpenFile?.("/repo/src/alpha.ts", 3)}>
        Open alpha result
      </button>
    </div>
  ),
}));
vi.mock("@/components/views/ProjectsView", () => ({
  ProjectsView: () => <div data-testid="projects-view">Projects body</div>,
}));
vi.mock("@/components/views/TasksView", () => ({
  TasksView: () => <div data-testid="tasks-view">Tasks body</div>,
}));

// Static / unopened leaf drawers and modals: never part of this scenario.
vi.mock("@/components/GitPanel", () => ({ GitPanel: () => null }));
vi.mock("@/components/GitDrawer", () => ({ GitDrawer: () => null }));
vi.mock("@/components/ShellDrawer", () => ({ ShellDrawer: () => null }));
vi.mock("@/components/PromptQueueModal", () => ({
  PromptQueueModal: () => null,
}));
vi.mock("@/components/FileExplorer/FileExplorerDrawer", () => ({
  FileExplorerDrawer: () => null,
}));
vi.mock("@/components/Terminal/SnippetsModal", () => ({
  SnippetsModal: () => null,
}));
vi.mock("@uiw/react-codemirror", () => ({
  default: () => <div data-testid="codemirror" />,
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const SESSION: Session = {
  id: "s1",
  name: "alpha session",
  tmux_name: "stoa-s1",
  working_directory: "/repo",
  agent_type: "claude",
} as unknown as Session;

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.startsWith("/api/files/content")) {
    return {
      ok: true,
      json: async () => ({
        path: "/repo/src/alpha.ts",
        content: "hello world\n",
        isBinary: false,
        size: 12,
      }),
    } as Response;
  }
  if (url.startsWith("/api/files")) {
    return {
      ok: true,
      json: async () => ({
        files: [{ name: "alpha.ts", path: "/repo/src/alpha.ts", type: "file" }],
      }),
    } as Response;
  }
  if (url.startsWith("/api/sessions/status")) {
    return {
      ok: true,
      json: async () => ({ statuses: {} }),
    } as Response;
  }
  return { ok: true, json: async () => ({}) } as Response;
});

function seedTabs(activeTabId = "tab-search") {
  window.localStorage.setItem(
    "stoa-pane-state",
    JSON.stringify({
      layout: { type: "leaf", paneId: "pane-1" },
      focusedPaneId: "pane-1",
      panes: {
        "pane-1": {
          tabs: [
            {
              id: "tab-term",
              sessionId: "s1",
              attachedTmux: null,
              view: "terminal",
            },
            {
              id: "tab-search",
              sessionId: null,
              attachedTmux: null,
              view: "search",
            },
            {
              id: "tab-projects",
              sessionId: null,
              attachedTmux: null,
              view: "projects",
            },
            {
              id: "tab-tasks",
              sessionId: null,
              attachedTmux: null,
              view: "tasks",
            },
          ],
          activeTabId,
        },
      },
    })
  );
}

function renderPane() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const onRegisterTerminal = vi.fn();
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <PaneProvider>
          <Pane
            paneId="pane-1"
            sessions={[SESSION]}
            projects={[]}
            onRegisterTerminal={onRegisterTerminal}
          />
        </PaneProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
  return { ...utils, queryClient };
}

const tabStrip = () =>
  document.querySelector("[data-pane-bar]")!.firstElementChild as HTMLElement;

function switchToTab(name: string) {
  fireEvent.click(within(tabStrip()).getByRole("button", { name }));
}

function isTabContentVisible(testId: string): boolean {
  const el = screen.getByTestId(testId);
  // Pane wraps each view tab's content in a div that toggles `hidden`.
  return el.parentElement?.classList.contains("hidden") === false;
}

const overlayPresent = () =>
  screen.queryByRole("button", { name: "Refresh files" }) !== null;

async function waitForOverlay(open: boolean) {
  await waitFor(() => expect(overlayPresent()).toBe(open), { timeout: 5000 });
}

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", {
    value: 1280,
    configurable: true,
    writable: true,
  });
  window.localStorage.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
  vi.stubGlobal("fetch", fetchMock);
  mocks.terminalMounts = 0;
  mocks.terminalUnmounts = 0;
  mocks.nextInstanceId = 0;
  seedTabs();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("Pane — Files overlay resets when active tab changes", () => {
  it("Search result -> Files overlay -> Projects/Tasks/Search reveals each selected tab, keeping same-tab overlay and terminal identity", async () => {
    const { rerender, queryClient } = renderPane();

    // Terminal tab is mounted from the start (all terminal tabs stay mounted).
    await waitFor(() =>
      expect(screen.getByTestId("mock-terminal")).toBeTruthy()
    );
    const terminalInstance = screen
      .getByTestId("mock-terminal")
      .getAttribute("data-instance");

    // Initially Search tab content is visible, overlay is closed.
    await waitFor(() => expect(isTabContentVisible("search-view")).toBe(true));
    expect(overlayPresent()).toBe(false);

    // Open a file from Search -> transient Files overlay covers Search tab.
    fireEvent.click(screen.getByText("Open alpha result"));
    await waitForOverlay(true);
    expect(isTabContentVisible("search-view")).toBe(false);

    // Within the SAME tab, overlay stays open across unrelated pane re-renders.
    rerender(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <PaneProvider>
            <Pane
              paneId="pane-1"
              sessions={[SESSION]}
              projects={[
                { id: "p1", name: "demo", directory: "/repo" } as never,
              ]}
              onRegisterTerminal={vi.fn()}
            />
          </PaneProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
    expect(overlayPresent()).toBe(true);

    // Switch to Projects (sessionId null on BOTH tabs — activeSession?.id
    // does NOT change; only activeTabId changes).
    switchToTab("Projects");
    await waitForOverlay(false);
    expect(isTabContentVisible("projects-view")).toBe(true);
    expect(isTabContentVisible("search-view")).toBe(false);

    // Search -> overlay -> Tasks.
    switchToTab("Search");
    expect(isTabContentVisible("search-view")).toBe(true);
    fireEvent.click(screen.getByText("Open alpha result"));
    await waitForOverlay(true);
    switchToTab("Tasks");
    await waitForOverlay(false);
    expect(isTabContentVisible("tasks-view")).toBe(true);

    // Tasks -> overlay -> Search tab itself reveals Search (not stale overlay).
    switchToTab("Search");
    fireEvent.click(screen.getByText("Open alpha result"));
    await waitForOverlay(true);
    switchToTab("Projects");
    await waitForOverlay(false);
    switchToTab("Search");
    await waitFor(() => expect(isTabContentVisible("search-view")).toBe(true));
    expect(overlayPresent()).toBe(false);

    // Per-tab terminal identity never remounted across any overlay/tab switch.
    expect(mocks.terminalMounts).toBe(1);
    expect(mocks.terminalUnmounts).toBe(0);
    expect(
      screen.getByTestId("mock-terminal").getAttribute("data-instance")
    ).toBe(terminalInstance);
  });

  it("also reveals a session terminal tab selected after the overlay", async () => {
    renderPane();
    await waitFor(() => expect(isTabContentVisible("search-view")).toBe(true));

    fireEvent.click(screen.getByText("Open alpha result"));
    await waitForOverlay(true);

    switchToTab("alpha session");
    await waitForOverlay(false);
    const termWrapper = screen.getByTestId("mock-terminal").parentElement!;
    expect(termWrapper.classList.contains("hidden")).toBe(false);
  });
});
