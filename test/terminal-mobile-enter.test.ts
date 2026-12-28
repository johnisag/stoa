// @vitest-environment jsdom
/**
 * Regression tests for Android soft-keyboard Enter on Claude Code.
 *
 * With `enterkeyhint="send"`, Android IMEs (Gboard/Samsung/etc.) often deliver
 * Enter as `insertLineBreak`/`insertParagraph` beforeinput, `insertText` with
 * `"\n"` / `"hello\n"` / multi-line text, or a composition commit ending in
 * newline (`insertCompositionText` + `compositionend` data `"\n"`/`"text\n"`).
 *
 * Event sequences modeled here were captured in headless Chromium against real
 * @xterm/xterm 6 (beforeinput/input cancelable, isComposing, inputType, `data=null`
 * newline input events, textarea.value timing, and xterm's `setTimeout(..., 0)`
 * deferred composition flush reading `textarea.value`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  isMobileEnterInput,
  setupMobileEnterKey,
} from "@/components/Terminal/hooks/mobile-enter";

/**
 * Minimal but faithful model of xterm 6's public input/textarea pipeline:
 * - target `input` listener (registered before setupMobileEnterKey, like term.open())
 *   handling `insertText` `ev.data` verbatim via `_inputEvent`.
 * - deferred `compositionend` text send via `setTimeout(..., 0)` reading
 *   `textarea.value.substring(start)` at timer time (CompositionHelper).
 * - `keydown` 229 `_handleAnyTextareaChanges` timer diffing (delta vs oldValue).
 */
function installFakeXterm(textarea: HTMLTextAreaElement, out: string[]) {
  let compStart = 0;
  let isComposing = false;
  let keyDownSeen = false;

  textarea.addEventListener(
    "keydown",
    (ev) => {
      keyDownSeen = true;
      // xterm CompositionHelper.keydown: non-229/non-modifier keydown finalizes
      // active composition synchronously (_finalizeComposition(false)) and
      // continues handling the key WITHOUT a compositionend event.
      if (isComposing && ![16, 17, 18, 20, 229].includes(ev.keyCode)) {
        isComposing = false;
        const committed = textarea.value.substring(compStart);
        if (committed) out.push(committed);
      }
      if (ev.keyCode === 13 && !isComposing) {
        textarea.value = "";
        out.push("\r");
        ev.preventDefault();
        return;
      }
      if (ev.ctrlKey && (ev.keyCode === 67 || ev.key === "c") && !isComposing) {
        textarea.value = "";
        out.push("\x03");
        ev.preventDefault();
        return;
      }
      if (ev.keyCode === 27 && !isComposing) {
        out.push("\x1b");
        ev.preventDefault();
        return;
      }
      if (ev.keyCode === 229 && !isComposing) {
        const oldValue = textarea.value;
        setTimeout(() => {
          if (isComposing) return;
          const newValue = textarea.value;
          const diff = newValue.replace(oldValue, "");
          if (newValue.length > oldValue.length) out.push(diff);
          else if (newValue.length < oldValue.length) out.push("\x7f");
          else if (newValue.length === oldValue.length && newValue !== oldValue)
            out.push(newValue);
        }, 0);
      }
    },
    true
  );
  textarea.addEventListener("keyup", () => {
    keyDownSeen = false;
  });
  textarea.addEventListener(
    "compositionstart",
    () => {
      isComposing = true;
      compStart = textarea.value.length;
    },
    false
  );
  textarea.addEventListener(
    "compositionend",
    () => {
      isComposing = false;
      const start = compStart;
      setTimeout(() => {
        const text = textarea.value.substring(start);
        if (text.length > 0) out.push(text);
      }, 0);
    },
    false
  );
  textarea.addEventListener(
    "input",
    (ev) => {
      const ie = ev as InputEvent;
      if (
        ie.data &&
        ie.inputType === "insertText" &&
        (!ie.composed || !keyDownSeen)
      ) {
        out.push(ie.data);
        ev.preventDefault();
      }
    },
    true
  );

  return {
    isComposing: () => isComposing,
  };
}

function fireBeforeInput(
  el: HTMLTextAreaElement,
  inputType: string,
  data: string | null = null,
  opts: { cancelable?: boolean; isComposing?: boolean } = {}
): InputEvent {
  const ev = new InputEvent("beforeinput", {
    inputType,
    data,
    bubbles: true,
    composed: true,
    cancelable: opts.cancelable ?? true,
    isComposing: opts.isComposing ?? false,
  });
  el.dispatchEvent(ev);
  return ev;
}

/**
 * Simulate a native Chromium beforeinput that was NOT canceled by our handler:
 * default insertion into textarea.value followed by the paired `input` events
 * Chromium actually fires (captured via CDP: newline input events often have
 * `data: null`, and `Input.insertText('hello\n')` emits an `insertText` `input`
 * for `'hello'` plus a newline `input` with `data=null`).
 */
function applyBrowserDefaultInsertion(
  el: HTMLTextAreaElement,
  inputType: string,
  data: string | null
): void {
  const start = el.selectionStart;
  const end = el.selectionEnd;
  if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
    const insert = "\n";
    el.value = el.value.slice(0, start) + insert + el.value.slice(end);
    el.setSelectionRange(start + 1, start + 1);
    el.dispatchEvent(
      new InputEvent("input", {
        inputType,
        data: null,
        bubbles: true,
        cancelable: false,
        composed: true,
      })
    );
    return;
  }
  if (data === null) return;
  el.value = el.value.slice(0, start) + data + el.value.slice(end);
  el.setSelectionRange(start + data.length, start + data.length);
  if (inputType === "insertText" && data.includes("\n")) {
    for (const segment of data.split(/\r?\n/)) {
      if (segment) {
        el.dispatchEvent(
          new InputEvent("input", {
            inputType: "insertText",
            data: segment,
            bubbles: true,
            cancelable: false,
            composed: true,
          })
        );
      }
      el.dispatchEvent(
        new InputEvent("input", {
          inputType: "insertText",
          data: null,
          bubbles: true,
          cancelable: false,
          composed: true,
        })
      );
    }
  } else {
    el.dispatchEvent(
      new InputEvent("input", {
        inputType,
        data,
        bubbles: true,
        cancelable: false,
        composed: true,
      })
    );
  }
}

function fireNativeLikeBeforeInput(
  el: HTMLTextAreaElement,
  inputType: string,
  data: string | null,
  opts: { cancelable?: boolean; isComposing?: boolean } = {}
) {
  const ev = fireBeforeInput(el, inputType, data, opts);
  if (!ev.defaultPrevented) applyBrowserDefaultInsertion(el, inputType, data);
  return ev;
}

