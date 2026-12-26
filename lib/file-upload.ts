/**
 * Client helper for uploading clipboard/dropped images to temporary storage
 * so the terminal can paste their file paths into an agent prompt.
 *
 * This is intentionally minimal and retained ONLY because terminal image
 * paste/drop (`components/Terminal`) needs it. Files are posted as base64 to
 * `/api/files/upload-temp`, which validates image MIME types and size limits.
 */

const BASE64_CHUNK_SIZE = 0x8000;
// Mirrors UPLOAD_TEMP_MAX_BYTES and ALLOWED_UPLOAD_MIME_TYPES in api-security
// (which is server-only and must never be imported by client code).
const UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_UPLOAD_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

/**
 * Upload an image file to temporary storage and return its path.
 *
 * @param file - The image file to upload
 * @returns The path to the uploaded file, or null if upload failed
 */
export async function uploadFileToTemp(file: File): Promise<string | null> {
  // Fail fast before reading bytes into memory: oversized or non-image files
  // would only be rejected by the server with 413/400 anyway.
  const mime = (file.type || "image/png").toLowerCase();
  if (file.size > UPLOAD_MAX_BYTES || !ALLOWED_UPLOAD_MIMES.has(mime)) {
    console.error(
      "Upload rejected: file is not a supported image or exceeds 5 MB"
    );
    return null;
  }

  const buffer = await file.arrayBuffer();
  const base64 = arrayBufferToBase64(buffer);

  const res = await fetch("/api/files/upload-temp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filename: file.name || `file-${Date.now()}`,
      base64,
      mimeType: file.type || "image/png",
    }),
  });

  // Parse defensively and gate on res.ok: a non-2xx whose body lacks `path`
  // must be a failure, not silently treated as success.
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.path) {
    return data.path;
  }

  console.error("Upload failed:", data.error || res.statusText);
  return null;
}

/**
 * Partition the settled results of a batch of `uploadFileToTemp` calls into the
 * successfully uploaded paths and a count of failures, so a bulk attach can
 * survive a partial failure: inject every path that landed and still report how
 * many didn't. A failure is a rejected upload OR one that resolved to `null`
 * (the server returned no path). Pure — order is preserved.
 */
export function partitionUploads(
  results: PromiseSettledResult<string | null>[]
): { paths: string[]; failures: number } {
  const paths: string[] = [];
  let failures = 0;
  for (const r of results) {
    if (r.status === "fulfilled" && r.value) {
      paths.push(r.value);
    } else {
      failures++;
    }
  }
  return { paths, failures };
}

/**
 * Upload a batch of files in parallel (allSettled) and partition into the
 * uploaded paths and a failure count. Never rejects for failed uploads.
 */
export async function uploadFilesBatch(
  files: File[]
): Promise<{ paths: string[]; failures: number }> {
  const settled = await Promise.allSettled(
    files.map((file) => uploadFileToTemp(file))
  );
  return partitionUploads(settled);
}
