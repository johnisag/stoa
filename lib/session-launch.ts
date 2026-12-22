/**
 * Single chokepoint for turning a persisted `Session` row into agent launch argv
 * (#32). Historically several Session-shaped callers assembled the launch options
 * independently — the shell short-circuit, the injection-defense model clamp, the
 * MCP-arg parse, and the native-fork parent resolution — and any one of them could
 * drift or forget a step. This module funnels ALL of that into ONE resolver so the
 * pieces can't diverge and, crucially, so the model clamp is NON-BYPASSABLE.
 *
 * SECURITY: the model clamp here is ONE layer of a LAYERED defense — it is not
 * the sole guarantee, so don't rely on it alone.
 *   - STATIC agents (Claude): `resolveModelForAgent` drops a legacy /
 *     foreign / injection-shaped model to the STATIC-catalog value (or the
 *     agent's default) HERE, so it can never reach `--model`.
 *   - FREE-TEXT agents (Codex/Hermes/Kilo/Kimi and others): a legitimate model is forwarded
 *     VERBATIM (the whole point of a free-text agent), so this clamp does NOT
 *     neutralize it. What keeps THAT safe lives at the BOUNDARIES: the session
 *     create route rejects a non-`isSafeModel` model and the model is immutable
 *     afterward, and every launch uses a shell-less pty argv (one discrete
 *     token) or shell-quoted tmux flags — so a metacharacter can't inject.
 * Routing every Session→argv path through here is what keeps the static-agent
 * clamp and the MCP/fork resolution from DRIFTING; the free-text injection
 * defense is the write-boundary gate + shell-less argv, not this function alone.
 *
 * Pure (no I/O) so it can be unit-tested and shared by the client (pty re-attach in
 * lib/client/backend.ts + components/Pane) and the first-launch path (app/page.tsx).
 * Depends only on other pure modules — never on a server-only value import — so it
 * stays safe to pull into a "use client" component.
 */

import {
  buildAgentArgs,
  parseMcpLaunchArgs,
  getProvider,
  type BuildFlagsOptions,
  type AgentSpawn,
  type AgentType,
} from "./providers";
import { resolveModelForAgent } from "./model-catalog";
import { getProviderDefinition } from "./providers/registry";
import { resolveNativeForkParentId } from "./fork";
import { coerceApprovalMode } from "./sandbox/types";
import type { Session } from "./db";
import { isInteractiveSessionRole } from "./session-role";

/** Process-local identity consumed by the orchestration MCP server. */
export const STOA_CONDUCTOR_SESSION_ENV = "STOA_CONDUCTOR_SESSION_ID";

export function isGenericSessionLaunchAllowed(session: Session): boolean {
  return isInteractiveSessionRole(session);
}

/** Server-owned launch profiles are intentionally not reproducible from the
 * generic Session fields: doing so would silently restore tools/MCP/authority. */
export function assertGenericSessionLaunchAllowed(session: Session): void {
  if (!isGenericSessionLaunchAllowed(session)) {
    throw new Error(
      `Session ${session.id} has an internal launch profile and cannot be recreated, resumed, or forked generically`
    );
  }
}

/**
 * Environment attached to a persisted session launch.
 *
 * `mcp_launch_args` is the durable conductor discriminator. Providers whose MCP
 * configuration lives in a file (and Hermes, whose registration is global) use
 * an intentionally empty JSON array as their conductor sentinel, so checking
 * truthiness here would silently drop their identity. Only SQL NULL means the
 * session is not a conductor.
 */
export function sessionLaunchEnv(session: Session): Record<string, string> {
  return session.mcp_launch_args !== null
    ? { [STOA_CONDUCTOR_SESSION_ENV]: session.id }
    : {};
}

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

/**
 * The single Session→options resolver. Applies, in ONE place and always:
 *   - the shell short-circuit (returns `null` — a plain shell has no agent argv),
 *   - the injection-defense model clamp (`resolveModelForAgent`),
 *   - the conductor MCP-arg parse (`parseMcpLaunchArgs`),
 *   - the native-fork parent resolution (`resolveNativeForkParentId`).
 *
 * Returns the resolved agent type alongside the `BuildFlagsOptions` so a caller
 * that also needs the tmux path (`provider.buildFlags`) uses the SAME clamped
 * options as the pty path. Returns `null` for a shell session so callers emit an
 * empty spawn without duplicating the short-circuit.
 */
export function resolveSessionLaunchOptions(
  session: Session,
  opts?: SessionLaunchOptions
): { agentType: AgentType; options: BuildFlagsOptions } | null {
  assertGenericSessionLaunchAllowed(session);
  const agentType: AgentType = session.agent_type || "claude";
  if (getProvider(agentType).id === "shell") return null;

  const parentSessionId =
    opts?.parentSessionId !== undefined
      ? opts.parentSessionId
      : opts?.allSessions
        ? resolveNativeForkParentId(session, opts.allSessions)
        : null;

  const options: BuildFlagsOptions = {
    sessionId: session.claude_session_id,
    parentSessionId,
    autoApprove: session.auto_approve,
    // #27 tri-state tier. NULL (pre-migration-53 row) derives from auto_approve
    // so behavior is unchanged; coerce fails closed to "prompt" on anything odd.
    // sandboxActive is left unset here (the OS-sandbox wrap + its detection are
    // computed on the server spawn path), so a "sandboxed-auto" reaching this
    // client-shared resolver fails closed to a no-bypass "prompt" launch.
    approvalMode: coerceApprovalMode(
      session.approval_mode ?? (session.auto_approve ? "full-bypass" : "prompt")
    ),
    // Static-agent clamp: a legacy/foreign model is dropped to the safe catalog
    // value here. A free-text agent (codex/hermes/kilo/kimi) forwards its model
    // VERBATIM — kept safe not by this clamp but by the write-boundary
    // isSafeModel gate (model immutable after create) + shell-less argv / tmux
    // quoting (see the module header).
    model: settingsFileDecidesModel(agentType, session.settings_file)
      ? undefined
      : resolveModelForAgent(agentType, session.model),
    // The session's settings file rides along on EVERY launch (fresh, resume,
    // fork): one that started on another backend via `--settings` must resume
    // on that same backend, not the provider's default.
    settingsFile: session.settings_file,
    // Replay the conductor's persisted MCP wiring (e.g. Codex's
    // `-c mcp_servers.stoa.*`). Parsed via the shared helper so no launch path
    // drifts — the bug that lost a conductor's MCP wiring on re-attach was exactly
    // two spawn sites parsing this differently.
    extraArgs: parseMcpLaunchArgs(session.mcp_launch_args),
    initialPrompt: opts?.initialPrompt,
  };

  return { agentType, options };
}

/**
 * Build the pty spawn argv for a Session, routed through the single resolver so the
 * model clamp always fires. Returns an empty spawn for a shell session. This is the
 * argv-array (shell-less) path; the tmux path in app/page.tsx consumes the SAME
 * resolved options via `resolveSessionLaunchOptions`.
 */
export function buildAgentArgsForSession(
  session: Session,
  opts?: SessionLaunchOptions
): AgentSpawn {
  const resolved = resolveSessionLaunchOptions(session, opts);
  if (!resolved) return { binary: "", args: [] };
  return buildAgentArgs(resolved.agentType, resolved.options);
}