function makeTextarea(): HTMLTextAreaElement {
  const ta = document.createElement("textarea");
  document.body.appendChild(ta);
  return ta;
}

describe("isMobileEnterInput — pure classification", () => {
  it("recognizes IME line-break and newline text commits as Enter/newline input", () => {
    expect(isMobileEnterInput("insertLineBreak", null)).toBe(true);
    expect(isMobileEnterInput("insertParagraph", null)).toBe(true);
    expect(isMobileEnterInput("insertText", "\n")).toBe(true);
    expect(isMobileEnterInput("insertText", "\r")).toBe(true);
    expect(isMobileEnterInput("insertText", "\r\n")).toBe(true);
    expect(isMobileEnterInput("insertText", "hello\n")).toBe(true);
    expect(isMobileEnterInput("insertText", "line1\nline2")).toBe(true);
  });

  it("leaves ordinary text, paste, deletions, and composition updates alone", () => {
    expect(isMobileEnterInput("insertText", "a")).toBe(false);
    expect(isMobileEnterInput("insertText", null)).toBe(false);
    expect(isMobileEnterInput("insertFromPaste", "\n")).toBe(false);
    expect(isMobileEnterInput("insertFromPaste", "line1\nline2")).toBe(false);
    expect(isMobileEnterInput("deleteContentBackward", null)).toBe(false);
    expect(isMobileEnterInput("insertCompositionText", "a")).toBe(false);
    expect(isMobileEnterInput("insertCompositionText", "\n")).toBe(false);
  });
});

describe("setupMobileEnterKey — beforeinput wiring", () => {
  let textarea: HTMLTextAreaElement;
  let cleanups: Array<() => void>;

  beforeEach(() => {
    textarea = makeTextarea();
    cleanups = [];
  });

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    textarea.remove();
    vi.useRealTimers();
  });

  const setup = (
    onData: (data: string) => void,
    onPaste?: (text: string) => void
  ) => {
    const cleanup = onPaste
      ? setupMobileEnterKey(textarea, onData, onPaste)
      : setupMobileEnterKey(textarea, onData);
    cleanups.push(cleanup);
    return cleanup;
  };

  it("sends \\r once for insertLineBreak and prevents stray newline insertion", () => {
    const onData = vi.fn();
    setup(onData);

    const ev = fireBeforeInput(textarea, "insertLineBreak");

    expect(ev.defaultPrevented).toBe(true);
    expect(onData).toHaveBeenCalledTimes(1);
    expect(onData).toHaveBeenCalledWith("\r");
    expect(textarea.value).toBe("");
  });

  it("converts newline insertText commits to \\r without double-sending on keydown Enter", () => {
    const onData = vi.fn();
    setup(onData);

    expect(fireBeforeInput(textarea, "insertText", "\n").defaultPrevented).toBe(
      true
    );
    expect(onData).toHaveBeenCalledTimes(1);
    expect(onData).toHaveBeenLastCalledWith("\r");

    // Normal keydown Enter (keyCode 13) is preventDefault-ed by xterm so
    // beforeinput never fires — ordinary text beforeinput is untouched.
    const letter = fireBeforeInput(textarea, "insertText", "a");
    expect(letter.defaultPrevented).toBe(false);
    expect(onData).toHaveBeenCalledTimes(1);

    // Paste newline is untouched (goes through xterm's bracketed paste).
    const pasteEv = fireBeforeInput(textarea, "insertFromPaste", "x\ny");
    expect(pasteEv.defaultPrevented).toBe(false);
    expect(onData).toHaveBeenCalledTimes(1);
  });

  it("handles cancelable newline beforeinput while IME is still composing (isComposing=true) by deferring CR until after composition text flush", () => {
    vi.useFakeTimers();
    const out: string[] = [];
    installFakeXterm(textarea, out);
    const onData = vi.fn((d: string) => out.push(d));
    setup(onData);

    textarea.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "", bubbles: true })
    );
    textarea.value = "konnichiwa";
    textarea.setSelectionRange(10, 10);
    textarea.dispatchEvent(
      new CompositionEvent("compositionupdate", {
        data: "konnichiwa",
        bubbles: true,
      })
    );
    vi.advanceTimersByTime(5); // let xterm compositionPosition.end update run

    // IME delivers insertLineBreak with isComposing=true without a preceding compositionend.
    const ev = fireBeforeInput(textarea, "insertLineBreak", null, {
      isComposing: true,
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(textarea.value).toBe("konnichiwa");

    // CR must NOT fire before xterm's deferred composition text.
    expect(out).not.toContain("\r");
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", {
        data: "konnichiwa",
        bubbles: true,
      })
    );
    vi.runAllTimers();

    expect(out.join("")).toBe("konnichiwa\r");
    expect(out[out.length - 1]).toBe("\r");
  });

  it("preserves a deferred soft Enter across normalizer rebuilds while composition stays open", () => {
    vi.useFakeTimers();
    const out: string[] = [];
    installFakeXterm(textarea, out);
    const shared = { isComposing: false };
    const onData = (data: string) => out.push(data);
    const firstCleanup = setupMobileEnterKey(textarea, onData, onData, shared);
    cleanups.push(firstCleanup);

    textarea.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "", bubbles: true })
    );
    textarea.value = "konnichiwa";
    textarea.setSelectionRange(10, 10);
    textarea.dispatchEvent(
      new CompositionEvent("compositionupdate", {
        data: "konnichiwa",
        bubbles: true,
      })
    );
    vi.advanceTimersByTime(5);

    expect(
      fireBeforeInput(textarea, "insertLineBreak", null, {
        isComposing: true,
      }).defaultPrevented
    ).toBe(true);
    firstCleanup();
    cleanups.push(setupMobileEnterKey(textarea, onData, onData, shared));

    // Rebuilding listeners must neither commit preedit nor lose the queued CR.
    expect(out).toEqual([]);
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", {
        data: "konnichiwa",
        bubbles: true,
      })
    );
    vi.runAllTimers();
    expect(out).toEqual(["konnichiwa", "\r"]);

    expect(fireBeforeInput(textarea, "insertLineBreak").defaultPrevented).toBe(
      true
    );
    expect(out).toEqual(["konnichiwa", "\r", "\r"]);
  });

  it("discards deferred Enter flags when composition closed while detached", () => {
    const shared = {
      isComposing: false,
      pendingComposingEnter: true,
      compositionCommitNewline: true,
    };
    const onData = vi.fn();
    cleanups.push(setupMobileEnterKey(textarea, onData, onData, shared));

    textarea.value = "next";
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "next", bubbles: true })
    );
    expect(onData).not.toHaveBeenCalled();
  });

  it("emits text then CR for cancelable insertText with trailing newline ('hello\\n')", () => {
    const onData = vi.fn();
    const onPaste = vi.fn();
    setup(onData, onPaste);

    const ev = fireBeforeInput(textarea, "insertText", "hello\n");

    expect(ev.defaultPrevented).toBe(true);
    expect(onData.mock.calls.map((c) => c[0])).toEqual(["hello", "\r"]);
    expect(onPaste).not.toHaveBeenCalled();
    expect(textarea.value).toBe("");
  });

  it("preserves multi-line insertText ('line1\\nline2') separators via pasteInput instead of concatenating", () => {
    const onData = vi.fn();
    const onPaste = vi.fn();
    setup(onData, onPaste);

    const ev = fireBeforeInput(textarea, "insertText", "line1\nline2");

    expect(ev.defaultPrevented).toBe(true);
    expect(onPaste).toHaveBeenCalledTimes(1);
    expect(onPaste).toHaveBeenCalledWith("line1\nline2");
    expect(onData).not.toHaveBeenCalled(); // no trailing newline -> no Enter CR
    expect(textarea.value).toBe("");
  });

  it("preserves interior separators and still emits Enter CR when multi-line insertText ends in newline ('line1\\nline2\\n')", () => {
    const onData = vi.fn();
    const onPaste = vi.fn();
    setup(onData, onPaste);

    const ev = fireBeforeInput(textarea, "insertText", "line1\nline2\n");

    expect(ev.defaultPrevented).toBe(true);
    expect(onPaste).toHaveBeenCalledWith("line1\nline2");
    expect(onData.mock.calls.map((c) => c[0])).toEqual(["\r"]);
    expect(textarea.value).toBe("");
  });

  it("keeps multi-line separators even when optional pasteInput callback is omitted", () => {
    const onData = vi.fn();
    setup(onData);

    fireBeforeInput(textarea, "insertText", "line1\nline2");
    expect(onData).toHaveBeenCalledWith("line1\nline2");
    expect(onData).not.toHaveBeenCalledWith("line1line2");
  });

  it("keeps insertFromPaste excluded from Enter normalization", () => {
    const onData = vi.fn();
    const onPaste = vi.fn();
    setup(onData, onPaste);

    for (const data of ["\n", "line1\nline2", "x\n"]) {
      const ev = fireBeforeInput(textarea, "insertFromPaste", data);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(onData).not.toHaveBeenCalled();
    expect(onPaste).not.toHaveBeenCalled();
  });
});

