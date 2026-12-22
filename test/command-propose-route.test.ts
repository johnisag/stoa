/**
 * POST /api/command/propose — a thin stateless entry to the shared propose
 * service: body/status mapping only, nothing executed, behind the same
 * per-route admin gate as /api/command/preview and /api/command/execute.
 * Every collaborator is mocked: no agent CLI, no database, no network.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runPropose: vi.fn(),
  sanitizeProposeHistory: vi.fn((history: unknown) => history),
  auditCommand: vi.fn(),
}));

vi.mock("@/lib/ask", () => ({
  ASK_PROVIDERS: ["claude", "codex"],
}));
vi.mock("@/lib/ask-provider", () => ({ isAskModel: () => false }));
vi.mock("@/lib/assistant/propose", () => ({
  runPropose: mocks.runPropose,
  sanitizeProposeHistory: mocks.sanitizeProposeHistory,
  ProposeProviderError: class ProposeProviderError extends Error {},
}));
vi.mock("@/lib/command/audit", () => ({ auditCommand: mocks.auditCommand }));

import { POST } from "@/app/api/command/propose/route";
import { SCOPE_HEADER } from "@/lib/api-security";

// server.ts stamps the resolved scope on every request it forwards.
const ADMIN = { "content-type": "application/json", [SCOPE_HEADER]: "admin" };

function post(body: unknown, headers: Record<string, string> = ADMIN) {
  return new NextRequest("http://localhost:3011/api/command/propose", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/command/propose", () => {
  it("refuses an observer before the service runs", async () => {
    const res = await POST(
      post(
        { message: "start a session" },
        { "content-type": "application/json" }
      )
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "admin token required" });
    expect(mocks.runPropose).not.toHaveBeenCalled();
  });

  it("returns the service's reply for an admin", async () => {
    const reply = { kind: "answer", text: "All three sessions are idle." };
    mocks.runPropose.mockResolvedValue(reply);
    const history = [{ role: "user", content: "earlier" }];
    const res = await POST(post({ message: "  what is stuck?  ", history }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(reply);
    expect(mocks.runPropose).toHaveBeenCalledWith({
      message: "what is stuck?",
      history,
      provider: "claude",
      model: undefined,
    });
  });

  it("maps bad input to 400 without calling the service", async () => {
    const blank = await POST(post({ message: "   " }));
    const unknown = await POST(
      post({ message: "hi", provider: "not-a-harness" })
    );
    expect(blank.status).toBe(400);
    expect(unknown.status).toBe(400);
    expect(mocks.runPropose).not.toHaveBeenCalled();
  });

  it("maps a harness failure to 502 and an unexpected throw to an audited 500", async () => {
    const { ProposeProviderError } = await import("@/lib/assistant/propose");
    mocks.runPropose.mockRejectedValueOnce(new ProposeProviderError("claude"));
    expect((await POST(post({ message: "hi" }))).status).toBe(502);

    mocks.runPropose.mockRejectedValueOnce(new Error("boom"));
    const failed = await POST(post({ message: "hi" }));
    expect(failed.status).toBe(500);
    expect(mocks.auditCommand).toHaveBeenCalledWith(
      "command_failed",
      expect.objectContaining({ stage: "propose", error: "boom" })
    );
  });
});
