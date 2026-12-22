/**
 * POST /api/command/generate-workflow/manifest — the WF-020 preview. Imports and
 * bounds the source and returns the manifest; it launches NOTHING (the mocked
 * runAsk asserts zero conductor launches). All seams are mocked; audit disabled.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockRunAsk = vi.hoisted(() => vi.fn());
const mockImport = vi.hoisted(() => vi.fn());

vi.mock("@/lib/ask", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ask")>();
  return { ...actual, runAsk: mockRunAsk };
});
vi.mock("@/lib/pipeline/spec-import", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/pipeline/spec-import")>();
  return { ...actual, importSpecificationSource: mockImport };
});

import { POST } from "@/app/api/command/generate-workflow/manifest/route";
import {
  SpecImportError,
  type SpecManifest,
} from "@/lib/pipeline/spec-manifest";
import type { NextRequest } from "next/server";

function req(body: unknown): NextRequest {
  return new Request(
    "http://localhost/api/command/generate-workflow/manifest",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-stoa-scope": "admin",
      },
      body: JSON.stringify(body),
    }
  ) as unknown as NextRequest;
}

const MANIFEST: SpecManifest = {
  files: [
    { path: "specs/a.md", bytes: 10, sha256: "a".repeat(64) },
    { path: "specs/sub/b.txt", bytes: 5, sha256: "b".repeat(64) },
  ],
  totalBytes: 15,
  ignoredCount: 1,
  digest: "c".repeat(64),
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.STOA_AUDIT = "0";
});

afterEach(() => {
  delete process.env.STOA_AUDIT;
});

describe("POST /api/command/generate-workflow/manifest", () => {
  it("requires the admin gate", async () => {
    const plain = new Request(
      "http://localhost/api/command/generate-workflow/manifest",
      { method: "POST", body: "{}" }
    ) as unknown as NextRequest;
    const res = await POST(plain);
    expect(res.status).toBe(403);
  });

  it("returns the manifest for a valid source — and launches NO conductor", async () => {
    mockImport.mockResolvedValue({
      manifest: MANIFEST,
      contents: [{ path: "specs/a.md", text: "text" }],
    });
    const res = await POST(
      req({
        projectId: "proj_1",
        source: { kind: "folder", path: "/proj/specs" },
      })
    );
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.manifest).toEqual(MANIFEST);
    expect(mockImport).toHaveBeenCalledWith({
      projectId: "proj_1",
      source: { kind: "folder", path: "/proj/specs" },
    });
    expect(mockRunAsk).not.toHaveBeenCalled();
  });

  it("maps a rejected source to 422 with its code + path (never file contents)", async () => {
    mockImport.mockRejectedValueOnce(
      new SpecImportError(
        "SPEC_TOO_MANY_FILES",
        "The specification source has 25 files; at most 20 are imported. Choose a smaller folder or a single file.",
        null
      )
    );
    const res = await POST(
      req({
        projectId: "proj_1",
        source: { kind: "folder", path: "/proj/specs" },
      })
    );
    expect(res.status).toBe(422);
    const j = await res.json();
    expect(j).toMatchObject({ code: "SPEC_TOO_MANY_FILES", path: null });
    expect(j.error).toMatch(/at most 20/);
    expect(mockRunAsk).not.toHaveBeenCalled();
  });

  it("rejects a missing projectId with 400", async () => {
    const res = await POST(req({ source: { kind: "file", path: "/x.md" } }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_REQUEST" });
    expect(mockImport).not.toHaveBeenCalled();
  });

  it("lets the import reject a missing/invalid source as 422 SPEC_PATH_INVALID", async () => {
    mockImport.mockRejectedValueOnce(
      new SpecImportError(
        "SPEC_PATH_INVALID",
        "The specification source must be a single file or folder given as a non-empty absolute path."
      )
    );
    const res = await POST(req({ projectId: "proj_1" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "SPEC_PATH_INVALID" });
  });
});
