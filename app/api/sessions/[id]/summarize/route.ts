import { NextRequest, NextResponse } from "next/server";
import { getDb, queries, type Session } from "@/lib/db";
import { sessionKey, backendKeyForSession } from "@/lib/providers/registry";
import { randomUUID } from "crypto";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { getSessionBackend } from "@/lib/session-backend";
import {
  buildAgentArgs,
  getProvider,
  type AgentType,
  type AgentSpawn,
} from "@/lib/providers";
import { getDefaultModelForAgent, getModelOptions } from "@/lib/model-catalog";
import {
  parseClaudeTranscript,
  buildSummaryPrompt,
  sanitizeDigest,
} from "@/lib/summarize";
import {
  claudeProjectDirName,
  findClaudeProjectDir,
  expandHome,
  homeDir,
} from "@/lib/platform";
import { runClaudeOneshot } from "@/lib/claude-oneshot";
import {
  isGenericSessionLaunchAllowed,
  settingsFileDecidesModel,
} from "@/lib/session-launch";
import { settingsFileIsPresent } from "@/lib/claude-settings";

const backend = getSessionBackend();

/**
 * Clamp a session's STORED model to the provider's STATIC catalog
 * (getModelOptions), NOT isSupportedModelForAgent. A free-text agent (Hermes)
 * accepts ANY string verbatim, and the value rides into the spawn `-m <model>`
 * (and the shell-quoted tmux launch), so a non-catalog model is dropped to the
 * provider's own default rather than forwarded. Claude clamps to its fixed,
 * shell-inert catalog; Codex and other free-text agents fall back to blank or
 * their configured default when no static catalog token matches.
 * (See the model-token-injection convention.)
 */
function clampForkModel(agentType: AgentType, model: string | null): string {
  if (
    model &&
    getModelOptions(agentType).some((option) => option.value === model)
  ) {
    return model;
  }
  return getDefaultModelForAgent(agentType);
}

/**
 * Whether a summarize fork keeps the original session's auto-approve. Only
 * when the fork runs the same agent the user approved: an unknown stored agent
 * (a removed provider such as Cline) or a shell session forks as Claude, and a
 * bypass granted to another agent must not carry over to it.
 */
export function forkAutoApprove(
  sourceAgent: string | null | undefined,
  forkAgent: AgentType,
  storedAutoApprove: unknown
): boolean {
  return Boolean(storedAutoApprove) && (sourceAgent || "claude") === forkAgent;
}

/**
 * Assemble the provider-generic spawn for the fork: the SAME provider as the
 * original session (not a hardcoded Claude). Mirrors the canonical new-session /
 * orchestration path — provider.buildFlags for the tmux command string and
 * buildAgentArgs for the pty argv — so a fork of a codex/hermes session spawns
 * that CLI, not `claude`. Pure (no I/O) so it is unit-testable.
 *
 * `isRoot` is the POSIX root check (only meaningful for Claude's IS_SANDBOX
 * sandbox shim); the env prefix is only ever applied to the shell command
 * string, never to the clean pty argv.
 */
export function buildForkSpawn(opts: {
  agentType: AgentType;
  model: string | null;
  autoApprove: boolean;
  isRoot: boolean;
  // The original's settings file (`claude --settings <file>`): the fork starts
  // on the SAME provider backend it will later respawn on. Unset = default.
  settingsFile?: string | null;
}): { command: string; spawn: AgentSpawn } {
  const { agentType, autoApprove, isRoot, settingsFile } = opts;
  const provider = getProvider(agentType);
  // A custom settings file decides the model (settingsFileDecidesModel): a
  // `--model` here would outrank the file. Otherwise clamp the stored model to
  // the provider's static catalog before it reaches any spawn token (see
  // clampForkModel).
  const model = settingsFileDecidesModel(agentType, settingsFile)
    ? undefined
    : clampForkModel(agentType, opts.model);

  // Auto-approve as root needs IS_SANDBOX=1 for Claude's
  // --dangerously-skip-permissions; harmless (and only prepended to the shell
  // command string) for the other providers.
  const envPrefix = autoApprove && isRoot ? "IS_SANDBOX=1 " : "";
  const flags = provider.buildFlags({ autoApprove, model, settingsFile });
  const command = `${envPrefix}${provider.command} ${flags.join(" ")}`.trim();
  // Structured argv for the pty backend (no IS_SANDBOX/env prefix — that's a
  // POSIX-root sandbox concern handled by the tmux command path).
  const agentSpawn = buildAgentArgs(agentType, {
    autoApprove,
    model,
    settingsFile,
  });
  return { command, spawn: agentSpawn };
}

// Get Claude session ID from tmux environment
async function getClaudeSessionId(tmuxSession: string): Promise<string | null> {
  const sessionId = await backend.getEnv(tmuxSession, "CLAUDE_SESSION_ID");
  return sessionId && sessionId !== "null" ? sessionId : null;
}

// Encode path for Claude's project directory format (cross-platform).
function encodeProjectPath(cwd: string): string {
  return claudeProjectDirName(cwd);
}

