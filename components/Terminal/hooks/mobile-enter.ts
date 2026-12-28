"use client";

/**
 * Android soft-keyboard Enter normalization for xterm's helper `<textarea>`.
 *
 * With `enterkeyhint="send"` (and on Gboard/Samsung IMEs in general), the soft
 * keyboard's Enter/Send action key often does NOT produce a keydown with
 * `keyCode === 13` that xterm turns into `"\r"`. Instead it delivers:
 *   - `beforeinput` with `inputType: "insertLineBreak"` / `"insertParagraph"`,
 *   - `insertText` with `data: "\n"` (or `"hello\n"`, `"line1\nline2"`),
 *   - or an IME composition commit ending in a newline (`insertCompositionText`
 *     / `compositionend` with `data: "\n"` or `"text\n"`, `isComposing` true).
 *
 * Problems with leaving these to xterm 6:
 *   - xterm's `_inputEvent` ignores `insertLineBreak`/`insertParagraph`, and
 *     ignores interior newlines on `input` (sending only `ev.data`, dropping
 *     `"\n"` separators and stranding `"\n"` in the textarea).
 *   - Any `"\n"` that reaches the PTY is Ctrl+J (insert newline in Claude Code),
 *     not Enter submit (`"\r"`).
 *   - Sending `"\r"` synchronously in `beforeinput`/`compositionend` overtakes
 *     xterm's deferred composition send (`setTimeout(..., 0)` in
 *     CompositionHelper._finalizeComposition), delivering CR *before* the text.
 *   - Some IMEs emit non-cancelable `beforeinput` — `preventDefault()` is a no-op,
 *     so browser default insertion + xterm's `_inputEvent` would double-send.
 *
 * Strategy:
 *   - Cancelable non-composition `beforeinput`: preventDefault (so the newline
 *     never enters `textarea.value` or fires paired `input` events) and emit
 *     text/CR ourselves, deferring past xterm's pending composition timer when
 *     a composition just ended. Deferral on composition uses ONLY the tracked
 *     open composition (compositionstart..compositionend), never `ev.isComposing`
 *     alone — otherwise an idle event flagged `isComposing` waits forever on a
 *     `compositionend` that never arrives.
 *   - Composition commits: never fight IME composition; strip the trailing
 *     newline(s) from `textarea.value` before xterm's deferred flush reads it so
 *     xterm emits the composed text once (never LF), then emit `"\r"` from a
 *     `setTimeout` queued after xterm's composition timer.
 *   - `term.paste()` clears `textarea.value` (`Clipboard.paste`). Around
 *     `pasteInput` outside composition we preserve and restore `textarea.value`
 *     and selection so a pending keyCode-229 textarea diff does not mistake the
 *     cleared value for a deletion and emit a spurious DEL (`\x7f`).
 *   - Non-cancelable `beforeinput` we handle: emit normalized output and pair it
 *     with suppression of ONLY its expected paired `input` event(s) in a capture
 *     listener on `textarea.parentElement` (which runs before xterm's target
 *     listeners regardless of `stopPropagation`), restoring `textarea.value` to
 *     its pre-insertion value for those paired events only. Suppression ends as
 *     soon as those paired inputs are consumed (or at the latest on the next
 *     `beforeinput` / end of task), so batched genuine text typed right after
 *     Enter in the same task is never swallowed or rolled back.
 *   - Composition can end implicitly WITHOUT `compositionend` (xterm's keydown
 *     handler finalizes and clears the textarea on Enter/Ctrl+C/etc., or an
 *     external toolbar `term.paste()` clears `textarea.value`, or `blur`).
 *     Reconcile our tracked composition state on those paths (never on 229 or
 *     modifier/ordinary IME keydowns) and drop deferred composition flags so
 *     later soft Enters are not deferred forever and later text is not swallowed.
 *     Reconciliation emits nothing itself, so it never double-sends text or CR.
 *
 * Dedup never uses wall-clock cooldowns (which would drop fast repeated Enters):
 * two `beforeinput` Enter events are always two Enters. Only duplicate *browser
 * notifications of the same composition commit* (e.g. `compositionend` with
 * trailing newline plus a same-task `insertLineBreak` beforeinput, or paired
 * `input` events from one non-cancelable `beforeinput`) are coalesced.
 */

