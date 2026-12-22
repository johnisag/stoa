import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-security";
import { ASK_PROVIDERS, type AskProvider } from "@/lib/ask";
import { isAskModel } from "@/lib/ask-provider";
import {
  ProposeProviderError,
  runPropose,
  sanitizeProposeHistory,
} from "@/lib/assistant/propose";
import { auditCommand } from "@/lib/command/audit";

/**
 * POST /api/command/propose — a stateless entry to the shared propose service
 * (the same one My Stoa turns use). The parsing/validation/spawn logic lives
 * in lib/assistant/propose.ts (V3-07 extracted it so the My Stoa background
 * turn shares ONE parser and ONE allowlist gate); this route owns only body
 * parsing and HTTP status mapping. NOTHING is executed: a proposal is
 * validated against the fail-closed allowlist (lib/command/actions) and
 * returned as a confirm card for the user to approve. A proposal that fails
 * validation, or names an unknown target, comes back as a plain answer — a
 * bad/over-reaching proposal can never become an actionable card.
 *
 * Body:  { message: string,
 *          history?: { role: "user" | "assistant"; content: string }[],
 *          provider?: "claude" | "codex" | "hermes" | "prime", // default "claude"
 *          model?: string }                 // a trusted Ask model token
 * Reply: { kind: "answer", text }
 *      |  { kind: "proposal", action, params, summary, digest,
 *           preview, project: { id, name } }
 *      |  { kind: "plan", name, steps, projectNames, digest }
 * where `digest` is the confirmation digest (MY-021) that /api/command/execute
 * requires on every confirmation.
 */
export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  try {
    const body = await request.json().catch(() => ({}));
    const {
      message: rawMessage,
      history: rawHistory,
      provider: rawProvider,
      model: rawModel,
    } = body as {
      message?: unknown;
      history?: unknown;
      provider?: unknown;
      model?: unknown;
    };

    const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
    if (!message) {
      return NextResponse.json(
        { error: "A non-empty message is required" },
        { status: 400 }
      );
    }

    if (
      rawProvider !== undefined &&
      !ASK_PROVIDERS.includes(rawProvider as AskProvider)
    ) {
      return NextResponse.json(
        {
          error: `Unknown provider — choose one of: ${ASK_PROVIDERS.join(", ")}`,
        },
        { status: 400 }
      );
    }
    const provider: AskProvider =
      rawProvider === undefined ? "claude" : (rawProvider as AskProvider);

    // Model: honored only if it's a value from the provider's catalog (a fixed
    // token, never free text), else the agent's own default. Same guard as the
    // other one-shot routes — keeps an arbitrary string out of the argv model
    // flag.
    const model = isAskModel(provider, rawModel) ? rawModel : undefined;

    const history = sanitizeProposeHistory(rawHistory);

    const reply = await runPropose({ message, history, provider, model });
    return NextResponse.json(reply);
  } catch (error) {
    if (error instanceof ProposeProviderError) {
      return NextResponse.json({ error: error.message }, { status: 502 });
    }
    // Unexpected throw — audit it so the ledger has no blind spot, then 500.
    console.error("Error proposing command:", error);
    auditCommand("command_failed", {
      stage: "propose",
      error: error instanceof Error ? error.message : "Unknown error",
    });
    const messageText =
      error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: messageText }, { status: 500 });
  }
}