// Read and parse Claude session JSONL file
function readClaudeSessionHistory(
  cwd: string,
  claudeSessionId: string
): string | null {
  const projectDir =
    findClaudeProjectDir(cwd) ||
    join(homedir(), ".claude", "projects", encodeProjectPath(cwd));
  const jsonlPath = join(projectDir, `${claudeSessionId}.jsonl`);

  if (!existsSync(jsonlPath)) {
    console.log(`[summarize] JSONL not found: ${jsonlPath}`);
    return null;
  }

  try {
    // Parsing (JSONL -> "User:/Assistant:" transcript) is a pure helper so it is
    // unit-tested and shared with the read-only GET digest.
    const content = readFileSync(jsonlPath, "utf-8");
    return parseClaudeTranscript(content);
  } catch (error) {
    console.error(`[summarize] Error reading JSONL:`, error);
    return null;
  }
}

// Fallback: Capture recent tmux scrollback (last 500 lines)
async function captureScrollback(sessionName: string): Promise<string> {
  return backend.capture(sessionName, { lines: 500 });
}

// Get the actual working directory from tmux pane
async function getTmuxCwd(sessionName: string): Promise<string | null> {
  return backend.getPanePath(sessionName);
}

// Generate a summary via the shared, cross-platform-safe `claude -p` runner. The
// instruction + the conversation are piped together on stdin (never argv — so the
// untrusted conversation can't be command-injected under the Windows shell, and
// nothing can blow the argv-length limit). sanitizeDigest strips control chars
// (keeping newlines) so the text is safe to render and, later, to re-inject.
async function generateSummary(conversation: string): Promise<string> {
  const stdout = await runClaudeOneshot(
    `${buildSummaryPrompt()}\n\n${conversation}`
  );
  return sanitizeDigest(stdout);
}

