---
title: "Terminal input, clipboard, and mobile IME"
type: spec
status: current
created: 2026-12-27
updated: 2026-12-29
id: SPEC-INPUT-001
covers:
  - components/Terminal/
  - lib/path-display.ts
  - test/terminal-copy-paste-acceptance.test.tsx
  - test/terminal-android-ime-acceptance.test.tsx
  - test/terminal-paste-exact-acceptance.test.tsx
  - test/terminal-ime-exact-acceptance.test.tsx
---

# Terminal input and mobile composition

The [Terminal component](../../components/Terminal/index.tsx) owns user-facing paste/copy entry points, while [terminal initialization](../../components/Terminal/hooks/terminal-init.ts) and [the connection hook](../../components/Terminal/hooks/useTerminalConnection.ts) connect real xterm behavior to the JSON WebSocket transport.

## Exact-once contract

Selection copy must not send interrupt bytes; Ctrl+C without a selection sends ETX. Text paste from native, toolbar, manual-fallback ([PasteModal](../../components/Terminal/PasteModal.tsx)), multiline, large, and Unicode paths goes through xterm's paste pipeline (`term.paste` or native paste), CR-normalized and wrapped in bracketed-paste markers when mode 2004 is enabled rather than typed line by line, and native and simulated browser paste insertions must not both fire for one paste. Image paste instead uploads to a temp file and injects only the formatted path once via WebSocket input ([formatPathsForAgent](../../lib/path-display.ts)); native image paste cancels DOM default and propagation so neither clipboard text nor stray bracketed-paste markers are emitted. The implementation anchors are [selection copy helpers](../../components/Terminal/copy-selection.ts), [paste and copy handling](../../components/Terminal/hooks/terminal-init.ts), and [TerminalToolbar](../../components/Terminal/TerminalToolbar.tsx).

## Android-shaped input

[Mobile Enter normalization](../../components/Terminal/hooks/mobile-enter.ts) defers composition Enter until commit, emits CR (`\r`) never LF with no wall-clock Enter deduplication, routes multi-line commits through bracketed paste, handles non-cancelable `beforeinput` without double-sending, and reconciles implicit composition termination. [Touch scrolling](../../components/Terminal/hooks/touch-scroll.ts) is separate from terminal input and must follow viewport lifecycle without adding stacked listeners or sockets; crossing 768px or toggling mobile input settings reuses one xterm instance and one WebSocket.

Real-xterm regression suites live in [copy/paste acceptance](../../test/terminal-copy-paste-acceptance.test.tsx), [exact paste acceptance](../../test/terminal-paste-exact-acceptance.test.tsx), [Android IME acceptance](../../test/terminal-android-ime-acceptance.test.tsx), and [exact IME acceptance](../../test/terminal-ime-exact-acceptance.test.tsx). Browser emulation is not physical Gboard or hardware verification; the evidence boundary is explicit in [docs/acceptance.md](../../docs/acceptance.md).