describe("setupMobileEnterKey — composition commits ending in newline (Chromium sequences)", () => {
  let textarea: HTMLTextAreaElement;
  let out: string[];
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    textarea = makeTextarea();
    out = [];
    installFakeXterm(textarea, out);
    cleanup = undefined;
  });

  afterEach(() => {
    cleanup?.();
    textarea.remove();
    vi.useRealTimers();
  });

  const startComposition = (initial: string) => {
    textarea.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "", bubbles: true })
    );
    if (initial) {
      textarea.value = initial;
      textarea.setSelectionRange(initial.length, initial.length);
      textarea.dispatchEvent(
        new CompositionEvent("compositionupdate", {
          data: initial,
          bubbles: true,
        })
      );
    }
    vi.advanceTimersByTime(5);
  };

  it("handles non-cancelable insertCompositionText '\\n' + compositionend('\\n') (CDP Input.insertText('\\n') while composing) -> CR only, never LF", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposition("konnichiwa");
    // Chromium CDP 1a: Input.insertText('\n') replaces the active composition
    // range so textarea.value becomes '\n' before compositionend.
    textarea.setSelectionRange(0, 10);

    fireNativeLikeBeforeInput(textarea, "insertCompositionText", "\n", {
      cancelable: false,
      isComposing: true,
    });
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "\n", bubbles: true })
    );
    vi.runAllTimers();

    const joined = out.join("");
    expect(joined).toBe("\r");
    expect(joined).not.toContain("\n");
    expect(textarea.value).not.toContain("\n");
  });

  it("handles insertCompositionText + compositionend('text\\n') ('konnichiwa\\n') -> composed text first then CR '\\r'", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposition("konnichiwa");
    // Captured Chromium 1b sequence: at beforeinput textarea is still
    // 'konnichiwa'; browser default then commits 'konnichiwa\n' into it.
    textarea.setSelectionRange(0, 10);

    fireNativeLikeBeforeInput(
      textarea,
      "insertCompositionText",
      "konnichiwa\n",
      {
        cancelable: false,
        isComposing: true,
      }
    );
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", {
        data: "konnichiwa\n",
        bubbles: true,
      })
    );
    vi.runAllTimers();

    expect(out).toEqual(["konnichiwa", "\r"]);
    expect(textarea.value).toBe("konnichiwa");
  });

  it("handles compositionend data '\\n' and 'text\\n' without an earlier insertCompositionText newline", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposition("hello");
    textarea.value = "hello\n";

    textarea.dispatchEvent(
      new CompositionEvent("compositionend", {
        data: "hello\n",
        bubbles: true,
      })
    );
    vi.runAllTimers();

    expect(out).toEqual(["hello", "\r"]);

    out.length = 0;
    textarea.value = "\n";
    textarea.setSelectionRange(1, 1);
    startComposition("");
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "\n", bubbles: true })
    );
    vi.runAllTimers();
    expect(out).toEqual(["\r"]);
  });

  it("defers CR past xterm's composition finalization timer for same-task compositionend + beforeinput insertLineBreak", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposition("konnichiwa");

    // Same task: compositionend('konnichiwa') immediately followed by cancelable
    // beforeinput insertLineBreak (endComposition() then line-break action).
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", {
        data: "konnichiwa",
        bubbles: true,
      })
    );
    const bi = fireBeforeInput(textarea, "insertLineBreak");

    // CR is deferred — not overtaking xterm's deferred composition text.
    expect(bi.defaultPrevented).toBe(true);
    expect(out).toEqual([]);
    vi.runAllTimers();

    expect(out).toEqual(["konnichiwa", "\r"]);
    expect(textarea.value).toBe("konnichiwa");
  });

  it("keeps ordering text -> CR when same-task beforeinput after compositionend is non-cancelable insertText '\\n'", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposition("konnichiwa");

    textarea.dispatchEvent(
      new CompositionEvent("compositionend", {
        data: "konnichiwa",
        bubbles: true,
      })
    );
    fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
      cancelable: false,
    });
    vi.runAllTimers();

    expect(out).toEqual(["konnichiwa", "\r"]);
    expect(textarea.value).toBe("konnichiwa"); // '\n' insertion rolled back
  });

  it("handles insertCompositionText with trailing newline after composition already ended (isComposing=false)", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    fireNativeLikeBeforeInput(textarea, "insertCompositionText", "world\n", {
      cancelable: false,
      isComposing: false,
    });
    vi.runAllTimers();

    expect(out).toEqual(["world", "\r"]);
    expect(textarea.value).toBe("");
  });
});