// Wait for Claude prompt to appear in tmux session
async function waitForClaudeReady(
  sessionName: string,
  maxAttempts = 30
): Promise<boolean> {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const stdout = await backend.capture(sessionName);
      // Look for Claude's status line which appears when UI is ready
      if (stdout.includes("⏵⏵") || stdout.includes("accept edits")) {
        return true;
      }
    } catch {
      // Ignore errors, keep polling
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

// Send text to tmux session using load-buffer + paste-buffer
async function sendToTmux(
  sessionName: string,
  text: string,
  pressEnter = true
): Promise<void> {
  await backend.pasteText(sessionName, text, { enter: pressEnter });
}

// Read the session's conversation: Claude's JSONL when available, else the
// terminal scrollback. Shared by the POST (fork) and GET (read-only) handlers.
async function readConversation(
  session: Session,
  tmuxSessionName: string,
  cwdExpanded: string
): Promise<string | null> {
  // Try to get full conversation from Claude's JSONL (only for Claude sessions)
  let conversation: string | null = null;
  if (session.agent_type === "claude") {
    const claudeSessionId = await getClaudeSessionId(tmuxSessionName);
    if (claudeSessionId && cwdExpanded) {
      console.log(`[summarize] Found Claude session ID: ${claudeSessionId}`);
      conversation = readClaudeSessionHistory(cwdExpanded, claudeSessionId);
      if (conversation) {
        console.log(`[summarize] Read ${conversation.length} chars from JSONL`);
      }
    }
  }

  // Fallback to terminal scrollback for non-Claude or if JSONL not available
  if (!conversation) {
    console.log(
      `[summarize] Using terminal scrollback for ${session.agent_type}`
    );
    conversation = await captureScrollback(tmuxSessionName);
  }

  return conversation;
}

// GET /api/sessions/[id]/summarize - Read-only digest of what the agent did.
// Returns the generated summary WITHOUT forking or touching the session, so you
// can catch up on a long autonomous run without scrolling the whole transcript.
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const db = getDb();
    const session = queries.getSession(db).get(id) as Session | undefined;

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    if (!isGenericSessionLaunchAllowed(session)) {
      return NextResponse.json(
        { error: "Internal sessions cannot be summarized or forked" },
        { status: 409 }
      );
    }

    // Use the session's live backend key (its tmux_name) so a renamed session
    // still resolves to the running pty/tmux — a bare {provider}-{id} key would
    // miss it after a rename and degrade the digest to working_directory-only.
    const tmuxSessionName = backendKeyForSession(session);

    const cwd =
      (await getTmuxCwd(tmuxSessionName)) || session.working_directory;
    const cwdExpanded = cwd ? expandHome(cwd) : homeDir();

    const conversation = await readConversation(
      session,
      tmuxSessionName,
      cwdExpanded
    );

    if (!conversation || conversation.trim().length < 100) {
      return NextResponse.json(
        { error: "No conversation found to summarize" },
        { status: 400 }
      );
    }

    const summary = await generateSummary(conversation);

    return NextResponse.json({ summary });
  } catch (error) {
    console.error("Error generating digest:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// POST /api/sessions/[id]/summarize - Summarize and create fresh session
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const { createFork = true, sendContext = true } = body;

    const db = getDb();
    const session = queries.getSession(db).get(id) as Session | undefined;

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    if (!isGenericSessionLaunchAllowed(session)) {
      return NextResponse.json(
        { error: "Internal sessions cannot be summarized or forked" },
        { status: 409 }
      );
    }
    // The fork starts with the session's --settings file, and Claude Code exits
    // at once when it is gone: refuse before the summary is even generated.
    if (
      createFork &&
      session.settings_file &&
      !settingsFileIsPresent(session.settings_file)
    ) {
      return NextResponse.json(
        { error: `Settings file not found: ${session.settings_file}` },
        { status: 409 }
      );
    }

    // Use the session's live backend key (its tmux_name) so a renamed session
    // still resolves to the running pty/tmux. A bare {provider}-{id} key would
    // miss the live session after a rename.
    const tmuxSessionName = backendKeyForSession(session);

    // Get actual working directory from tmux
    const cwd =
      (await getTmuxCwd(tmuxSessionName)) || session.working_directory;
    const cwdExpanded = cwd ? expandHome(cwd) : homeDir();

    // Read the conversation (Claude JSONL, else terminal scrollback).
    const conversation = await readConversation(
      session,
      tmuxSessionName,
      cwdExpanded
    );

    if (!conversation || conversation.trim().length < 100) {
      return NextResponse.json(
        { error: "No conversation found to summarize" },
        { status: 400 }
      );
    }

    // Generate summary
    const summary = await generateSummary(conversation);

    // Create a new session with the summary as context
    let newSession: Session | null = null;
    if (createFork) {
      const newId = randomUUID();
      const newName = `${session.name} (fresh)`;
      // Normalize the stored agent_type through getProvider (its unknown → claude
      // fallback is single-sourced) so the fork spawns the SAME provider as the
      // original session and getProviderDefinition never throws on a stale value.
      // A non-spawnable provider (e.g. a "shell" session, whose provider has an
      // empty command) falls back to claude so the fork never hands backend.create
      // an empty binary — matching the pre-generic behavior for that edge.
      const forkProvider = getProvider(session.agent_type || "claude");
      const agentType: AgentType = forkProvider.command
        ? forkProvider.id
        : "claude";
      const autoApprove = forkAutoApprove(
        session.agent_type,
        agentType,
        session.auto_approve
      );
      const tmuxName = sessionKey({
        kind: "agent",
        provider: agentType,
        id: newId,
      });

      // Create new session in DB (using cwd already fetched above)
      queries.createSession(db).run(
        newId,
        newName,
        tmuxName,
        cwd,
        null, // no parent - fresh start
        session.model,
        `Continue from previous session. Here's a summary of the work so far:\n\n${summary}`,
        session.group_path,
        agentType,
        autoApprove ? 1 : 0,
        session.project_id || "uncategorized"
      );
      // The fresh session continues the original's work, so it keeps the
      // original's provider backend (claude --settings <file>).
      if (session.settings_file) {
        queries.setSessionSettingsFile(db).run(session.settings_file, newId);
      }

      newSession = queries.getSession(db).get(newId) as Session;
      const newTmuxSession = tmuxName;

      // Start the fresh session through the provider seam, spawning the SAME
      // provider as the original session (claude/codex/hermes) so a non-Claude
      // fork no longer silently launches `claude`. This is a fresh launch, so the
      // model IS passed (clamped to the provider's static catalog inside
      // buildForkSpawn). Hand-rolling Claude's flags here is what made this path
      // both ignore the model picker AND ignore the agent type.
      const isRoot = process.getuid?.() === 0;
      const { command, spawn: agentSpawn } = buildForkSpawn({
        agentType,
        model: session.model,
        autoApprove,
        isRoot,
        settingsFile: session.settings_file,
      });

      console.log(
        `[summarize] Creating session: ${newTmuxSession} (${command})`
      );
      await backend.create({
        name: newTmuxSession,
        cwd: cwdExpanded,
        command,
        binary: agentSpawn.binary,
        args: agentSpawn.args,
      });
      console.log(`[summarize] Tmux session created: ${newTmuxSession}`);

      // Give Claude a moment to start up before polling
      await new Promise((r) => setTimeout(r, 2000));

      // Wait for Claude to be ready and send context
      if (sendContext) {
        console.log(`[summarize] Waiting for Claude to be ready...`);
        const ready = await waitForClaudeReady(newTmuxSession);
        console.log(`[summarize] Claude ready: ${ready}`);
        if (ready) {
          const contextMessage = `Here's a summary of the previous session to continue from:\n\n${summary}\n\nPlease acknowledge you've received this context and are ready to continue.`;
          console.log(
            `[summarize] Sending context message (${contextMessage.length} chars)`
          );
          await sendToTmux(newTmuxSession, contextMessage, true);
          console.log(`[summarize] Context sent!`);
        } else {
          console.log(
            `[summarize] WARNING: Claude not ready, skipping context send`
          );
        }
      }
    }

    return NextResponse.json({
      summary,
      newSession,
    });
  } catch (error) {
    console.error("Error summarizing session:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
