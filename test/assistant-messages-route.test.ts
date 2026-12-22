import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/assistant/turns", () => ({
  sendAssistantMessage: state.send,
}));

import { POST } from "@/app/api/assistant/conversations/[id]/messages/route";

afterEach(() => {
  state.send.mockReset();
  vi.restoreAllMocks();
});

describe("POST /api/assistant/conversations/[id]/messages", () => {
  it("observes a background settlement failure without an unhandled rejection", async () => {
    let rejectCompletion!: (error: Error) => void;
    const completion = new Promise<void>((_resolve, reject) => {
      rejectCompletion = reject;
    });
    state.send.mockResolvedValue({
      conversation: { id: "conv-1" },
      turn: { id: "turn-1" },
      completion,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = new NextRequest(
      "http://local/api/assistant/conversations/conv-1/messages",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stoa-scope": "admin",
        },
        body: JSON.stringify({ text: "hello", revision: 1 }),
      }
    );

    const response = await POST(request, {
      params: Promise.resolve({ id: "conv-1" }),
    });
    expect(response.status).toBe(202);

    rejectCompletion(new Error("settle database failed"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(errorSpy).toHaveBeenCalledWith(
      "[assistant] turn turn-1 settlement failed:",
      expect.objectContaining({ message: "settle database failed" })
    );
  });
});
