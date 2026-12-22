// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { MyStoaView } from "@/components/views/MyStoaView";
import {
  conversation,
  fakeServer,
  msg,
  page,
  renderWithClient,
  userText,
  TURN_CONTEXT,
} from "./my-stoa-fixtures";

vi.mock("@/hooks/useViewport", () => ({
  useViewport: () => ({ isMobile: false, isDesktop: true, isHydrated: true }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const LIST_URL = "/api/assistant/conversations";
const CONV = "GET /api/assistant/conversations/c1";
const MSGS = "GET /api/assistant/conversations/c1/messages";
const SEND_ROUTE = "POST /api/assistant/conversations/c1/messages";

const ATTACHED = [{ kind: "project" as const, id: "proj-1" }];

function routes() {
  return {
    [`GET ${LIST_URL}`]: {
      body: {
        conversations: [
          conversation({
            attachments: ATTACHED,
          }),
        ],
        nextOffset: null,
      },
    },
    [CONV]: { body: { conversation: conversation({ attachments: ATTACHED }) } },
    [MSGS]: { body: page([userText("Summarize the project", 1)]) },
    "GET /api/saved-workflows": { body: { workflows: [] } },
    "GET /api/pipelines?offset=0": { body: { runs: [], nextOffset: null } },
    "GET /api/notes": { body: { notes: [] } },
    SEND_ROUTE: {
      status: 202,
      body: {
        conversation: conversation({ attachments: ATTACHED }),
        turn: {
          id: "t2",
          status: "generating",
          context: TURN_CONTEXT,
          messages: [],
        },
      },
    },
  };
}

async function openWithContext() {
  const server = fakeServer(routes());
  renderWithClient(
    <MyStoaView
      sessions={[]}
      projects={[{ id: "proj-1", name: "Demo" } as never]}
    />
  );
  fireEvent.click(await screen.findByText("Ship the release"));
  await screen.findByRole("log");
  fireEvent.click(
    screen.getByRole("button", { name: "Context and activity panel" })
  );
  await screen.findByText("Context for the next message");
  return server;
}

describe("context attachments (MY-012)", () => {
  it("seeded from the conversation, shown as removable chips", async () => {
    await openWithContext();
    expect(screen.getByText("Project: Demo")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Project: Demo" })
    );
    await waitFor(() => {
      expect(screen.queryByText("Project: Demo")).toBeNull();
    });
  });

  it("the turn's omission disclosure shows messages, bytes, and the omitted count", async () => {
    await openWithContext();
    expect(
      screen.getByText(
        /4 earlier messages \(1024 bytes\) were included in the prompt/
      )
    ).toBeTruthy();
    expect(screen.getByText(/2 older messages were omitted/)).toBeTruthy();
    expect(screen.getByText(/20-message \/ 64 KiB prompt budget/)).toBeTruthy();
  });

  it("removing an attachment affects later turns only — the next send omits it", async () => {
    const server = await openWithContext();
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Project: Demo" })
    );
    await waitFor(() => {
      expect(screen.queryByText("Project: Demo")).toBeNull();
    });
    fireEvent.change(screen.getByLabelText("Message My Stoa"), {
      target: { value: "and the next question" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      const send = server.calls.find(
        (c) => c.method === "POST" && c.url.endsWith("/messages")
      );
      expect(send).toBeTruthy();
      // No attachments field at all — later turns carry the edited list.
      expect(
        (send!.body as Record<string, unknown>).attachments
      ).toBeUndefined();
    });
    // The earlier message's context evidence is untouched (still in history).
    expect(screen.getByText("Summarize the project")).toBeTruthy();
  });
});

describe("context panel data sources", () => {
  it("the panel renders without linked activity sections when none exist", async () => {
    await openWithContext();
    expect(screen.queryByText("Linked activity")).toBeNull();
  });

  it("linked sessions and runs appear from action results", async () => {
    fakeServer({
      [`GET ${LIST_URL}`]: {
        body: { conversations: [conversation()], nextOffset: null },
      },
      [CONV]: { body: { conversation: conversation() } },
      [MSGS]: {
        body: page([
          userText("Start a session", 1),
          msg({
            id: "r1",
            sequence: 2,
            kind: "action_result",
            role: "action",
            body: {
              actionId: "a1",
              action: "create_session",
              ok: true,
              result: { ok: true, sessionId: "sess-7", name: "Worker" },
            },
          }),
        ]),
      },
    });
    renderWithClient(
      <MyStoaView
        sessions={[{ id: "sess-7", name: "Worker" } as never]}
        projects={[]}
      />
    );
    fireEvent.click(await screen.findByText("Ship the release"));
    fireEvent.click(
      screen.getByRole("button", { name: "Context and activity panel" })
    );
    expect(await screen.findByText("Linked activity")).toBeTruthy();
    expect(screen.getByText("Worker")).toBeTruthy();
  });
});
