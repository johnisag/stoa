import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import { TerminalProbe } from "./support/terminal-probe";
import { openApp, openSessionInUi } from "./support/ui";

function copyChord(): string {
  return process.platform === "darwin" ? "Meta+c" : "Control+c";
}
function selectAllChord(): string {
  return process.platform === "darwin" ? "Meta+a" : "Control+a";
}
function pasteChord(): string {
  return process.platform === "darwin" ? "Meta+v" : "Control+v";
}

function bracketed(text: string): string {
  const normalized = text.replace(/\r?\n/g, "\r");
  return `\x1b[200~${normalized}\x1b[201~`;
}

function plainPaste(text: string): string {
  return text.replace(/\r?\n/g, "\r");
}

test.describe("terminal selection copy, native paste exact-once, and Ctrl+C", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Desktop keyboard chords and selection copy run on desktop-chromium"
  );

  test("terminal selection copy via Ctrl+A/Ctrl+C writes clipboard without interrupting PTY; Ctrl+C with no selection sends ETX and preserves clipboard", async ({
    page,
    sandbox,
    clipboard,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("copy-workspace");
    const project = await sandbox.createProject("copy", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    await openSessionInUi(page, session);

    const token = `canary-copy-${sandbox.tag}-select`;
    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/copy-probe.ndjson`,
      bracketed: false,
      token,
    });

    const textarea = page.locator(".xterm-helper-textarea:visible").last();
    await textarea.focus();

    // Ctrl+A selects all terminal screen content via terminal-init's real
    // handler; Ctrl+C with a selection copies it and sends NOTHING to the PTY.
    await page.keyboard.press(selectAllChord());
    await page.keyboard.press(copyChord());

    const copied = await clipboard.expectTextContains(
      `STOA_COPY_LINE ${token}`
    );
    expect(copied).toContain(token);
    await probe.expectNoBytes(600);

    // Typing a character clears the selection and reaches the PTY.
    await page.keyboard.press("x");
    await probe.expectExactBytes("x");

    const clipboardBeforeInterrupt = await clipboard.readText();

    // Now Ctrl+C with no selection is an interrupt (ETX 0x03), never a copy:
    // byte 0x03 arrives at the PTY and clipboard content is unchanged.
    await textarea.focus();
    await page.keyboard.press(copyChord());
    await probe.expectExactBytes(Buffer.from("x\x03", "utf8"));
    expect(await clipboard.readText()).toBe(clipboardBeforeInterrupt);
  });

  test("multiline and large native pastes insert exactly once as bracketed paste, and toolbar paste + Enter does not duplicate or auto-submit", async ({
    page,
    sandbox,
    clipboard,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("paste-workspace");
    const project = await sandbox.createProject("paste", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    await openSessionInUi(page, session);

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/paste-probe.ndjson`,
      bracketed: true,
      token: `paste-token-${sandbox.tag}`,
    });

    const textarea = page.locator(".xterm-helper-textarea:visible").last();

    // 1) Small multiline native paste (mixed CRLF/LF + UTF-8 emoji/accent).
    const multiline = "alpha-one\r\nbeta-two\ncharlie-three-🚀-café";
    await clipboard.writeText(multiline);
    await textarea.focus();
    await page.keyboard.press(pasteChord());

    const expectedMultiline = bracketed(multiline);
    await probe.expectExactBytes(expectedMultiline, { timeoutMs: 30_000 });

    // Socket-layer cross-check: no duplicate native+beforeinput double paste.
    const joinedFrames = (
      await wsCapture.allInputFramesForKey(session.tmux_name!)
    ).join("");
    expect(joinedFrames.split("alpha-one").length - 1).toBe(1);

    // 2) Large native paste (~240 KiB with many lines and multibyte chars).
    const lines: string[] = [];
    for (let i = 0; i < 1800; i++) {
      lines.push(
        `row-${String(i).padStart(5, "0")}-` +
          "0123456789abcdef0123456789abcdef" +
          (i % 50 === 0 ? "-é✓" : "")
      );
    }
    const largeText = lines.join("\n") + "\n";
    const expectedLarge = expectedMultiline + bracketed(largeText);

    await clipboard.writeText(largeText);
    await textarea.focus();
    await page.keyboard.press(pasteChord());
    await probe.expectExactBytes(expectedLarge, {
      timeoutMs: 60_000,
      settleMs: 1000,
    });

    // 3) Toolbar paste button routes once through bracketed paste with NO
    // auto-Enter; a following Enter adds exactly one CR.
    const toolbarText = "toolbar-paste-one\ntoolbar-paste-two";
    await clipboard.writeText(toolbarText);

    // Desktop pane surfaces Paste in the tab-bar's "Pane actions" menu (and
    // floating buttons on non-pane surfaces). Prefer visible named button,
    // else Pane actions -> menuitem.
    const directPasteBtn = page
      .locator('button[aria-label="Paste from clipboard"]:visible')
      .first();
    if (await directPasteBtn.isVisible().catch(() => false)) {
      await directPasteBtn.click();
    } else {
      const focusedBar = page.locator("[data-pane-bar]:visible").first();
      await focusedBar.getByRole("button", { name: "Pane actions" }).click();
      const menuPaste = page
        .getByRole("menuitem", {
          name: "Paste from clipboard",
        })
        .filter({ visible: true });
      await expect(menuPaste).toBeVisible();
      await menuPaste.click();
    }

    const expectedAfterToolbar = expectedLarge + bracketed(toolbarText);
    await probe.expectExactBytes(expectedAfterToolbar, {
      timeoutMs: 30_000,
      settleMs: 700,
    });

    // Confirm the terminal (not menu/body) regained focus for Enter, then press Enter.
    await textarea.focus();
    await page.keyboard.press("Enter");
    await probe.expectExactBytes(expectedAfterToolbar + "\r", {
      timeoutMs: 15_000,
      settleMs: 500,
    });
  });

  test("plain-mode (non-bracketed) multiline native paste normalizes newlines to CR and never sends LF or auto-Enter", async ({
    page,
    sandbox,
    clipboard,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("plain-paste-workspace");
    const project = await sandbox.createProject("plainpaste", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    await openSessionInUi(page, session);

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/plain-paste.ndjson`,
      bracketed: false,
      token: `plain-token-${sandbox.tag}`,
    });

    const text = "plain-a\nplain-b\r\nplain-c";
    await clipboard.writeText(text);
    const textarea = page.locator(".xterm-helper-textarea:visible").last();
    await textarea.focus();
    await page.keyboard.press(pasteChord());

    await probe.expectExactBytes(plainPaste(text), { timeoutMs: 20_000 });
    const bytes = probe.stdinBytes();
    expect(bytes.includes(0x0a)).toBe(false); // zero LF bytes
  });
});
