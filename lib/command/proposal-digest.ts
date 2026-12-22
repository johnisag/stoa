/**
 * The confirmation digest (MY-021): a proposal is confirmed against the digest
 * of its canonical validated `{ action, params }`. Any material edit changes the
 * digest and voids the earlier confirmation, and the single-use approval record
 * stores the digest it approved so it cannot be replayed for another action.
 *
 * Server-only (node:crypto). The digest reaches the client only as a string.
 */
import { createHash } from "node:crypto";

/** JSON with object keys sorted at every depth, so two equal values always
 * serialize alike regardless of how the caller ordered its fields. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** SHA-256 hex of the canonical `{ action, params }` pair. */
export function proposalDigest(action: string, params: unknown): string {
  return createHash("sha256")
    .update(canonicalJson({ action, params }), "utf8")
    .digest("hex");
}
