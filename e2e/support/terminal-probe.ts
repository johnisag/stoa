import * as fs from "node:fs";
import * as path from "node:path";
import { expect, type Page } from "@playwright/test";

export interface ProbeSessionLike {
  id: string;
  tmux_name?: string | null;
}

export interface ProbeRecord {
  type: string;
  seq?: number;
  bytes?: number;
  hex?: string;
  cwd?: string;
  pid?: number;
}

interface WsCaptureLike {
  waitForSocketAttach(key: string): Promise<number>;
  waitForSocketOutput(
    wsId: number,
    predicate: (receivedJoined: string) => boolean
  ): Promise<void>;
}

/**
 * Reads the rendered text of the most recently focused xterm terminal directly
 * from the DOM (UI-level readback; works in Tier 1 in-process PTY mode where the
 * HTTP /read endpoint uses a separate module-local PTY registry instance).
 */
export async function readFocusedTerminalDomText(page: Page): Promise<string> {
  const rows = page.locator(".xterm-rows:visible").last();
  if ((await rows.count()) === 0) return "";
  return rows.innerText().catch(() => "");
}

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, "");
}

/**
 * Drives a Node helper inside a shell session's PTY through the real terminal
 * UI (keyboard typing into xterm's helper textarea) and reads exact PTY stdin
 * bytes back from the helper's on-disk NDJSON hex log.
 */
export class TerminalProbe {
  readonly logPath: string;
  readonly token: string;
  readonly bracketed: boolean;

  constructor(
    readonly logPathArg: string,
    options: { token: string; bracketed: boolean }
  ) {
    this.logPath = logPathArg;
    this.token = options.token;
    this.bracketed = options.bracketed;
  }

  static async launch(options: {
    page: Page;
    api?: unknown;
    ws: WsCaptureLike;
    session: ProbeSessionLike;
    logPath: string;
    bracketed?: boolean;
    token?: string;
  }): Promise<TerminalProbe> {
    const { page, ws, session, logPath } = options;
    const token = options.token || `token-${Date.now().toString(36)}`;
    const bracketed = options.bracketed !== false;
    const helperPath = path.resolve(__dirname, "terminal-helper.mjs");

    if (!fs.existsSync(helperPath)) {
      throw new Error(`Node terminal helper script not found: ${helperPath}`);
    }
    if (!session.tmux_name) {
      throw new Error("Session row is missing tmux_name backend key");
    }

    fs.mkdirSync(path.dirname(logPath), {
      recursive: true,
    });

    const wsId = await ws.waitForSocketAttach(session.tmux_name);
    // Wait for initial shell output and prompt initialization before typing.
    await ws
      .waitForSocketOutput(wsId, (text) => text.length > 0)
      .catch(() => undefined);
    await page.waitForTimeout(1200);
    await page.bringToFront();

    const textarea = page.locator(".xterm-helper-textarea:visible").last();
    await textarea.focus();

    const command =
      `node "${helperPath}" --log "${logPath}" ` +
      `--bracketed ${bracketed ? "on" : "off"} --token "${token}"`;

    await page.keyboard.type(command, { delay: 4 });
    await page.keyboard.press("Enter");

    const probe = new TerminalProbe(logPath, { token, bracketed });

    try {
      await expect
        .poll(async () => probe.records().some((r) => r.type === "announced"), {
          timeout: 30_000,
          intervals: [200, 400, 800],
        })
        .toBe(true);
    } catch (err) {
      const screen = await readFocusedTerminalDomText(page);
      throw new Error(
        `Terminal helper did not start within timeout. Screen:\n${screen}\n${
          (err as Error).message
        }`
      );
    }

    // Confirm the banner (written in the same PTY stdout chunk immediately
    // after the bracketed-paste mode escape) has arrived on the terminal's
    // WebSocket stream, then give xterm's write queue a settle window.
    const bannerCompact = compactWhitespace(`STOA_COPY_LINE ${token}`);
    await ws.waitForSocketOutput(wsId, (text) =>
      compactWhitespace(text).includes(bannerCompact)
    );
    await page.waitForTimeout(400);

    // Click/focus the helper textarea again (reading screen never focuses DOM).
    await textarea.focus();
    return probe;
  }

  records(): ProbeRecord[] {
    if (!fs.existsSync(this.logPath)) return [];
    const content = fs.readFileSync(this.logPath, "utf8");
    const out: ProbeRecord[] = [];
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as ProbeRecord);
      } catch {
        // Ignore a partially flushed trailing line.
      }
    }
    return out;
  }

  readyRecord(): ProbeRecord | undefined {
    return this.records().find((r) => r.type === "ready");
  }

  cwd(): string {
    const cwd = this.readyRecord()?.cwd;
    if (!cwd) throw new Error("Helper ready record with cwd not found");
    return cwd;
  }

  stdinBytes(): Buffer {
    const chunks = this.records()
      .filter((r) => r.type === "in" && typeof r.hex === "string")
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      .map((r) => Buffer.from(r.hex!, "hex"));
    return Buffer.concat(chunks);
  }

  stdinText(): string {
    return this.stdinBytes().toString("utf8");
  }

  /**
   * Assert the exact byte stream received by the PTY — after bytes first match,
   * wait a settle window and assert again to catch delayed duplicate frames.
   */
  async expectExactBytes(
    expected: string | Buffer,
    options: { timeoutMs?: number; settleMs?: number } = {}
  ): Promise<void> {
    const expectedBuf = Buffer.isBuffer(expected)
      ? expected
      : Buffer.from(expected, "utf8");
    const timeoutMs = options.timeoutMs ?? 30_000;
    const settleMs = options.settleMs ?? 500;

    await expect
      .poll(
        () => {
          const actual = this.stdinBytes();
          return {
            equal: actual.equals(expectedBuf),
            length: actual.length,
          };
        },
        { timeout: timeoutMs, intervals: [100, 200, 400] }
      )
      .toEqual({ equal: true, length: expectedBuf.length });

    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const finalBytes = this.stdinBytes();
    if (!finalBytes.equals(expectedBuf)) {
      const previewLen = 200;
      throw new Error(
        `PTY byte stream mismatch after settle.\n` +
          `Expected ${expectedBuf.length} bytes (hex preview): ${expectedBuf
            .subarray(0, previewLen)
            .toString("hex")}\n` +
          `Actual ${finalBytes.length} bytes (hex preview): ${finalBytes
            .subarray(0, previewLen)
            .toString("hex")}`
      );
    }
  }

  async expectNoBytes(settleMs = 400): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    expect(this.stdinBytes().length).toBe(0);
  }
}
