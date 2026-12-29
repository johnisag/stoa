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
---

# Workspace layout and navigation

[Pane helpers](../../lib/panes.ts) and [PaneProvider](../../contexts/PaneContext.tsx) own a binary split tree capped at four leaves, independent per-pane tabs, active-tab/focus state, and localStorage restoration. Last-pane closure is refused; closing a pane's last tab keeps one tab by replacing a dismissed view tab (or lone attached terminal tab) with a fresh blank command-line terminal tab, and a lone already-blank terminal tab stays unchanged and shows no tab close button, whereas every view or attached session tab keeps a visible X (including the sole tab in a split pane). Phone layouts disable split/close controls.

## Five-destination shell

The shared [primary navigation list](../../components/nav/primary-nav.tsx) is the source for Projects, Tasks, Search, Files, and Git. Sessions are opened from the session list (and New session) in the sidebar rather than a nav item. [AppShell](../../components/views/AppShell.tsx) is the single persistent shell mounted by [app/page.tsx](../../app/page.tsx) once hydrated, providing `PrimaryNavProvider` and keeping `<main>` (FleetBar and [PaneLayout](../../components/PaneLayout.tsx)) at one stable React/DOM path across 768px while only the chrome changes (desktop expanded sidebar, icon rail, and resize handle vs the `SwipeSidebar` drawer). [DesktopView](../../components/views/DesktopView.tsx) and [MobileView](../../components/views/MobileView.tsx) are thin `modeOverride` wrappers around `AppShell` for standalone callers; Worktrees belongs to the Settings & tools dialog flow, not an extra destination.

## Focus and attachment ownership

[SwipeSidebar](../../components/mobile/SwipeSidebar.tsx) owns drawer modal semantics, focus trapping/restoration, and scroll lock. Global shortcuts must yield to terminal and editable targets. [PaneLayout](../../components/PaneLayout.tsx) leaves the logical pane tree untouched and CSS-hides (`hidden` on outer `Panel` tracks, plus hiding separators) non-focused panes on phone rather than unmounting them. [Pane](../../components/Pane/index.tsx) swaps only its `MobileTabBar`/`DesktopTabBar` chrome and renders terminal tab wrappers keyed by tab id at one stable panel/content path inside the same `ResizablePanelGroup`/`ResizablePanel` hierarchy (drawer panels are conditional siblings after it), toggling wrapper `hidden` so each mounted terminal keeps its `Terminal`/xterm, helper textarea (and open IME composition), and WebSocket across tab switches and breakpoint crossings without duplicate sockets or typing into a hidden tab; inactive non-terminal view tabs follow `keepViewMountedWhenHidden`.

Normative behavior and accessibility checks live in [AGENTS.md](../../AGENTS.md) and [docs/acceptance.md](../../docs/acceptance.md); observed browser results belong in that acceptance ledger rather than this stable architecture page.