describe("setupMobileEnterKey — non-cancelable beforeinput fallback & suppression", () => {
  let textarea: HTMLTextAreaElement;
  let out: string[];
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    textarea = makeTextarea();
    out = [];
    installFakeXterm(textarea, out);
    cleanup = undefined;
  });

  afterEach(() => {
    cleanup?.();
    textarea.remove();
    vi.useRealTimers();
  });

  it("non-cancelable beforeinput insertText '\\n' sends CR once, never CR+LF, and clears textarea residue", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    const bi = fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
      cancelable: false,
    });
    expect(bi.cancelable).toBe(false);
    expect(bi.defaultPrevented).toBe(false); // non-cancelable: preventDefault is no-op
    vi.runAllTimers();

    expect(out).toEqual(["\r"]);
    expect(out).not.toContain("\n");
    expect(textarea.value).toBe("");
  });

  it("suppresses ALL paired input events of a non-cancelable 'hello\\n' insertion (multi-input Chromium sequence)", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    fireNativeLikeBeforeInput(textarea, "insertText", "hello\n", {
      cancelable: false,
    });
    vi.runAllTimers();

    expect(out).toEqual(["hello", "\r"]); // not ['hello', 'hello', ...] and no LF
    expect(textarea.value).toBe("");
  });

  it("cleans newline residue for non-cancelable insertLineBreak whose paired input has data=null", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    fireNativeLikeBeforeInput(textarea, "insertLineBreak", null, {
      cancelable: false,
    });
    vi.runAllTimers();

    expect(out).toEqual(["\r"]);
    expect(textarea.value).toBe("");
  });

  it("preserves multi-line non-cancelable insertText via pasteInput without concatenating or leaving residue", () => {
    const pasted: string[] = [];
    cleanup = setupMobileEnterKey(
      textarea,
      (d) => out.push(d),
      (t) => {
        pasted.push(t);
        out.push(`PASTE(${t})`);
      }
    );

    fireNativeLikeBeforeInput(textarea, "insertText", "line1\nline2", {
      cancelable: false,
    });
    vi.runAllTimers();

    expect(pasted).toEqual(["line1\nline2"]);
    expect(out).toEqual(["PASTE(line1\nline2)"]);
    expect(textarea.value).toBe("");
  });

  it("does not suppress unrelated input events (paste or typing in a later task)", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
      cancelable: false,
    });
    // Same task but insertFromPaste is never touched by suppression.
    const pasteIn = new InputEvent("input", {
      inputType: "insertFromPaste",
      data: "pasted",
      bubbles: true,
      cancelable: false,
      composed: true,
    });
    textarea.value = "pasted";
    textarea.dispatchEvent(pasteIn);
    expect(pasteIn.cancelBubble).toBe(false);
    vi.runAllTimers();

    // Later task: normal insertText input flows to xterm's handler again.
    textarea.value = "a";
    textarea.dispatchEvent(
      new InputEvent("input", {
        inputType: "insertText",
        data: "a",
        bubbles: true,
        cancelable: false,
        composed: true,
      })
    );
    vi.runAllTimers();

    expect(out).toEqual(["\r", "a"]);
  });

  it("does not break subsequent keyCode 229 textarea diffing (no DEL, no stray LF, no swallowed char)", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    // Android keyCode 229 keydown arms xterm's diff timer, then non-cancelable newline.
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Unidentified",
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      })
    );
    fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
      cancelable: false,
    });
    vi.runAllTimers();
    expect(out).toEqual(["\r"]);
    expect(textarea.value).toBe("");

    // Next keystroke via keyCode 229 diffing types 'x'.
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Unidentified",
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      })
    );
    textarea.value = textarea.value + "x";
    vi.runAllTimers();

    expect(out).toEqual(["\r", "x"]); // never "\x7f" (DEL) or extra "\n"
    expect(textarea.value).toBe("x");
  });
});

describe("setupMobileEnterKey — dedup without dropping legitimate repeated Enters", () => {
  let textarea: HTMLTextAreaElement;
  let out: string[];
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    textarea = makeTextarea();
    out = [];
    installFakeXterm(textarea, out);
    cleanup = undefined;
  });

  afterEach(() => {
    cleanup?.();
    textarea.remove();
    vi.useRealTimers();
  });

  it("sends two CRs for two rapid cancelable Enters in the same task and across tasks", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    fireBeforeInput(textarea, "insertLineBreak");
    fireBeforeInput(textarea, "insertLineBreak");
    expect(out).toEqual(["\r", "\r"]);

    vi.runAllTimers();
    out.length = 0;
    fireBeforeInput(textarea, "insertParagraph");
    fireBeforeInput(textarea, "insertText", "\n");
    expect(out).toEqual(["\r", "\r"]);
  });

  it("sends two CRs for two rapid non-cancelable Enters without dropping the second", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
      cancelable: false,
    });
    fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
      cancelable: false,
    });
    vi.runAllTimers();

    expect(out).toEqual(["\r", "\r"]);
    expect(textarea.value).toBe("");
  });

  it("dedups compositionend('text\\n') + same-task insertLineBreak into ONE Enter (cancelable or not)", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    for (const cancelable of [true, false]) {
      out.length = 0;
      textarea.value = "";
      textarea.setSelectionRange(0, 0);
      textarea.dispatchEvent(
        new CompositionEvent("compositionstart", { data: "", bubbles: true })
      );
      textarea.value = "text";
      textarea.setSelectionRange(4, 4);
      vi.advanceTimersByTime(5);
      textarea.value = "text\n";
      textarea.dispatchEvent(
        new CompositionEvent("compositionend", {
          data: "text\n",
          bubbles: true,
        })
      );
      fireNativeLikeBeforeInput(textarea, "insertLineBreak", null, {
        cancelable,
      });
      vi.runAllTimers();

      expect(out).toEqual(["text", "\r"]); // exactly ONE Enter, after text
      expect(textarea.value).not.toContain("\n");
    }
  });

  it("re-arms cleanly after composition Enter so the next Enter press is not deduped", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

    textarea.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "", bubbles: true })
    );
    textarea.value = "hi\n";
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "hi\n", bubbles: true })
    );
    vi.runAllTimers();
    expect(out).toEqual(["hi", "\r"]);

    out.length = 0;
    // Next physical Enter happens in a later task — must still send CR.
    fireBeforeInput(textarea, "insertLineBreak");
    expect(out).toEqual(["\r"]);
  });
});

