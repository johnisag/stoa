// Exercise the detector against the in-process registry this test spawns into.
// Force the in-process pty backend on EVERY OS: without STOA_BACKEND=pty,
// POSIX defaults to the tmux backend, so statusDetector would shell out to tmux
// (absent on CI) instead of reading the registry these tests populate. PTY_HOST=0
// keeps it Tier-1 (no daemon).
process.env.STOA_BACKEND = "pty";
process.env.STOA_PTY_HOST = "0";

import { describe, it, expect, afterEach } from "vitest";
import {
  spawnSession,
  killSession,
  _resetRegistryForTests,
} from "@/lib/session-backend/pty/registry";
import { statusDetector } from "@/lib/status-detector";

afterEach(async () => {
  await _resetRegistryForTests();
});

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 6000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return fn();
}

// node -e program that prints `text`, then stays alive so we can inspect it.
function printAndHold(text: string): string[] {
  return [
    "-e",
    `process.stdout.write(${JSON.stringify(text)}); setInterval(() => {}, 1000)`,
  ];
}

describe("VT rendering — the status-detection safety net", () => {
  it("collapses a self-overwriting spinner to a single rendered line", async () => {
    // Writes \r + frame repeatedly with NO newline: a real terminal overwrites
    // the same row. If capture() returned the raw byte stream instead of the
    // rendered grid, we'd see 20 'working' lines and status detection would break.
    const code = `let i=0;const t=setInterval(()=>{process.stdout.write('\\r'+['|','/','-','\\\\'][i%4]+' working');if(++i>=20)clearInterval(t)},5);setTimeout(()=>{},3000)`;
    const s = spawnSession("vt-spin", {
      binary: "node",
      args: ["-e", code],
      cwd: process.cwd(),
    });
    await waitFor(() => s.capture().includes("working"));
    const occurrences = (s.capture().match(/working/g) || []).length;
    expect(occurrences).toBe(1);
    killSession("vt-spin");
  });

  it("detects a busy agent ('esc to interrupt') as running", async () => {
    // Live smoke test for spawn → rendered capture → statusDetector wiring.
    // Static screen classification cases live in status-detector-screen.test.ts.
    spawnSession("vt-busy", {
      binary: "node",
      args: printAndHold("Working... (123 tokens) esc to interrupt\r\n"),
      cwd: process.cwd(),
    });
    const ok = await waitFor(
      async () => (await statusDetector.getStatus("vt-busy")) === "running"
    );
    expect(ok).toBe(true);
    killSession("vt-busy");
  });
});
