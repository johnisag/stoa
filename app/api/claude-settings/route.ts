import { NextRequest, NextResponse } from "next/server";
import {
  listSettingsFiles,
  readMaskedSettingsFile,
} from "@/lib/claude-settings";

// GET /api/claude-settings — the settings files in the Claude config dir, for
// the New Session dialog's Settings file picker. With ?file=<name>: that
// file's contents with every secret replaced by "XXX" (lib/claude-settings).
export async function GET(request: NextRequest) {
  const name = new URL(request.url).searchParams.get("file");
  if (name === null) {
    return NextResponse.json({ files: listSettingsFiles() });
  }
  const content = readMaskedSettingsFile(name);
  if (content === null) {
    return NextResponse.json(
      { error: "Settings file not found or not a JSON object" },
      { status: 404 }
    );
  }
  return NextResponse.json({ name, content });
}