describe("setupMobileEnterKey — cleanup and timer/listener hygiene", () => {
  let textarea: HTMLTextAreaElement;

  beforeEach(() => {
    textarea = makeTextarea();
  });

  afterEach(() => {
    textarea.remove();
    vi.useRealTimers();
  });

  it("removes all listeners on cleanup so later events are completely untouched", () => {
    vi.useFakeTimers();
    const onData = vi.fn();
    const cleanup = setupMobileEnterKey(textarea, onData);
    cleanup();
    cleanup(); // idempotent

    const bi = fireBeforeInput(textarea, "insertLineBreak");
    expect(bi.defaultPrevented).toBe(false);
    fireNativeLikeBeforeInput(textarea, "insertText", "abc\n", {
      cancelable: false,
    });
    vi.runAllTimers();

    expect(onData).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels pending deferred CR and suppression timers on cleanup (no post-unmount input)", () => {
    vi.useFakeTimers();
    const onData = vi.fn();
    const cleanup = setupMobileEnterKey(textarea, onData);

    // Queue a deferred CR via compositionend newline.
    textarea.value = "queued\n";
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", {
        data: "queued\n",
        bubbles: true,
      })
    );
    // And an armed non-cancelable suppression window.
    fireBeforeInput(textarea, "insertText", "\n", { cancelable: false });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    const timersBeforeCleanup = vi.getTimerCount();
    cleanup();

    // Both timers owned by setupMobileEnterKey (postFlushTimer + suppressionTimer)
    // are cleared; jsdom's own internal DOM event timer is untouched.
    expect(vi.getTimerCount()).toBe(timersBeforeCleanup - 2);
    vi.runAllTimers();
    expect(onData).not.toHaveBeenCalledWith("\r");
  });
});

