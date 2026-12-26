/**
 * Session Status Detection System
 *
 * States:
 * - "running" (GREEN): Sustained activity within cooldown period
 * - "waiting" (YELLOW): Cooldown expired, NOT acknowledged (needs attention)
 * - "error" (RED): a structured error is on the rendered screen (needs attention)
 * - "idle" (GRAY): Cooldown expired, acknowledged (user saw it)
 * - "dead": Session doesn't exist
 *
 * Detection Strategy (in priority order):
 * 1. Busy indicators + recent activity (highest priority - actively working)
 * 2. Waiting patterns - user input needed
 * 3. Error markers - a failed turn surfaced on the current screen
 * 4. Spike detection - activity timestamp changes (2+ in 1s = sustained)
 * 5. Cooldown - 2s grace period after activity stops
 */

import { getSessionBackend } from "./session-backend";
import { detectRateLimit, type RateLimitState } from "./rate-limit";
import {
  CLINE_APPROVAL_PROMPT,
  detectPrompt,
  type PromptState,
} from "./auto-steer";
import {
  shouldHoldWorkingToIdle,
  isInStartupGrace,
  createDebounceState,
  type DebounceState,
} from "./detection/debounce";

// Resolve the backend lazily (per use). Capturing it at module load would lock
// in the wrong choice before server.ts finalizes the pty-host fallback decision.

// Configuration constants
const CONFIG = {
  ACTIVITY_COOLDOWN_MS: 2000, // Grace period after activity
  SPIKE_WINDOW_MS: 1000, // Window to detect sustained activity
  SUSTAINED_THRESHOLD: 2, // Changes needed to confirm activity
  CACHE_VALIDITY_MS: 2000, // How long tmux cache is valid
  RECENT_ACTIVITY_MS: 120000, // Window for "recent" activity (2 min, tmux updates slowly)
} as const;

// Detection patterns
const BUSY_INDICATORS = [
  "esc to interrupt",
  "(esc to interrupt)",
  "· esc to interrupt",
];

const SPINNER_CHARS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const WHIMSICAL_WORDS = [
  "accomplishing",
  "actioning",
  "actualizing",
  "baking",
  "booping",
  "brewing",
  "calculating",
  "cerebrating",
  "channelling",
  "churning",
  "clauding",
  "coalescing",
  "cogitating",
  "combobulating",
  "computing",
  "concocting",
  "conjuring",
  "considering",
  "contemplating",
  "cooking",
  "crafting",
  "creating",
  "crunching",
  "deciphering",
  "deliberating",
  "determining",
  "discombobulating",
  "divining",
  "doing",
  "effecting",
  "elucidating",
  "enchanting",
  "envisioning",
  "finagling",
  "flibbertigibbeting",
  "forging",
  "forming",
  "frolicking",
  "generating",
  "germinating",
  "hatching",
  "herding",
  "honking",
  "hustling",
  "ideating",
  "imagining",
  "incubating",
  "inferring",
  "jiving",
  "manifesting",
  "marinating",
  "meandering",
  "moseying",
  "mulling",
  "mustering",
  "musing",
  "noodling",
  "percolating",
  "perusing",
  "philosophising",
  "pondering",
  "pontificating",
  "processing",
  "puttering",
  "puzzling",
  "reticulating",
  "ruminating",
  "scheming",
  "schlepping",
  "shimmying",
  "shucking",
  "simmering",
  "smooshing",
  "spelunking",
  "spinning",
  "stewing",
  "sussing",
  "synthesizing",
  "thinking",
  "tinkering",
  "transmuting",
  "unfurling",
  "unravelling",
  "vibing",
  "wandering",
  "whirring",
  "wibbling",
  "wizarding",
  "working",
  "wrangling",
];

const WAITING_PATTERNS = [
  /\[Y\/n\]/i,
  /\[y\/N\]/i,
  /Allow\?/i,
  /Approve\?/i,
  /Continue\?/i,
  /Press Enter to/i,
  /waiting for input/i,
  /\(yes\/no\)/i,
  /Do you want to/i,
  /Enter to confirm.*Esc to cancel/i,
  />\s*1\.\s*Yes/,
  /Yes, allow all/i,
  /allow all edits/i,
  /allow all commands/i,
];

