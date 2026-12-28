// @vitest-environment jsdom
/**
 * Full-app responsive breakpoint regression (768px crossing):
 * mounts real Home -> AppShell -> PaneLayout -> Pane -> real Terminal (real
 * useTerminalConnection + real xterm createTerminal + real mobile-enter
 * normalizer + FakeWebSocket). Only network/PTY transport and non-terminal
 * drawers/modals are stubbed.
 *
 * Locks the product invariant: crossing 412 <-> 1024/1440 <-> 412 must keep
 * the SAME Pane/Terminal subtree, the SAME xterm helper textarea (with an
 * OPEN IME composition preserved across the crossing), and ONE WebSocket
 * with no stacked beforeinput/composition listeners and no premature CR.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
import type { Session } from "@/lib/db";

const { MOCK_SESSION_1, MOCK_SESSION_2 } = vi.hoisted(() => {
  const base = {
    working_directory: "/repo",
    project_id: "p1",
    agent_type: "shell",
    auto_approve: 0,
    conductor_session_id: null,
  };
  const MOCK_SESSION_1 = {
    ...base,
    id: "s1",
    name: "shell-one",
    tmux_name: "tmux-s1",
  } as unknown as Session;
  const MOCK_SESSION_2 = {
    ...base,
    id: "s2",
    name: "shell-two",
    tmux_name: "tmux-s2",
  } as unknown as Session;
  return { MOCK_SESSION_1, MOCK_SESSION_2 };
});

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

vi.mock("@/components/Terminal/hooks/terminal-renderer", () => ({
  loadRenderer: vi.fn(() => "canvas"),
}));
vi.mock("@/components/Terminal/hooks/resize-handlers", () => ({
  setupResizeHandlers: vi.fn(() => vi.fn()),
}));
vi.mock("@/components/Terminal/hooks/touch-scroll", () => ({
  setupTouchScroll: vi.fn(() => vi.fn()),
}));
vi.mock("@/components/Terminal/hooks/useTerminalGestures", () => ({
  useTerminalGestures: vi.fn(),
}));

vi.mock("@/components/FileExplorer", () => ({ FileExplorer: () => null }));
vi.mock("@/components/FileExplorer/FileExplorerDrawer", () => ({
  FileExplorerDrawer: () => null,
}));
vi.mock("@/components/GitPanel", () => ({ GitPanel: () => null }));
vi.mock("@/components/GitDrawer", () => ({ GitDrawer: () => null }));
vi.mock("@/components/ShellDrawer", () => ({ ShellDrawer: () => null }));
vi.mock("@/components/PromptQueueModal", () => ({
  PromptQueueModal: () => null,
}));
vi.mock("@/components/NewSessionDialog", () => ({
  NewSessionDialog: () => null,
}));
vi.mock("@/components/QuickSwitcher", () => ({ QuickSwitcher: () => null }));
vi.mock("@/components/ShortcutsHelp", () => ({ ShortcutsHelp: () => null }));
vi.mock("@/components/StoaGuide", () => ({ StoaGuide: () => null }));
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
vi.mock("@/components/nav/local-dialogs", () => ({
  LocalDialogHost: () => null,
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
    data: { sessions: [MOCK_SESSION_1, MOCK_SESSION_2] },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({})),
  }),
}));
vi.mock("@/data/projects", () => ({
  useProjectsQuery: () => ({ data: [], isPending: false, isError: false }),
  useCreateProject: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/data/statuses", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useStatusEventStream: () => {},
  useSessionLiveCwd: () => undefined,
}));
vi.mock("@/data/git/queries", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGitRepoRoot: () => ({ data: undefined }),
}));
vi.mock("@/hooks/useSessionStatuses", () => ({
  useSessionStatuses: () => ({ sessionStatuses: {} }),
}));
vi.mock("@/lib/client/backend", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getActiveBackend: vi.fn(async () => "pty"),
  buildSpawnForSession: vi.fn(() => ({
    binary: "sh",
    args: [],
    cwd: "/repo",
  })),
}));

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static CLOSING = 2;
  static CONNECTING = 0;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closeCalls = 0;
  sent: string[] = [];
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closeCalls++;
    this.readyState = FakeWebSocket.CLOSED;
  }
}

function inputFrames(ws: FakeWebSocket): string[] {
  return ws.sent
    .map((raw) => JSON.parse(raw) as { type: string; data?: string })
    .filter((m) => m.type === "input")
    .map((m) => m.data ?? "");
}

function setViewport(width: number, height = width < 768 ? 915 : 900): void {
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

async function resizeTo(width: number): Promise<void> {
  await act(async () => {
    setViewport(width);
    window.dispatchEvent(new Event("resize"));
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

const delay = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

function seedPaneState(state: unknown): void {
  window.localStorage.setItem("stoa-pane-state", JSON.stringify(state));
}

function paneStateFromTabs(
  panes: Record<string, Array<{ id: string; sessionId: string }>>,
  activePaneId: string
) {
  const panesRecord: Record<string, unknown> = {};
  for (const [paneId, tabs] of Object.entries(panes)) {
    panesRecord[paneId] = {
      tabs: tabs.map((t) => ({
        id: t.id,
        sessionId: t.sessionId,
        attachedTmux: null,
        view: "terminal",
      })),
      activeTabId: tabs[0].id,
    };
  }
  const leafIds = Object.keys(panes);
  const layout =
    leafIds.length === 1
      ? { type: "leaf", paneId: leafIds[0] }
      : {
          type: "split",
          direction: "horizontal",
          sizes: [50, 50],
          children: leafIds.map((id) => ({ type: "leaf", paneId: id })),
        };
  return { layout, focusedPaneId: activePaneId, panes: panesRecord };
}

function renderHome() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ConfirmProvider>
          <Home />
        </ConfirmProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

async function openAllFakeSockets() {
  await act(async () => {
    for (const ws of FakeWebSocket.instances) {
      if (ws.readyState === FakeWebSocket.CONNECTING) {
        ws.readyState = FakeWebSocket.OPEN;
        ws.onopen?.();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

function fireComposition(
  ta: HTMLTextAreaElement,
  type: "compositionstart" | "compositionupdate" | "compositionend",
  data: string
) {
  ta.dispatchEvent(
    new CompositionEvent(type, { data, bubbles: true, cancelable: false })
  );
}

function fireSoftEnter(ta: HTMLTextAreaElement, isComposing: boolean): boolean {
  const ev = new InputEvent("beforeinput", {
    inputType: "insertLineBreak",
    data: null,
    bubbles: true,
    composed: true,
    cancelable: true,
    isComposing,
  });
  ta.dispatchEvent(ev);
  return ev.defaultPrevented;
}

function trackListeners(ta: HTMLTextAreaElement) {
  const tracked = new Set([
    "beforeinput",
    "compositionstart",
    "compositionend",
    "blur",
    "keydown",
  ]);
  const active: Record<string, number> = Object.fromEntries(
    [...tracked].map((t) => [t, 0])
  );
  const origAdd = ta.addEventListener.bind(ta);
  const origRemove = ta.removeEventListener.bind(ta);
  ta.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) {
    if (tracked.has(type)) active[type] = (active[type] ?? 0) + 1;
    return origAdd(type, listener, options);
  } as typeof ta.addEventListener;
  ta.removeEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions
  ) {
    if (tracked.has(type)) active[type] = (active[type] ?? 0) - 1;
    return origRemove(type, listener, options);
  } as typeof ta.removeEventListener;
  return {
    snapshot: () => ({ ...active }),
  };
}

beforeAll(() => {
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (window as unknown as { ResizeObserver: unknown }).ResizeObserver =
    NoopResizeObserver;
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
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
  Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  window.localStorage.clear();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  vi.unstubAllGlobals();
});

describe("app shell 768px breakpoint identity (real Home + real Terminal)", () => {
  it("keeps ONE Pane/Terminal, the SAME helper textarea with open composition, ONE WebSocket and no stacked listeners across 412 -> 1024 -> 1440 -> 412", async () => {
    setViewport(412, 915);
    seedPaneState(
      paneStateFromTabs(
        { "pane-1": [{ id: "tab-1", sessionId: "s1" }] },
        "pane-1"
      )
    );
    const view = renderHome();

    await waitFor(() =>
      expect(document.querySelector(".xterm-helper-textarea")).not.toBeNull()
    );
    await openAllFakeSockets();
    await delay(100);

    const ta = document.querySelector(
      ".xterm-helper-textarea"
    ) as HTMLTextAreaElement;
    const paneEl = document.querySelector('[data-pane-id="pane-1"]');
    expect(paneEl?.contains(ta)).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0];
    expect(ws.closeCalls).toBe(0);

    await act(async () => {
      ta.focus();
    });
    const listeners = trackListeners(ta);
    const mobileBaselineListeners = listeners.snapshot();

    // Open IME composition on phone before crossing the breakpoint.
    await act(async () => {
      fireComposition(ta, "compositionstart", "");
      ta.value = "konnichiwa";
      ta.setSelectionRange(10, 10);
      fireComposition(ta, "compositionupdate", "konnichiwa");
    });
    await delay(30);
    // Queue the IME Enter BEFORE rotation: rebuilding the mobile normalizer
    // must preserve the deferred CR without committing the open preedit.
    await act(async () => {
      expect(fireSoftEnter(ta, true)).toBe(true);
    });
    expect(inputFrames(ws)).toEqual([]);
    expect(ta.getAttribute("enterkeyhint")).toBe("send");

    const assertIdentityAndSingleSocket = () => {
      const all = document.querySelectorAll(".xterm-helper-textarea");
      expect(all).toHaveLength(1);
      expect(all[0]).toBe(ta);
      expect(ta.isConnected).toBe(true);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(ws.closeCalls).toBe(0);
      expect(ws.readyState).toBe(FakeWebSocket.OPEN);
      // Preedit must not leak early across rotation/layout changes.
      expect(inputFrames(ws)).toEqual([]);
      expect(document.querySelector('[data-pane-id="pane-1"]')).not.toBeNull();
    };

    for (const width of [1024, 1440]) {
      await resizeTo(width);
      assertIdentityAndSingleSocket();
      expect(ta.getAttribute("enterkeyhint")).toBeNull();
    }

    await resizeTo(412);
    assertIdentityAndSingleSocket();
    expect(ta.getAttribute("enterkeyhint")).toBe("send");
    // Focus and preedit survived — no focus-stealing drawer opened on crossing.
    expect(document.activeElement).toBe(ta);
    expect(listeners.snapshot()).toEqual(mobileBaselineListeners);

    // Commit on the SAME textarea after rotation -> text + the one deferred CR.
    await act(async () => {
      fireComposition(ta, "compositionend", "konnichiwa");
    });
    await delay(60);
    expect(inputFrames(ws).join("")).toBe("konnichiwa\r");

    // Two genuine soft Enter presses after composition -> exactly two more CRs
    // (a stacked beforeinput listener would emit two CRs per press here).
    await act(async () => {
      expect(fireSoftEnter(ta, false)).toBe(true);
      expect(fireSoftEnter(ta, false)).toBe(true);
    });
    await delay(40);
    const sent = inputFrames(ws).join("");
    expect(sent).toBe("konnichiwa\r\r\r");
    expect(sent.includes("\n")).toBe(false);
    expect(listeners.snapshot()).toEqual(mobileBaselineListeners);
    expect(FakeWebSocket.instances).toHaveLength(1);

    view.unmount();
  });

  it("desktop 2-pane layout -> phone shows only focused pane (one drawer trigger) with all Panes/sockets alive -> desktop restores panes and divider sizes", async () => {
    setViewport(1280, 900);
    seedPaneState(
      paneStateFromTabs(
        {
          "pane-a": [{ id: "tab-a", sessionId: "s1" }],
          "pane-b": [{ id: "tab-b", sessionId: "s2" }],
        },
        "pane-b"
      )
    );
    const view = renderHome();

    await waitFor(() =>
      expect(document.querySelectorAll(".xterm-helper-textarea")).toHaveLength(
        2
      )
    );
    await openAllFakeSockets();
    await delay(100);
    expect(FakeWebSocket.instances).toHaveLength(2);

    const paneA = document.querySelector('[data-pane-id="pane-a"]')!;
    const paneB = document.querySelector('[data-pane-id="pane-b"]')!;
    const taA = paneA.querySelector(".xterm-helper-textarea")!;
    const taB = paneB.querySelector(".xterm-helper-textarea")!;
    expect(paneA.closest("[data-panel]")?.hasAttribute("hidden")).toBe(false);
    expect(paneB.closest("[data-panel]")?.hasAttribute("hidden")).toBe(false);

    await resizeTo(412);

    // Both Panes/Terminals stay mounted once; only non-focused pane is CSS-hidden.
    expect(document.querySelectorAll('[data-pane-id="pane-a"]')).toHaveLength(
      1
    );
    expect(document.querySelectorAll('[data-pane-id="pane-b"]')).toHaveLength(
      1
    );
    expect(
      document.querySelector('[data-pane-id="pane-a"] .xterm-helper-textarea')
    ).toBe(taA);
    expect(
      document.querySelector('[data-pane-id="pane-b"] .xterm-helper-textarea')
    ).toBe(taB);
    expect(taA.isConnected && taB.isConnected).toBe(true);
    expect(
      document
        .querySelector('[data-pane-id="pane-a"]')
        ?.closest("[data-panel]")
        ?.hasAttribute("hidden")
    ).toBe(true);
    expect(
      document
        .querySelector('[data-pane-id="pane-b"]')
        ?.closest("[data-panel]")
        ?.hasAttribute("hidden")
    ).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances.every((s) => s.closeCalls === 0)).toBe(true);

    // Only the focused pane's phone tab bar is exposed -> one drawer trigger.
    const triggers = screen.getAllByRole("button", {
      name: "Open sessions sidebar",
    });
    expect(triggers).toHaveLength(1);

    // Phone drawer still opens modally from that trigger after desktop->phone crossing.
    await act(async () => {
      triggers[0].click();
    });
    const drawer = await screen.findByRole("dialog", { name: "Sessions" });
    expect(drawer.getAttribute("aria-modal")).toBe("true");
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        })
      );
    });
    const closedDrawer = await waitFor(() => {
      const el = document.querySelector('aside[role="dialog"]');
      expect(el).not.toBeNull();
      expect(el!.hasAttribute("inert")).toBe(true);
      return el as HTMLElement;
    });
    expect(closedDrawer.className).toContain("-translate-x-full");
    expect(closedDrawer.getAttribute("aria-modal")).toBeNull();

    await resizeTo(1280);
    expect(
      document
        .querySelector('[data-pane-id="pane-a"]')
        ?.closest("[data-panel]")
        ?.hasAttribute("hidden")
    ).toBe(false);
    expect(
      document
        .querySelector('[data-pane-id="pane-b"]')
        ?.closest("[data-panel]")
        ?.hasAttribute("hidden")
    ).toBe(false);
    expect(
      document.querySelector('[data-pane-id="pane-a"] .xterm-helper-textarea')
    ).toBe(taA);
    expect(
      document.querySelector('[data-pane-id="pane-b"] .xterm-helper-textarea')
    ).toBe(taB);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances.every((s) => s.closeCalls === 0)).toBe(true);

    const saved = JSON.parse(
      window.localStorage.getItem("stoa-pane-state")!
    ) as { layout: { sizes: number[] } };
    expect(saved.layout.sizes).toHaveLength(2);
    expect(saved.layout.sizes[0]).toBeCloseTo(50, 0);
    expect(saved.layout.sizes[1]).toBeCloseTo(50, 0);

    view.unmount();
  });
});
