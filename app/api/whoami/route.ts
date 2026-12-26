import { NextRequest, NextResponse } from "next/server";
import { requestScope } from "@/lib/api-security";

// The caller's request scope ("admin" when the server auth gate granted admin,
// else null). Every authenticated credential resolves to admin.
export async function GET(request: NextRequest) {
  return NextResponse.json({ scope: requestScope(request) });
}
