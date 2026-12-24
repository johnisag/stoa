// Unit tests for status classification over rendered screens, with the session
// backend's listWithActivity/capture mocked and time driven by fake timers (so
// cache validity, startup grace, cooldown, and idle debounce never cost real ms).
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  vi,
} from "vitest";
import type { SessionStatus } from "@/lib/status-detector";

const backend = vi.hoisted(() => ({
  listWithActivity: vi.fn(),
  capture: vi.fn(),
}));

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => backend,
}));

import { statusDetector, ERROR_PATTERNS } from "@/lib/status-detector";

// name → rendered screen (newline-joined lines, as backend.capture() returns).
const screens = new Map<string, string>();

beforeAll(() => {
  vi.useFakeTimers();
});

afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  // Monotonically advance fake time well past cache validity (2s), cooldown (2s),
  // and startup grace (3s) so each test's session list is read fresh and clocks
  // never jump backwards relative to cached/tracker timestamps.
  vi.advanceTimersByTime(60_000);
  screens.clear();
  backend.listWithActivity.mockReset();
  backend.capture.mockReset();
  backend.listWithActivity.mockImplementation(async () =>
    Array.from(screens.keys(), (name) => ({ name, activity: 1_000 }))
  );
  backend.capture.mockImplementation(
    async (name: string) => screens.get(name) ?? ""
  );
});

// Step fake time until the session reports `expected` (grace/cooldown/debounce
// settle deterministically). Returns the last observed status for assertion.
async function statusAfterSettling(
  name: string,
  expected: SessionStatus
): Promise<SessionStatus> {
  let last: SessionStatus = await statusDetector.getStatus(name);
  for (let i = 0; last !== expected && i < 10; i++) {
    vi.advanceTimersByTime(1500);
    last = await statusDetector.getStatus(name);
  }
  return last;
}

describe("screen classification — getStatus / getStatusDetail", () => {
  it("detects a confirmation prompt ('[Y/n]') as waiting", async () => {
    const name = "unit-wait-yn";
    screens.set(name, "Do you want to proceed? [Y/n]\n");
    expect(await statusAfterSettling(name, "waiting")).toBe("waiting");
  });

  it("keeps Cline's approval dialog waiting even after it is acknowledged", async () => {
    // The dialog's key line sits above a blank-padded three-line footer, outside
    // the five-line window. Enter approves it, so it must never settle to idle:
    // the prompt queue pastes its next message into an idle session.
    const name = "unit-wait-cline";
    const screen = [
      "Cline needs permission",
      "",
      "Approve tool call?",
      "",
      "run_commands",
      "",
      "  $ echo hi",
      "",
      " [y] Approve   [n] Deny",
      "",
      "",
      "GLM-5.4 (5,354) $0.00",
      "C:/work/repo",
      "Auto-approve all disabled (Shift+Tab)",
    ].join("\n");
    screens.set(name, screen);
    expect(await statusDetector.getStatus(name)).toBe("waiting");
    statusDetector.acknowledge(name);
    const detail = await statusDetector.getStatusDetail(name);
    expect(detail.status).toBe("waiting");
    expect(detail.prompt?.kind).toBe("freeform");
  });

  it("classifies a structured error on the rendered screen as 'error'", async () => {
    const name = "unit-err-400";
    screens.set(name, "Error code: 400 - {'type': 'invalid_request_error'}\n");
    expect(await statusAfterSettling(name, "error")).toBe("error");
  });
});