export function isMobileEnterInput(
  inputType: string,
  data: string | null
): boolean {
  if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
    return true;
  }
  return inputType === "insertText" && hasLineBreak(data);
}

function hasLineBreak(value: string | null | undefined): value is string {
  return (
    typeof value === "string" &&
    (value.indexOf("\n") !== -1 || value.indexOf("\r") !== -1)
  );
}

function endsWithLineBreak(value: string | null | undefined): boolean {
  return (
    typeof value === "string" && (value.endsWith("\n") || value.endsWith("\r"))
  );
}

function stripOneTrailingLineBreak(value: string): string {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (endsWithLineBreak(value)) return value.slice(0, -1);
  return value;
}

function stripTrailingLineBreaks(value: string): string {
  return value.replace(/[\r\n]+$/, "");
}

function splitTrailingEnter(data: string): { body: string; enter: boolean } {
  if (!endsWithLineBreak(data)) return { body: data, enter: false };
  return { body: stripOneTrailingLineBreak(data), enter: true };
}

/**
 * Sequence of `input` event `data` values Chromium dispatches for the default
 * insertion of one `beforeinput`. The DOM mutation happens once (before any of
 * these `input` events), and Chromium fires one `input` per non-empty segment
 * separated by newline plus `data: null` newline notifications. The browser may
 * report a newline notification with inputType `insertLineBreak` or `insertText`
 * (we match those by `data: null`, never by inputType alone).
 */
function expectedInputDataList(
  inputType: string,
  data: string | null
): Array<string | null> {
  if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
    return [null];
  }
  if (data == null || data.length === 0) return [null];
  const segments = data.replace(/\r\n?/g, "\n").split("\n");
  const out: Array<string | null> = [];
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].length > 0) out.push(segments[i]);
    if (i < segments.length - 1) out.push(null);
  }
  return out.length > 0 ? out : [null];
}

function isNewlineOnlyData(value: string | null): boolean {
  return value == null || value === "\n" || value === "\r" || value === "\r\n";
}

/**
 * Attach the Enter/IME normalizer to xterm's helper textarea.
 * `sendInput` receives text or `"\r"` (CR) per Enter press; `pasteInput` (optional,
 * defaults to `sendInput`) receives multi-line text so callers can route it
 * through `term.paste(...)` (xterm bracketed-paste semantics, which preserve
 * separators). `sharedComposition` (optional) carries open-composition tracking
 * across normalizer detach/reattach cycles (e.g. rotating across the 768px
 * breakpoint mid-composition) while a composition itself stays open. Returns a
 * cleanup function that removes every listener and timer.
 */
export interface MobileCompositionSharedState {
  isComposing: boolean;
  /** Deferred Enter state to restore if the normalizer is rebuilt mid-composition. */
  pendingComposingEnter?: boolean;
  compositionCommitNewline?: boolean;
  /** Flush any pending post-composition actions (e.g. deferred Enter CR) now. */
  flushPendingCommit?: () => void;
}

