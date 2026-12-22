import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  updateAgent: vi.fn(),
  sharedOrigins: [] as string[],
}));
vi.mock("@/lib/agent-updates-server", () => ({
  listAgents: mocks.listAgents,
  updateAgent: mocks.updateAgent,
}));
// lib/api-security.ts imports the database; nothing here reads it.
vi.mock("@/lib/db", () => ({ getDb: () => ({}), queries: {} }));
// The stoa share origins file, read live on each request.
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  readSharedOrigins: () => mocks.sharedOrigins,
}));

import { GET as getAgents } from "@/app/api/agents/route";
import { POST as postUpdate } from "@/app/api/agents/update/route";

const PAYLOAD = { agents: [], running: null };
const BROKEN = {
  agent: "codex",
  status: "broken",
  before: "0.144.0",
  after: null,
  exitCode: 0,
  error: "exit 0xC0000005",
  output: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listAgents.mockResolvedValue(PAYLOAD);
  mocks.updateAgent.mockResolvedValue({ kind: "done", result: BROKEN });
  mocks.sharedOrigins = [];
  vi.stubEnv("STOA_ALLOWED_ORIGINS", "");
});
afterEach(() => vi.unstubAllEnvs());

/** A GET as a browser marks it with Sec-Fetch-Site, or as curl sends it. */
function get(scope: "admin" | "observer", site?: string): NextRequest {
  return new NextRequest("http://localhost:3011/api/agents", {
    headers: {
      host: "localhost:3011",
      "x-stoa-scope": scope,
      ...(site ? { "sec-fetch-site": site } : {}),
    },
  });
}
/** A same-origin admin JSON POST; `over` changes headers, and null removes one. */
function post(
  body: string,
  over: Record<string, string | null> = {}
): NextRequest {
  const all: Record<string, string | null> = {
    host: "localhost:3011",
    "x-stoa-scope": "admin",
    origin: "http://localhost:3011",
    "content-type": "application/json",
    ...over,
  };
  const headers = Object.fromEntries(
    Object.entries(all).filter(
      (entry): entry is [string, string] => entry[1] !== null
    )
  );
  return new NextRequest("http://localhost:3011/api/agents/update", {
    method: "POST",
    headers,
    body,
  });
}
const codex = JSON.stringify({ agent: "codex" });

describe("GET /api/agents", () => {
  it("GET is admin-only and lists nothing for an observer", async () => {
    const response = await getAgents(get("observer"));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "admin token required",
    });
    expect(mocks.listAgents).not.toHaveBeenCalled();
  });

  it("GET returns the list for an admin", async () => {
    const response = await getAgents(get("admin"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(PAYLOAD);
    expect(mocks.listAgents).toHaveBeenCalledOnce();
    expect(mocks.listAgents).toHaveBeenCalledWith();
  });

  it("GET refuses a page on another site or port and starts nothing", async () => {
    // A no-cors fetch sends no Origin, but the browser still marks it.
    for (const site of ["cross-site", "same-site"]) {
      const response = await getAgents(get("admin", site));
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "cross-origin request refused",
      });
    }
    expect(mocks.listAgents).not.toHaveBeenCalled();
  });

  it("GET serves the panel, a typed address and clients without the header", async () => {
    for (const site of ["same-origin", "none", undefined]) {
      const response = await getAgents(get("admin", site));
      expect(response.status).toBe(200);
    }
    expect(mocks.listAgents).toHaveBeenCalledTimes(3);
  });
});

describe("POST /api/agents/update", () => {
  it("an observer's POST is refused first", async () => {
    const response = await postUpdate(
      post(codex, {
        "x-stoa-scope": "observer",
        origin: "https://evil.example",
        "content-type": "text/plain",
      })
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "admin token required",
    });
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });

  it("a cross-site or opaque Origin is refused", async () => {
    for (const origin of ["https://evil.example", "null"]) {
      const response = await postUpdate(post(codex, { origin }));
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "cross-origin request refused",
      });
    }
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });

  it("a same-origin request, or one with no Origin, runs the update", async () => {
    const response = await postUpdate(post(codex));
    expect(response.status).toBe(200);
    expect(mocks.updateAgent).toHaveBeenCalledOnce();
    expect(mocks.updateAgent).toHaveBeenCalledWith("codex");

    // Non-browser clients send no Origin; the token gate still covers them.
    const noOrigin = await postUpdate(post(codex, { origin: null }));
    expect(noOrigin.status).toBe(200);
  });

  it("a stoa share origin and an STOA_ALLOWED_ORIGINS origin are accepted", async () => {
    mocks.sharedOrigins = ["https://tunnel.example"];
    const shared = await postUpdate(
      post(codex, { origin: "https://tunnel.example" })
    );
    expect(shared.status).toBe(200);

    vi.stubEnv("STOA_ALLOWED_ORIGINS", "https://stoa.example.org");
    const configured = await postUpdate(
      post(codex, { origin: "https://stoa.example.org" })
    );
    expect(configured.status).toBe(200);
  });

  it("a body that is not declared JSON gets 415", async () => {
    // With no header at all, a string body goes out as text/plain.
    for (const contentType of [
      "text/plain",
      "application/x-www-form-urlencoded",
      null,
    ]) {
      const response = await postUpdate(
        post(codex, { "content-type": contentType })
      );
      expect(response.status).toBe(415);
      await expect(response.json()).resolves.toEqual({
        error: "Content-Type must be application/json",
      });
    }
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });

  it("JSON with parameters or in capitals is accepted", async () => {
    for (const contentType of [
      "application/json; charset=utf-8",
      "Application/JSON",
    ]) {
      const response = await postUpdate(
        post(codex, { "content-type": contentType })
      );
      expect(response.status).toBe(200);
    }
  });

  it("a body that does not parse is a 400", async () => {
    const response = await postUpdate(post("{"));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid JSON body",
    });
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });

  it("an unknown agent is a 400 and runs nothing", async () => {
    const bodies = [
      { agent: "shell" },
      { agent: "nope" },
      { agent: "__proto__" },
      { agent: 42 },
      {},
      null,
      [],
      "codex",
    ];
    for (const body of bodies) {
      const response = await postUpdate(post(JSON.stringify(body)));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "unknown agent",
      });
    }
    expect(mocks.updateAgent).not.toHaveBeenCalled();
  });

  it("every handled outcome is a 200 with the result", async () => {
    const response = await postUpdate(post(codex));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(BROKEN);
  });

  it("refusals keep their status, and only 409 names the running agent", async () => {
    mocks.updateAgent.mockResolvedValueOnce({
      kind: "refused",
      status: 409,
      error: "Codex is already updating",
      running: "codex",
    });
    const busy = await postUpdate(post(JSON.stringify({ agent: "kimi" })));
    expect(busy.status).toBe(409);
    await expect(busy.json()).resolves.toEqual({
      error: "Codex is already updating",
      running: "codex",
    });

    mocks.updateAgent.mockResolvedValueOnce({
      kind: "refused",
      status: 400,
      error: "FreeHand is not installed: freehand is not on Stoa's PATH",
    });
    const refused = await postUpdate(
      post(JSON.stringify({ agent: "freehand" }))
    );
    expect(refused.status).toBe(400);
    const body = await refused.json();
    expect(body).toEqual({
      error: "FreeHand is not installed: freehand is not on Stoa's PATH",
    });
    expect(Object.keys(body)).toEqual(["error"]);
  });
});
