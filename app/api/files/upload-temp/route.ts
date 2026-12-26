import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";
import {
  parseJsonBody,
  requireAdmin,
  validateUploadMimeType,
  UPLOAD_TEMP_MAX_BYTES,
} from "@/lib/api-security";

/**
 * Minimal internal temp-image sink retained for terminal image paste / drop.
 * Accepts only allowlisted image MIME types up to UPLOAD_TEMP_MAX_BYTES and
 * writes them with exclusive-create (never following a pre-planted symlink)
 * into the OS temp screenshots directory. Returns only the temp file path.
 */
export async function POST(request: NextRequest) {
  const adminError = requireAdmin(request);
  if (adminError) return adminError;

  const parsed = await parseJsonBody<{
    filename?: string;
    base64?: string;
    mimeType?: string;
  } | null>(request);
  if (!parsed.ok) return parsed.response;

  const { filename, base64, mimeType } =
    parsed.data && typeof parsed.data === "object" ? parsed.data : {};

  if (!base64 || typeof base64 !== "string") {
    return NextResponse.json({ error: "No image data" }, { status: 400 });
  }

  const mimeCheck = validateUploadMimeType(mimeType);
  if (!mimeCheck.ok) {
    return NextResponse.json({ error: mimeCheck.reason }, { status: 400 });
  }

  // Reject oversized base64 before decoding into a large Buffer.
  const maxBase64Length = Math.ceil(UPLOAD_TEMP_MAX_BYTES / 3) * 4 + 16;
  if (base64.length > maxBase64Length) {
    return NextResponse.json(
      {
        error: `Upload exceeds maximum size of ${UPLOAD_TEMP_MAX_BYTES} bytes`,
      },
      { status: 413 }
    );
  }

  // Decode base64 and bound the decoded size before writing.
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length > UPLOAD_TEMP_MAX_BYTES) {
    return NextResponse.json(
      {
        error: `Upload exceeds maximum size of ${UPLOAD_TEMP_MAX_BYTES} bytes`,
      },
      { status: 413 }
    );
  }

  try {
    const tempDir = path.join(os.tmpdir(), "stoa-screenshots");
    fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    // Refuse a pre-planted symlink / non-directory, and keep the directory
    // private on POSIX even if another local user pre-created it permissively.
    const dirStat = fs.lstatSync(tempDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error("Temp upload directory is not a real directory");
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tempDir, 0o700);
      } catch {
        // Best-effort on filesystems without POSIX mode bits.
      }
    }

    // Generate unique filename using the allowlisted extension and a random
    // suffix, created with O_EXCL semantics ("wx") so an attacker who can
    // write into the temp dir cannot pre-plant a symlink at a guessed path.
    const ext = mimeCheck.ext;
    const safeName =
      typeof filename === "string" && filename
        ? filename.replace(/[^a-zA-Z0-9.-]/g, "_").slice(0, 120)
        : "screenshot";
    const uniqueName = `${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`;
    const finalName = uniqueName.endsWith(`.${ext}`)
      ? uniqueName
      : `${uniqueName}.${ext}`;
    const filePath = path.join(tempDir, finalName);

    fs.writeFileSync(filePath, buffer, { flag: "wx", mode: 0o600 });

    return NextResponse.json({ path: filePath });
  } catch (error) {
    console.error("Upload error:", error);
    return NextResponse.json(
      { error: "Failed to save image" },
      { status: 500 }
    );
  }
}