describe("getStatusDetail — status + last line from a single capture", () => {
  it("returns the status and the last rendered non-empty line from one capture", async () => {
    const name = "unit-detail-ok";
    screens.set(name, "scrollback noise\nLASTLINE_MARKER_7\n");
    expect(await statusAfterSettling(name, "idle")).toBe("idle");

    backend.capture.mockClear();
    const detail = await statusDetector.getStatusDetail(name);
    expect(backend.capture).toHaveBeenCalledTimes(1);
    expect(detail.status).toBe("idle");
    expect(detail.lastLine).toBe("LASTLINE_MARKER_7");
  });

  it("reports a non-existent session as dead with an empty last line", async () => {
    screens.set("unit-other-live", "hello\n");
    const detail = await statusDetector.getStatusDetail("detail-missing");
    expect(detail).toEqual({
      status: "dead",
      lastLine: "",
      rateLimit: null,
      prompt: null,
    });
    expect(backend.capture).not.toHaveBeenCalled();
  });

  it("keeps the first parsed reset while the same limit notice stays on screen", async () => {
    const name = "unit-rl-anchor";
    const reset = new Date(2040, 0, 1, 15, 0, 0).getTime();
    vi.setSystemTime(reset - 60_000);
    screens.set(name, "Claude usage limit reached. Try again at 3pm.\n");
    expect(
      (await statusDetector.getStatusDetail(name)).rateLimit?.resetAt
    ).toBe(reset);
    vi.setSystemTime(reset + 5_000);
    expect(
      (await statusDetector.getStatusDetail(name)).rateLimit?.resetAt
    ).toBe(reset); // before the fix: 3pm the next day
    screens.set(name, "> \n");
    vi.advanceTimersByTime(5_000);
    expect((await statusDetector.getStatusDetail(name)).rateLimit).toBeNull();
  });
});

describe("rate-limit vs error precedence (#51)", () => {
  // Regression: a screen carrying BOTH error wording ("API Error", "Rate limit
  // exceeded") AND a rate-limit notice WITH a reset time must not wedge on
  // "error" — the auto-resume tick never nudges an errored session, so the
  // episode was never resumed.
  it("a rate-limit screen WITH a reset time parks idle (not error) and exposes resetAt", async () => {
    const name = "unit-rl-reset";
    screens.set(
      name,
      '  ⎿ API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded."}}\n' +
        "  You've reached your usage limit. Your rate limit will reset at 3:30 pm.\n"
    );
    expect(await statusAfterSettling(name, "idle")).toBe("idle");
    const detail = await statusDetector.getStatusDetail(name);
    expect(detail.status).toBe("idle");
    expect(detail.rateLimit).not.toBeNull();
    expect(detail.rateLimit?.resetAt).not.toBeNull();
  });

  it("error + rate-limit wording WITHOUT a reset time still classifies as error", async () => {
    // No reset time → nothing to count down to; the error classification (and
    // its needs-attention surfacing) must be preserved.
    const name = "unit-rl-noreset";
    screens.set(
      name,
      "You're out of extra usage. HTTP 429 Too Many Requests.\n"
    );
    expect(await statusAfterSettling(name, "error")).toBe("error");
    const detail = await statusDetector.getStatusDetail(name);
    expect(detail.status).toBe("error");
    expect(detail.rateLimit?.resetAt ?? null).toBeNull();
  });
});

describe("ERROR_PATTERNS (session/provider failures only, kept narrow)", () => {
  const hit = (s: string) => ERROR_PATTERNS.some((p) => p.test(s));

  it("matches provider/session-failure envelopes", () => {
    expect(
      hit("Error: Error code: 400 - {'type': 'invalid_request_error'}")
    ).toBe(true);
    expect(hit("You're out of extra usage. Add more at ...")).toBe(true);
    expect(hit("quota exceeded")).toBe(true);
    expect(hit("insufficient_quota")).toBe(true);
  });

  it("does NOT flag errors the agent prints while doing its job", () => {
    // A stack trace or HTTP code in normal agent output is the agent working on
    // YOUR code — not the session failing. These must NOT wedge a session red.
    expect(hit("Traceback (most recent call last):")).toBe(false);
    expect(hit("A 404 returns Error code: 404 to the client.")).toBe(false);
    expect(hit("'type': 'invalid_request_error'")).toBe(false); // mention, no HTTP code
    expect(hit("I fixed the error and all tests pass.")).toBe(false);
    expect(hit("> ")).toBe(false);
  });

  it("does NOT bucket pure rate-limit phrasing as error (#51 — the rate-limit detector owns it)", () => {
    // These are all caught by detectRateLimit (lib/rate-limit.ts) and must
    // surface as a recoverable rate-limited state, never as a red error.
    expect(hit("rate limit exceeded")).toBe(false);
    expect(hit("rate limit exhausted")).toBe(false);
    expect(hit("You've reached your usage limit")).toBe(false);
    expect(hit("Your rate limit will reset at 3:30 pm")).toBe(false);
  });
});
