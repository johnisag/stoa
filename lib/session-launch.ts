/**
 * Single chokepoint for turning a persisted `Session` row into agent launch
 * options/argv. Historically several Session-shaped callers assembled launch
 * options independently — the shell short-circuit, the injection-defense model
 * clamp, and native-fork parent resolution — and any one could drift.
 *
 * SECURITY: the model clamp here is ONE layer of a LAYERED defense — it is not
 * the sole guarantee, so don't rely on it alone.
 *   - STATIC agents (Claude): `resolveModelForAgent` drops a legacy /
 *     foreign / injection-shaped model to the static-catalog value (or the
 *     agent's default) HERE, so it can never reach `--model`.
 *   - FREE-TEXT agents (Codex/Hermes/Kilo/Kimi and others): a legitimate model
 *     is forwarded VERBATIM (the point of a free-text agent), so the write
 *     boundary rejects non-`isSafeModel` values and every launch uses a
 *     shell-less pty argv (one discrete token) or shell-quoted tmux flags.
 *
 * Pure (no I/O) so it is unit-testable and shared by the client (pty re-attach in
 * lib/client/backend.ts + components/Pane) and the server tmux launch route.
 * Depends only on other pure modules — never on a server-only value import.
 */

import {
  buildAgentArgs,
  getProvider,
  type BuildFlagsOptions,
  type AgentSpawn,
  type AgentType,
} from "./providers";
import { resolveModelForAgent } from "./model-catalog";
import { getProviderDefinition } from "./providers/registry";
import { resolveNativeForkParentId } from "./fork";
import type { Session } from "./db";

/** Per-call overrides layered on top of what the Session row itself dictates. */
export interface SessionLaunchOptions {
  /** First-launch prompt to send. Omitted on a re-attach so it isn't resent. */
  initialPrompt?: string;
  /**
   * Explicit native-fork parent id. `undefined` = self-resolve from `allSessions`
   * (a not-yet-started native fork resumes its parent); an explicit value —
   * including `null` — overrides that self-resolution.
   */
  parentSessionId?: string | null;
  /** Session list used to self-resolve a native fork's parent id when needed. */
  allSessions?: Session[];
}

/**
 * True when the launch carries a custom settings file — one the provider's
 * launch flag really delivers. Such a file decides the model too, exactly like
 * `claude --settings <file>`: its ANTHROPIC_MODEL and alias mappings, since a
 * `--model` passed alongside would outrank the file.
 */
export function settingsFileDecidesModel(
  agentType: AgentType,
  settingsFile: string | null | undefined
): boolean {
  return (
    Boolean(settingsFile) &&
    Boolean(getProviderDefinition(agentType).settingsFlag)
  );
}

function resolveLaunchOptions(
  session: Session,
  opts: SessionLaunchOptions | undefined,
  forceAutoApproveOff: boolean
): { agentType: AgentType; options: BuildFlagsOptions } | null {
  const agentType: AgentType = session.agent_type || "claude";
  if (getProvider(agentType).id === "shell") return null;

  const parentSessionId =
    opts?.parentSessionId !== undefined
      ? opts.parentSessionId
      : opts?.allSessions
        ? resolveNativeForkParentId(session, opts.allSessions)
        : null;

  const forceNoBypass =
    forceAutoApproveOff ||
    session.approval_mode === "prompt" ||
    // Interactive launches never apply an OS sandbox wrap, so a persisted
    // "sandboxed-auto" tier must fail closed to prompt rather than run an
    // unconfined permission bypass.
    session.approval_mode === "sandboxed-auto";

  const options: BuildFlagsOptions = {
    sessionId: session.claude_session_id,
    parentSessionId,
    autoApprove: !forceNoBypass && Boolean(session.auto_approve),
    // Static-agent clamp: a legacy/foreign model is dropped to the safe catalog
    // value here. Free-text models pass through verbatim (guarded at the write
    // boundary by isSafeModel + shell-less argv / shell-quoted tmux tokens).
    model: settingsFileDecidesModel(agentType, session.settings_file)
      ? undefined
      : resolveModelForAgent(agentType, session.model),
    // The session's settings file rides along on EVERY launch (fresh, resume,
    // fork) so it resumes on the same backend it started on.
    settingsFile: session.settings_file ?? null,
    initialPrompt: opts?.initialPrompt,
  };

  return { agentType, options };
}

/**
 * The ordinary interactive Session→options resolver. Applies the shell
 * short-circuit (`null`), the model clamp, and native-fork parent resolution in
 * one place so every launch path builds from identical options.
 */
export function resolveSessionLaunchOptions(
  session: Session,
  opts?: SessionLaunchOptions
): { agentType: AgentType; options: BuildFlagsOptions } | null {
  return resolveLaunchOptions(session, opts, false);
}

/**
 * Scheduled `create_session` launch options: the exact same interactive
 * resolver with auto-approve forced OFF regardless of the row's toggle. It is
 * not a separate launch target or profile — just an ordinary session spawn that
 * can never emit a permission-bypass flag.
 */
export function resolveScheduledSessionLaunchOptions(
  session: Session,
  opts?: SessionLaunchOptions
): { agentType: AgentType; options: BuildFlagsOptions } | null {
  return resolveLaunchOptions(session, opts, true);
}

/**
 * Build the clean pty spawn argv for a Session through the single resolver.
 * Returns an empty spawn for a plain shell session.
 */
export function buildAgentArgsForSession(
  session: Session,
  opts?: SessionLaunchOptions
): AgentSpawn {
  const resolved = resolveSessionLaunchOptions(session, opts);
  if (!resolved) return { binary: "", args: [] };
  return buildAgentArgs(resolved.agentType, resolved.options);
}

/**
 * Build clean spawn argv for a scheduled `create_session` through the ordinary
 * interactive resolver with auto-approve forced off.
 */
export function buildScheduledAgentArgsForSession(
  session: Session,
  opts?: SessionLaunchOptions
): AgentSpawn {
  const resolved = resolveScheduledSessionLaunchOptions(session, opts);
  if (!resolved) return { binary: "", args: [] };
  return buildAgentArgs(resolved.agentType, resolved.options);
}
