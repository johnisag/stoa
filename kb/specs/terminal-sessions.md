---
title: "Terminal and durable session architecture"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-29
id: SPEC-TERMINAL-001
covers:
  - lib/session-backend/
  - lib/providers.ts
  - lib/providers/
  - lib/session-service.ts
  - lib/session-deletion.ts
  - components/Terminal/
  - server.ts
  - lib/server-terminal.ts
  - lib/server-ws.ts
---

# Terminal streaming and session ownership

All terminal operations cross the [SessionBackend interface](../../lib/session-backend/types.ts). The [backend factory](../../lib/session-backend/index.ts) selects native PTY or tmux, while the [PTY transport](../../lib/session-backend/pty/transport.ts) separates in-process and daemon-hosted ownership so callers do not spawn processes directly.

## Attach and viewer rules

The [AttachSession seam](../../lib/session-backend/pty/attach-session.ts) owns snapshot/live-stream ordering, overlapping-attach election, observer gating, bounded pending output, and detach behavior. [Terminal socket handlers](../../lib/server-terminal.ts) (`handlePtyTerminalConnection` and `handleTmuxTerminalConnection`, wired with injected transport/session/fence/spawn deps by [server.ts](../../server.ts)) expose JSON text frames over `/ws/terminal` and detach viewers on close or backpressure without killing durable sessions. The [bounded socket sender](../../lib/server-ws.ts) (`makeBoundedSender`, `closeViewerSocket`, 4 MiB `WS_MAX_BUFFERED_BYTES`) closes slow or failing viewer sockets without emitting `exit`/`error` frames; exact protocol and bounds are specified in [docs/architecture.md](../../docs/architecture.md).

## Launch, resume, and deletion

Provider definitions in [the registry](../../lib/providers/registry.ts) drive structured argv construction in [providers.ts](../../lib/providers.ts). Hermes exposes separate provider and model dropdowns in New session, stores their combined `<provider>:<model>` token, and launches with `--provider <slug> -m <model>` (Z.AI / GLM 5.4 by default); legacy bare model strings still use plain `-m`. [Session creation](../../lib/session-service.ts) persists validated rows and worktrees without spawning a process; normal launch/attach starts it later. PTY launch environment construction strips inherited `NO_COLOR` and defaults missing/empty/`dumb` `TERM` to `xterm-256color` with `COLORTERM=truecolor`, while explicit per-spawn overrides still win, so Claude/Hermes TUIs keep their ANSI colors. [Session deletion](../../lib/session-deletion.ts) writes tombstones before process termination so stale attach/create paths cannot revive a deleted identity.

Current evidence and remaining verification gaps are tracked only in [docs/acceptance.md](../../docs/acceptance.md); this page does not treat platform emulation as physical-device proof.
