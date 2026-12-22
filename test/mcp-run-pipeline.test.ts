/**
 * MCP run_pipeline (V3-05): conductorId is OPTIONAL (a server-owned workflow
 * run needs no conductor session; supplying one still attributes the run), the
 * POST body carries conductorSessionId only when a conductor was supplied, and
 * the tool description documents {{steps.<id>.output}} dependency output
 * interpolation (the old "ordering only" wording is gone).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

// Deterministic conductor id (no marker lookup against the real cwd).
vi.mock("../lib/conductor-marker", () => ({
  resolveConductorSessionId: () => null,
  pickConductorId: (supplied: string | undefined) => supplied ?? null,
}));

import { handleToolCall } from "../mcp/orchestration-tools";
import { readFileSync } from "fs";
import { join } from "path";

const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
  fetchCalls.push({ url: String(url), init });
  return {
    ok: true,
    json: async () => ({
      run: { id: "run-1", status: "pending", steps: {} },
    }),
  };
});

const SPEC = {
  name: "mcp-pipeline",
  workingDirectory: "/repo",
  steps: [{ id: "a", agent: "claude", task: "t" }],
};

beforeEach(() => {
  fetchCalls.length = 0;
  vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
});

describe("run_pipeline MCP tool", () => {
  function call(name: string, args: Record<string, unknown>) {
    return handleToolCall({
      params: { name, arguments: args },
    } as never) as Promise<{ content: Array<{ text: string }> }>;
  }

  it("runs WITHOUT conductorId (posts no conductorSessionId)", async () => {
    const result = await call("run_pipeline", { spec: SPEC });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toContain("/api/pipelines");
    const body = JSON.parse(String(fetchCalls[0].init?.body)) as Record<
      string,
      unknown
    >;
    expect(body.conductorSessionId).toBeUndefined();
    expect(body.spec).toEqual(SPEC);
    expect(result.content[0].text).toContain("run-1");
  });

  it("still ACCEPTS conductorId and attributes the run (compat)", async () => {
    await call("run_pipeline", { conductorId: "cond-1", spec: SPEC });
    const body = JSON.parse(String(fetchCalls[0].init?.body)) as Record<
      string,
      unknown
    >;
    expect(body.conductorSessionId).toBe("cond-1");
  });

  it("the tool description documents dependency output interpolation", () => {
    // orchestration-server.ts declares the tool list; lock the corrected copy.
    const source = readFileSync(
      join(import.meta.dirname, "..", "mcp", "orchestration-server.ts"),
      "utf8"
    );
    expect(source).toContain("{{steps.<id>.output}}");
    // The old, WRONG claim is gone.
    expect(source).not.toContain("does NOT pass a prior step's output");
  });
});
