"use client";

import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { getTerminalThemeForApp } from "../constants";
import { loadRenderer } from "./terminal-renderer";
import { setupMobileEnterKey } from "./mobile-enter";
import type { MobileCompositionSharedState } from "./mobile-enter";
import { imageFilesFromClipboard } from "./terminal-image-paste";
import { extractFileLineLinks } from "@/lib/terminal-links";
import { copyTextWithFallback } from "../copy-selection";

export interface TerminalInstance {
  term: XTerm;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  cleanup: () => void;
}

/** Clicked file:line link (#23): the path as written, the 1-based line, and
 *  the exact matched text (for mobile prompt insertion). */
export type FileLinkHandler = (
  path: string,
  line: number,
  matchedText: string
) => void;

const MOBILE_TEXTAREA_ATTRS = [
  "autocapitalize",
  "autocorrect",
  "autocomplete",
  "spellcheck",
  "enterkeyhint",
  "inputmode",
] as const;

/** Live mobile-input teardowns per open terminal (WeakMap: never leaks terms). */
const mobileInputTeardowns = new WeakMap<XTerm, () => void>();

/** Open-composition state shared with `setupMobileEnterKey` across rotation. */
type CompositionTrackingState = MobileCompositionSharedState;

function setCompositionOpen(
  state: CompositionTrackingState,
  isOpen: boolean
): void {
  state.isComposing = isOpen;
  state.pendingComposingEnter = false;
  state.compositionCommitNewline = false;
}

const compositionTrackingByTerm = new WeakMap<
  XTerm,
  CompositionTrackingState
>();

function getCompositionTracking(term: XTerm): CompositionTrackingState {
  let state = compositionTrackingByTerm.get(term);
  if (!state) {
    state = { isComposing: false };
    compositionTrackingByTerm.set(term, state);
  }
  return state;
}

/** Subset of xterm 6's internal CompositionHelper used to reconcile paste races. */
interface XtermCompositionHelperInternal {
  isComposing: boolean;
  _isComposing: boolean;
  _isSendingComposition: boolean;
  _compositionPosition: { start: number; end: number };
  _dataAlreadySent: string;
  _compositionView?: HTMLElement;
}

function getCompositionHelper(
  term: XTerm
): XtermCompositionHelperInternal | null {
  const helper = (
    term as unknown as {
      _core?: { _compositionHelper?: Partial<XtermCompositionHelperInternal> };
    }
  )._core?._compositionHelper;
  if (
    !helper ||
    typeof helper.isComposing !== "boolean" ||
    typeof helper._isSendingComposition !== "boolean" ||
    !helper._compositionPosition
  ) {
    return null;
  }
  return helper as XtermCompositionHelperInternal;
}

/**
 * Reconcile xterm + Stoa composition state right before paste (xterm's paste
 * sends pasted text then clears textarea.value synchronously):
 * - Open preedit (no compositionend commit): discard it and cancel xterm's
 *   composition timers so a late compositionend cannot re-send post-paste text.
 * - Post-compositionend deferred flush still pending: send the committed text
 *   now (before paste) and cancel xterm's timer so clearing/refilling
 *   textarea.value neither drops the commit nor pastes twice.
 */
function reconcileCompositionBeforePaste(
  term: XTerm,
  helper: XtermCompositionHelperInternal,
  textarea: HTMLTextAreaElement | null,
  state: CompositionTrackingState
): void {
  if (helper.isComposing) {
    helper._isComposing = false;
    helper._isSendingComposition = false;
    helper._compositionView?.classList.remove("active");
    if (textarea) textarea.value = "";
  } else if (helper._isSendingComposition) {
    const start =
      helper._compositionPosition.start +
      (helper._dataAlreadySent?.length ?? 0);
    const committed = textarea ? textarea.value.substring(start) : "";
    helper._isSendingComposition = false;
    if (committed) term.input(committed);
    // Flush deferred Enter CR after the committed text but before the paste.
    state.flushPendingCommit?.();
  }
  helper._compositionPosition = { start: 0, end: 0 };
  helper._dataAlreadySent = "";
  setCompositionOpen(state, false);
}

/**
 * Per-terminal composition/paste bridge attached ONCE on `term.element` capture
 * (before xterm's target listeners, independent of mobile normalizer rotation).
 */
