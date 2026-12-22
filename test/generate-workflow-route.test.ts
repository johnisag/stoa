/**
 * POST /api/command/generate-workflow — the V3 conductor route. All seams are
 * mocked (spec import, project lookup, runAsk), audit is disabled, so the test
 * is pure and cross-platform. Locks the wire contract: the admin gate, the
 * INVALID_REQUEST 400s, the 200 GenerateWorkflowResponse shape (no run id), the
 * 422 source/output errors, the 502 provider failure, the 409 in-flight and
 * canceled paths, and that no error body ever contains specification contents.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockRunAsk = vi.hoisted(() => vi.fn());
const mockImport = vi.hoisted(() => vi.fn());
const mockProjects = vi.hoisted(() => vi.fn());

vi.mock("@/lib/ask", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ask")>();
  return { ...actual, runAsk: mockRunAsk };
});
vi.mock("@/lib/pipeline/spec-import", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/pipeline/spec-import")>();
  return { ...actual, importSpecificationSource: mockImport };
});
vi.mock("@/lib/projects", () => ({ getAllProjects: mockProjects }));

import { POST } from "@/app/api/command/generate-workflow/route";
import {
  SpecImportError,
  type SpecManifest,
} from "@/lib/pipeline/spec-manifest";
import {
  SAME_FOR_ALL_AGENTS,
  CONDUCTOR_AGENTS,
} from "@/lib/pipeline/generation-profiles";
import type { NextRequest } from "next/server";

function req(body: unknown, signal?: AbortSignal): NextRequest {
  return new Request("http://localhost/api/command/generate-workflow", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-stoa-scope": "admin", // server.ts's auth gate injects this in production
    },
    body: JSON.stringify(body),
    signal,
  }) as unknown as NextRequest;
}

const MANIFEST: SpecManifest = {
  files: [{ path: "specs/plan.md", bytes: 20, sha256: "a".repeat(64) }],
  totalBytes: 20,
  ignoredCount: 0,
  digest: "b".repeat(64),
};

// A canary long enough that no bounded field error could legitimately contain
// it: if specification text leaks into any error body, this fails.
const CANARY =
  "SECRETCANARY-do-not-echo-the-specification-contents-anywhere-in-any-error-".repeat(
    3
  );

const PROJECT = {
  id: "proj_1",
  name: "the-grid",
  working_directory: "/home/u/grid",
};

/** A valid linear two-step design (the conductor's reply). */
const chain2 = JSON.stringify({
  kind: "workflow",
  spec: {
    name: "chain",
    steps: [
      { id: "s0", role: "researcher", task: "do part 0" },
      { id: "s1", role: "review-gate", task: "do part 1", dependsOn: ["s0"] },
    ],
  },
});

const validBody = (over: Record<string, unknown> = {}) => ({
  draftId: "draft-route-1",
  generationId: "gen-route-01",
  projectId: "proj_1",
  source: { kind: "file", path: "/proj/specs.md" },
  summary: "a billing page",
  agentCount: 2,
  sameProfileForAll: true,
  conductor: { agent: "claude", model: null },
  worker: { agent: "claude", model: null },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.STOA_AUDIT = "0"; // audit no-op → no DB
  mockImport.mockResolvedValue({
    manifest: MANIFEST,
    contents: [{ path: "specs/plan.md", text: CANARY }],
  });
  mockProjects.mockReturnValue([PROJECT]);
});

afterEach(() => {
  delete process.env.STOA_AUDIT;
});

