/**
 * Prompt-queue idle delivery actor (the ONE remaining terminal-writing status
 * tick stage for the retained product — durable Tasks `queue_prompt` and the
 * session queue route both deliver through lib/prompt-queue).
 *
 * Invariants:
 *  - Never paste into running, error, dead, or rate-limited sessions, or over an
 *    open permission/trust/question prompt (`s.prompt != null`).
 *  - A settled "waiting" turn with NO prompt is acknowledged (a detector state
 *    mutation, NOT a terminal write) so it flips to "idle" next tick.
 *  - Once-per-idle-period guard (`queueDispatched`) is set SYNCHRONOUSLY before
 *    the fire-and-forget paste starts, so two overlapping ticks can never paste
 *    the same prompt twice while one paste is still in flight. Observing a
 *    non-idle state (running, waiting without prompt, prompt, rate limit, error,
 *    dead, or empty queue) re-arms it for the next idle period.
 *  - Dequeue ONLY after `pasteText` resolves, and only if item 0 is still the
 *    exact text that was pasted (`expectedText` guard in dequeuePrompt).
 *
 * Pure decisions + injected I/O deps keep this module unit-testable without a
 * terminal, DB, or child process.
 */

import type { ManagedStatus } from "./session-status";
import type { SessionBackend } from "./session-backend";

/** Persistent cross-tick guard state owned by server.ts. */
export interface TickMaps {
  /** Once-per-idle-period: a queued prompt was pasted this idle period. */
  queueDispatched: Set<string>;
}

/** I/O boundaries injected by server.ts. */
export interface TickDeps {
  backend: () => SessionBackend;
  peekPrompt: (id: string) => string | null;
  /** Dequeue item 0 ONLY if it still equals `expectedText`. */
  dequeuePrompt: (id: string, expectedText: string) => void;
  /** Promote a settled (prompt-less) waiting turn to idle so its queue dispatches
   * next tick. NOT a terminal write. */
  acknowledge: (name: string) => void;
}

/** Built once per tick and passed to the queue actor. */
export interface TickContext {
  maps: TickMaps;
  deps: TickDeps;
  /** Fresh-per-tick write arbiter: grants at most one write per session per tick. */
  claimWrite: (id: string) => boolean;
}

/** The single terminal write this tick may perform. */
export interface WriteIntent {
  kind: "pasteText";
  sessionName: string;
  text: string;
  onCommit?: () => void;
  onFail?: () => void;
}

export interface WriteActor {
  name: "queue";
  /** Label used for the console.error line on a failed paste. */
  failLog: string;
  /** Pure except for setting its synchronous once-guard / acknowledge side
   * effect. Returns the intent to fire, or null to skip. */
  decide: (ctx: TickContext, s: ManagedStatus) => WriteIntent | null;
}

/** Fresh-per-tick write arbiter: grants at most one write per session per tick. */
export function makeClaimWrite(): (id: string) => boolean {
  const claimed = new Set<string>();
  return (id: string): boolean => {
    if (claimed.has(id)) return false;
    claimed.add(id);
    return true;
  };
}

/** Fire a decided intent fire-and-forget: onCommit runs ONLY on a resolved
 * paste, onFail on rejection (re-arming the idle guard for a later tick).
 * Returns synchronously so one slow pane never stalls the tick. */
export function runWriteActor(
  actor: WriteActor,
  ctx: TickContext,
  s: ManagedStatus
): void {
  const intent = actor.decide(ctx, s);
  if (!intent) return;
  void ctx.deps
    .backend()
    .pasteText(intent.sessionName, intent.text, { enter: true })
    .then(() => intent.onCommit?.())
    .catch((err) => {
      intent.onFail?.();
      console.error(actor.failLog, err);
    });
}

/** Idle-boundary prompt-queue delivery. */
export const queueActor: WriteActor = {
  name: "queue",
  failLog: "queue dispatch failed:",
  decide(ctx, s) {
    const { maps, deps } = ctx;
    // A rate-limited session sits at a provider limit notice even when its status
    // classifier reads "idle" — pasting there types into a blocked TUI. Re-arm and
    // leave delivery for after the limit clears on its own (no auto-resume).
    if (s.rateLimit) {
      maps.queueDispatched.delete(s.id);
      return null;
    }
    const next = deps.peekPrompt(s.id);
    if (
      next == null ||
      s.status === "running" ||
      s.status === "error" ||
      s.status === "dead" ||
      // An open permission/trust/question prompt is NEVER written to or
      // acknowledged past — the human must answer it first.
      s.prompt != null
    ) {
      maps.queueDispatched.delete(s.id);
      return null;
    }
    if (s.status === "waiting") {
      // Settled turn with no prompt: a non-idle observation, so re-arm the
      // once-per-idle guard and flip to idle for next tick's delivery. Still
      // never paste on the waiting tick itself.
      maps.queueDispatched.delete(s.id);
      deps.acknowledge(s.name);
      return null;
    }
    // Fail closed: only an explicit "idle" status may receive a paste.
    if (s.status !== "idle") return null;
    if (maps.queueDispatched.has(s.id)) return null;
    if (!ctx.claimWrite(s.id)) return null;
    maps.queueDispatched.add(s.id);
    return {
      kind: "pasteText",
      sessionName: s.name,
      text: next,
      onCommit: () => deps.dequeuePrompt(s.id, next),
      onFail: () => maps.queueDispatched.delete(s.id),
    };
  },
};
