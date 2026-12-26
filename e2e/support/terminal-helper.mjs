// Plain Node PTY helper — spawned inside a shell session PTY by acceptance
// tests, NEVER an agent binary. Puts PTY stdin into raw mode so Ctrl+C arrives
// as byte 0x03 (SIGINT is not generated), records every byte received to an
// append-only NDJSON hex log on disk (lossless across chunk boundaries), and
// explicitly sets bracketed-paste mode (2004) ON or OFF on xterm via stdout.
//
// Sending a single NUL byte (0x00) as its own chunk stops the helper cleanly.

import * as fs from "node:fs";
import process from "node:process";

function argValue(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index !== -1 && index + 1 < process.argv.length) {
    return process.argv[index + 1];
  }
  return fallback;
}

const logPath = argValue("--log", "");
const bracketed = argValue("--bracketed", "on") !== "off";
const token = argValue("--token", "canary-copy-token");

if (!logPath) {
  process.stderr.write("terminal-helper: --log is required\n");
  process.exit(2);
}

const fd = fs.openSync(logPath, "a");
let seq = 0;
let stopped = false;

function writeRecord(obj) {
  fs.writeSync(fd, JSON.stringify(obj) + "\n", null, "utf8");
}

writeRecord({
  type: "ready",
  pid: process.pid,
  cwd: process.cwd(),
  bracketed,
  time: Date.now(),
});

// Keep stdin as raw Buffers (no setEncoding) so hex logs are byte-exact.
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();

function stop() {
  if (stopped) return;
  stopped = true;
  try {
    writeRecord({ type: "stop" });
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdout.write("\x1b[?2004l");
  } catch {
    // Ignore teardown errors.
  }
  try {
    fs.closeSync(fd);
  } catch {
    // Already closed.
  }
  process.exit(0);
}

process.stdin.on("data", (chunk) => {
  const buf = Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(String(chunk), "utf8");
  if (buf.length === 1 && buf[0] === 0) {
    stop();
    return;
  }
  try {
    writeRecord({
      type: "in",
      seq: seq++,
      bytes: buf.length,
      hex: buf.toString("hex"),
    });
  } catch {
    // Log fd closed during shutdown — stop quietly.
    stop();
  }
});

process.stdin.on("end", stop);
process.stdin.on("close", stop);
process.on("SIGHUP", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", () => {
  // Raw mode disables terminal-generated SIGINT; if an OS signal still arrives,
  // record it and keep the helper alive so tests can assert exact byte traffic.
  try {
    writeRecord({ type: "sigint-signal" });
  } catch {
    // Ignore.
  }
});

const modeEscape = bracketed ? "\x1b[?2004h" : "\x1b[?2004l";
const banner =
  `\r\nSTOA_HELPER_READY pid=${process.pid} mode=${bracketed ? "2004" : "plain"}\r\n` +
  `STOA_COPY_LINE ${token}\r\n`;

process.stdout.write(modeEscape + banner, () => {
  writeRecord({ type: "announced", time: Date.now() });
});