describe("POST /api/command/generate-workflow", () => {
  it("requires the admin gate", async () => {
    const plain = new Request(
      "http://localhost/api/command/generate-workflow",
      {
        method: "POST",
        body: JSON.stringify(validBody()),
      }
    ) as unknown as NextRequest;
    const res = await POST(plain);
    expect(res.status).toBe(403);
    expect(mockRunAsk).not.toHaveBeenCalled();
  });

  it.each([
    ["bad draftId", validBody({ draftId: "short" })],
    ["bad generationId", validBody({ generationId: 12345 })],
    ["missing projectId", validBody({ projectId: "  " })],
    ["agentCount 0", validBody({ agentCount: 0 })],
    ["agentCount 41", validBody({ agentCount: 41 })],
    ["agentCount 1.5", validBody({ agentCount: 1.5 })],
    ["summary over 4000", validBody({ summary: "x".repeat(4001) })],
    ["sameProfileForAll non-boolean", validBody({ sameProfileForAll: "yes" })],
    ["unknown conductor harness", validBody({ conductor: { agent: "evil" } })],
    ["unknown worker harness", validBody({ worker: { agent: "shell" } })],
    [
      "foreign worker model",
      validBody({
        sameProfileForAll: false,
        worker: { agent: "claude", model: "gpt-5.5" },
      }),
    ],
    [
      "foreign dynamic-model token",
      validBody({
        sameProfileForAll: false,
        worker: { agent: "hermes", model: "opus" },
      }),
    ],
    [
      "same-for-all with a generator-only harness",
      validBody({
        sameProfileForAll: true,
        conductor: {
          agent:
            CONDUCTOR_AGENTS.find(
              (a) => !(SAME_FOR_ALL_AGENTS as readonly string[]).includes(a)
            ) ?? CONDUCTOR_AGENTS[0],
        },
      }),
    ],
  ])("rejects %s with 400 INVALID_REQUEST", async (_label, body) => {
    const res = await POST(req(body));
    expect(res.status).toBe(400);
    const j = await res.json();
    expect(j.code).toBe("INVALID_REQUEST");
    expect(mockRunAsk).not.toHaveBeenCalled();
    expect(mockImport).not.toHaveBeenCalled();
  });

  it("returns the GenerateWorkflowResponse on a good design (no run id)", async () => {
    mockRunAsk.mockResolvedValue(chain2);
    const res = await POST(req(validBody()));
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.doc.nodes).toHaveLength(2);
    expect(j.doc.workingDirectory).toBe(PROJECT.working_directory);
    expect(j.doc.projectId).toBe("proj_1");
    expect(j.executionDefaults).toMatchObject({
      agentCount: 2,
      sameProfileForAll: true,
      conductor: { agent: "claude", model: null },
      worker: { agent: "claude", model: null },
    });
    expect(j.manifest.digest).toBe(MANIFEST.digest);
    expect(j.generationId).toBe("gen-route-01");
    expect(j.warnings).toEqual([]);
    // Generation-only: a draft, never a run.
    expect(j).not.toHaveProperty("run");
    expect(j).not.toHaveProperty("runId");
    // One-shot conductor with the generous generation timeout.
    expect(mockRunAsk).toHaveBeenCalledTimes(1);
    expect(mockRunAsk.mock.calls[0][2]).toMatchObject({ timeoutMs: 120_000 });
  });

  it("maps a rejected source to 422 with its SpecImportErrorCode + path", async () => {
    mockImport.mockRejectedValueOnce(
      new SpecImportError(
        "SPEC_OUTSIDE_PROJECT",
        'The specification source "specs.md" resolves outside the project; choose a file or folder inside it.',
        "specs.md"
      )
    );
    const res = await POST(req(validBody()));
    expect(res.status).toBe(422);
    const j = await res.json();
    expect(j).toEqual({
      error: expect.stringMatching(/outside the project/),
      code: "SPEC_OUTSIDE_PROJECT",
      path: "specs.md",
    });
    expect(mockRunAsk).not.toHaveBeenCalled();
  });

  it("maps invalid conductor output to 422 INVALID_GENERATION_OUTPUT with bounded fields", async () => {
    // One step fewer than requested, and the reply quotes the specification.
    mockRunAsk.mockResolvedValue(chain2);
    const res = await POST(req(validBody({ agentCount: 3 })));
    expect(res.status).toBe(422);
    const j = await res.json();
    expect(j.code).toBe("INVALID_GENERATION_OUTPUT");
    expect(j.fields[0]).toMatchObject({
      stepId: null,
      message: "expected exactly 3 steps, got 2",
    });
    expect(j.fields).toHaveLength(1);
    // No specification content in the body.
    expect(JSON.stringify(j)).not.toContain("SECRETCANARY");
  });

  it("keeps specification contents out of a non-workflow reply's error body", async () => {
    mockRunAsk.mockResolvedValue("Let me ask a clarifying question first.");
    const res = await POST(req(validBody()));
    expect(res.status).toBe(422);
    const j = await res.json();
    expect(j.code).toBe("INVALID_GENERATION_OUTPUT");
    expect(JSON.stringify(j)).not.toContain("SECRETCANARY");
  });

  it("returns 502 GENERATION_FAILED when the provider fails, without spec contents", async () => {
    mockRunAsk.mockRejectedValue(new Error("claude agent exited with code 1"));
    const res = await POST(req(validBody()));
    expect(res.status).toBe(502);
    const j = await res.json();
    expect(j.code).toBe("GENERATION_FAILED");
    expect(JSON.stringify(j)).not.toContain("SECRETCANARY");
  });

  it("returns 409 GENERATION_IN_FLIGHT for a duplicate draft with the active id", async () => {
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => (release = resolve));
    mockRunAsk.mockReturnValueOnce(gate);
    const first = POST(req(validBody()));
    await vi.waitFor(() => expect(mockRunAsk).toHaveBeenCalledTimes(1));

    const secondRes = await POST(
      req(validBody({ generationId: "gen-route-02" }))
    );
    expect(secondRes.status).toBe(409);
    const j = await secondRes.json();
    expect(j).toMatchObject({
      code: "GENERATION_IN_FLIGHT",
      activeGenerationId: "gen-route-01",
    });

    release(chain2);
    const firstRes = await first;
    expect(firstRes.status).toBe(200);

    // After settle: an explicit new attempt succeeds.
    mockRunAsk.mockResolvedValueOnce(chain2);
    const third = await POST(req(validBody({ generationId: "gen-route-03" })));
    expect(third.status).toBe(200);
  });

  it("cancel aborts the conductor and settles as 409 GENERATION_CANCELED", async () => {
    const controller = new AbortController();
    // The fake conductor honors its cancellation boundary like the real runAsk.
    mockRunAsk.mockImplementationOnce(
      (_provider: string, _prompt: string, opts: { signal?: AbortSignal }) =>
        new Promise<string>((_resolve, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => reject(new Error("Ask canceled")),
            { once: true }
          );
        })
    );
    const pending = POST(req(validBody(), controller.signal));
    await vi.waitFor(() => expect(mockRunAsk).toHaveBeenCalledTimes(1));
    controller.abort();
    const res = await pending;
    expect(res.status).toBe(409);
    const j = await res.json();
    expect(j.code).toBe("GENERATION_CANCELED");
  });

  it("a client disconnect (pre-aborted signal) cancels before launch", async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await POST(req(validBody(), controller.signal));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "GENERATION_CANCELED" });
    expect(mockRunAsk).not.toHaveBeenCalled();
  });
});
