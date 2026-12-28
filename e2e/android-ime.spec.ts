import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import { TerminalProbe } from "./support/terminal-probe";
import { openApp, openSessionInUi } from "./support/ui";

/**
 * ANDROID IME / SOFT-KEYBOARD ACCEPTANCE — CHROMIUM EMULATION ONLY.
 *
 * What these tests run:
 * - Playwright's Android-sized Chromium project (412x915 viewport, isMobile,
 *   hasTouch, Android Chrome UA).
 * - Real Chromium xterm 6 instance + its real `.xterm-helper-textarea` and the
 *   app's real `setupMobileEnterKey` normalizer in the browser.
 * - CDP `Input.imeSetComposition` / `Input.insertText` (Blink's renderer IME
 *   pipeline) and explicitly-labelled synthetic `composition*` / `beforeinput`
 *   / `paste` events reproducing the documented soft-keyboard event sequences
 *   (including non-cancelable beforeinput + paired input notifications).
 *
 * What these tests DO NOT run and never claim to cover:
 * - They do NOT run Gboard, Samsung Keyboard, or SwiftKey. Emulation is never
 *   equated with Gboard. Gboard's proprietary composition/send-key policies,
 *   glide/swipe typing, suggestion-strip commits, voice typing, long-press
 *   selection handles, and IME vendor-specific `keyCode === 229` timing are
 *   PHYSICAL-ANDROID-ONLY MANUAL coverage.
 * - The Android OS/system paste bubble and long-press context menu chrome are
 *   native OS surfaces outside the DOM; on a physical device verify manually
 *   that choosing Paste from the OS bubble delivers one paste and leaves
 *   Enter producing one CR. Here we verify the DOM `paste` / Clipboard API
 *   boundary reached by that gesture.
 * - Physical hardware Back button dismissing the soft keyboard first (and
 *   only then closing the drawer/app), multi-window/foldable viewport changes
 *   with real IME windows, TalkBack + IME interaction, and physical Bluetooth
 *   keyboards on Android must be checked manually on a physical Android phone.
 */

async function startComposition(
  page: import("@playwright/test").Page,
  text: string
): Promise<void> {
  await page.evaluate((value) => {
    const ta = document.querySelector(
      ".xterm-helper-textarea"
    ) as HTMLTextAreaElement | null;
    if (!ta) throw new Error("helper textarea missing");
    ta.focus();
    const selStart = ta.selectionStart;
    const selEnd = ta.selectionEnd;
    ta.dispatchEvent(
      new CompositionEvent("compositionstart", {
        data: "",
        bubbles: true,
        cancelable: false,
      })
    );
    if (value) {
      ta.value = ta.value.slice(0, selStart) + value + ta.value.slice(selEnd);
      ta.setSelectionRange(selStart + value.length, selStart + value.length);
      ta.dispatchEvent(
        new CompositionEvent("compositionupdate", {
          data: value,
          bubbles: true,
          cancelable: false,
        })
      );
    }
  }, text);
}

async function endComposition(
  page: import("@playwright/test").Page,
  data: string,
  clearValue = false
): Promise<void> {
  await page.evaluate(
    ([value, clear]) => {
      const ta = document.querySelector(
        ".xterm-helper-textarea"
      ) as HTMLTextAreaElement | null;
      if (!ta) throw new Error("helper textarea missing");
      if (clear) {
        ta.value = "";
        ta.setSelectionRange(0, 0);
      }
      ta.dispatchEvent(
        new CompositionEvent("compositionend", {
          data: value as string,
          bubbles: true,
          cancelable: false,
        })
      );
    },
    [data, clearValue] as const
  );
}

