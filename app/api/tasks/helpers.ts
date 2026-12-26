import { NextRequest, NextResponse } from "next/server";

/** Parse optional JSON object body; empty body -> {}. Returns NextResponse on bad JSON. */
export async function readOptionalJsonObject(
  request: NextRequest
): Promise<Record<string, unknown> | NextResponse> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return NextResponse.json({ error: "failed to read body" }, { status: 400 });
  }
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return NextResponse.json(
        { error: "body must be an object" },
        { status: 400 }
      );
    }
    return value as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: "body must be valid JSON" },
      { status: 400 }
    );
  }
}

export async function readRequiredJson(
  request: NextRequest
): Promise<unknown | NextResponse> {
  try {
    return await request.json();
  } catch {
    return NextResponse.json(
      { error: "body must be valid JSON" },
      { status: 400 }
    );
  }
}

export function isNextResponse(value: unknown): value is NextResponse {
  return value instanceof NextResponse;
}

export function parsePageParams(request: NextRequest): {
  limit: number | undefined;
  offset: number;
} {
  const url = new URL(request.url);
  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const offsetRaw = Number.parseInt(url.searchParams.get("offset") ?? "", 10);
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
  return { limit, offset };
}
