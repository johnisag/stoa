import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import {
  validatePlan,
  validateProposal,
  type CommandProposal,
} from "@/lib/command/actions";
import { planDigest } from "@/lib/command/approval";
import { proposalDigest } from "@/lib/command/proposal-digest";
import { resolveProposalPreview } from "@/lib/command/preview-resolve";

/**
 * POST /api/command/preview — the server-built card a proposal is confirmed
 * FROM (MY-020/MY-021). The body is the SAME shape execute takes
 * (`{ action, params }` or `{ kind: "plan", name, steps }`), validated by the
 * SAME fail-closed gate and resolved by the SAME server-side resolver the
 * assistant's propose path uses (lib/command/preview-resolve). The reply
 * carries the confirmation digest — the exact value a later POST
 * /api/command/execute recomputes and requires — plus a ProposalPreview
 * (action kind, target, working directory, harness/model, the pinned revision,
 * and the unattended/auto-approve consequences). NOTHING is executed here.
 *
 * Same admin gate as execute. Responses: 200 { action | kind, ..., digest,
 * preview? }; 400 invalid action/params or unresolvable target; 404 unknown
 * workflow/run/session/scheduled task; 409 a stale workflow revision or task
 * version, or an archived task (naming the current one).
 */

/** A proposal's digest — the one execute recomputes and requires. */
function confirmedDigest(proposal: CommandProposal): string {
  return proposalDigest(proposal.action, proposal.params);
}

export async function POST(request: NextRequest) {
  // Same admin gate as execute (MY-022).
  const denied = requireAdmin(request);
  if (denied) return denied;

  const body = await request.json().catch(() => ({}));
  try {
    // Plan preview: validated steps + the digest execute will require.
    if ((body as Record<string, unknown>).kind === "plan") {
      const b = body as Record<string, unknown>;
      const validation = validatePlan({
        kind: "plan",
        name: b.name,
        steps: b.steps,
      });
      if (!validation.ok) {
        return NextResponse.json(
          { error: `Refused: ${validation.reason}` },
          { status: 400 }
        );
      }
      return NextResponse.json({
        kind: "plan",
        name: validation.name,
        steps: validation.steps,
        digest: planDigest(validation.name, validation.steps),
      });
    }

    const { action, params } = body as { action?: unknown; params?: unknown };
    const validated = validateProposal({ action, params });
    if (!validated.ok) {
      return NextResponse.json(
        { error: `Refused: ${validated.reason}` },
        { status: 400 }
      );
    }
    const proposal = validated.proposal;
    const resolved = resolveProposalPreview(proposal);
    if (!resolved.ok) {
      return NextResponse.json(
        { error: resolved.error, ...(resolved.extra ?? {}) },
        { status: resolved.status }
      );
    }
    return NextResponse.json({
      action: proposal.action,
      params: proposal.params,
      digest: confirmedDigest(proposal),
      preview: resolved.preview,
    });
  } catch (error) {
    console.error("Error previewing command:", error);
    const messageText =
      error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: messageText }, { status: 500 });
  }
}