// Hermes prints its session id in the startup banner, e.g.
// "Session: 20260531_133925_98d9fc". We capture it from the rendered screen so
// Stoa can later resume with `--resume <id>`. Hermes writes no session file
// until a clean exit, so the on-screen banner is the reliable capture source.
export const HERMES_SESSION_ID_RE = /Session:\s*(\d{8}_\d{6}_[0-9a-fA-F]+)/;

// Kimi Code prints its session id in the startup banner too, e.g.
// "Session: session_670b0345-ec99-4395-ac2a-c78fc4ca3291" (a "session_" + uuid).
// Same capture-from-screen approach as Hermes — and per-session, so two sessions
// in the same cwd get distinct ids (unlike the cwd-keyed on-disk index fallback).
export const KIMI_SESSION_ID_RE =
  /Session:\s*(session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export type SessionStatus = "running" | "waiting" | "idle" | "error" | "dead";

// Markers that the SESSION/agent itself failed (provider/auth/usage), NOT
// errors the agent merely prints while working on your code (a Traceback or
// "Error code: 404" in normal output is the agent doing its job — flagging
// those would false-positive and wedge a healthy session red). So we match only
// unambiguous provider-failure envelopes, on the last few rendered lines.
// Best-effort + deliberately narrow (prefer false-negatives — the detector is
// shared across all agents); tune against real transcripts.
export const ERROR_PATTERNS: RegExp[] = [
  // Provider API error envelope: an HTTP code AND a request-error type together.
  /\bError code: \d{3}\b[^\n]*\binvalid_request_error\b/i,
  /You're out of (extra )?usage/i, // credit/usage exhausted
  // Quota/credit exhaustion only — deliberately NOT "rate limit exceeded":
  // pure rate-limit phrasing is the rate-limit detector's bucket (a recoverable
  // count-down-and-resume wait, surfaced via detectRateLimit), not an error (#51).
  /\bquota (exceeded|exhausted)\b/i,
  /\binsufficient[_ ](quota|credit|balance)\b/i,
];

interface StateTracker {
  lastChangeTime: number;
  acknowledged: boolean;
  lastActivityTimestamp: number;
  spikeWindowStart: number | null;
  spikeChangeCount: number;
}

interface SessionCache {
  data: Map<string, number>;
  updatedAt: number;
}

// Content analysis helpers
function checkBusyIndicators(content: string): boolean {
  const lines = content.split("\n");
  // Focus on last 10 lines to avoid old scrollback false positives
  const recentContent = lines.slice(-10).join("\n").toLowerCase();

  // Check text indicators in recent lines
  if (BUSY_INDICATORS.some((ind) => recentContent.includes(ind))) return true;

  // Check whimsical words + "tokens" pattern in recent lines
  if (
    recentContent.includes("tokens") &&
    WHIMSICAL_WORDS.some((w) => recentContent.includes(w))
  )
    return true;

  // Check spinners in last 5 lines
  const last5 = lines.slice(-5).join("");
  if (SPINNER_CHARS.some((s) => last5.includes(s))) return true;

  return false;
}

// Cline draws its approval dialog ABOVE a three-line footer with blank rows in
// between, so the dialog's key line is further up than the five-line window used
// for the other patterns. It gets its own, taller window.
const CLINE_APPROVAL_WINDOW = 10;

/** Exported for tests. */
export function checkWaitingPatterns(content: string): boolean {
  const lines = content.split("\n");
  const recentLines = lines.slice(-5).join("\n");
  if (WAITING_PATTERNS.some((p) => p.test(recentLines))) return true;
  return CLINE_APPROVAL_PROMPT.test(
    lines.slice(-CLINE_APPROVAL_WINDOW).join("\n")
  );
}

function checkErrorPatterns(content: string): boolean {
  const recentLines = content.split("\n").slice(-8).join("\n");
  return ERROR_PATTERNS.some((p) => p.test(recentLines));
}

// Last line with visible content from an already-captured screen. Lets the
// status poll derive the preview line from the SAME capture getStatus took,
// instead of a second backend.capture() round-trip per session per poll.
function lastNonEmptyLine(content: string): string {
  const lines = content.split("\n").filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

class SessionStatusDetector {
  private trackers = new Map<string, StateTracker>();
  private cache: SessionCache = { data: new Map(), updatedAt: 0 };
  // Hermes session ids captured from the rendered startup banner, memoized per
  // session (the banner prints once and may scroll off). Read by the status
  // route to persist for resume.
  private hermesSessionIds = new Map<string, string>();

  // Kimi Code session ids captured from its rendered startup banner, memoized
  // per session (the banner prints once and may scroll off). Same as Hermes.
  private kimiSessionIds = new Map<string, string>();

  // Per-session debounce state for the working→idle transition (Herdr-inspired
  // PendingIdleConfirmation). Prevents Fleet Board / notification flicker.
  private debounceStates = new Map<string, DebounceState>();

  // The last published status per session — the debounce logic needs the
  // PREVIOUS status to decide whether a working→idle transition should be held.
  private lastStatuses = new Map<string, SessionStatus>();

  // First parsed reset per session while its limit notice stays on screen. The
  // notice is static text: re-parsing it against a later "now" would push the
  // reset into the future forever.
  private rateLimitResets = new Map<string, number>();

  // Cache management
  async refreshCache(): Promise<void> {
    if (Date.now() - this.cache.updatedAt < CONFIG.CACHE_VALIDITY_MS) return;

    try {
      const sessions = await getSessionBackend().listWithActivity();

      const newData = new Map<string, number>();
      for (const { name, activity } of sessions) {
        if (name && activity) newData.set(name, activity || 0);
      }

      this.cache = { data: newData, updatedAt: Date.now() };
    } catch {
      // Keep existing cache on error
    }
  }

  sessionExists(name: string): boolean {
    return this.cache.data.has(name);
  }

  getTimestamp(name: string): number {
    return this.cache.data.get(name) || 0;
  }

  async capturePane(name: string): Promise<string> {
    const stdout = await getSessionBackend().capture(name);
    const trimmed = stdout.trim();
    // Capture the Hermes banner session id once (cheap; once set, has() short-
    // circuits the regex). Agent-agnostic here — only Hermes prints this line.
    if (!this.hermesSessionIds.has(name)) {
      const m = trimmed.match(HERMES_SESSION_ID_RE);
      if (m) this.hermesSessionIds.set(name, m[1]);
    }
    // Likewise capture Kimi Code's banner session id (distinct regex — only a
    // Kimi banner matches). Per-session, so it disambiguates same-cwd sessions.
    if (!this.kimiSessionIds.has(name)) {
      const m = trimmed.match(KIMI_SESSION_ID_RE);
      if (m) this.kimiSessionIds.set(name, m[1]);
    }
    return trimmed;
  }

  /** Hermes session id captured from the startup banner, or null if not seen yet. */
  getHermesSessionId(name: string): string | null {
    return this.hermesSessionIds.get(name) ?? null;
  }

  /** Kimi Code session id captured from the startup banner, or null if not seen yet. */
  getKimiSessionId(name: string): string | null {
    return this.kimiSessionIds.get(name) ?? null;
  }

  private getTracker(name: string, timestamp: number): StateTracker {
    let tracker = this.trackers.get(name);
    if (!tracker) {
      tracker = {
        lastChangeTime: Date.now() - CONFIG.ACTIVITY_COOLDOWN_MS,
        acknowledged: true,
        lastActivityTimestamp: timestamp,
        spikeWindowStart: null,
        spikeChangeCount: 0,
      };
      this.trackers.set(name, tracker);
    }
    return tracker;
  }

  // Spike detection: filters single activity spikes from sustained activity
  private processSpikeDetection(
    tracker: StateTracker,
    currentTimestamp: number
  ): "running" | null {
    const now = Date.now();
    const timestampChanged = tracker.lastActivityTimestamp !== currentTimestamp;

    if (timestampChanged) {
      tracker.lastActivityTimestamp = currentTimestamp;

      const windowExpired =
        tracker.spikeWindowStart === null ||
        now - tracker.spikeWindowStart > CONFIG.SPIKE_WINDOW_MS;

      if (windowExpired) {
        // Start new detection window
        tracker.spikeWindowStart = now;
        tracker.spikeChangeCount = 1;
      } else {
        // Within window - count change
        tracker.spikeChangeCount++;
        if (tracker.spikeChangeCount >= CONFIG.SUSTAINED_THRESHOLD) {
          // Sustained activity confirmed
          tracker.lastChangeTime = now;
          tracker.acknowledged = false;
          tracker.spikeWindowStart = null;
          tracker.spikeChangeCount = 0;
          return "running";
        }
      }
    } else if (
      tracker.spikeChangeCount === 1 &&
      tracker.spikeWindowStart !== null
    ) {
      // Check if single spike should be filtered
      if (now - tracker.spikeWindowStart > CONFIG.SPIKE_WINDOW_MS) {
        tracker.spikeWindowStart = null;
        tracker.spikeChangeCount = 0;
      }
    }

    return null;
  }

  private isInSpikeWindow(tracker: StateTracker): boolean {
    return (
      tracker.spikeWindowStart !== null &&
      Date.now() - tracker.spikeWindowStart < CONFIG.SPIKE_WINDOW_MS
    );
  }

  private isInCooldown(tracker: StateTracker): boolean {
    return Date.now() - tracker.lastChangeTime < CONFIG.ACTIVITY_COOLDOWN_MS;
  }

  private getIdleOrWaiting(tracker: StateTracker): SessionStatus {
    return tracker.acknowledged ? "idle" : "waiting";
  }

  async getStatus(sessionName: string): Promise<SessionStatus> {
    return (await this.evaluate(sessionName)).status;
  }

  /**
   * Status AND the last rendered line from a SINGLE screen capture. The status
   * poll uses this so it captures once per session instead of twice (one for
   * getStatus, one for the preview line) — halving capture round-trips, which on
   * the Tier-2 pty-host backend are IPC requests.
   */
  async getStatusDetail(sessionName: string): Promise<{
    status: SessionStatus;
    lastLine: string;
    rateLimit: RateLimitState | null;
    prompt: PromptState | null;
  }> {
    const { status, content } = await this.evaluate(sessionName);
    const rateLimit = detectRateLimit(content);
    if (!rateLimit) {
      this.rateLimitResets.delete(sessionName);
    } else if (rateLimit.resetAt != null) {
      const first = this.rateLimitResets.get(sessionName) ?? rateLimit.resetAt;
      this.rateLimitResets.set(sessionName, first);
      rateLimit.resetAt = first;
    }
    // Rate-limit AND prompt detection both ride on the SAME rendered capture (no
    // extra round-trip). Surfaced always-on; the auto-resume / auto-answer
    // decisions + actions live upstream (server.ts status tick).
    return {
      status,
      lastLine: lastNonEmptyLine(content),
      rateLimit,
      prompt: detectPrompt(content),
    };
  }

  // Capture the screen once, then classify. Shared by getStatus/getStatusDetail
  // so the (potentially IPC-backed) capture happens exactly once per call.
  private async evaluate(
    sessionName: string
  ): Promise<{ status: SessionStatus; content: string }> {
    await this.refreshCache();

    // Dead check
    if (!this.sessionExists(sessionName)) {
      this.trackers.delete(sessionName);
      this.debounceStates.delete(sessionName);
      this.lastStatuses.delete(sessionName);
      return { status: "dead", content: "" };
    }

    const timestamp = this.getTimestamp(sessionName);
    const tracker = this.getTracker(sessionName, timestamp);
    const content = await this.capturePane(sessionName);
    let status = this.classify(content, tracker, timestamp);

    // --- Herdr-inspired enhancements (layered on top of classify) ---

    const now = Date.now();
    let debounce = this.debounceStates.get(sessionName);
    if (!debounce) {
      debounce = createDebounceState(now);
      this.debounceStates.set(sessionName, debounce);
    }

    // Startup grace window: during the first few seconds, suppress false
    // idle readings from agent boot output (banners, loading screens).
    // ONLY coerce idle→running — never mask error, waiting, or dead. An
    // agent that crashes or prompts on startup must surface immediately.
    if (isInStartupGrace(debounce, now) && status === "idle") {
      status = "running";
    }

    // Working→idle debounce: require N consecutive idle readings before
    // publishing the transition. Prevents Fleet Board / notification flicker
    // from spinner redraw gaps.
    const previous = this.lastStatuses.get(sessionName) ?? status;
    if (
      shouldHoldWorkingToIdle(
        debounce,
        previous,
        status,
        false, // agentChanged — not tracked here yet (future: agent swap detection)
        false, // processExited — dead check above handles this
        now
      )
    ) {
      status = "running"; // hold the previous running status
    }

    this.lastStatuses.set(sessionName, status);
    return { status, content };
  }

  // Pure-ish classification over an already-captured screen (mutates the
  // tracker's activity/spike state as a side effect, exactly as before).
  private classify(
    content: string,
    tracker: StateTracker,
    timestamp: number
  ): SessionStatus {
    // 1. Busy indicators in last 10 lines (highest priority - Claude is actively working)
    // No activity timestamp check needed since we only look at recent terminal lines
    if (checkBusyIndicators(content)) {
      tracker.lastChangeTime = Date.now();
      tracker.acknowledged = false;
      return "running";
    }

    // 2. Waiting patterns (only if not actively running)
    if (checkWaitingPatterns(content)) return "waiting";

    // 3. Error markers on the current screen (not working, not awaiting input).
    //    Checked after busy/waiting so an actively-retrying agent still reads
    //    as running; surfaces a turn that failed and needs attention.
    //    EXCEPTION (#51): error and rate-limit phrasings overlap on real screens
    //    ("API Error: 429 … Rate limit exceeded … resets at 3:30 pm"). When the
    //    SAME screen carries a rate-limit notice WITH a parsed reset time, that
    //    is a recoverable count-down-and-resume wait, not a failed turn — an
    //    "error" status here would block auto-resume upstream (the tick never
    //    nudges an errored session). No reset time → still an error.
    if (checkErrorPatterns(content)) {
      const limit = detectRateLimit(content);
      if (!limit || limit.resetAt == null) return "error";
    }

    // 4. Spike detection
    const spikeResult = this.processSpikeDetection(tracker, timestamp);
    if (spikeResult) return spikeResult;

    // 5. During spike window, maintain stable status
    if (this.isInSpikeWindow(tracker)) {
      return this.isInCooldown(tracker)
        ? "running"
        : this.getIdleOrWaiting(tracker);
    }

    // 6. Cooldown check
    if (this.isInCooldown(tracker)) return "running";

    // 7. Cooldown expired
    return this.getIdleOrWaiting(tracker);
  }

  acknowledge(sessionName: string): void {
    const tracker = this.trackers.get(sessionName);
    if (tracker) tracker.acknowledged = true;
  }

  cleanup(): void {
    for (const [name] of this.trackers) {
      if (!this.sessionExists(name)) this.trackers.delete(name);
    }
    for (const [name] of this.hermesSessionIds) {
      if (!this.sessionExists(name)) this.hermesSessionIds.delete(name);
    }
    for (const [name] of this.kimiSessionIds) {
      if (!this.sessionExists(name)) this.kimiSessionIds.delete(name);
    }
    for (const [name] of this.debounceStates) {
      if (!this.sessionExists(name)) this.debounceStates.delete(name);
    }
    for (const [name] of this.lastStatuses) {
      if (!this.sessionExists(name)) this.lastStatuses.delete(name);
    }
    for (const [name] of this.rateLimitResets) {
      if (!this.sessionExists(name)) this.rateLimitResets.delete(name);
    }
  }
}

/**
 * One detector per Node process.
 *
 * On globalThis (pattern: lib/prompt-queue.ts, pty/registry.ts, server-events.ts):
 * `server.ts` runs through tsx while the API routes are compiled into their own
 * module graph, so each side would otherwise build its own detector. Two
 * detectors means double `capture()` work per tick over Tier 2 IPC, and — the
 * real cost — the Hermes/Kimi name maps are pruned only by `cleanup()`, which
 * the status route calls in the API graph, so the server graph's copy grew for
 * the life of the process.
 */
const shared = globalThis as typeof globalThis & {
  __stoaStatusDetector?: SessionStatusDetector;
};

export const statusDetector = (shared.__stoaStatusDetector ??=
  new SessionStatusDetector());
