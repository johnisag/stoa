---
title: "Terminal input, clipboard, and mobile IME"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-27
id: SPEC-INPUT-001
covers:
  - components/Terminal/
  - lib/clipboard.ts
  - test/terminal-copy-paste-acceptance.test.tsx
  - test/terminal-android-ime-acceptance.test.tsx
---

# Terminal input and mobile composition

The [Terminal component](../../components/Terminal/index.tsx) owns user-facing paste/copy entry points, while [terminal initialization](../../components/Terminal/hooks/terminal-init.ts) and [the connection hook](../../components/Terminal/hooks/useTerminalConnection.ts) connect real xterm behavior to the JSON WebSocket transport.

## Exact-once contract

Selection copy must not send interrupt bytes; Ctrl+C without a selection sends ETX. Native, toolbar, manual-fallback, multiline, large, Unicode, and image paste paths share xterm's bracketed-paste behavior rather than typing lines independently. The implementation anchors are [clipboard helpers](../../lib/clipboard.ts), [paste handling](../../components/Terminal/hooks/terminal-init.ts), and [TerminalToolbar](../../components/Terminal/TerminalToolbar.tsx).

## Android-shaped input

[Mobile Enter normalization](../../components/Terminal/hooks/mobile-enter.ts) defers composition Enter until commit, avoids LF/double-send, and reconciles implicit composition termination. [Touch scrolling](../../components/Terminal/hooks/touch-scroll.ts) is separate from terminal input and must follow viewport lifecycle without adding listeners or sockets.

Real-xterm regression suites live in [copy/paste acceptance](../../test/terminal-copy-paste-acceptance.test.tsx) and [Android IME acceptance](../../test/terminal-android-ime-acceptance.test.tsx). Browser emulation is not physical Gboard or hardware verification; the evidence boundary is explicit in [docs/acceptance.md](../../docs/acceptance.md).
