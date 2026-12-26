import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { getDb, queries, type Session, type Worktree } from "@/lib/db";
import {
  getProviderDefinition,
  sessionKey,
  backendKeyForSession,
} from "@/lib/providers/registry";
import { parseJsonBody, sanitizeSessionName } from "@/lib/api-security";
import {
  forkModeForProvider,
  buildForkSeed,
  FORK_SCROLLBACK_LINES,
} from "@/lib/fork";
import { getSessionBackend } from "@/lib/session-backend";
import { enqueuePrompt } from "@/lib/prompt-queue";
import {
  assertGenericSessionRouteAccess,
  genericSessionRouteFailure,
} from "@/lib/session-route-access";
import { isSessionDeletionBoundaryFenced } from "@/lib/session-deletion";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// POST /api/sessions/[id]/fork - Fork a session
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const { id: parentId } = await params;

    let body: { name?: string } = {};
    try {
      const parsed = await parseJsonBody<{ name?: string }>(request);
      if (parsed.ok && parsed.data) body = parsed.data;
    } catch {
      // No body provided, use defaults
    }

    const db = getDb();
    const parent = queries.getSession(db).get(parentId) as Session | undefined;
    const denied = genericSessionRouteFailure(parent);
    if (denied) {
      return NextResponse.json(
        {
          error:
            denied.status === 404 ? "Parent session not found" : denied.error,
        },
        { status: denied.status }
      );
    }
    assertGenericSessionRouteAccess(parent);

    const agentType = parent.agent_type;
    const forkMode = forkModeForProvider(agentType);

    if (
      isSessionDeletionBoundaryFenced(db, parent.id, [
        backendKeyForSession(parent),
      ])
    ) {
      return NextResponse.json(
        { error: "Session deletion is in progress" },
        { status: 409 }
      );
    }

    const newId = randomUUID();
    const newName = sanitizeSessionName(body.name) || `${parent.name} (fork)`;
    const tmuxName = sessionKey({
      kind: "agent",
      provider: agentType,
      id: newId,
    });

    // Worktree branch/base metadata comes from the linked worktrees row (base_branch
    // is not a sessions column). Approval mode mirrors the parent's current policy.
    const worktree = parent.worktree_id
      ? (queries.getWorktree(db).get(parent.worktree_id) as
          Worktree | undefined)
      : undefined;
    const autoApprove = Boolean(parent.auto_approve);
    const approvalMode = autoApprove ? "full-bypass" : "prompt";
    const def = getProviderDefinition(agentType);
    const model = def.modelFlag ? parent.model : null;

    queries.createSession(db).run(
      newId,
      newName,
      tmuxName,
      parent.working_directory,
      agentType,
      model,
      autoApprove ? 1 : 0,
      approvalMode,
      parent.project_id,
      parent.worktree_id,
      parent.worktree_path,
      parent.branch_name ?? worktree?.branch_name ?? null,
      parentId,
      null, // claude_session_id: native fork resolves parent id on first launch
      parent.settings_file && agentType === "claude"
        ? parent.settings_file
        : null,
      parent.launch_options_json,
      null // task_occurrence_id
    );

    // NATIVE fork: resolveSessionLaunchOptions uses parent_session_id on first
    // launch to pass --resume <parent claude_session_id> --fork-session.
    // SCROLLBACK fork: capture the live parent once and enqueue a bounded seed
    // into the fork's idle prompt queue. A dead parent simply starts fresh.
    // Plain shell (forkMode null): fresh shell child row, no prompt.
    let seeded = false;
    if (forkMode === "scrollback") {
      try {
        const scrollback = await getSessionBackend().capture(
          backendKeyForSession(parent),
          { lines: FORK_SCROLLBACK_LINES }
        );
        const seed = buildForkSeed(scrollback, parent.name);
        if (seed) {
          enqueuePrompt(newId, seed);
          seeded = true;
        }
      } catch (err) {
        console.warn("fork: scrollback capture failed, no seed:", err);
      }
    }

    const session = queries.getSession(db).get(newId) as Session;
    return NextResponse.json({ session, forkMode, seeded }, { status: 201 });
  } catch (error) {
    if (
      error instanceof Error &&
      /session deletion is in progress/i.test(error.message)
    ) {
      return NextResponse.json(
        { error: "Session deletion is in progress" },
        { status: 409 }
      );
    }
    console.error("Error forking session:", error);
    return NextResponse.json(
      { error: "Failed to fork session" },
      { status: 500 }
    );
  }
}