export function setupMobileEnterKey(
  textarea: HTMLTextAreaElement,
  sendInput: (data: string) => void,
  pasteInput: (text: string) => void = sendInput,
  sharedComposition?: MobileCompositionSharedState
): () => void {
  let disposed = false;
  let isComposing = sharedComposition?.isComposing ?? false;

  // Per-composition-commit tracking. A responsive-mode change can rebuild this
  // normalizer while xterm's composition remains open; restore only flags that
  // belong to that still-open composition.
  let compositionCommitNewline =
    isComposing && (sharedComposition?.compositionCommitNewline ?? false);
  let pendingComposingEnter =
    isComposing && (sharedComposition?.pendingComposingEnter ?? false);
  let compositionEnterHandled = false;

  // Set at compositionend until after xterm's deferred composition timer runs.
  let compositionEndFlushPending = false;
  let stripNewlineUntilFlush = false;
  let postFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const postFlushActions: Array<() => void> = [];

  // Paired input-event suppression for non-cancelable beforeinput insertions we
  // already handled ourselves. Only matches the expected paired `input` events
  // of that single insertion and clears as soon as they are consumed; the timer
  // and next `beforeinput` are backstops so it never leaks into unrelated input.
  let suppression: {
    beforeValue: string;
    selStart: number;
    selEnd: number;
    composing: boolean;
    remainingData: Array<string | null>;
  } | null = null;
  let suppressionTimer: ReturnType<typeof setTimeout> | null = null;

  // Guards our own programmatic writes to textarea.value so the instance value
  // setter hook below only reacts to EXTERNAL JS writes (xterm keydown clearing,
  // external term.paste clearing value) and never to our own newline stripping.
  let internalValueWrite = false;
  let valueHookInstalled = false;

  const setValueAndSelection = (
    value: string,
    selStart?: number,
    selEnd?: number
  ) => {
    if (textarea.value !== value) {
      internalValueWrite = true;
      try {
        textarea.value = value;
      } finally {
        internalValueWrite = false;
      }
    }
    try {
      const start = Math.max(
        0,
        Math.min(selStart ?? value.length, value.length)
      );
      const end = Math.max(
        start,
        Math.min(selEnd ?? value.length, value.length)
      );
      textarea.setSelectionRange(start, end);
    } catch {
      /* ignore selection failures on detached textareas */
    }
  };

  const stripTextareaTrailingNewlines = () => {
    const current = textarea.value;
    const stripped = stripTrailingLineBreaks(current);
    if (stripped !== current) {
      const sel = textarea.selectionStart;
      const nextSel =
        typeof sel === "number"
          ? Math.min(sel, stripped.length)
          : stripped.length;
      setValueAndSelection(stripped, nextSel, nextSel);
    }
  };

  const runPostFlush = () => {
    if (postFlushTimer !== null) {
      clearTimeout(postFlushTimer);
      postFlushTimer = null;
    }
    compositionEndFlushPending = false;
    stripNewlineUntilFlush = false;
    compositionEnterHandled = false;
    compositionCommitNewline = false;
    pendingComposingEnter = false;
    const actions = postFlushActions.splice(0, postFlushActions.length);
    for (const run of actions) run();
  };

  const flushPendingCommit = () => {
    if (!disposed && compositionEndFlushPending) runPostFlush();
  };
  if (sharedComposition) {
    sharedComposition.flushPendingCommit = flushPendingCommit;
  }

  const schedulePostFlush = () => {
    // Registered as a bubble listener on textarea AFTER term.open() attached
    // xterm's own bubble compositionend listener, our timer is queued after
    // xterm's setTimeout(..., 0) flush — guaranteeing text before CR.
    if (postFlushTimer === null) {
      postFlushTimer = setTimeout(runPostFlush, 0);
    }
  };

  const clearSuppression = () => {
    suppression = null;
    if (suppressionTimer !== null) {
      clearTimeout(suppressionTimer);
      suppressionTimer = null;
    }
  };

  const armSuppression = (
    beforeValue: string,
    selStart: number,
    selEnd: number,
    composing: boolean,
    inputType: string,
    data: string | null
  ) => {
    clearSuppression();
    suppression = {
      beforeValue,
      selStart,
      selEnd,
      composing,
      remainingData: expectedInputDataList(inputType, data),
    };
    suppressionTimer = setTimeout(() => {
      suppressionTimer = null;
      suppression = null;
    }, 0);
  };

  const emitTextAndEnter = (body: string, enter: boolean) => {
    if (disposed) return;
    if (body.length > 0) {
      if (hasLineBreak(body)) {
        // Multi-line commit: use xterm's paste/bracketed-paste semantics so
        // interior separators survive instead of being concatenated away.
        // term.paste() clears textarea.value; outside composition (where our
        // cancelable beforeinput already prevented browser insertion, or where
        // non-cancelable paired input suppression restores beforeValue) restore
        // value and selection so a pending keyCode-229 diff sees no deletion.
        if (!isComposing) {
          const savedValue = textarea.value;
          const savedSelStart = textarea.selectionStart;
          const savedSelEnd = textarea.selectionEnd;
          try {
            pasteInput(body);
          } finally {
            if (!disposed) {
              setValueAndSelection(savedValue, savedSelStart, savedSelEnd);
            }
          }
        } else {
          pasteInput(body);
        }
      } else {
        sendInput(body);
      }
    }
    if (enter) sendInput("\r");
  };

  const onCompositionStart = () => {
    isComposing = true;
    if (sharedComposition) sharedComposition.isComposing = true;
    compositionCommitNewline = false;
    pendingComposingEnter = false;
    compositionEnterHandled = false;
  };

  /**
   * Implicit composition termination: xterm (or an external caller) ended or
   * wiped composition without a `compositionend` reaching us. Clear tracked
   * composition and its deferred Enter flags so later Enters/text are handled
   * normally. Emits NOTHING — whoever terminated composition already sent (or
   * intentionally discarded) the text and any CR.
   */
  const reconcileImplicitCompositionEnd = () => {
    if (sharedComposition) sharedComposition.isComposing = false;
    if (!isComposing) return;
    isComposing = false;
    compositionCommitNewline = false;
    pendingComposingEnter = false;
    clearSuppression();
  };

  const NON_COMPOSITION_END_KEY_CODES = new Set([16, 17, 18, 20, 229]);
  const MODIFIER_KEY_NAMES = new Set([
    "Shift",
    "Control",
    "Alt",
    "Meta",
    "CapsLock",
    "AltGraph",
  ]);

  const onKeyDown = (event: Event) => {
    if (disposed || !isComposing) return;
    const ev = event as KeyboardEvent;
    // Never reset on IME key events (229 / Process) or modifier-only keys —
    // matching xterm's CompositionHelper.keydown finalization rules.
    if (
      NON_COMPOSITION_END_KEY_CODES.has(ev.keyCode) ||
      MODIFIER_KEY_NAMES.has(ev.key) ||
      ev.key === "Process" ||
      ev.key === "Unidentified"
    ) {
      return;
    }

    // Bubble listener on textarea: xterm's keydown capture listener (registered
    // during term.open(), before ours) has already finalized its composition
    // (_finalizeComposition(false)) for non-229/non-modifier keys. Reconcile our
    // tracked flags so subsequent soft Enters and text are not stuck. Note xterm
    // calls stopPropagation() (not stopImmediatePropagation()) on the same
    // textarea, which still allows remaining listeners on this node to run.
    reconcileImplicitCompositionEnd();
  };

  const onBlur = () => {
    if (disposed) return;
    reconcileImplicitCompositionEnd();
  };

  const onCompositionEnd = (event: Event) => {
    if (disposed) return;
    const ev = event as CompositionEvent;
    isComposing = false;
    if (sharedComposition) sharedComposition.isComposing = false;

    const commitHasEnter =
      compositionCommitNewline ||
      pendingComposingEnter ||
      endsWithLineBreak(ev.data);

    // xterm's compositionend timer reads textarea.value.substring(start) and
    // emits it verbatim. Strip trailing newline(s) NOW (before any timer runs)
    // so xterm emits only the composed text and never an LF.
    if (commitHasEnter && endsWithLineBreak(textarea.value)) {
      stripTextareaTrailingNewlines();
    }

    compositionEndFlushPending = true;
    if (commitHasEnter) stripNewlineUntilFlush = true;

    if (commitHasEnter && !compositionEnterHandled) {
      postFlushActions.push(() => {
        if (!disposed) sendInput("\r");
      });
      compositionEnterHandled = true;
    }

    compositionCommitNewline = false;
    pendingComposingEnter = false;
    schedulePostFlush();
  };

  const onBeforeInput = (event: Event) => {
    if (disposed) return;
    // A new beforeinput starts a new editing transaction: every input event
    // paired with an earlier non-cancelable beforeinput has already fired, so
    // never let an earlier suppression roll back this transaction's value.
    clearSuppression();

    const ev = event as InputEvent;
    const inputType = ev.inputType;
    const data = ev.data;
    const beforeValue = textarea.value;
    const selStart = textarea.selectionStart;
    const selEnd = textarea.selectionEnd;
    // Deferring for composition requires an actual open tracked composition.
    // ev.isComposing can remain true on events dispatched after compositionend
    // (or on IME Enter without a preceding compositionstart); trusting it there
    // drops Enter while waiting for a compositionend that never comes.
    const composingNow = isComposing;

    if (inputType === "insertCompositionText") {
      if (!endsWithLineBreak(data)) return;
      if (composingNow) {
        // Let composition finish undisturbed (never cancel insertCompositionText
        // mid-composition — it is non-cancelable in Chromium anyway). xterm's
        // compositionend timer sends the composed text after we strip its newline.
        compositionCommitNewline = true;
        armSuppression(beforeValue, selStart, selEnd, true, inputType, data);
        return;
      }
      // Composition already over (or IME sent insertCompositionText outside one):
      // handle below like insertText with newline, without waiting for compositionend.
    } else if (!isMobileEnterInput(inputType, data)) {
      return; // ordinary text, insertFromPaste, deletion, etc. -> leave untouched
    }

    const bareLineBreak =
      inputType === "insertLineBreak" || inputType === "insertParagraph";
    const { body, enter } = bareLineBreak
      ? { body: "", enter: true }
      : splitTrailingEnter(data ?? "");
    if (body.length === 0 && !enter) return;

    // Still in an open tracked composition: defer CR until after xterm's
    // composition flush so text always precedes CR.
    if (composingNow) {
      if (body.length > 0) {
        // Text + newline during composition: let browser insert body into
        // textarea (don't drop text); newline is stripped before xterm reads it.
        compositionCommitNewline = true;
        armSuppression(beforeValue, selStart, selEnd, true, inputType, data);
        return;
      }
      if (ev.cancelable) ev.preventDefault();
      if (!pendingComposingEnter && !compositionEnterHandled) {
        pendingComposingEnter = true;
      }
      compositionCommitNewline = true;
      if (!ev.defaultPrevented) {
        armSuppression(beforeValue, selStart, selEnd, true, inputType, data);
      }
      return;
    }

    // Composition already ended (compositionEndFlushPending may still be true):
    // handle this Enter now rather than deferring to a future compositionend.

    // Duplicate browser notification of an Enter already queued from this
    // composition commit (e.g. compositionend('text\n') then insertLineBreak in
    // the same task). Clean any non-cancelable insertion, but don't send a 2nd CR.
    if (compositionEnterHandled && enter && body.length === 0) {
      if (ev.cancelable) ev.preventDefault();
      if (!ev.defaultPrevented) {
        armSuppression(beforeValue, selStart, selEnd, false, inputType, data);
      }
      return;
    }

    if (ev.cancelable) ev.preventDefault();
    const prevented = ev.defaultPrevented;
    const emit = () => emitTextAndEnter(body, enter);

    if (compositionEndFlushPending) {
      // xterm has a deferred composition send queued from a just-ended
      // composition: run our text/CR after it so CR never overtakes text.
      // If this beforeinput re-delivers the committed text plus newline
      // (e.g. compositionend('konnichiwa') then insertText('konnichiwa\n')
      // with isComposing=true), body is already in textarea.value for xterm's
      // flush — emit only CR so text is neither duplicated nor dropped.
      const bodyCoveredByFlush =
        body.length > 0 && textarea.value.endsWith(body);
      if (bodyCoveredByFlush) {
        if (enter && !compositionEnterHandled) {
          postFlushActions.push(() => {
            if (!disposed) sendInput("\r");
          });
        }
      } else {
        postFlushActions.push(emit);
      }
    } else {
      emit();
    }

    if (!prevented) {
      // Non-cancelable beforeinput: browser will still insert and fire input.
      armSuppression(beforeValue, selStart, selEnd, false, inputType, data);
    }
  };

  // Capture listener on the parent so it runs BEFORE xterm's capture listener on
  // the textarea itself (which was registered first during term.open()). Only
  // active for paired insertions we normalized; all other input events pass.
  const inputListenerTarget: HTMLElement = textarea.parentElement ?? textarea;
  const onInput = (event: Event) => {
    if (disposed) return;
    const ev = event as InputEvent;
    if (ev.target !== textarea) return;
    const inputType = ev.inputType;
    if (
      inputType !== "insertText" &&
      inputType !== "insertLineBreak" &&
      inputType !== "insertParagraph" &&
      inputType !== "insertCompositionText"
    ) {
      return;
    }

    const current = suppression;
    if (current) {
      const head = current.remainingData[0];
      const matchesHead =
        current.remainingData.length > 0 &&
        (head === null
          ? isNewlineOnlyData(ev.data)
          : ev.data === head ||
            (ev.data != null &&
              ev.data.replace(/\r\n?/g, "\n") === `${head}\n`));

      if (matchesHead) {
        current.remainingData.shift();
        ev.stopImmediatePropagation();
        ev.stopPropagation();
        if (current.composing) {
          stripTextareaTrailingNewlines();
        } else {
          setValueAndSelection(
            current.beforeValue,
            current.selStart,
            current.selEnd
          );
        }
        if (current.remainingData.length === 0) clearSuppression();
        return;
      }

      // Does not match the paired default insertion: genuine subsequent input
      // (e.g. batched 'abc' after Enter). Release suppression immediately and
      // let it flow through with no stale textarea rollback.
      clearSuppression();
    }

    if ((isComposing && compositionCommitNewline) || stripNewlineUntilFlush) {
      stripTextareaTrailingNewlines();
      if (inputType === "insertText") {
        // Prevent xterm's _inputEvent from emitting raw data (e.g. "\n" or a
        // duplicate of composition text); xterm's composition timer sends text.
        ev.stopImmediatePropagation();
        ev.stopPropagation();
      }
    }
  };

  // External `term.paste()` (toolbar snippet/compose-mode paste) clears
  // `textarea.value = ''` synchronously via JS without firing beforeinput,
  // input, compositionend, or paste DOM events — so DOM event listeners alone
  // cannot observe it. Intercept JS value writes on THIS textarea instance only
  // (prototype getter/setter still used underneath; native browser editing does
  // not invoke the JS setter, and our own writes set internalValueWrite).
  // An external write of '' while our tracked composition is open means the
  // composition text was wiped implicitly -> reconcile tracked state only.
  const protoDesc = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(textarea),
    "value"
  );
  if (
    protoDesc &&
    protoDesc.configurable &&
    typeof protoDesc.get === "function" &&
    typeof protoDesc.set === "function"
  ) {
    try {
      const protoGet = protoDesc.get;
      const protoSet = protoDesc.set;
      Object.defineProperty(textarea, "value", {
        configurable: true,
        enumerable: protoDesc.enumerable ?? true,
        get() {
          return protoGet.call(textarea) as string;
        },
        set(next: string) {
          protoSet.call(textarea, next);
          if (!internalValueWrite && !disposed && next === "" && isComposing) {
            reconcileImplicitCompositionEnd();
          }
        },
      });
      valueHookInstalled = true;
    } catch {
      valueHookInstalled = false;
    }
  }

  textarea.addEventListener("compositionstart", onCompositionStart, false);
  textarea.addEventListener("compositionend", onCompositionEnd, false);
  textarea.addEventListener("keydown", onKeyDown, false);
  textarea.addEventListener("blur", onBlur, false);
  textarea.addEventListener("beforeinput", onBeforeInput, true);
  inputListenerTarget.addEventListener("input", onInput, true);

  return () => {
    if (disposed) return;
    disposed = true;
    textarea.removeEventListener("compositionstart", onCompositionStart, false);
    textarea.removeEventListener("compositionend", onCompositionEnd, false);
    textarea.removeEventListener("keydown", onKeyDown, false);
    textarea.removeEventListener("blur", onBlur, false);
    textarea.removeEventListener("beforeinput", onBeforeInput, true);
    inputListenerTarget.removeEventListener("input", onInput, true);
    if (valueHookInstalled) {
      try {
        // Remove own accessor property so prototype .value accessor is used again.
        Reflect.deleteProperty(textarea, "value");
      } catch {
        /* ignore */
      }
      valueHookInstalled = false;
    }
    if (postFlushTimer !== null) {
      clearTimeout(postFlushTimer);
      postFlushTimer = null;
    }
    if (sharedComposition) {
      // A soft Enter already observed for an open composition must survive a
      // detach/reattach cycle. Once composition is closed, stale deferred flags
      // must never leak into the next composition.
      sharedComposition.pendingComposingEnter =
        isComposing && pendingComposingEnter;
      sharedComposition.compositionCommitNewline =
        isComposing && compositionCommitNewline;
    }
    if (
      sharedComposition &&
      sharedComposition.flushPendingCommit === flushPendingCommit
    ) {
      sharedComposition.flushPendingCommit = undefined;
    }
    clearSuppression();
    postFlushActions.length = 0;
  };
}
