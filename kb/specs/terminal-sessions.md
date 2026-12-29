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
  - lib/model-catalog.ts
  - lib/session-service.ts
  - lib/session-deletion.ts
  - components/NewSessionDialog/ModelSelector.tsx
  - components/NewSessionDialog/HermesModelSelector.tsx
  - components/FreehandModelInput.tsx
  - components/NewSessionDialog/NewSessionDialog.types.ts
  - components/NewSessionDialog/hooks/useNewSessionForm.ts
  - app/api/sessions/[id]/route.ts
  - app/api/sessions/[id]/launch/route.ts
  - server.ts
  - lib/server-terminal.ts
  - lib/server-ws.ts
  - test/pty-build-env.test.ts
  - test/hermes-provider-model.test.tsx
  - test/spawn-binary-not-found.test.ts
depends_on:
  - kb/specs/data-auth.md
---

# Terminal streaming and session ownership

Session lifecycle and control operations cross the [SessionBackend interface](../../lib/session-backend/types.ts). The [backend factory](../../lib/session-backend/index.ts) selects native PTY on Windows or tmux on macOS/Linux (`STOA_BACKEND` overrides) and for PTY defaults to the Tier 2 pty-host daemon (`STOA_PTY_HOST=0|false|off` opts out) with a pre-listen probe that falls back for the process to in-process Tier 1 when the daemon is unreachable. [PtyBackend](../../lib/session-backend/pty-backend.ts) and [server.ts](../../server.ts) share one memoized `getPtyTransport()` [PTY transport](../../lib/session-backend/pty/transport.ts) (Tier 1 in-process vs Tier 2 host daemon) so callers do not spawn PTYs directly; tmux-mode `/ws/terminal` sockets instead drive a disposable attach PTY whose close leaves the durable tmux session running.

## Attach and viewer rules

The [AttachSession seam](../../lib/session-backend/pty/attach-session.ts) owns snapshot/live-stream ordering, overlapping-attach election, observer gating (per-socket read-only preview: input and resize ignored and excluded from sizing, not an auth scope), bounded pending output, and detach behavior. [Terminal socket handlers](../../lib/server-terminal.ts) (`handlePtyTerminalConnection` and `handleTmuxTerminalConnection`, wired with injected transport/session/fence/spawn deps by [server.ts](../../server.ts)) expose JSON text frames over `/ws/terminal` and detach viewers on close or backpressure without killing durable sessions. The [bounded socket sender](../../lib/server-ws.ts) (`makeBoundedSender`, `closeViewerSocket`, 4 MiB `WS_MAX_BUFFERED_BYTES`) closes slow or failing viewer sockets without emitting `exit`/`error` frames; exact protocol and bounds are specified in [docs/architecture.md](../../docs/architecture.md).

## Launch, resume, and deletion

Provider definitions in [the registry](../../lib/providers/registry.ts) drive structured argv construction in [providers.ts](../../lib/providers.ts) for the [nine agent harnesses plus plain `shell`](../../components/NewSessionDialog/NewSessionDialog.types.ts) (per-harness flags in [docs/product.md](../../docs/product.md)). [HermesModelSelector](../../components/NewSessionDialog/HermesModelSelector.tsx) (routed by [ModelSelector](../../components/NewSessionDialog/ModelSelector.tsx)) renders separate provider and model dropdowns over seven Hermes providers and stores their combined `<provider>:<model>` token (default `zai:glm-5.4`, Z.AI / GLM 5.4, also used for a blank model via [model catalog](../../lib/model-catalog.ts) resolution). [Hermes launch resolution](../../lib/providers/hermes.ts) emits `--provider <slug> -m <model>` only when the segment before the first colon is a known provider slug and the remainder is non-empty and not `-`-prefixed (inner colons stay in `<model>`); legacy bare and unknown-prefix model strings pass the whole trimmed token to plain `-m` with no `--provider`, and write boundaries reject leading `-` and `isSafeModel` failures (including trailing `:`). OpenCode sets no launch model flag (`picksModelInSession` selects in-session via `/models` and hides Stoa's model field), and [FreeHand's model input](../../components/FreehandModelInput.tsx) offers datalist suggestions where `kimi:`/`glm:`/`ali:` prefixes (and legacy `glm-*` models) select a preset connection while `--api-key-env` passes environment variable names (`KIMI_API_KEY`, `GLM_API_KEY`, `ALI_API_KEY`) — never key values.

[Session creation](../../lib/session-service.ts) persists validated rows and worktrees without spawning a process; tmux launch starts it later through the [launch route](../../app/api/sessions/[id]/launch/route.ts) and PTY starts on attach. PTY launch environment construction (`buildEnv` in [pty registry](../../lib/session-backend/pty/registry.ts), shared by Tier 1 and Tier 2 PTY spawns) strips inherited `NO_COLOR` case-insensitively, defaults missing/empty/`dumb` `TERM` to `xterm-256color` and missing/empty `COLORTERM` to `truecolor` (preserving non-empty `COLORTERM` and never setting `FORCE_COLOR`), and overlays explicit per-spawn env entries last so overrides still win — keeping Claude/Hermes TUIs in ANSI color. Before `node-pty` spawn, `spawnSession` verifies that the resolved executable is a regular executable file (scanning `PATH` for a bare binary name), then throws `Agent CLI "<binary>" was not found — install it or add it to PATH` when it is unavailable. This preflight makes the error synchronous on POSIX, where `execvp` failure otherwise happens only in the child after `pty.spawn` returns; the existing spawn catch remains the Windows/TOCTOU fallback. `AttachSession` forwards that message unchanged to the terminal socket, and Stoa never auto-installs missing agent CLIs. [Session deletion](../../lib/session-deletion.ts) commits tombstones before process termination (`claim` → `kill` → `commit` → `clearQueue` in the [session DELETE route](../../app/api/sessions/[id]/route.ts)) so stale attach/create paths cannot revive a deleted identity.

Current evidence and remaining verification gaps are tracked only in [docs/acceptance.md](../../docs/acceptance.md); this page does not treat platform emulation as physical-device proof.