describe("setupMobileEnterKey — reviewer regressions: paste/229, composition flag, paired suppression", () => {
  let textarea: HTMLTextAreaElement;
  let out: string[];
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    textarea = makeTextarea();
    out = [];
    installFakeXterm(textarea, out);
    cleanup = undefined;
  });

  afterEach(() => {
    cleanup?.();
    textarea.remove();
    vi.useRealTimers();
  });

  const fire229Keydown = () => {
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Unidentified",
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      })
    );
  };

  describe("1) multi-line insertText via pasteInput preserves value/selection for pending 229 diff", () => {
    it("preexisting 'abc' + 229 keydown + cancelable 'line1\\nline2\\n' emits exact chars with no DEL and no duplicate 'abc'", () => {
      // Model term.paste (xterm Clipboard.paste): sends prepared text and sets
      // textarea.value = '' (the exact side effect that used to cause DEL).
      const onData = (d: string) => out.push(d);
      const pasteLikeXterm = (text: string) => {
        out.push(text.replace(/\r?\n/g, "\r"));
        textarea.value = "";
      };
      cleanup = setupMobileEnterKey(textarea, onData, pasteLikeXterm);

      textarea.value = "abc";
      textarea.setSelectionRange(3, 3);
      fire229Keydown(); // arms xterm's oldValue='abc' diff timer in this task

      const bi = fireBeforeInput(textarea, "insertText", "line1\nline2\n", {
        cancelable: true,
      });
      expect(bi.defaultPrevented).toBe(true);
      // Value & selection restored synchronously after pasteInput.
      expect(textarea.value).toBe("abc");
      expect(textarea.selectionStart).toBe(3);
      expect(textarea.selectionEnd).toBe(3);

      vi.runAllTimers();

      const joined = out.join("");
      expect(Array.from(joined)).toEqual([
        "l",
        "i",
        "n",
        "e",
        "1",
        "\r",
        "l",
        "i",
        "n",
        "e",
        "2",
        "\r",
      ]);
      expect(joined).not.toContain("\x7f");
      expect(joined).not.toContain("\n");
      expect(joined).not.toContain("abc"); // preexisting value never re-sent
      expect(textarea.value).toBe("abc");
      expect(textarea.selectionStart).toBe(3);
    });

    it("multi-line insertText without trailing newline ('line1\\nline2') also leaves 229 diff silent", () => {
      const pasteLikeXterm = vi.fn((text: string) => {
        out.push(text.replace(/\r?\n/g, "\r"));
        textarea.value = "";
      });
      cleanup = setupMobileEnterKey(
        textarea,
        (d) => out.push(d),
        pasteLikeXterm
      );

      textarea.value = "abc";
      textarea.setSelectionRange(3, 3);
      fire229Keydown();
      fireBeforeInput(textarea, "insertText", "line1\nline2", {
        cancelable: true,
      });
      vi.runAllTimers();

      expect(pasteLikeXterm).toHaveBeenCalledTimes(1);
      expect(pasteLikeXterm).toHaveBeenCalledWith("line1\nline2");
      expect(out.join("")).toBe("line1\rline2");
      expect(out.join("")).not.toContain("\x7f");
      expect(textarea.value).toBe("abc");
      expect(textarea.selectionStart).toBe(3);
    });

    it("non-cancelable multi-line after 229 keydown suppresses paired inputs and restores value without DEL", () => {
      const pasteLikeXterm = (text: string) => {
        out.push(text.replace(/\r?\n/g, "\r"));
        textarea.value = "";
      };
      cleanup = setupMobileEnterKey(
        textarea,
        (d) => out.push(d),
        pasteLikeXterm
      );

      textarea.value = "abc";
      textarea.setSelectionRange(3, 3);
      fire229Keydown();
      fireNativeLikeBeforeInput(textarea, "insertText", "line1\nline2\n", {
        cancelable: false,
      });
      vi.runAllTimers();

      expect(out.join("")).toBe("line1\rline2\r");
      expect(out.join("")).not.toContain("\x7f");
      expect(textarea.value).toBe("abc");
    });
  });

  describe("2) composition deferral requires tracked open composition, not ev.isComposing", () => {
    it("idle cancelable insertLineBreak with isComposing=true (no compositionstart) sends CR immediately, not on future compositionend", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      const bi = fireBeforeInput(textarea, "insertLineBreak", null, {
        cancelable: true,
        isComposing: true,
      });

      expect(bi.defaultPrevented).toBe(true);
      expect(out).toEqual(["\r"]); // synchronous, never waits for compositionend
      vi.runAllTimers(); // no compositionend ever arrives
      expect(out).toEqual(["\r"]);
      expect(textarea.value).toBe("");
    });

    it("idle cancelable insertParagraph / insertText('\\n') with isComposing=true each emit CR without waiting", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      fireBeforeInput(textarea, "insertParagraph", null, {
        cancelable: true,
        isComposing: true,
      });
      fireBeforeInput(textarea, "insertText", "\n", {
        cancelable: true,
        isComposing: true,
      });
      expect(out).toEqual(["\r", "\r"]);
      vi.runAllTimers();
      expect(out).toEqual(["\r", "\r"]);
    });

    it("idle non-cancelable insertLineBreak with isComposing=true sends CR and leaves no LF residue", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      fireNativeLikeBeforeInput(textarea, "insertLineBreak", null, {
        cancelable: false,
        isComposing: true,
      });
      vi.runAllTimers();

      expect(out).toEqual(["\r"]);
      expect(textarea.value).toBe("");
    });

    it("idle insertText 'hello\\n' with isComposing=true emits 'hello' then CR without compositionend", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      fireBeforeInput(textarea, "insertText", "hello\n", {
        cancelable: true,
        isComposing: true,
      });
      vi.runAllTimers();

      expect(out).toEqual(["hello", "\r"]);
      expect(textarea.value).toBe("");
    });

    it("insertCompositionText newline with isComposing=true when composition already ended does not defer on future compositionend", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      // compositionend already fired in an earlier task -> tracked composition closed.
      textarea.dispatchEvent(
        new CompositionEvent("compositionstart", { data: "", bubbles: true })
      );
      textarea.dispatchEvent(
        new CompositionEvent("compositionend", { data: "old", bubbles: true })
      );
      vi.runAllTimers();
      out.length = 0;
      textarea.value = "";
      textarea.setSelectionRange(0, 0);

      fireBeforeInput(textarea, "insertCompositionText", "world\n", {
        cancelable: true,
        isComposing: true,
      });
      vi.runAllTimers(); // NO further compositionend dispatched

      expect(out.join("")).toBe("world\r");
      expect(out.join("")).not.toContain("\n");
    });

    it("compositionend('konnichiwa') + same-task insertText('konnichiwa\\n') isComposing=true -> text once then CR (cancelable)", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      textarea.dispatchEvent(
        new CompositionEvent("compositionstart", { data: "", bubbles: true })
      );
      textarea.value = "konnichiwa";
      textarea.setSelectionRange(10, 10);
      textarea.dispatchEvent(
        new CompositionEvent("compositionupdate", {
          data: "konnichiwa",
          bubbles: true,
        })
      );
      vi.advanceTimersByTime(5);
      textarea.dispatchEvent(
        new CompositionEvent("compositionend", {
          data: "konnichiwa",
          bubbles: true,
        })
      );

      const bi = fireBeforeInput(textarea, "insertText", "konnichiwa\n", {
        cancelable: true,
        isComposing: true,
      });
      expect(bi.defaultPrevented).toBe(true);
      expect(out).toEqual([]); // xterm's composition flush has not run yet

      vi.runAllTimers();

      expect(out).toEqual(["konnichiwa", "\r"]);
      expect(out.join("")).toBe("konnichiwa\r");
      expect(textarea.value).toBe("konnichiwa");

      // Next physical Enter in a later task is NOT deduped.
      fireBeforeInput(textarea, "insertLineBreak", null, { cancelable: true });
      expect(out.join("")).toBe("konnichiwa\r\r");
    });

    it("compositionend('konnichiwa') + same-task non-cancelable insertText('konnichiwa\\n') isComposing=true -> text once then CR", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      textarea.dispatchEvent(
        new CompositionEvent("compositionstart", { data: "", bubbles: true })
      );
      textarea.value = "konnichiwa";
      textarea.setSelectionRange(10, 10);
      textarea.dispatchEvent(
        new CompositionEvent("compositionupdate", {
          data: "konnichiwa",
          bubbles: true,
        })
      );
      vi.advanceTimersByTime(5);
      textarea.dispatchEvent(
        new CompositionEvent("compositionend", {
          data: "konnichiwa",
          bubbles: true,
        })
      );

      fireNativeLikeBeforeInput(textarea, "insertText", "konnichiwa\n", {
        cancelable: false,
        isComposing: true,
      });
      vi.runAllTimers();

      expect(out.join("")).toBe("konnichiwa\r");
      expect(textarea.value).toBe("konnichiwa");
    });

    it("compositionend('konnichiwa\\n') + same-task insertText('konnichiwa\\n') isComposing=true still yields ONE text and ONE CR", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      textarea.dispatchEvent(
        new CompositionEvent("compositionstart", { data: "", bubbles: true })
      );
      textarea.value = "konnichiwa\n";
      textarea.setSelectionRange(11, 11);
      textarea.dispatchEvent(
        new CompositionEvent("compositionend", {
          data: "konnichiwa\n",
          bubbles: true,
        })
      );

      fireBeforeInput(textarea, "insertText", "konnichiwa\n", {
        cancelable: true,
        isComposing: true,
      });
      vi.runAllTimers();

      expect(out.join("")).toBe("konnichiwa\r");
      expect(textarea.value).toBe("konnichiwa");
    });
  });

  describe("3) non-cancelable suppression matches only paired inputs, never rolls back batched text", () => {
    const fireBatchedAbcViaBeforeInput = () => {
      fireNativeLikeBeforeInput(textarea, "insertText", "abc", {
        cancelable: true,
      });
    };

    it("non-cancelable Enter then same-task batched 'abc' emits '\\rabc' and leaves textarea.value='abc' (no stale rollback)", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
        cancelable: false,
      });
      fireBatchedAbcViaBeforeInput();
      vi.runAllTimers();

      expect(out.join("")).toBe("\rabc");
      expect(textarea.value).toBe("abc");
    });

    it("non-cancelable insertLineBreak then same-task raw batched input events 'a','b','c' all pass in order", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      fireNativeLikeBeforeInput(textarea, "insertLineBreak", null, {
        cancelable: false,
      });
      for (const ch of ["a", "b", "c"]) {
        const start = textarea.selectionStart;
        textarea.value =
          textarea.value.slice(0, start) +
          ch +
          textarea.value.slice(textarea.selectionEnd);
        textarea.setSelectionRange(start + 1, start + 1);
        textarea.dispatchEvent(
          new InputEvent("input", {
            inputType: "insertText",
            data: ch,
            bubbles: true,
            cancelable: false,
            composed: true,
          })
        );
      }
      vi.runAllTimers();

      expect(out).toEqual(["\r", "a", "b", "c"]);
      expect(textarea.value).toBe("abc");
    });

    it("non-cancelable multi-line commit then same-task batched 'abc' passes 'abc' in full without losing text", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      fireNativeLikeBeforeInput(textarea, "insertText", "hello\n", {
        cancelable: false,
      });
      fireBatchedAbcViaBeforeInput();
      vi.runAllTimers();

      expect(out.join("")).toBe("hello\rabc");
      expect(textarea.value).toBe("abc");
    });

    it("preserves preexisting beforeValue on paired input rollback but NOT on subsequent batched text", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      textarea.value = "x";
      textarea.setSelectionRange(1, 1);
      fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
        cancelable: false,
      });
      expect(textarea.value).toBe("x"); // paired newline insertion rolled back to 'x'

      fireBatchedAbcViaBeforeInput();
      vi.runAllTimers();

      expect(out.join("")).toBe("\rabc");
      expect(textarea.value).toBe("xabc"); // never rolled back to 'x' or ''
    });

    it("batched Enter -> 'abc' -> Enter -> 'def' in ONE task emits each in order exactly once", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      fireNativeLikeBeforeInput(textarea, "insertLineBreak", null, {
        cancelable: false,
      });
      fireNativeLikeBeforeInput(textarea, "insertText", "abc", {
        cancelable: true,
      });
      fireNativeLikeBeforeInput(textarea, "insertLineBreak", null, {
        cancelable: false,
      });
      fireNativeLikeBeforeInput(textarea, "insertText", "def", {
        cancelable: true,
      });
      vi.runAllTimers();

      expect(out.join("")).toBe("\rabc\rdef");
      expect(textarea.value).toBe("abcdef");
    });

    it("two non-cancelable Enters back-to-back still send exactly two CRs and clear residue", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
        cancelable: false,
      });
      fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
        cancelable: false,
      });
      vi.runAllTimers();

      expect(out.join("")).toBe("\r\r");
      expect(textarea.value).toBe("");
    });

    it("batched composition commit newline + same-task 'abc' emits composed text once, keeps 'abc', and puts CR last", () => {
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));

      textarea.dispatchEvent(
        new CompositionEvent("compositionstart", { data: "", bubbles: true })
      );
      textarea.value = "konnichiwa";
      textarea.setSelectionRange(0, 10);
      textarea.dispatchEvent(
        new CompositionEvent("compositionupdate", {
          data: "konnichiwa",
          bubbles: true,
        })
      );
      vi.advanceTimersByTime(5);

      // Non-cancelable insertCompositionText replaces composition range 0..10.
      const bi = fireBeforeInput(
        textarea,
        "insertCompositionText",
        "konnichiwa\n",
        {
          cancelable: false,
          isComposing: true,
        }
      );
      if (!bi.defaultPrevented) {
        // Browser default for insertCompositionText replaces the composition range.
        textarea.value = "konnichiwa\n";
        textarea.setSelectionRange(11, 11);
        for (const d of ["konnichiwa", null]) {
          textarea.dispatchEvent(
            new InputEvent("input", {
              inputType: "insertCompositionText",
              data: d,
              bubbles: true,
              cancelable: false,
              composed: true,
            })
          );
        }
      }
      textarea.dispatchEvent(
        new CompositionEvent("compositionend", {
          data: "konnichiwa\n",
          bubbles: true,
        })
      );
      // Same-task batched text right after composition commit.
      fireNativeLikeBeforeInput(textarea, "insertText", "abc", {
        cancelable: true,
      });
      vi.runAllTimers();

      const joined = out.join("");
      expect(joined.endsWith("\r")).toBe(true);
      expect(joined.indexOf("\r")).toBe(joined.length - 1); // single CR at end
      expect(joined).not.toContain("\n");
      expect(joined).not.toContain("\x7f");
      expect(joined).toBe("konnichiwaabc\r");
    });
  });
});

