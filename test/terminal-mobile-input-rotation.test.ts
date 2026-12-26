// @vitest-environment jsdom
/**
 * Regression for mobile input setup/teardown & enterkeyhint/inputmode attributes
 * failing to react when `isMobile` changes after rotation / viewport resize.
 *
 * `isMobile` comes from `useViewport` (`window.innerWidth < 768`). Many Android
 * phones are ~800–915 CSS px wide in landscape, so opening in landscape creates
 * the terminal with `isMobile=false` (desktop Enter + no `enterkeyhint`), and
 * rotating to portrait calls `updateTerminalForMobile` with `isMobile=true`.
 * Conversely rotating portrait -> landscape >=768 must tear the mobile Enter
 * normalizer and attributes back off so desktop behavior is preserved.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createTerminal,
  updateTerminalForMobile,
  type TerminalInstance,
} from "@/components/Terminal/hooks/terminal-init";

vi.mock("@/components/Terminal/hooks/terminal-renderer", () => ({
  loadRenderer: vi.fn(() => "canvas"),
}));

describe("terminal-init mobile Enter + enterkeyhint/inputmode reactive sync", () => {
  let container: HTMLDivElement | null = null;
  let instance: TerminalInstance | null = null;
  const termsToDispose: Array<{ dispose(): void }> = [];
  let originalMatchMedia: typeof window.matchMedia | undefined;

  beforeEach(() => {
    originalMatchMedia = window.matchMedia;
    // jsdom does not implement matchMedia, which xterm's CoreBrowserService uses
    // for devicePixelRatio tracking.
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    instance?.cleanup();
    instance = null;
    for (const t of termsToDispose.splice(0)) {
      try {
        t.dispose();
      } catch {
        /* ignore */
      }
    }
    container?.remove();
    container = null;
  });

  function makeContainer(): HTMLDivElement {
    const el = document.createElement("div");
    el.style.width = "800px";
    el.style.height = "600px";
    document.body.appendChild(el);
    container = el;
    return el;
  }

  function helperTextarea(el: HTMLElement): HTMLTextAreaElement {
    const ta = el.querySelector(".xterm-helper-textarea");
    if (!ta) throw new Error("xterm helper textarea not found");
    return ta as HTMLTextAreaElement;
  }

  function fireLineBreak(ta: HTMLTextAreaElement): InputEvent {
    const ev = new InputEvent("beforeinput", {
      inputType: "insertLineBreak",
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    ta.dispatchEvent(ev);
    return ev;
  }

  it("attaches mobile attributes and Enter normalizer at createTerminal(isMobile=true)", () => {
    const el = makeContainer();
    instance = createTerminal(el, true, "dark");
    termsToDispose.push(instance.term);

    const ta = helperTextarea(el);
    expect(ta.getAttribute("enterkeyhint")).toBe("send");
    expect(ta.getAttribute("inputmode")).toBe("text");

    const inputSpy = vi.spyOn(instance.term, "input");
    const pasteSpy = vi.spyOn(instance.term, "paste");

    const bi = fireLineBreak(ta);
    expect(bi.defaultPrevented).toBe(true);
    expect(inputSpy).toHaveBeenCalledTimes(1);
    expect(inputSpy).toHaveBeenCalledWith("\r");

    // Multi-line IME insertText routes through xterm's public paste() API.
    const ml = new InputEvent("beforeinput", {
      inputType: "insertText",
      data: "line1\nline2",
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    ta.dispatchEvent(ml);
    expect(ml.defaultPrevented).toBe(true);
    expect(pasteSpy).toHaveBeenCalledWith("line1\nline2");
  });

  it("createTerminal(isMobile=false) leaves desktop untouched, and updateTerminalForMobile toggles on rotate to portrait and off on rotate back", () => {
    const el = makeContainer();
    instance = createTerminal(el, false, "dark");
    termsToDispose.push(instance.term);
    const ta = helperTextarea(el);
    const inputSpy = vi.spyOn(instance.term, "input");
    const sendResize = vi.fn();

    // Initial desktop: no mobile attrs, no beforeinput normalizer.
    expect(ta.getAttribute("enterkeyhint")).toBeNull();
    expect(ta.getAttribute("inputmode")).toBeNull();
    expect(fireLineBreak(ta).defaultPrevented).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();

    // Landscape >=768 -> portrait <768: mobile mode enabled live.
    updateTerminalForMobile(instance.term, instance.fitAddon, true, sendResize);
    expect(ta.getAttribute("enterkeyhint")).toBe("send");
    expect(ta.getAttribute("inputmode")).toBe("text");
    expect(fireLineBreak(ta).defaultPrevented).toBe(true);
    expect(inputSpy.mock.calls.map((c) => c[0])).toEqual(["\r"]);

    // Portrait -> landscape >=768: mobile mode torn down, desktop behavior back.
    inputSpy.mockClear();
    updateTerminalForMobile(
      instance.term,
      instance.fitAddon,
      false,
      sendResize
    );
    expect(ta.getAttribute("enterkeyhint")).toBeNull();
    expect(ta.getAttribute("inputmode")).toBeNull();
    expect(ta.getAttribute("autocomplete")).toBeNull();
    expect(fireLineBreak(ta).defaultPrevented).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("is idempotent on repeated isMobile updates and never stacks duplicate Enter listeners", () => {
    const el = makeContainer();
    instance = createTerminal(el, true, "dark");
    termsToDispose.push(instance.term);
    const ta = helperTextarea(el);
    const inputSpy = vi.spyOn(instance.term, "input");
    const sendResize = vi.fn();

    // Repeated mobile calls (mount effect after createTerminal, resize frames).
    updateTerminalForMobile(instance.term, instance.fitAddon, true, sendResize);
    updateTerminalForMobile(instance.term, instance.fitAddon, true, sendResize);
    expect(fireLineBreak(ta).defaultPrevented).toBe(true);
    expect(inputSpy).toHaveBeenCalledTimes(1);

    // Toggle false/true repeatedly -> still exactly one active listener.
    updateTerminalForMobile(
      instance.term,
      instance.fitAddon,
      false,
      sendResize
    );
    updateTerminalForMobile(instance.term, instance.fitAddon, true, sendResize);
    inputSpy.mockClear();
    fireLineBreak(ta);
    expect(inputSpy).toHaveBeenCalledTimes(1);

    // Toggle off twice -> fully detached.
    updateTerminalForMobile(
      instance.term,
      instance.fitAddon,
      false,
      sendResize
    );
    updateTerminalForMobile(
      instance.term,
      instance.fitAddon,
      false,
      sendResize
    );
    inputSpy.mockClear();
    expect(fireLineBreak(ta).defaultPrevented).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();
  });

  it("syncs Enter normalizer and attributes even when fontSize does not change", () => {
    const el = makeContainer();
    instance = createTerminal(el, false, "dark");
    termsToDispose.push(instance.term);
    const ta = helperTextarea(el);
    const inputSpy = vi.spyOn(instance.term, "input");
    const sendResize = vi.fn();

    // Force fontSize to already equal mobile's 11 so the font block is skipped.
    instance.term.options.fontSize = 11;
    updateTerminalForMobile(instance.term, instance.fitAddon, true, sendResize);

    expect(ta.getAttribute("enterkeyhint")).toBe("send");
    expect(ta.getAttribute("inputmode")).toBe("text");
    expect(fireLineBreak(ta).defaultPrevented).toBe(true);
    expect(inputSpy).toHaveBeenCalledWith("\r");
  });

  it("restores pre-existing attribute values when returning to desktop", () => {
    const el = makeContainer();
    instance = createTerminal(el, false, "dark");
    termsToDispose.push(instance.term);
    const ta = helperTextarea(el);
    ta.setAttribute("enterkeyhint", "enter");
    ta.setAttribute("inputmode", "search");

    updateTerminalForMobile(instance.term, instance.fitAddon, true, () => {});
    expect(ta.getAttribute("enterkeyhint")).toBe("send");
    expect(ta.getAttribute("inputmode")).toBe("text");

    updateTerminalForMobile(instance.term, instance.fitAddon, false, () => {});
    expect(ta.getAttribute("enterkeyhint")).toBe("enter");
    expect(ta.getAttribute("inputmode")).toBe("search");
  });

  it("cleanup() removes mobile attributes and Enter listener on unmount", () => {
    const el = makeContainer();
    instance = createTerminal(el, true, "dark");
    termsToDispose.push(instance.term);
    const ta = helperTextarea(el);
    const inputSpy = vi.spyOn(instance.term, "input");

    instance.cleanup();
    expect(ta.getAttribute("enterkeyhint")).toBeNull();
    expect(ta.getAttribute("inputmode")).toBeNull();
    expect(fireLineBreak(ta).defaultPrevented).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();

    instance = null; // already cleaned up
  });

  it("end-to-end with real term.onData: composition newline and trailing insertText emit text then CR; multi-line uses paste semantics", async () => {
    const el = makeContainer();
    instance = createTerminal(el, true, "dark");
    termsToDispose.push(instance.term);
    const ta = helperTextarea(el);
    const received: string[] = [];
    instance.term.onData((d) => received.push(d));

    // Cancelable trailing insertText('hello\n') -> 'hello' then '\r' via term.input.
    const bi = new InputEvent("beforeinput", {
      inputType: "insertText",
      data: "hello\n",
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    ta.dispatchEvent(bi);
    expect(bi.defaultPrevented).toBe(true);
    expect(received.join("")).toBe("hello\r");
    expect(received).not.toContain("\n");

    // Multi-line IME insertText -> term.paste (xterm prepareTextForTerminal converts \n -> \r).
    received.length = 0;
    ta.dispatchEvent(
      new InputEvent("beforeinput", {
        inputType: "insertText",
        data: "line1\nline2",
        bubbles: true,
        cancelable: true,
        composed: true,
      })
    );
    expect(received.join("")).toBe("line1\rline2");
    expect(received.join("")).not.toBe("line1line2");
    await new Promise((r) => setTimeout(r, 5));
    expect(ta.value).toBe("");
  });
});

describe("terminal-init real term.paste + keyCode 229 diff regression", () => {
  let container: HTMLDivElement | null = null;
  let instance: TerminalInstance | null = null;
  const termsToDispose: Array<{ dispose(): void }> = [];
  let originalMatchMedia: typeof window.matchMedia | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    instance?.cleanup();
    instance = null;
    for (const t of termsToDispose.splice(0)) {
      try {
        t.dispose();
      } catch {
        /* ignore */
      }
    }
    container?.remove();
    container = null;
  });

  it("preexisting textarea 'abc' + 229 keydown + multi-line IME insertText through real term.paste emits no spurious DEL", () => {
    const el = document.createElement("div");
    el.style.width = "800px";
    el.style.height = "600px";
    document.body.appendChild(el);
    container = el;

    instance = createTerminal(el, true, "dark");
    termsToDispose.push(instance.term);
    const ta = el.querySelector(
      ".xterm-helper-textarea"
    ) as HTMLTextAreaElement;
    const received: string[] = [];
    instance.term.onData((d) => received.push(d));

    ta.value = "abc";
    ta.setSelectionRange(3, 3);
    ta.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Unidentified",
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      })
    );

    const bi = new InputEvent("beforeinput", {
      inputType: "insertText",
      data: "line1\nline2\n",
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    ta.dispatchEvent(bi);

    // pasteInput (real term.paste) cleared textarea synchronously, and our
    // handler restored pre-paste value & selection so 229 diff stays silent.
    expect(ta.value).toBe("abc");
    expect(ta.selectionStart).toBe(3);

    vi.runAllTimers();

    const joined = received.join("");
    expect(joined).toBe("line1\rline2\r");
    expect(joined).not.toContain("\x7f");
    expect(joined).not.toContain("\n");
    expect(ta.value).toBe("abc");
  });
});

describe("terminal-init implicit composition termination (real xterm CompositionHelper)", () => {
  let container: HTMLDivElement | null = null;
  let instance: TerminalInstance | null = null;
  const termsToDispose: Array<{ dispose(): void }> = [];
  let originalMatchMedia: typeof window.matchMedia | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    else delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    instance?.cleanup();
    instance = null;
    for (const t of termsToDispose.splice(0)) {
      try {
        t.dispose();
      } catch {
        /* ignore */
      }
    }
    container?.remove();
    container = null;
  });

  function setupMobileTerm() {
    const el = document.createElement("div");
    el.style.width = "800px";
    el.style.height = "600px";
    document.body.appendChild(el);
    container = el;
    instance = createTerminal(el, true, "dark");
    termsToDispose.push(instance.term);
    const ta = el.querySelector(
      ".xterm-helper-textarea"
    ) as HTMLTextAreaElement;
    const received: string[] = [];
    instance.term.onData((d) => received.push(d));
    return { ta, received };
  }

  function softEnter(ta: HTMLTextAreaElement) {
    const bi = new InputEvent("beforeinput", {
      inputType: "insertLineBreak",
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    ta.dispatchEvent(bi);
    expect(bi.defaultPrevented).toBe(true);
  }

  function typeText(ta: HTMLTextAreaElement, text: string) {
    const bi = new InputEvent("beforeinput", {
      inputType: "insertText",
      data: text,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    ta.dispatchEvent(bi);
    expect(bi.defaultPrevented).toBe(false);
    ta.value = ta.value + text;
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.dispatchEvent(
      new InputEvent("input", {
        inputType: "insertText",
        data: text,
        bubbles: true,
        cancelable: false,
        composed: false,
      })
    );
  }

  it("real keydown Enter finalizes composition without compositionend -> subsequent soft Enter + text + Enter exact", () => {
    const { ta, received } = setupMobileTerm();
    ta.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "", bubbles: true })
    );
    ta.value = "hello";
    ta.setSelectionRange(5, 5);
    ta.dispatchEvent(
      new CompositionEvent("compositionupdate", {
        data: "hello",
        bubbles: true,
      })
    );
    vi.advanceTimersByTime(5);

    ta.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      })
    );
    ta.dispatchEvent(
      new KeyboardEvent("keyup", { key: "Enter", keyCode: 13, bubbles: true })
    );
    // Real xterm finalized composition + sent CR, without firing compositionend.
    expect(received.join("")).toBe("hello\r");
    expect(ta.value).toBe("");

    softEnter(ta);
    typeText(ta, "x");
    softEnter(ta);
    vi.runAllTimers();

    expect(received.join("")).toBe("hello\r\rx\r");
    expect(received.join("")).not.toContain("\n");
    expect(received.join("")).not.toContain("\x7f");
  });

  it("real external term.paste('ls -la') mid-composition -> subsequent soft Enter + text + Enter exact", () => {
    const { ta, received } = setupMobileTerm();
    ta.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "", bubbles: true })
    );
    ta.value = "konnichiwa";
    ta.setSelectionRange(10, 10);
    ta.dispatchEvent(
      new CompositionEvent("compositionupdate", {
        data: "konnichiwa",
        bubbles: true,
      })
    );
    vi.advanceTimersByTime(5);

    // Toolbar/snippet paste path: direct term.paste (not our pasteInput wrapper).
    instance!.term.paste("ls -la");
    expect(ta.value).toBe("");
    expect(received.join("")).toBe("ls -la");

    softEnter(ta);
    typeText(ta, "x");
    softEnter(ta);
    vi.runAllTimers();

    expect(received).toEqual(["ls -la", "\r", "x", "\r"]);
    expect(received.join("")).toBe("ls -la\rx\r");
  });
});
