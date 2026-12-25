import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  getEnv: vi.fn(),
  getPanePath: vi.fn(),
  capture: vi.fn(),
  runClaudeOneshot: vi.fn(),
  readClaudeTranscriptRaw: vi.fn(),
  session: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/db", () => ({
  getDb: () => ({}),
  queries: {
    getSession: () => ({ get: () => state.session }),
  },
}));

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({
    getEnv: state.getEnv,
    getPanePath: state.getPanePath,
    capture: state.capture,
  }),
}));

vi.mock("@/lib/claude-transcript", () => ({
  readClaudeTranscriptRaw: state.readClaudeTranscriptRaw,
}));

vi.mock("@/lib/claude-oneshot", () => ({
  runClaudeOneshot: state.runClaudeOneshot,
}));

import { GET } from "@/app/api/sessions/[id]/summarize/route";

const ID = "11111111-1111-4111-8111-111111111111";
const CLAUDE_SESSION_ID = "22222222-2222-4222-8222-222222222222";

function request(): NextRequest {
  return new Request(
    `http://localhost/api/sessions/${ID}/summarize`
  ) as unknown as NextRequest;
}

describe("GET /api/sessions/[id]/summarize conversation source", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.session = {
      id: ID,
      name: "Claude session",
      tmux_name: `claude-${ID}`,
      agent_type: "claude",
      working_directory: "C:/repos/work",
      claude_session_id: CLAUDE_SESSION_ID,
      session_role: "interactive",
    };
    state.getEnv.mockResolvedValue(null);
    state.getPanePath.mockResolvedValue(null);
    state.capture.mockResolvedValue("TERMINAL SCROLLBACK LINE ".repeat(20));
    state.readClaudeTranscriptRaw.mockResolvedValue(null);
    state.runClaudeOneshot.mockResolvedValue("digest");
  });

  it("summarizes the transcript for session.claude_session_id instead of scrollback", async () => {
    const jsonl = [
      JSON.stringify({
        type: "user",
        message: {
          content: `decided to extract the parser ${"background detail ".repeat(20)}`,
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "extracted parseToken into lexer.ts" },
          ],
        },
      }),
    ].join("\n");
    state.readClaudeTranscriptRaw.mockResolvedValue(jsonl);

    const response = await GET(request(), {
      params: Promise.resolve({ id: ID }),
    });

    expect(response.status).toBe(200);
    expect(state.readClaudeTranscriptRaw).toHaveBeenCalledWith(
      expect.any(String),
      CLAUDE_SESSION_ID
    );
    expect(state.runClaudeOneshot).toHaveBeenCalledTimes(1);
    const prompt = state.runClaudeOneshot.mock.calls[0][0] as string;
    expect(prompt).toContain("User: decided to extract the parser");
    expect(prompt).toContain("Assistant: extracted parseToken into lexer.ts");
    expect(prompt).not.toContain("TERMINAL SCROLLBACK LINE");
    expect(state.capture).not.toHaveBeenCalled();
  });

  it("falls back to terminal scrollback when the transcript is missing", async () => {
    state.readClaudeTranscriptRaw.mockResolvedValue(null);

    const response = await GET(request(), {
      params: Promise.resolve({ id: ID }),
    });

    expect(response.status).toBe(200);
    expect(state.runClaudeOneshot).toHaveBeenCalledTimes(1);
    expect(state.runClaudeOneshot.mock.calls[0][0]).toContain(
      "TERMINAL SCROLLBACK LINE"
    );
    expect(state.capture).toHaveBeenCalledWith(`claude-${ID}`, { lines: 500 });
  });
});