/** Synthetic soft-keyboard Enter as cancelable insertLineBreak beforeinput. */
async function fireSoftEnter(
  page: import("@playwright/test").Page,
  isComposing: boolean
): Promise<boolean> {
  return page.evaluate((composing) => {
    const ta = document.querySelector(
      ".xterm-helper-textarea"
    ) as HTMLTextAreaElement | null;
    if (!ta) throw new Error("helper textarea missing");
    const ev = new InputEvent("beforeinput", {
      inputType: "insertLineBreak",
      data: null,
      bubbles: true,
      composed: true,
      cancelable: true,
      isComposing: composing,
    });
    ta.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, isComposing);
}

/**
 * Chromium-like native plain-text paste event sequence:
 * `paste` with clipboardData, then (if not preventDefaulted) default insertion
 * via non-cancelable beforeinput + DOM value mutation + paired `input` events.
 */
async function fireNativeTextPaste(
  page: import("@playwright/test").Page,
  text: string
): Promise<void> {
  await page.evaluate((pasteText) => {
    const ta = document.querySelector(
      ".xterm-helper-textarea"
    ) as HTMLTextAreaElement | null;
    if (!ta) throw new Error("helper textarea missing");
    ta.focus();

    const pasteEv = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;
    Object.defineProperty(pasteEv, "clipboardData", {
      value: {
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        getData: (type: string) => (type === "text/plain" ? pasteText : ""),
        types: ["text/plain"],
      },
    });
    ta.dispatchEvent(pasteEv);

    if (!pasteEv.defaultPrevented) {
      const bi = new InputEvent("beforeinput", {
        inputType: "insertFromPaste",
        data: pasteText,
        bubbles: true,
        cancelable: false,
        isComposing: false,
        composed: true,
      });
      ta.dispatchEvent(bi);
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      ta.value = ta.value.slice(0, start) + pasteText + ta.value.slice(end);
      ta.setSelectionRange(start + pasteText.length, start + pasteText.length);
      ta.dispatchEvent(
        new InputEvent("input", {
          inputType: "insertFromPaste",
          data: pasteText,
          bubbles: true,
          cancelable: false,
          composed: true,
        })
      );
    }
  }, text);
}

test.describe("Android IME EMULATION (not physical Gboard): composition, paste, and Enter", () => {
  test.skip(
    ({ isMobile }) => !isMobile,
    "Runs only on the Android-sized Chromium emulation project"
  );

  test("EMULATION: mobile attributes set; preedit never commits early; soft Enter during composition gives text+CR once; rapid Enters are never cooldown-deduped and emit zero LF", async ({
    page,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("android-ime-1");
    const project = await sandbox.createProject("andime1", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-ime-1.ndjson`,
      bracketed: false,
      token: `and1-${sandbox.tag}`,
    });

    const textarea = page.locator(".xterm-helper-textarea").first();
    await expect(textarea).toHaveAttribute("enterkeyhint", "send");
    await expect(textarea).toHaveAttribute("autocapitalize", "off");
    await textarea.focus();

    await startComposition(page, "konnichiwa");
    const prevented = await fireSoftEnter(page, true);
    expect(prevented).toBe(true);

    // Even after IME/timer windows advance, preedit and CR must NOT fire yet.
    await probe.expectNoBytes(300);

    // Commit -> committed text followed by exactly one CR (never LF).
    await endComposition(page, "konnichiwa");
    await probe.expectExactBytes("konnichiwa\r");

    // Two genuine rapid soft Enter presses in the SAME task -> two more CRs
    // (never deduplicated by a wall-clock cooldown), no LF.
    await page.evaluate(() => {
      const ta = document.querySelector(
        ".xterm-helper-textarea"
      ) as HTMLTextAreaElement;
      for (let i = 0; i < 2; i++) {
        ta.dispatchEvent(
          new InputEvent("beforeinput", {
            inputType: "insertLineBreak",
            bubbles: true,
            composed: true,
            cancelable: true,
            isComposing: false,
          })
        );
      }
    });
    await probe.expectExactBytes("konnichiwa\r\r\r");

    const bytes = probe.stdinBytes();
    expect(bytes.includes(0x0a)).toBe(false);
    expect(bytes.includes(0x7f)).toBe(false);
  });

  test("EMULATION: non-cancelable IME insertText('\\n') during composition commits text then CR without LF or DEL, then clean soft Enter", async ({
    page,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("android-ime-2");
    const project = await sandbox.createProject("andime2", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-ime-2.ndjson`,
      bracketed: false,
      token: `and2-${sandbox.tag}`,
    });
    await page.locator(".xterm-helper-textarea").first().focus();

    await startComposition(page, "konnichiwa");

    await page.evaluate(() => {
      const ta = document.querySelector(
        ".xterm-helper-textarea"
      ) as HTMLTextAreaElement;
      const bi = new InputEvent("beforeinput", {
        inputType: "insertText",
        data: "\n",
        bubbles: true,
        composed: true,
        cancelable: false,
        isComposing: true,
      });
      ta.dispatchEvent(bi);
      if (!bi.defaultPrevented) {
        ta.value = ta.value + "\n";
        ta.setSelectionRange(ta.value.length, ta.value.length);
        ta.dispatchEvent(
          new InputEvent("input", {
            inputType: "insertText",
            data: "\n",
            bubbles: true,
            cancelable: false,
            composed: false,
          })
        );
      }
    });

    // Still composing — nothing premature emitted.
    await probe.expectNoBytes(150);
    await endComposition(page, "konnichiwa");
    await probe.expectExactBytes("konnichiwa\r");

    expect(await fireSoftEnter(page, false)).toBe(true);
    await probe.expectExactBytes("konnichiwa\r\r");
  });

  test("EMULATION: CDP IME preedit stays silent then commits once via CDP insertText; Enter after commit is CR", async ({
    page,
    context,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("android-cdp-ime");
    const project = await sandbox.createProject("andcdp", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-cdp-ime.ndjson`,
      bracketed: false,
      token: `andcdp-${sandbox.tag}`,
    });
    await page.locator(".xterm-helper-textarea:visible").first().focus();

    const cdp = await context.newCDPSession(page);
    const textareaValue = () =>
      page.evaluate(() => {
        const ta = Array.from(
          document.querySelectorAll<HTMLTextAreaElement>(
            ".xterm-helper-textarea"
          )
        ).find((el) => el.offsetParent !== null);
        return ta?.value ?? "";
      });

    // Real Blink renderer composition pipeline via Chrome DevTools Protocol.
    // Wait for each preedit to reach the textarea DOM value before advancing so
    // the commit never races Blink's async composition event delivery.
    await cdp.send("Input.imeSetComposition", {
      text: "こん",
      selectionStart: 2,
      selectionEnd: 2,
    });
    await expect.poll(textareaValue).toContain("こん");

    await cdp.send("Input.imeSetComposition", {
      text: "こんにち",
      selectionStart: 4,
      selectionEnd: 4,
    });
    await expect.poll(textareaValue).toContain("こんにち");
    await probe.expectNoBytes(200);

    // Commit composition via CDP Input.insertText — replaces preedit in Blink.
    await cdp.send("Input.insertText", { text: "こんにちは" });
    await expect
      .poll(() => probe.stdinText().includes("こんにちは"), { timeout: 10_000 })
      .toBe(true);
    await page.waitForTimeout(400);

    // After commit, soft Enter immediately emits one CR with no text replay.
    await fireSoftEnter(page, false);
    await probe.expectExactBytes("こんにちは\r");

    await cdp.detach();
  });

  test("EMULATION: native paste over open preedit discards preedit and pastes once, late compositionend leaks nothing, next composition + Enter after paste are exact, toolbar paste once", async ({
    page,
    sandbox,
    clipboard,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("android-paste-ime");
    const project = await sandbox.createProject("andpaste", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-paste-ime.ndjson`,
      bracketed: false,
      token: `andp-${sandbox.tag}`,
    });

    const textarea = page.locator(".xterm-helper-textarea").first();
    await textarea.focus();

    // 1) Preedit open -> long-press-style native paste cancels preedit, pastes once.
    await startComposition(page, "stale-preedit");
    await fireNativeTextPaste(page, "ls -la");
    await probe.expectExactBytes("ls -la");

    // Late compositionend teardown for discarded composition must emit nothing.
    await endComposition(page, "stale-preedit", true);
    await probe.expectExactBytes("ls -la");

    // 2) Fresh composition after paste commits once and soft Enter submits once.
    await startComposition(page, "pwd");
    await probe.expectExactBytes("ls -la");
    await endComposition(page, "pwd");
    await expect
      .poll(() => probe.stdinText() === "ls -lapwd", { timeout: 10_000 })
      .toBe(true);
    expect(await fireSoftEnter(page, false)).toBe(true);
    await probe.expectExactBytes("ls -lapwd\r");

    // 3) Toolbar Paste button on mobile toolbar inserts once via xterm paste;
    // soft Enter after paste emits exactly one CR and never replays paste text.
    await clipboard.writeText("toolbar-after-ime");
    const toolbarPaste = page.locator(
      'button[aria-label="Paste from clipboard"]:visible'
    );
    await expect(toolbarPaste.first()).toBeVisible({ timeout: 15_000 });
    await toolbarPaste.first().click();

    await probe.expectExactBytes("ls -lapwd\rtoolbar-after-ime");
    expect(await fireSoftEnter(page, false)).toBe(true);
    await probe.expectExactBytes("ls -lapwd\rtoolbar-after-ime\r");
  });

  test("EMULATION: crossing 768px breakpoint around composition/paste leaves one xterm and one socket, never stacks listeners, and Enter after paste emits one CR", async ({
    page,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("android-rotate-ime");
    const project = await sandbox.createProject("androt", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const tmuxName = session.tmux_name!;

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-rotate-ime.ndjson`,
      bracketed: false,
      token: `androt-${sandbox.tag}`,
    });

    await page.locator(".xterm-helper-textarea:visible").first().focus();
    // Tag the actual DOM node via an expando property (survives only if the
    // exact same JS node survives; a recreated xterm gets a fresh node).
    const taToken = `ta-${sandbox.tag}`;
    await page.evaluate((token) => {
      const ta = document.querySelector(".xterm-helper-textarea") as
        (HTMLTextAreaElement & { __stoaImeToken?: string }) | null;
      if (!ta) throw new Error("helper textarea missing");
      ta.__stoaImeToken = token;
    }, taToken);
    const wsId = await wsCapture.waitForSingleStableSocket(tmuxName);
    // TerminalProbe.launch types its helper command over this same socket.
    // Compare scenario bytes against that immutable pre-scenario baseline.
    const socketInputBaseline = await wsCapture.inputTextOnSocket(wsId);
    const expectOriginalSocketInput = async (expected: string) => {
      expect(await wsCapture.inputTextOnSocket(wsId)).toBe(
        `${socketInputBaseline}${expected}`
      );
    };

    const assertSameTextareaAndSocket = async (label: string) => {
      expect(
        await wsCapture.waitForSingleStableSocket(tmuxName),
        `${label}: stable socket wsId must never change`
      ).toBe(wsId);
      const tokens = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll<
            HTMLTextAreaElement & { __stoaImeToken?: string }
          >(".xterm-helper-textarea")
        ).map((el) => el.__stoaImeToken ?? null)
      );
      expect(
        tokens,
        `${label}: exactly one helper textarea and the SAME DOM node`
      ).toEqual([taToken]);
      expect(
        await wsCapture.isSocketClosed(wsId),
        `${label}: original WebSocket must stay open`
      ).toBe(false);
      expect(
        (await wsCapture.openSocketsForKey(tmuxName)).map((s) => s.wsId),
        `${label}: only the original socket is open`
      ).toEqual([wsId]);
      expect(
        (await wsCapture.socketsForKey(tmuxName)).length,
        `${label}: zero replacement sockets ever created for the session`
      ).toBe(1);
    };

    await fireNativeTextPaste(page, "before-rotate");
    await probe.expectExactBytes("before-rotate");

    // Cross to desktop width (1024 > 768): same textarea node and same wsId.
    await page.setViewportSize({ width: 1024, height: 900 });
    await assertSameTextareaAndSocket("cross to 1024");
    expect(
      await page
        .locator(".xterm-helper-textarea")
        .first()
        .getAttribute("enterkeyhint")
    ).toBeNull();

    // Composition on the desktop-width side commits cleanly (mobile IME
    // normalizer is intentionally detached on the >=768px side of a rotation).
    await page.locator(".xterm-helper-textarea:visible").first().focus();
    await startComposition(page, "midrot");
    await endComposition(page, "midrot");
    await expect
      .poll(() => probe.stdinText(), { timeout: 10_000 })
      .toBe("before-rotatemidrot");

    // Normal keyboard Enter on the desktop side adds one CR.
    await page.keyboard.press("Enter");
    await probe.expectExactBytes("before-rotatemidrot\r");

    // Cross back and forth several times to prove xterm and listeners never
    // stack; back on phone width the mobile normalizer is live again.
    for (const vp of [
      { width: 412, height: 915 },
      { width: 1024, height: 900 },
      { width: 412, height: 915 },
    ]) {
      await page.setViewportSize(vp);
      await assertSameTextareaAndSocket(`cross to ${vp.width}`);
    }
    await expect(
      page.locator(".xterm-helper-textarea").first()
    ).toHaveAttribute("enterkeyhint", "send");

    // Open IME composition HELD ACROSS the breakpoint crossing (412 -> 1440 -> 412):
    // preedit must not commit early, must survive on the SAME textarea node,
    // and soft Enter during composition commits text + exactly one CR on close.
    await page.locator(".xterm-helper-textarea:visible").first().focus();
    await startComposition(page, "konnichiwa");
    expect(await fireSoftEnter(page, true)).toBe(true);
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 412, height: 915 },
    ]) {
      await page.setViewportSize(vp);
      await assertSameTextareaAndSocket(
        `open composition cross to ${vp.width}`
      );
    }
    const preeditAfterCrossing = await page
      .locator(".xterm-helper-textarea")
      .first()
      .inputValue();
    expect(preeditAfterCrossing).toContain("konnichiwa");
    // Nothing committed yet while composition is still open.
    await expectOriginalSocketInput("before-rotatemidrot\r");

    await endComposition(page, "konnichiwa");
    await probe.expectExactBytes("before-rotatemidrot\rkonnichiwa\r", {
      timeoutMs: 15_000,
    });

    // One genuine soft Enter after composition -> one more CR, no stacked listeners.
    expect(await fireSoftEnter(page, false)).toBe(true);
    await probe.expectExactBytes("before-rotatemidrot\rkonnichiwa\r\r", {
      timeoutMs: 15_000,
    });
    // Every byte above arrived over the ORIGINAL wsId and no other socket.
    await expectOriginalSocketInput("before-rotatemidrot\rkonnichiwa\r\r");

    // Paste after returning to phone -> once, and Enter after paste -> one CR.
    await fireNativeTextPaste(page, "\nfinal-paste");
    await probe.expectExactBytes(
      "before-rotatemidrot\rkonnichiwa\r\r\rfinal-paste"
    );
    expect(await fireSoftEnter(page, false)).toBe(true);
    await probe.expectExactBytes(
      "before-rotatemidrot\rkonnichiwa\r\r\rfinal-paste\r"
    );
    await assertSameTextareaAndSocket("after final paste and Enter");
    await expectOriginalSocketInput(
      "before-rotatemidrot\rkonnichiwa\r\r\rfinal-paste\r"
    );
  });
});
