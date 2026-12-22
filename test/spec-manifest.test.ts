import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import {
  computeSpecManifestDigest,
  specFileSha256,
} from "@/lib/pipeline/spec-hash";
import {
  SPEC_IMPORT_LIMITS,
  SpecImportError,
  assertSpecImportBounds,
  compareCodePoints,
  toPosixDisplayPath,
} from "@/lib/pipeline/spec-manifest";

function entry(path: string, bytes = 10, sha256 = "a".repeat(64)) {
  return { path, bytes, sha256 };
}

function codeOf(fn: () => void): string {
  try {
    fn();
    return "no-error";
  } catch (error) {
    return error instanceof SpecImportError ? error.code : String(error);
  }
}

describe("specification manifest bounds", () => {
  it("accepts a source inside every bound and rejects an empty one", () => {
    const { maxFiles, maxFileBytes, maxTotalBytes } = SPEC_IMPORT_LIMITS;
    // The file count at its bound, with sizes that keep the total inside its own.
    const atFileBound = Array.from({ length: maxFiles }, (_, i) =>
      entry(`s${i}.md`, 1)
    );
    // The total exactly at its bound: four files each at the per-file bound.
    const atTotalBound = Array.from(
      { length: maxTotalBytes / maxFileBytes },
      (_, i) => entry(`s${i}.md`, maxFileBytes)
    );
    expect(() => assertSpecImportBounds(atFileBound)).not.toThrow();
    expect(() => assertSpecImportBounds(atTotalBound)).not.toThrow();
    expect(maxFiles * maxFileBytes).toBeGreaterThan(maxTotalBytes);
    expect(codeOf(() => assertSpecImportBounds([]))).toBe("SPEC_EMPTY");
  });

  it("rejects a source past any bound, whole, with the bound in the message", () => {
    const { maxFileBytes, maxTotalBytes } = SPEC_IMPORT_LIMITS;
    const tooMany = Array.from(
      { length: SPEC_IMPORT_LIMITS.maxFiles + 1 },
      (_, i) => entry(`s${i}.md`, 1)
    );
    const tooLargeFile = [entry("specs.md", maxFileBytes + 1)];
    const tooLargeTotal = [
      entry("a.md", maxFileBytes),
      entry("b.md", maxFileBytes),
      entry("c.md", maxFileBytes),
      entry("d.md", maxFileBytes),
      entry("e.md", maxTotalBytes - 4 * maxFileBytes + 1),
    ];

    expect(codeOf(() => assertSpecImportBounds(tooMany))).toBe(
      "SPEC_TOO_MANY_FILES"
    );
    expect(codeOf(() => assertSpecImportBounds(tooLargeFile))).toBe(
      "SPEC_FILE_TOO_LARGE"
    );
    expect(codeOf(() => assertSpecImportBounds(tooLargeTotal))).toBe(
      "SPEC_TOTAL_TOO_LARGE"
    );

    let thrown: unknown;
    try {
      assertSpecImportBounds(tooLargeFile);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as SpecImportError).path).toBe("specs.md");
    expect((thrown as SpecImportError).message).toContain(String(maxFileBytes));
  });
});

describe("specification manifest digest", () => {
  it("is identical for the same entries in any input order", () => {
    const a = [
      entry("b.md", 1, "b".repeat(64)),
      entry("a.md", 2, "c".repeat(64)),
    ];
    const b = [a[1], a[0]];
    expect(computeSpecManifestDigest(a)).toBe(computeSpecManifestDigest(b));
    expect(computeSpecManifestDigest(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when a path, a digest, or the file set changes — not on a size-only edit", () => {
    const base = [entry("docs/specs.md", 5, "1".repeat(64))];
    const digest = computeSpecManifestDigest(base);
    expect(
      computeSpecManifestDigest([entry("docs/other.md", 5, "1".repeat(64))])
    ).not.toBe(digest);
    expect(
      computeSpecManifestDigest([entry("docs/specs.md", 5, "2".repeat(64))])
    ).not.toBe(digest);
    expect(
      computeSpecManifestDigest([
        ...base,
        entry("docs/more.md", 1, "3".repeat(64)),
      ])
    ).not.toBe(digest);
    expect(
      computeSpecManifestDigest([entry("docs/specs.md", 999, "1".repeat(64))])
    ).toBe(digest);
  });

  it("hashes raw bytes", () => {
    expect(specFileSha256(new Uint8Array([]))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
  });
});

describe("the manifest contract module stays browser-importable", () => {
  it("imports no node builtins (the hashing lives in spec-hash.ts)", () => {
    const source = readFileSync(
      new URL("../lib/pipeline/spec-manifest.ts", import.meta.url),
      "utf8"
    );
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/require\(["']node:/);
  });
});

describe("specification manifest paths", () => {
  it("sorts by code point, not by locale", () => {
    const paths = ["b.md", "B.md", "a.md", "é.md", "Z.md", "_z.md"];
    const sorted = [...paths].sort(compareCodePoints);
    expect(sorted).toEqual(["B.md", "Z.md", "_z.md", "a.md", "b.md", "é.md"]);
  });

  it("keeps duplicate basenames in different folders distinct", () => {
    const manifest = [
      entry("a/specs.md", 1, "1".repeat(64)),
      entry("b/specs.md", 1, "1".repeat(64)),
    ];
    expect(new Set(manifest.map((file) => file.path)).size).toBe(2);
    expect(computeSpecManifestDigest(manifest)).not.toBe(
      computeSpecManifestDigest([manifest[0]])
    );
  });

  it("renders a native relative path with forward slashes only", () => {
    expect(toPosixDisplayPath("docs\\v3\\specs.md")).toBe("docs/v3/specs.md");
    expect(toPosixDisplayPath("docs/v3/specs.md")).toBe("docs/v3/specs.md");
  });
});
