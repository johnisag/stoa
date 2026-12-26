import { NextRequest, NextResponse } from "next/server";
import { createToken, listTokens, TokenValidationError } from "@/lib/tokens";
import { requireAdmin } from "@/lib/api-security";

// Named, revocable local device tokens (admin-only). Secrets are returned exactly
// ONCE, on create — the server only ever stores their SHA-256 hash.

export async function GET(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  return NextResponse.json({ tokens: listTokens() });
}

export async function POST(request: NextRequest) {
  const denied = requireAdmin(request);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON" },
      { status: 400 }
    );
  }
  if (
    body !== null &&
    typeof body === "object" &&
    Object.prototype.hasOwnProperty.call(body, "scope")
  ) {
    return NextResponse.json(
      { error: "Device tokens do not take a scope field" },
      { status: 400 }
    );
  }
  const name = (body as { name?: unknown } | null)?.name;
  try {
    const created = createToken(name);
    return NextResponse.json(created, { status: 201 });
  } catch (error) {
    if (error instanceof TokenValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("token create failed:", error);
    return NextResponse.json(
      { error: "Failed to create token" },
      { status: 500 }
    );
  }
}
