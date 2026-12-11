import { NextResponse } from "next/server";
import { getBackendType } from "@/lib/session-backend";
import { isProviderSupportedOnHost } from "@/lib/providers/host-support";

// GET /api/backend - report the active session backend ("pty" | "tmux").
// The client uses this to decide whether to attach natively (pty) or drive
// tmux via the terminal (legacy). Also carries FreeHand host support for the
// agent pickers: this route isn't localhost-gated, unlike /api/readiness.
export async function GET() {
  return NextResponse.json({
    backend: getBackendType(),
    freehandAvailable: isProviderSupportedOnHost("freehand"),
  });
}
