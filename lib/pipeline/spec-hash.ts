/**
 * Specification-manifest digests. The only node dependency in the
 * specification-import contract: spec-manifest.ts stays pure (no node builtins)
 * so the designer can import its limits and types in the browser.
 */
import { createHash } from "node:crypto";

import { compareCodePoints, type SpecManifestEntry } from "./spec-manifest";

export function specFileSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Digest of the ordered path/digest entries: identical input ⇒ identical digest. */
export function computeSpecManifestDigest(
  files: readonly Pick<SpecManifestEntry, "path" | "sha256">[]
): string {
  const canonical = JSON.stringify(
    [...files]
      .sort((a, b) => compareCodePoints(a.path, b.path))
      .map((file) => [file.path, file.sha256])
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
