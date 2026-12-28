/**
 * Route-level acceptance tests for `POST /api/files/upload-temp`
 * (`app/api/files/upload-temp/route.ts`), complementing `test/file-upload.test.ts`
 * which covers only the client helper in `lib/file-upload.ts`.
 *
 * `os.tmpdir()` is spied to an isolated per-test directory so screenshots land in
 * `<temp>/stoa-screenshots` and assertions never touch real shared temp state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { POST } from "@/app/api/files/upload-temp/route";
import { UPLOAD_TEMP_MAX_BYTES } from "@/lib/api-security";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
]);
const PNG_BASE64 = PNG_BYTES.toString("base64");

function uploadReq(body: unknown, scope?: string): NextRequest {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (scope) headers["x-stoa-scope"] = scope;
  return new NextRequest("http://localhost/api/files/upload-temp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("POST /api/files/upload-temp route", () => {
  let baseDir: string;
  let screenshotDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "stoa-upload-temp-test-"));
    screenshotDir = path.join(baseDir, "stoa-screenshots");
    vi.spyOn(os, "tmpdir").mockReturnValue(baseDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(baseDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });

  it("writes a valid allowlisted PNG to stoa-screenshots with exact bytes", async () => {
    const res = await POST(
      uploadReq({ base64: PNG_BASE64, mimeType: "image/png" }, "admin")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.path).toBe("string");
    expect(path.dirname(body.path)).toBe(screenshotDir);
    expect(path.extname(body.path)).toBe(".png");
    expect(existsSync(body.path)).toBe(true);
    expect(Buffer.compare(readFileSync(body.path), PNG_BYTES)).toBe(0);
  });

  it("gives identical uploads distinct exclusive paths without overwriting the first", async () => {
    const first = await POST(
      uploadReq(
        { base64: PNG_BASE64, mimeType: "image/png", filename: "shot.png" },
        "admin"
      )
    );
    const second = await POST(
      uploadReq(
        { base64: PNG_BASE64, mimeType: "image/png", filename: "shot.png" },
        "admin"
      )
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const p1 = (await first.json()).path as string;
    const p2 = (await second.json()).path as string;
    expect(p1).not.toBe(p2);
    expect(path.dirname(p1)).toBe(screenshotDir);
    expect(path.dirname(p2)).toBe(screenshotDir);
    expect(readdirSync(screenshotDir)).toHaveLength(2);
    expect(Buffer.compare(readFileSync(p1), PNG_BYTES)).toBe(0);
    expect(Buffer.compare(readFileSync(p2), PNG_BYTES)).toBe(0);
  });

  it("rejects non-allowlisted MIME types with 400 and writes no files", async () => {
    for (const mimeType of [
      "text/html",
      "application/x-msdownload",
      "image/svg+xml",
      "text/javascript",
    ]) {
      const res = await POST(
        uploadReq({ base64: PNG_BASE64, mimeType }, "admin")
      );
      expect(res.status, mimeType).toBe(400);
      await expect(res.json()).resolves.toHaveProperty("error");
    }
    expect(existsSync(screenshotDir)).toBe(false);
  });

  it("returns 413 for base64 decoding above 5 MiB and leaves no partial file", async () => {
    // 5 MiB + 1 byte passes the encoded-length pre-check (which allows +16
    // chars of slack) and exercises the decoded-buffer size guard directly.
    const overDecoded = Buffer.alloc(UPLOAD_TEMP_MAX_BYTES + 1, 0x41).toString(
      "base64"
    );
    const resDecoded = await POST(
      uploadReq({ base64: overDecoded, mimeType: "image/png" }, "admin")
    );
    expect(resDecoded.status).toBe(413);

    // Also exercise the pre-decode encoded-length guard (> maxBase64Length).
    const maxBase64Length = Math.ceil(UPLOAD_TEMP_MAX_BYTES / 3) * 4 + 16;
    const overEncoded = "A".repeat(maxBase64Length + 64);
    const resEncoded = await POST(
      uploadReq({ base64: overEncoded, mimeType: "image/png" }, "admin")
    );
    expect(resEncoded.status).toBe(413);

    // Neither 413 path may create the directory or leave a partial file behind.
    expect(existsSync(screenshotDir)).toBe(false);
    expect(readdirSync(baseDir)).toEqual([]);
  });

  it("returns 403 to callers without admin scope and writes nothing", async () => {
    const anonymous = await POST(
      uploadReq({ base64: PNG_BASE64, mimeType: "image/png" })
    );
    expect(anonymous.status).toBe(403);

    const observer = await POST(
      uploadReq({ base64: PNG_BASE64, mimeType: "image/png" }, "observer")
    );
    expect(observer.status).toBe(403);

    expect(existsSync(screenshotDir)).toBe(false);
  });
});
