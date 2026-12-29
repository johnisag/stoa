---
title: "Panes, tabs, and accessible navigation"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-29
id: SPEC-PANES-001
covers:
  - lib/panes.ts
  - contexts/PaneContext.tsx
  - components/Pane/
  - components/nav/
  - components/mobile/
  - components/views/DesktopView.tsx
  - components/views/MobileView.tsx
  - components/views/AppShell.tsx
  - components/PaneLayout.tsx
  - app/page.tsx
  - lib/keybindings.ts
depends_on:
  - kb/decisions/2026-12-27-clean-slate-scope.md
---

# Workspace layout and navigation

[Pane helpers](../../lib/panes.ts) and [PaneProvider](../../contexts/PaneContext.tsx) own a binary split tree capped at four leaves (`MAX_PANES`), independent per-pane tabs, active-tab/focus state, and localStorage restoration. Last-pane closure is refused (`canClose` is also false on phone); closing a pane's last tab via `closeTab` keeps one tab by swapping in a fresh `createTab()` blank command-line terminal tab (new tab id, dropping `sessionId`/`attachedTmux` without killing the backend session) when the dismissed tab is a view tab or a terminal tab with `sessionId` or `attachedTmux` (including a plain shell session), while a lone already-blank terminal tab (`view: "terminal"` with neither `sessionId` nor `attachedTmux`) stays unchanged. In [DesktopTabBar](../../components/Pane/DesktopTabBar.tsx) a tab X (`aria-label="Close tab"`) renders whenever `tabs.length > 1` or the tab is a view tab or has `sessionId`/`attachedTmux` — visible on every view or attached session tab (including the sole tab in a split pane) and on any non-lone tab, and hidden only on a lone blank terminal tab. On phone [MobileTabBar](../../components/Pane/MobileTabBar.tsx) renders no per-tab close X and pane split/close controls are disabled (`canSplit`/`canClose` false): view tabs offer Back to terminal (switches to a terminal tab without closing the view tab), and the Tasks, Projects, and Search view surfaces render in-surface close buttons that call `closeTab` (Files and Git do not).

## Five-destination shell

The shared [primary navigation list](../../components/nav/primary-nav.tsx) is the source for Projects, Tasks, Search, Files, and Git. Sessions are opened from the session list (and New session) in the sidebar rather than a nav item. [AppShell](../../components/views/AppShell.tsx) is the single persistent shell mounted by [app/page.tsx](../../app/page.tsx) once hydrated, providing `PrimaryNavProvider` and keeping `<main>` (FleetBar and [PaneLayout](../../components/PaneLayout.tsx)) at one stable React/DOM path across 768px while only the chrome changes (desktop expanded sidebar, icon rail, and resize handle vs the `SwipeSidebar` drawer). [DesktopView](../../components/views/DesktopView.tsx) and [MobileView](../../components/views/MobileView.tsx) are thin `modeOverride` wrappers around `AppShell` for standalone callers; worktree creation/attachment belongs to New session and worktree list/removal management belongs to the Settings & tools → Worktrees dialog, not an extra destination.

## Focus and attachment ownership

[SwipeSidebar](../../components/mobile/SwipeSidebar.tsx) owns drawer modal semantics, focus trapping/restoration, and scroll lock. Global [shortcut resolution](../../lib/keybindings.ts) yields to terminal (`.xterm`) and editable targets unless a binding opts in with `allowInInput` (such as `mod+k` and block jumps), and ignores OS key auto-repeat. [PaneLayout](../../components/PaneLayout.tsx) leaves the logical pane tree untouched and CSS-hides (`hidden` on outer `Panel` tracks, plus hiding separators) non-focused panes on phone rather than unmounting them. [Pane](../../components/Pane/index.tsx) swaps only its `MobileTabBar`/`DesktopTabBar` chrome and renders terminal tab wrappers keyed by tab id at one stable panel/content path inside the same `ResizablePanelGroup`/`ResizablePanel` hierarchy (drawer panels are conditional desktop-only siblings in their respective groups), toggling the wrapper `hidden` class so each mounted terminal keeps its `Terminal`/xterm, helper textarea (and open IME composition), and WebSocket across tab switches and breakpoint crossings without duplicate sockets or typing into a hidden tab; inactive non-terminal view tabs follow `keepViewMountedWhenHidden` (true for every non-terminal view, so all view tabs stay mounted).

Repository invariants live in [AGENTS.md](../../AGENTS.md); browser acceptance scenarios and their verified-versus-partial coverage status are tracked in [docs/acceptance.md](../../docs/acceptance.md), and observed browser results belong in that ledger rather than this stable architecture page.