function setupCompositionPasteBridge(
  term: XTerm,
  container: HTMLElement,
  state: CompositionTrackingState
): () => void {
  const root = term.element ?? container;
  const onCompositionStart = () => {
    setCompositionOpen(state, true);
  };
  const onCompositionEnd = (event: Event) => {
    const helper = getCompositionHelper(term);
    setCompositionOpen(state, false);
    // compositionend on an already-closed xterm composition must not queue a
    // deferred substring read over whatever was typed afterwards.
    if (helper && !helper.isComposing) event.stopPropagation();
  };
  const onBlur = (event: FocusEvent) => {
    if (event.target !== findHelperTextarea(term, container)) return;
    // Blur can implicitly cancel composition without compositionend. This
    // persistent bridge must reconcile even while the mobile normalizer is
    // detached on the desktop side of a responsive crossing.
    setCompositionOpen(state, false);
  };
  const onPaste = (event: ClipboardEvent) => {
    if (
      event.defaultPrevented ||
      imageFilesFromClipboard(event.clipboardData?.items).length > 0
    ) {
      return;
    }
    const helper = getCompositionHelper(term);
    if (helper) {
      reconcileCompositionBeforePaste(
        term,
        helper,
        findHelperTextarea(term, container),
        state
      );
    }
  };

  root.addEventListener("compositionstart", onCompositionStart, true);
  root.addEventListener("compositionend", onCompositionEnd, true);
  root.addEventListener("blur", onBlur, true);
  root.addEventListener("paste", onPaste, true);

  const hadOwnPaste = Object.prototype.hasOwnProperty.call(term, "paste");
  const originalPaste = term.paste;
  const wrappedPaste = (text: string) => {
    const helper = getCompositionHelper(term);
    if (helper) {
      reconcileCompositionBeforePaste(
        term,
        helper,
        findHelperTextarea(term, container),
        state
      );
    }
    originalPaste.call(term, text);
  };
  term.paste = wrappedPaste;

  return () => {
    root.removeEventListener("compositionstart", onCompositionStart, true);
    root.removeEventListener("compositionend", onCompositionEnd, true);
    root.removeEventListener("blur", onBlur, true);
    root.removeEventListener("paste", onPaste, true);
    if (term.paste === wrappedPaste) {
      if (hadOwnPaste) term.paste = originalPaste;
      else delete (term as unknown as { paste?: unknown }).paste;
    }
    setCompositionOpen(state, false);
  };
}

function findHelperTextarea(
  term: XTerm,
  container?: HTMLElement
): HTMLTextAreaElement | null {
  if (container) {
    const fromContainer = container.querySelector(".xterm-helper-textarea");
    if (fromContainer) return fromContainer as HTMLTextAreaElement;
  }
  const root = term.element;
  if (!root || typeof root.querySelector !== "function") return null;
  return root.querySelector(
    ".xterm-helper-textarea"
  ) as HTMLTextAreaElement | null;
}

/**
 * Attach/detach soft-keyboard Enter normalization and virtual-keyboard
 * attributes to match `isMobile`, and re-sync whenever `isMobile` changes
 * (e.g. phone rotation across the 768px viewport breakpoint). Idempotent for a
 * given mode so mount effects don't stack listeners or clobber saved attrs.
 */
function syncMobileInput(
  term: XTerm,
  isMobile: boolean,
  container?: HTMLElement
): void {
  const existing = mobileInputTeardowns.get(term);
  if (isMobile) {
    if (existing) return;
    const textarea = findHelperTextarea(term, container);
    if (!textarea) return;

    const previousAttrs = MOBILE_TEXTAREA_ATTRS.map(
      (name) => [name, textarea.getAttribute(name)] as const
    );
    textarea.setAttribute("autocapitalize", "off");
    textarea.setAttribute("autocorrect", "off");
    textarea.setAttribute("autocomplete", "off");
    textarea.setAttribute("spellcheck", "false");
    textarea.setAttribute("enterkeyhint", "send");
    textarea.setAttribute("inputmode", "text");

    // term.input sends data straight to the pty; term.paste applies xterm's
    // bracketed-paste/newline semantics for multi-line IME commits.
    // The persistent bridge observes composition start/end/blur even while this
    // normalizer is detached. Xterm may close a tracked composition, but its
    // stale blur state must never resurrect one the bridge already closed.
    const tracking = getCompositionTracking(term);
    tracking.isComposing =
      tracking.isComposing && (getCompositionHelper(term)?.isComposing ?? true);
    const cleanupEnter = setupMobileEnterKey(
      textarea,
      (data) => term.input(data),
      (text) => term.paste(text),
      tracking
    );
    let tornDown = false;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      cleanupEnter();
      for (const [name, value] of previousAttrs) {
        if (value === null) textarea.removeAttribute(name);
        else textarea.setAttribute(name, value);
      }
      mobileInputTeardowns.delete(term);
    };
    mobileInputTeardowns.set(term, teardown);
  } else if (existing) {
    // Restores prior attribute values (removing enterkeyhint/inputmode that
    // desktop never had) and detaches listeners and pending timers.
    existing();
  }
}

