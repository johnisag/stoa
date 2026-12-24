export const FLEET_RUN_JSON_BODY_MAX = 16 * 1024;
export const FLEET_APPROVAL_JSON_BODY_MAX = 2 * 1024;
export const FLEET_PLAN_JSON_BODY_MAX = 32 * 1024;
export const FLEET_ARTIFACT_JSON_BODY_MAX = 12 * 1024;
export const FLEET_SOURCE_JSON_BODY_MAX = 256 * 1024;
export const FLEET_CAPABILITY_ISSUE_JSON_BODY_MAX = 64 * 1024;
export const FLEET_CAPABILITY_ACTION_JSON_BODY_MAX = 64 * 1024;
export const FLEET_APPROVAL_CONTROL_JSON_BODY_MAX = 128 * 1024;

export async function readCappedText(
  request: Request,
  maxBytes: number
): Promise<{ text: string } | { error: string; status: number }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const length = Number(contentLength);
    if (Number.isFinite(length) && length > maxBytes) {
      return { error: "Request body too large", status: 413 };
    }
  }

  if (!request.body) {
    return { text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { error: "Request body too large", status: 413 };
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { text: new TextDecoder().decode(bytes) };
}

export async function readCappedJsonBody(
  request: Request,
  maxBytes: number
): Promise<{ body: unknown } | { error: string; status: number }> {
  const read = await readCappedText(request, maxBytes);
  if ("error" in read) {
    return read;
  }

  try {
    return { body: JSON.parse(read.text) };
  } catch {
    return { error: "Invalid JSON body", status: 400 };
  }
}