describe("setupMobileEnterKey — implicit composition termination without compositionend", () => {
  let textarea: HTMLTextAreaElement;
  let out: string[];
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    textarea = makeTextarea();
    out = [];
    installFakeXterm(textarea, out);
    cleanup = undefined;
  });

  afterEach(() => {
    cleanup?.();
    textarea.remove();
    vi.useRealTimers();
  });

  const startComposing = (text: string) => {
    textarea.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "", bubbles: true })
    );
    textarea.value = text;
    textarea.setSelectionRange(text.length, text.length);
    textarea.dispatchEvent(
      new CompositionEvent("compositionupdate", {
        data: text,
        bubbles: true,
      })
    );
    vi.advanceTimersByTime(5);
  };

  const fireKey = (
    type: "keydown" | "keyup",
    init: KeyboardEventInit & { keyCode: number }
  ) => {
    textarea.dispatchEvent(
      new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init })
    );
  };

  const fireText = (text: string) => {
    fireNativeLikeBeforeInput(textarea, "insertText", text, {
      cancelable: true,
    });
  };

  it("Scenario A: Shift+Enter keydown ends composition implicitly -> subsequent Enter+text+Enter exact order, never dropped", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposing("hello");

    fireKey("keydown", {
      key: "Enter",
      keyCode: 13,
      shiftKey: true,
      isComposing: true,
    });
    fireKey("keyup", { key: "Enter", keyCode: 13, shiftKey: true });

    // xterm finalized and sent 'hello' + '\r'; NO compositionend was fired.
    expect(out.join("")).toBe("hello\r");
    expect(textarea.value).toBe("");

    // Subsequent soft Enter must NOT defer forever on pendingComposingEnter.
    const bi1 = fireBeforeInput(textarea, "insertLineBreak", null, {
      cancelable: true,
      isComposing: false,
    });
    expect(bi1.defaultPrevented).toBe(true);
    expect(out.join("")).toBe("hello\r\r");

    // Ordinary text must NOT be swallowed by stale compositionCommitNewline.
    fireText("x");
    expect(out.join("")).toBe("hello\r\rx");

    // Next Enter also fires once.
    fireBeforeInput(textarea, "insertLineBreak", null, { cancelable: true });
    vi.runAllTimers();

    expect(out).toEqual(["hello", "\r", "\r", "x", "\r"]);
    expect(out.join("")).toBe("hello\r\rx\r");
    expect(out.join("")).not.toContain("\n");
    expect(textarea.value).toBe("x");
  });

  it("Scenario A non-cancelable: after implicit keydown end, non-cancelable soft Enter and text both work", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposing("hello");

    fireKey("keydown", { key: "Enter", keyCode: 13, isComposing: true });
    fireKey("keyup", { key: "Enter", keyCode: 13 });
    out.length = 0;

    fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
      cancelable: false,
      isComposing: false,
    });
    fireText("k");
    fireNativeLikeBeforeInput(textarea, "insertLineBreak", null, {
      cancelable: false,
    });
    vi.runAllTimers();

    expect(out.join("")).toBe("\rk\r");
    expect(out).not.toContain("\x7f");
    expect(textarea.value).toBe("k");
  });

  it("Scenario B: external term.paste('ls -la') clearing textarea mid-composition without compositionend -> subsequent Enter+text+Enter exact", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposing("konnichiwa");

    // Model xterm Clipboard.paste order: triggerDataEvent(text) THEN textarea.value = ''.
    out.push("ls -la"); // term.paste's onData emission
    textarea.value = ""; // Clipboard.paste line: textarea.value = ''

    // Paste itself should not be followed by our own extra CR or preedit flush.
    expect(out.join("")).toBe("ls -la");

    fireBeforeInput(textarea, "insertLineBreak", null, {
      cancelable: true,
      isComposing: false,
    });
    fireText("x");
    fireBeforeInput(textarea, "insertLineBreak", null, { cancelable: true });
    vi.runAllTimers();

    expect(out).toEqual(["ls -la", "\r", "x", "\r"]);
    expect(out.join("")).toBe("ls -la\rx\r");
    expect(textarea.value).toBe("x");
  });

  it("external multi-line paste clear then non-cancelable soft Enter and text (even with lingering isComposing flag)", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposing("konnichiwa");

    out.push("ls -la\npwd");
    textarea.value = ""; // external paste cleared helper value

    fireNativeLikeBeforeInput(textarea, "insertText", "\n", {
      cancelable: false,
      isComposing: true, // even if event flag lingers, tracked composition is closed
    });
    fireText("a");
    vi.runAllTimers();

    expect(out.join("")).toBe("ls -la\npwd\ra");
    expect(textarea.value).toBe("a");
  });

  it("blur during tracked composition reconciles without compositionend so later Enter and text work", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposing("preedit");

    textarea.dispatchEvent(new FocusEvent("blur"));
    // xterm's blur handler clears textarea.value synchronously.
    textarea.value = "";

    fireBeforeInput(textarea, "insertLineBreak", null, {
      cancelable: true,
      isComposing: true, // stale event flag after blur must not defer
    });
    fireText("b");
    vi.runAllTimers();

    expect(out.join("")).toBe("\rb");
    expect(textarea.value).toBe("b");
  });

  it("deferred soft Enter during composition followed by keydown Enter (no compositionend) emits ONE CR for key and passes next text", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposing("konnichiwa");

    // Soft Enter during composition is deferred (waits for compositionend).
    const bi = fireBeforeInput(textarea, "insertLineBreak", null, {
      cancelable: true,
      isComposing: true,
    });
    expect(bi.defaultPrevented).toBe(true);
    expect(out).toEqual([]);

    // Physical keydown Enter finalizes composition AND sends its own CR via xterm.
    fireKey("keydown", { key: "Enter", keyCode: 13, isComposing: true });
    fireKey("keyup", { key: "Enter", keyCode: 13 });
    expect(out.join("")).toBe("konnichiwa\r"); // deferred CR dropped, not doubled

    fireText("a");
    vi.runAllTimers();
    expect(out.join("")).toBe("konnichiwa\ra");
  });

  it("Ctrl+C keydown during composition finalizes without compositionend and does not poison subsequent input", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    startComposing("konnichiwa");

    fireKey("keydown", {
      key: "c",
      keyCode: 67,
      ctrlKey: true,
      isComposing: true,
    });
    fireKey("keyup", { key: "c", keyCode: 67, ctrlKey: true });
    expect(out.join("")).toBe("konnichiwa\x03");

    out.length = 0;
    fireBeforeInput(textarea, "insertLineBreak", null, { cancelable: true });
    fireText("z");
    fireBeforeInput(textarea, "insertLineBreak", null, { cancelable: true });
    expect(out.join("")).toBe("\rz\r");
  });

  it("does NOT reset tracked composition on keyCode 229 / Process IME events or modifier keys", () => {
    for (const init of [
      { key: "Unidentified", keyCode: 229 },
      { key: "Shift", keyCode: 16 },
      { key: "Control", keyCode: 17 },
      { key: "Alt", keyCode: 18 },
      { key: "CapsLock", keyCode: 20 },
      { key: "Process", keyCode: 229 },
    ]) {
      out.length = 0;
      cleanup?.();
      textarea.value = "";
      cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
      startComposing("ko");

      fireKey("keydown", init);
      fireKey("keyup", init);

      // Composition is still tracked as open: bare soft Enter during composition defers.
      const bi = fireBeforeInput(textarea, "insertLineBreak", null, {
        cancelable: true,
        isComposing: true,
      });
      expect(bi.defaultPrevented).toBe(true);
      expect(out).toEqual([]);

      // Normal compositionend then flushes text then CR once.
      textarea.dispatchEvent(
        new CompositionEvent("compositionend", { data: "ko", bubbles: true })
      );
      vi.runAllTimers();
      expect(out.join("")).toBe("ko\r");
    }
  });

  it("cleanup removes instance value hook and blur/keydown listeners and restores prototype value accessor", () => {
    cleanup = setupMobileEnterKey(textarea, (d) => out.push(d));
    expect(Object.prototype.hasOwnProperty.call(textarea, "value")).toBe(true);
    startComposing("abc");

    cleanup();
    cleanup(); // idempotent
    cleanup = undefined;

    expect(Object.prototype.hasOwnProperty.call(textarea, "value")).toBe(false);

    // Subsequent external clear and soft Enter never touch our callbacks.
    textarea.value = "";
    const bi = fireBeforeInput(textarea, "insertLineBreak", null, {
      cancelable: true,
    });
    expect(bi.defaultPrevented).toBe(false);
    vi.runAllTimers();
    expect(out).toEqual([]);
  });
});
