---
title: "Stoa system and technology overview"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-29
id: SPEC-SYSTEM-001
covers:
  - server.ts
  - app/page.tsx
  - package.json
  - components/views/AppShell.tsx
  - contexts/
  - lib/server-http.ts
  - lib/server-events-loop.ts
  - lib/server-events.ts
  - lib/panes.ts
  - scripts/test-related.mjs
  - vitest.config.ts
depends_on:
  - kb/specs/panes-navigation.md
  - kb/specs/terminal-sessions.md
---

# System architecture

Stoa is a self-hosted cockpit for agent CLIs and plain shells. The runtime is Node.js 25+ (`engines.node` is `>=25`, setup scripts reject older Node, and CI runs Node 25), Next.js App Router, React, and two WebSocket endpoints (`/ws/terminal` and `/ws/events`; other upgrade paths pass through to Next.js), launched through the custom [server](../../server.ts) rather than a separate API process; dependencies and scripts (including `test:related` for related unit tests only, implemented by [test-related](../../scripts/test-related.mjs)) are declared in [package.json](../../package.json) with exact versions locked in `package-lock.json`. On Node 25, [vitest.config.ts](../../vitest.config.ts) passes `--no-experimental-webstorage` to test workers so jsdom installs browser `localStorage`/`sessionStorage` instead of Node's built-in webstorage globals.

## Process and product boundaries

The [browser entry point](../../app/page.tsx) composes the shared pane provider, the persistent [AppShell](../../components/views/AppShell.tsx) (canonical shell ownership lives in [panes-navigation](../../kb/specs/panes-navigation.md)), session data, status events, and global shortcuts. The normative product boundary is a session list plus five destinations—Projects, Tasks, Search, Files, and Git—with worktree creation/attach in New session and worktree inspection/removal in the Settings & tools → Worktrees dialog (plus checkout/worktree context in session tabs and Git), never an extra primary destination, as enforced by [AGENTS.md](../../AGENTS.md) and detailed in [docs/product.md](../../docs/product.md).

## Module map

- HTTP route handlers live under [app/api](../../app/api); [server.ts](../../server.ts) is the composition root wiring HTTP header/token/bootstrap gates and WebSocket upgrade gates in [lib/server-http.ts](../../lib/server-http.ts) and the `/ws/events` client set, broadcast loop, and status/prompt-queue tick in [lib/server-events-loop.ts](../../lib/server-events-loop.ts) (bridged to API route callers via [lib/server-events.ts](../../lib/server-events.ts); terminal socket handlers, bounded senders, executable preflight, and actionable missing-CLI errors are owned by [terminal streaming](../../kb/specs/terminal-sessions.md)). The composition root never auto-installs a missing CLI.
- Server-side session, scheduling, Git, filesystem, and persistence rules live under [lib](../../lib); browser components must not import Node-only runtime modules.
- Workspace state and pane behavior live in [contexts](../../contexts) and [lib/panes.ts](../../lib/panes.ts); browser preferences remain in localStorage, not SQLite.

The long-form [architecture contract](../../docs/architecture.md) owns detailed data flow and protocol rules. This KB page is the navigation entry point, not a second copy of that contract.
