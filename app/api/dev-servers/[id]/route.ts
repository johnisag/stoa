import { NextRequest, NextResponse } from "next/server";
import { removeServer } from "@/lib/dev-servers";

// DELETE /api/dev-servers/[id] - Stop and remove server
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    await removeServer(id);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error removing dev server:", error);
    return NextResponse.json(
      { error: "Failed to remove dev server" },
      { status: 500 }
    );
  }
}