export function createTerminal(
  container: HTMLElement,
  isMobile: boolean,
  theme: string,
  onFileLink?: FileLinkHandler
): TerminalInstance {
  const fontSize = isMobile ? 11 : 14;
  const terminalTheme = getTerminalThemeForApp(theme || "dark");

  const term = new XTerm({
    cursorBlink: true,
    fontSize,
    fontFamily:
      '"JetBrains Mono", "Fira Code", Menlo, Monaco, "Courier New", monospace',
    fontWeight: "400",
    fontWeightBold: "600",
    letterSpacing: 0,
    lineHeight: isMobile ? 1.15 : 1.2,
    scrollback: 15000,
    scrollSensitivity: isMobile ? 3 : 1,
    fastScrollSensitivity: 5,
    smoothScrollDuration: 100,
    cursorStyle: "bar",
    cursorWidth: 2,
    allowProposedApi: true,
    // Agent TUIs (Claude Code, Hermes, …) enable mouse tracking, which makes
    // xterm forward drags to the app instead of selecting text. Option+drag
    // forces a local selection on macOS so users can still select to copy.
    macOptionClickForcesSelection: true,
    theme: terminalTheme,
  });

  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();

  term.loadAddon(fitAddon);
  term.loadAddon(new WebLinksAddon());
  term.loadAddon(searchAddon);
  term.open(container);
  // GPU renderer (WebGL, with canvas/DOM fallback) — must load after open().
  loadRenderer(term);

  // #23 file:line jump-to-error links. A custom provider over the PURE
  // extractor (lib/terminal-links.ts) — WebLinksAddon above only handles URLs.
  // Runs per rendered buffer row on hover; xterm's y is 1-based, and link
  // ranges are 1-based inclusive columns.
  let fileLinkDisposable: { dispose(): void } | undefined;
  if (onFileLink) {
    fileLinkDisposable = term.registerLinkProvider({
      provideLinks(y, callback) {
        const bufferLine = term.buffer.active.getLine(y - 1);
        if (!bufferLine) return callback(undefined);
        const text = bufferLine.translateToString(true);
        const links = extractFileLineLinks(text).map((l) => ({
          range: { start: { x: l.start + 1, y }, end: { x: l.end, y } },
          text: text.slice(l.start, l.end),
          activate: () =>
            onFileLink(l.path, l.line, text.slice(l.start, l.end)),
        }));
        callback(links.length > 0 ? links : undefined);
      },
    });
  }

  // Bridge composition state with native paste and term.paste for the lifetime
  // of this xterm instance (attached once, removed on cleanup).
  const cleanupCompositionBridge = setupCompositionPasteBridge(
    term,
    container,
    getCompositionTracking(term)
  );

  // On mobile, the soft keyboard auto-capitalizes/corrects/spellchecks the
  // hidden xterm input by default, silently corrupting shell commands
  // (`git status` → `Git status`), and its Enter key often arrives as
  // insertLineBreak or "\n" instead of keydown keyCode 13. Turn those off and
  // normalize Enter to CR on mobile; desktop stays byte-identical and toggles
  // live via updateTerminalForMobile when rotation crosses 768px.
  syncMobileInput(term, isMobile, container);

  fitAddon.fit();

  // Handle Cmd+A and Cmd+C via document event listener (more reliable than attachCustomKeyEventHandler)
  const handleKeyDown = (event: KeyboardEvent) => {
    // Only handle when terminal is focused (xterm creates its textarea inside the container)
    if (!container.contains(document.activeElement)) return;

    const key = event.key.toLowerCase();

    // Cmd+A (macOS) / Ctrl+A for select all
    if ((event.metaKey || event.ctrlKey) && key === "a") {
      event.preventDefault();
      event.stopPropagation();
      term.selectAll();
      return;
    }

    // Cmd+C (macOS) / Ctrl+C for copy when text is selected. Non-empty selection
    // copies once with ZERO pty bytes; empty selection is left untouched so
    // xterm's own key handler sends Ctrl+C (\x03 interrupt) as usual.
    if ((event.metaKey || event.ctrlKey) && key === "c") {
      const selection = term.getSelection();
      if (selection) {
        event.preventDefault();
        event.stopPropagation();
        void copyTextWithFallback(selection);
      }
    }
  };

  // Use capture phase to intercept before browser default
  document.addEventListener("keydown", handleKeyDown, true);

  const cleanup = () => {
    mobileInputTeardowns.get(term)?.();
    cleanupCompositionBridge();
    compositionTrackingByTerm.delete(term);
    document.removeEventListener("keydown", handleKeyDown, true);
    fileLinkDisposable?.dispose();
  };

  return { term, fitAddon, searchAddon, cleanup };
}

export function updateTerminalForMobile(
  term: XTerm,
  fitAddon: FitAddon,
  isMobile: boolean,
  sendResize: (cols: number, rows: number) => void
): void {
  // Must run even when fontSize is unchanged — rotation across the 768px
  // breakpoint flips isMobile and needs the Enter normalizer + enterkeyhint /
  // inputmode attributes attached or detached.
  syncMobileInput(term, isMobile);

  const newFontSize = isMobile ? 11 : 14;
  const newLineHeight = isMobile ? 1.15 : 1.2;

  if (term.options.fontSize !== newFontSize) {
    term.options.fontSize = newFontSize;
    term.options.lineHeight = newLineHeight;
    term.refresh(0, term.rows - 1);
    fitAddon.fit();
    sendResize(term.cols, term.rows);
  }
}

export function updateTerminalTheme(term: XTerm, theme: string): void {
  const terminalTheme = getTerminalThemeForApp(theme || "dark");
  term.options.theme = terminalTheme;
}
