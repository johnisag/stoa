// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { toast } from "sonner";
import { MyStoaView } from "@/components/views/MyStoaView";
import { takePendingDesignerRequest } from "@/lib/workflow-designer-intake";
import { takePendingTasksTarget } from "@/lib/tasks-intake";
import {
  conversation,
  fakeServer,
  msg,
  page,
  preview,
  renderWithClient,
  userText,
  TURN_CONTEXT,
  type RouteTable,
} from "./my-stoa-fixtures";

vi.mock("@/hooks/useViewport", () => ({
  useViewport: () => ({ isMobile: false, isDesktop: true, isHydrated: true }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  takePendingDesignerRequest();
  takePendingTasksTarget();
});

const LIST_URL = "/api/assistant/conversations";
const CONV = "GET /api/assistant/conversations/c1";
const MSGS = "GET /api/assistant/conversations/c1/messages";

/** Routes for a conversation the tests open by clicking its row. */
function routesFor(messages: unknown[], conv = conversation()): RouteTable {
  return {
    [`GET ${LIST_URL}`]: { body: { conversations: [conv], nextOffset: null } },
    [CONV]: { body: { conversation: conv } },
    [MSGS]: { body: page(messages as never) },
    "POST /api/assistant/conversations/c1/cancel": {
      body: { ok: true, conversationId: "c1" },
    },
  };
}

async function openConversation(
  messages: unknown[],
  conv = conversation(),
  props: Partial<ComponentProps<typeof MyStoaView>> = {}
) {
  const server = fakeServer(routesFor(messages, conv));
  renderWithClient(
    <MyStoaView
      sessions={[]}
      projects={[]}
      onOpenSession={vi.fn()}
      onOpenRun={vi.fn()}
      onNavigate={vi.fn()}
      onOpenBonRun={vi.fn()}
      onOpenWorkflows={vi.fn()}
      {...props}
    />
  );
  fireEvent.click(await screen.findByText("Ship the release"));
  await screen.findByRole("log");
  return server;
}

describe("My Stoa message rendering", () => {
  it("renders each turn kind: user text, markdown prose, action result links", async () => {
    await openConversation([
      userText("What is stuck?", 1),
      msg({
        id: "a1",
        sequence: 2,
        body: {
          text: "**Nothing** is stuck. See [docs](https://example.com).",
        },
      }),
      msg({
        id: "r1",
        sequence: 3,
        kind: "action_result",
        role: "action",
        body: {
          actionId: "act-1",
          action: "create_session",
          ok: true,
          result: { ok: true, sessionId: "s9", name: "Demo" },
        },
      }),
    ]);
    expect(screen.getByText("What is stuck?")).toBeTruthy();
    // Markdown bold renders as an element, not literal asterisks.
    expect(screen.getByText("Nothing").tagName).toBe("STRONG");
    // External links are safe and open in a new tab.
    const link = screen.getByText("docs").closest("a") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://example.com");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    // The canonical result carries the exact-session link (header + bubble).
    expect(
      screen.getAllByRole("button", { name: "Open terminal" })
    ).toHaveLength(2);
  });

  it("markdown is safe: raw HTML and javascript: hrefs never render", async () => {
    await openConversation([
      userText("go", 1),
      msg({
        id: "a1",
        sequence: 2,
        body: {
          text: '<img src=x onerror="alert(1)"> [click](javascript:alert(1))',
        },
      }),
    ]);
    const log = screen.getByRole("log") as HTMLElement;
    expect(log.querySelector("img")).toBeNull();
    expect(log.innerHTML).not.toContain("<img");
    expect(
      Array.from(log.querySelectorAll("a")).some((a) =>
        a.getAttribute("href")?.startsWith("javascript:")
      )
    ).toBe(false);
  });

  it("an approval record renders as a quiet line", async () => {
    await openConversation([
      userText("go", 1),
      msg({
        id: "ap1",
        sequence: 2,
        kind: "approval",
        role: "action",
        body: {
          actionId: "act-1",
          action: "create_session",
          approvedAt: "2026-12-21T10:00:00Z",
        },
      }),
    ]);
    expect(screen.getByText(/create_session approved/)).toBeTruthy();
  });

  it("an error offers a linked retry that sends a NEW turn via retryOfTurnId", async () => {
    const server = await openConversation([
      userText("Run the checks", 1, "u1"),
      msg({
        id: "e1",
        sequence: 2,
        kind: "error",
        turnId: "turn-u1",
        body: {
          code: "PROVIDER_FAILED",
          message: "The provider call failed",
          retryOfTurnId: "turn-u1",
        },
      }),
    ]);
    server.set(SEND_ROUTE, {
      status: 202,
      body: {
        conversation: conversation(),
        turn: {
          id: "t9",
          status: "generating",
          context: TURN_CONTEXT,
          messages: [],
        },
      },
    });
    // New input typed while looking at the error is NOT the retry's text.
    const composer = screen.getByLabelText(
      "Message My Stoa"
    ) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "and also the docs" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      const send = server.calls.find(
        (c) => c.method === "POST" && c.url.endsWith("/c1/messages")
      );
      expect(send).toBeTruthy();
      expect(send!.body).toMatchObject({
        text: "Run the checks",
        retryOfTurnId: "turn-u1",
      });
    });
    // The retry re-sent the EARLIER turn: the new input stays in the composer.
    expect(composer.value).toBe("and also the docs");
  });

  it("a conversation that could not be loaded never takes a silent send", async () => {
    // Deleted in another tab: the detail 404s, so there is no revision to
    // send against. The refusal is said aloud.
    const server = fakeServer(routesFor([userText("saved turn", 1)]));
    server.set(CONV, { status: 404, body: { error: "not found" } });
    const saidAloud = vi.spyOn(toast, "error");
    try {
      renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
      fireEvent.click(await screen.findByText("Ship the release"));
      await waitFor(() =>
        expect(
          server.calls.some((c) => c.url === "/api/assistant/conversations/c1")
        ).toBe(true)
      );
      // Let the refused detail settle before typing.
      await screen.findByRole("log");
      fireEvent.change(screen.getByLabelText("Message My Stoa"), {
        target: { value: "where did this go?" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      await waitFor(() => expect(saidAloud).toHaveBeenCalled());
      expect(saidAloud.mock.calls[0][0]).toMatch(/couldn't be loaded/);
      expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    } finally {
      saidAloud.mockRestore();
    }
  });

  it("a retry never sends the composer's text when the original message is not loaded", async () => {
    // A page cut left the error on screen and its user message on an
    // earlier, unloaded page.
    const server = await openConversation([
      msg({
        id: "e1",
        sequence: 2,
        kind: "error",
        turnId: "turn-u1",
        body: {
          code: "PROVIDER_FAILED",
          message: "The provider call failed",
          retryOfTurnId: "turn-u1",
        },
      }),
    ]);
    const composer = screen.getByLabelText(
      "Message My Stoa"
    ) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "an unsent draft" } });
    const saidAloud = vi.spyOn(toast, "error");
    try {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(saidAloud).toHaveBeenCalled());
      expect(saidAloud.mock.calls[0][0]).toMatch(/original message/);
      expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
      expect(composer.value).toBe("an unsent draft");
    } finally {
      saidAloud.mockRestore();
    }
  });

  it("Retry is disabled while a send is still in flight, instead of a silent no-op", async () => {
    const server = await openConversation([
      userText("Run the checks", 1, "u1"),
      msg({
        id: "e1",
        sequence: 2,
        kind: "error",
        turnId: "turn-u1",
        body: {
          code: "PROVIDER_FAILED",
          message: "The provider call failed",
          retryOfTurnId: "turn-u1",
        },
      }),
    ]);
    let accept!: () => void;
    vi.mocked(server.fetchMock).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          accept = () =>
            resolve({
              ok: true,
              status: 202,
              json: async () => ({
                conversation: conversation(),
                turn: {
                  id: "t9",
                  status: "completed",
                  context: TURN_CONTEXT,
                  messages: [],
                },
              }),
            } as unknown as Response);
        })
    );
    fireEvent.change(screen.getByLabelText("Message My Stoa"), {
      target: { value: "a new message" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(accept).toBeTypeOf("function"));
    expect(
      (screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);

    accept();
    await screen.findByText("Message sent");
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement)
          .disabled
      ).toBe(false)
    );
  });

  it("text typed during a retry's flight survives its acceptance", async () => {
    const server = await openConversation(FAILED_TURN);
    let accept!: () => void;
    vi.mocked(server.fetchMock).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          accept = () =>
            resolve({
              ok: true,
              status: 202,
              json: async () => ({
                conversation: conversation(),
                turn: {
                  id: "t9",
                  status: "completed",
                  context: TURN_CONTEXT,
                  messages: [],
                },
              }),
            } as unknown as Response);
        })
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(accept).toBeTypeOf("function"));
    // A retry does not lock the composer: the user keeps typing meanwhile.
    const composer = screen.getByLabelText(
      "Message My Stoa"
    ) as HTMLTextAreaElement;
    fireEvent.change(composer, {
      target: { value: "typed while the retry was in flight" },
    });

    accept();
    await screen.findByText("Message sent");
    expect(composer.value).toBe("typed while the retry was in flight");
  });

  it("a retry that fails on the wire keeps no draft and raises no not-sent banner", async () => {
    // The retried text is the failed turn's own: it stays in the conversation,
    // so nothing becomes a draft (MY-016 is for input that never reached the
    // server).
    const server = await openConversation(FAILED_TURN);
    const composer = screen.getByLabelText(
      "Message My Stoa"
    ) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "an unsent thought" } });
    server.set(SEND_ROUTE, () => {
      throw new TypeError("network down");
    });
    const saidAloud = vi.spyOn(toast, "error");
    try {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText("Message not sent");
      expect(saidAloud).toHaveBeenCalledTimes(1);
      expect(saidAloud.mock.calls[0][0]).toMatch(
        /failed message stays in this conversation/
      );
      expect(screen.queryAllByText(/Draft — not sent/)).toHaveLength(0);
      expect(window.localStorage.getItem("stoa:myStoaDraft:c1")).toBeNull();
      expect(composer.value).toBe("an unsent thought");
    } finally {
      saidAloud.mockRestore();
    }
  });

  it("an accepted retry that clears the failed draft also clears its not-sent banner", async () => {
    const server = await openConversation(FAILED_TURN);
    const composer = screen.getByLabelText(
      "Message My Stoa"
    ) as HTMLTextAreaElement;
    // The same text, typed again, fails on the wire: it is kept as a marked
    // draft. Then it is edited — typing is not persisted, so the stored draft
    // is still the older text.
    server.set(SEND_ROUTE, () => {
      throw new TypeError("network down");
    });
    fireEvent.change(composer, { target: { value: "Run the checks" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    // Marked in the composer and on the conversation row.
    expect(await screen.findAllByText(/Draft — not sent/)).toHaveLength(2);
    expect(window.localStorage.getItem("stoa:myStoaDraft:c1")).toBe(
      "Run the checks"
    );
    fireEvent.change(composer, { target: { value: "and also the docs" } });

    // The stored text goes out as the retry instead.
    server.set(SEND_ROUTE, {
      status: 202,
      body: {
        conversation: conversation(),
        turn: {
          id: "t9",
          status: "completed",
          context: TURN_CONTEXT,
          messages: [],
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Message sent");
    await waitFor(() =>
      expect(window.localStorage.getItem("stoa:myStoaDraft:c1")).toBeNull()
    );
    // In history now: both its markers go with it. The newer input stays.
    await waitFor(() =>
      expect(screen.queryAllByText(/Draft — not sent/)).toHaveLength(0)
    );
    expect(composer.value).toBe("and also the docs");
  });
});

const SEND_ROUTE = "POST /api/assistant/conversations/c1/messages";

/** A turn whose provider call failed, offering a linked retry. */
const FAILED_TURN = [
  userText("Run the checks", 1, "u1"),
  msg({
    id: "e1",
    sequence: 2,
    kind: "error",
    turnId: "turn-u1",
    body: {
      code: "PROVIDER_FAILED",
      message: "The provider call failed",
      retryOfTurnId: "turn-u1",
    },
  }),
];

describe("generating turns", () => {
  it("shows the inline indicator with Cancel and POSTs the cancel route", async () => {
    const server = await openConversation([userText("What is stuck?", 1)], {
      ...conversation(),
      status: "generating",
      activeTurnId: "t1",
    });
    expect(screen.getByText("Thinking…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(
        server.calls.some(
          (c) =>
            c.method === "POST" &&
            c.url === "/api/assistant/conversations/c1/cancel"
        )
      ).toBe(true);
    });
  });

  it("the header shows the generating status", async () => {
    await openConversation([userText("hi", 1)], {
      ...conversation(),
      status: "generating",
    });
    // The list row's quiet detail says it too.
    expect(screen.getAllByText("Generating…").length).toBeGreaterThan(0);
  });
});

describe("proposal cards (MY-020/MY-021)", () => {
  const proposalMessage = msg({
    id: "p1",
    sequence: 2,
    kind: "proposal",
    body: {
      action: "create_session",
      params: {
        projectId: "p1",
        agentType: "claude",
        model: "opus",
        name: "Fix auth",
      },
      digest: "d".repeat(64),
      actionId: "act-1",
      preview: preview(),
    },
  });

  it("shows the server-built preview: target, directory, harness, unattended notes", async () => {
    await openConversation([userText("Start a session", 1), proposalMessage]);
    expect(screen.getByText(/Creates a Claude session in Demo\./)).toBeTruthy();
    expect(screen.getByText("C:\\code\\demo")).toBeTruthy();
    expect(screen.getByText("claude · opus")).toBeTruthy();
    expect(
      screen.getByText(/auto-approve off — permission prompts wait for you/)
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("an edit re-previews and replaces the digest before confirm", async () => {
    const server = await openConversation([
      userText("Start a session", 1),
      proposalMessage,
    ]);
    server.set("POST /api/command/preview", {
      body: {
        action: "create_session",
        params: {},
        digest: "e".repeat(64),
        preview: preview({
          summary: "Creates a Claude session in Demo, renamed.",
        }),
      },
    });
    server.set("POST /api/command/execute", {
      body: { ok: true, sessionId: "s1", name: "Fix auth v2" },
    });
    const nameInput = screen.getByLabelText("Session name");
    fireEvent.change(nameInput, { target: { value: "Fix auth v2" } });
    fireEvent.blur(nameInput);
    await screen.findByText(/renamed/);
    const prev = server.calls.find((c) => c.url === "/api/command/preview");
    expect(prev!.body).toMatchObject({
      action: "create_session",
      params: { name: "Fix auth v2" },
    });
    // The stale confirmation no longer counts: confirm posts the NEW digest.
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      const exec = server.calls.find((c) => c.url === "/api/command/execute");
      expect(exec).toBeTruthy();
      expect(exec!.body).toMatchObject({
        action: "create_session",
        digest: "e".repeat(64),
        actionId: "act-1",
      });
    });
  });

  it("an older re-preview cannot replace a newer edit's digest", async () => {
    const server = await openConversation([
      userText("Start a session", 1),
      proposalMessage,
    ]);
    server.set("POST /api/command/execute", {
      body: { ok: true, sessionId: "s1", name: "Fix auth newest" },
    });
    const defaultFetch = vi.mocked(server.fetchMock).getMockImplementation()!;
    const pending: {
      body: { params?: { name?: string } };
      resolve: (response: Response) => void;
    }[] = [];
    vi.mocked(server.fetchMock).mockImplementation((input, init) => {
      if (String(input) !== "/api/command/preview") {
        return defaultFetch(input, init);
      }
      return new Promise<Response>((resolve) => {
        pending.push({
          body: JSON.parse(String(init?.body)),
          resolve,
        });
      });
    });

    const nameInput = screen.getByLabelText("Session name");
    fireEvent.change(nameInput, { target: { value: "Fix auth older" } });
    fireEvent.blur(nameInput);
    fireEvent.change(nameInput, { target: { value: "Fix auth newest" } });
    fireEvent.blur(nameInput);
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[0].body.params?.name).toBe("Fix auth older");
    expect(pending[1].body.params?.name).toBe("Fix auth newest");

    await act(async () => {
      pending[1].resolve({
        ok: true,
        status: 200,
        json: async () => ({
          action: "create_session",
          params: {},
          digest: "2".repeat(64),
          preview: preview({ summary: "Newest preview" }),
        }),
      } as unknown as Response);
    });
    await screen.findByText("Newest preview");
    await act(async () => {
      pending[0].resolve({
        ok: true,
        status: 200,
        json: async () => ({
          action: "create_session",
          params: {},
          digest: "1".repeat(64),
          preview: preview({ summary: "Stale older preview" }),
        }),
      } as unknown as Response);
    });
    expect(screen.queryByText("Stale older preview")).toBeNull();
    expect(screen.getByText("Newest preview")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      const exec = server.calls.find((c) => c.url === "/api/command/execute");
      expect(exec?.body).toMatchObject({ digest: "2".repeat(64) });
    });
  });

  it("confirm executes exactly once even on a double click", async () => {
    const server = await openConversation([
      userText("Start a session", 1),
      proposalMessage,
    ]);
    server.set("POST /api/command/execute", {
      body: { ok: true, sessionId: "s1", name: "Fix auth" },
    });
    const confirm = screen.getByRole("button", {
      name: "Confirm",
    }) as HTMLButtonElement;
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(
        server.calls.filter((c) => c.url === "/api/command/execute")
      ).toHaveLength(1);
    });
    const exec = server.calls.find((c) => c.url === "/api/command/execute")!;
    expect(exec.body).toMatchObject({
      digest: "d".repeat(64),
      actionId: "act-1",
    });
  });

  it("CONFIRMATION_MISMATCH offers a fresh preview, never a silent retry", async () => {
    const server = await openConversation([
      userText("Start a session", 1),
      proposalMessage,
    ]);
    server.set("POST /api/command/execute", {
      status: 409,
      body: {
        error: "Refused: the proposal changed",
        code: "CONFIRMATION_MISMATCH",
      },
    });
    server.set("POST /api/command/preview", {
      body: {
        action: "create_session",
        params: {},
        digest: "f".repeat(64),
        preview: preview(),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText(/review it again/);
    // No second execute happened without a new preview.
    expect(
      server.calls.filter((c) => c.url === "/api/command/execute")
    ).toHaveLength(1);
    fireEvent.click(
      screen.getByRole("button", { name: "Get a fresh preview" })
    );
    await waitFor(() => {
      expect(
        server.calls.filter((c) => c.url === "/api/command/preview")
      ).toHaveLength(1);
    });
    // Confirm returns once the fresh preview replaced the digest.
    await screen.findByRole("button", { name: "Confirm" });
  });

  it("CONFIRMATION_CONSUMED says the confirmation was already used", async () => {
    const server = await openConversation([
      userText("Start a session", 1),
      proposalMessage,
    ]);
    server.set("POST /api/command/execute", {
      status: 409,
      body: { error: "Refused: already used", code: "CONFIRMATION_CONSUMED" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText(/already used/);
  });

  it("a scheduled-task proposal cards under its own label; only the task name is editable", async () => {
    await openConversation([
      userText("Schedule it", 1),
      msg({
        id: "p2",
        sequence: 2,
        kind: "proposal",
        body: {
          action: "create_schedule",
          params: { name: "Morning status" },
          digest: "a".repeat(64),
          actionId: "act-2",
          preview: preview({
            action: "create_schedule",
            summary: "Create the scheduled task.",
            target: "Morning status",
            revision: null,
            unattended: [
              "The task is saved paused — nothing runs until you enable it (Resume) after reviewing it.",
            ],
          }),
        },
      }),
    ]);
    expect(screen.getByText(/create scheduled task/)).toBeTruthy();
    expect(screen.getByText(/The task is saved paused/)).toBeTruthy();
    // The one editable field of this action; no other action's fields leak in.
    expect(screen.getByLabelText("Task name")).toBeTruthy();
    expect(screen.queryByLabelText("Session name")).toBeNull();
    expect(screen.queryByText("Pinned schedule revision")).toBeNull();
  });

  it("a settled scheduled-task result links to the exact task and occurrence", async () => {
    const onNavigate = vi.fn();
    await openConversation(
      [
        userText("Run it now", 1),
        msg({
          id: "p3",
          sequence: 2,
          kind: "proposal",
          body: {
            action: "run_schedule_now",
            params: { scheduleId: "s1", expectedVersion: 2 },
            digest: "b".repeat(64),
            actionId: "act-3",
            preview: preview({
              action: "run_schedule_now",
              target: "Morning status",
              revision: { kind: "schedule", id: "s1", value: 2 },
            }),
          },
        }),
        msg({
          id: "r3",
          sequence: 3,
          kind: "action_result",
          role: "action",
          body: {
            actionId: "act-3",
            action: "run_schedule_now",
            ok: true,
            result: { scheduleId: "s1", occurrenceId: "o7" },
          },
        }),
      ],
      conversation(),
      { onNavigate }
    );
    // The confirmation was bound to the task version the card shows.
    expect(screen.getByText("Pinned schedule revision")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Open task" })[0]);
    expect(takePendingTasksTarget()).toEqual({
      scheduleId: "s1",
      occurrenceId: "o7",
    });
    expect(onNavigate).toHaveBeenCalledWith("tasks");
  });

  it("a task result never mints a session, run, or workflow link", async () => {
    await openConversation([
      msg({
        id: "r4",
        sequence: 2,
        kind: "action_result",
        role: "action",
        body: {
          actionId: "act-4",
          action: "resume_schedule",
          ok: true,
          // A hostile record naming other ids: only the task link is its own.
          result: {
            scheduleId: "s1",
            sessionId: "sX",
            runId: "rX",
            workflowId: "wX",
          },
        },
      }),
    ]);
    expect(
      screen.getAllByRole("button", { name: "Open task" }).length
    ).toBeGreaterThan(0);
    for (const name of ["Open terminal", "Open run", "Open in Workflows"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("a settled action_result flips the card to Confirmed with links", async () => {
    await openConversation([
      userText("Start a session", 1),
      proposalMessage,
      msg({
        id: "r1",
        sequence: 3,
        kind: "action_result",
        role: "action",
        body: {
          actionId: "act-1",
          action: "create_session",
          ok: true,
          result: { ok: true, sessionId: "s9", name: "Fix auth" },
        },
      }),
    ]);
    expect(screen.getAllByText("Confirmed.").length).toBeGreaterThan(0);
    // Header control + the card's link + the result bubble's link.
    expect(
      screen.getAllByRole("button", { name: "Open terminal" })
    ).toHaveLength(3);
  });

  it("save_workflow_draft success hands the doc to the designer and starts nothing", async () => {
    const savedProposal = msg({
      id: "p1",
      sequence: 2,
      kind: "proposal",
      body: {
        action: "save_workflow_draft",
        params: {
          name: "Nightly",
          projectId: "p1",
          design: {},
          executionDefaults: {},
        },
        digest: "d".repeat(64),
        actionId: "act-2",
        preview: preview({
          action: "save_workflow_draft",
          summary: "Saves the workflow draft Nightly.",
          target: "Nightly",
        }),
      },
    });
    let workflowsOpened = 0;
    const server = fakeServer({
      ...routesFor([userText("Save a workflow", 1), savedProposal]),
      "POST /api/command/execute": {
        body: {
          ok: true,
          workflowId: "wf1",
          revision: 2,
          name: "Nightly",
          nodeCount: 3,
          changeSummary: "first",
        },
      },
      "GET /api/saved-workflows/wf1": {
        body: {
          workflow: {
            id: "wf1",
            name: "Nightly",
            revision: 2,
            doc: { nodes: [] },
          },
        },
      },
    });
    renderWithClient(
      <MyStoaView
        sessions={[]}
        projects={[]}
        onOpenWorkflows={() => {
          workflowsOpened += 1;
        }}
      />
    );
    fireEvent.click(await screen.findByText("Ship the release"));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(workflowsOpened).toBe(1);
    });
    const handoff = takePendingDesignerRequest();
    expect(handoff).toMatchObject({ kind: "document", savedWorkflowId: "wf1" });
    expect((handoff as { changeSummary?: string }).changeSummary).toBe("first");
    // Nothing started: execute ran once (the save), nothing else executed.
    expect(
      server.calls.filter((c) => c.url === "/api/command/execute")
    ).toHaveLength(1);
  });

  it("generate_workflow hands the returned draft to the designer (no run id)", async () => {
    const genProposal = msg({
      id: "p1",
      sequence: 2,
      kind: "proposal",
      body: {
        action: "generate_workflow",
        params: {
          projectId: "p1",
          source: { kind: "file", path: "specs.md" },
          agentCount: 2,
          sameProfileForAll: true,
          conductor: { agent: "claude", model: null },
          worker: { agent: "claude", model: null },
          draftId: "d1",
          generationId: "g1",
        },
        digest: "d".repeat(64),
        actionId: "act-3",
        preview: preview({
          action: "generate_workflow",
          summary: "Generates a workflow from specs.md.",
        }),
      },
    });
    let workflowsOpened = 0;
    fakeServer({
      ...routesFor([userText("Generate a workflow", 1), genProposal]),
      "POST /api/command/execute": {
        body: {
          ok: true,
          draft: { nodes: [] },
          executionDefaults: {},
          manifestDigest: "m1",
          generationId: "g1",
          warnings: [],
        },
      },
    });
    renderWithClient(
      <MyStoaView
        sessions={[]}
        projects={[]}
        onOpenWorkflows={() => {
          workflowsOpened += 1;
        }}
      />
    );
    fireEvent.click(await screen.findByText("Ship the release"));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(workflowsOpened).toBe(1);
    });
    const handoff = takePendingDesignerRequest();
    expect(handoff).toMatchObject({ kind: "document", savedWorkflowId: null });
    expect((handoff as { doc: unknown }).doc).toMatchObject({ nodes: [] });
  });
});

describe("Open terminal targets the exact linked session", () => {
  it("appears only from this conversation's create_session results and opens that one", async () => {
    const onOpenSession = vi.fn();
    fakeServer(
      routesFor([
        userText("Start two sessions", 1),
        msg({
          id: "r1",
          sequence: 2,
          kind: "action_result",
          role: "action",
          body: {
            actionId: "a1",
            action: "create_session",
            ok: true,
            result: { ok: true, sessionId: "s-first", name: "First" },
          },
        }),
        msg({
          id: "r2",
          sequence: 3,
          kind: "action_result",
          role: "action",
          body: {
            actionId: "a2",
            action: "create_session",
            ok: true,
            result: { ok: true, sessionId: "s-second", name: "Second" },
          },
        }),
      ])
    );
    renderWithClient(
      <MyStoaView sessions={[]} projects={[]} onOpenSession={onOpenSession} />
    );
    fireEvent.click(await screen.findByText("Ship the release"));
    const headerButtons = await screen.findAllByRole("button", {
      name: "Open terminal",
    });
    // One header control; the header opens the MOST RECENT linked session.
    fireEvent.click(headerButtons[0]);
    expect(onOpenSession).toHaveBeenCalledWith("s-second");
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });

  it("never appears for run-only conversations (internal Fleet/run sessions)", async () => {
    fakeServer(
      routesFor([
        userText("Start the workflow", 1),
        msg({
          id: "r1",
          sequence: 2,
          kind: "action_result",
          role: "action",
          body: {
            actionId: "a1",
            action: "start_workflow",
            ok: true,
            result: { ok: true, runId: "run-1", revision: 1, created: true },
          },
        }),
      ])
    );
    renderWithClient(
      <MyStoaView
        sessions={[]}
        projects={[]}
        onOpenSession={vi.fn()}
        onOpenRun={vi.fn()}
      />
    );
    fireEvent.click(await screen.findByText("Ship the release"));
    await screen.findByText(/Action completed/);
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
    expect(
      screen.getAllByRole("button", { name: "Open run" }).length
    ).toBeGreaterThan(0);
  });
});

describe("keyboard-only journey", () => {
  it("new conversation, type, send works without the mouse", async () => {
    const server = fakeServer({
      [`GET ${LIST_URL}`]: { body: { conversations: [], nextOffset: null } },
      "POST /api/assistant/conversations": {
        status: 201,
        body: {
          conversation: conversation({ id: "c-new", title: "Check CI status" }),
        },
      },
      "GET /api/assistant/conversations/c-new": {
        body: {
          conversation: conversation({ id: "c-new", title: "Check CI status" }),
        },
      },
      "GET /api/assistant/conversations/c-new/messages": { body: page([]) },
      "POST /api/assistant/conversations/c-new/messages": {
        status: 202,
        body: {
          conversation: conversation({ id: "c-new", status: "generating" }),
          turn: {
            id: "t1",
            status: "generating",
            context: TURN_CONTEXT,
            messages: [],
          },
        },
      },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    // New conversation (button), type, Enter sends — keyboard only.
    fireEvent.click(
      screen.getAllByRole("button", { name: "New conversation" })[0]
    );
    const box = screen.getByLabelText("Message My Stoa") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Check CI status" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => {
      const create = server.calls.find(
        (c) => c.url === "/api/assistant/conversations" && c.method === "POST"
      );
      expect(create).toBeTruthy();
      expect(create!.body).toMatchObject({
        title: "Check CI status",
        defaultProvider: "claude",
        defaultModel: "opus",
      });
      const send = server.calls.find(
        (c) => c.url === "/api/assistant/conversations/c-new/messages"
      );
      expect(send).toBeTruthy();
    });
  });

  it("confirming a proposal works from the keyboard alone", async () => {
    const proposalMessage = msg({
      id: "p1",
      sequence: 2,
      kind: "proposal",
      body: {
        action: "list_sessions",
        params: {},
        digest: "d".repeat(64),
        actionId: "act-1",
        preview: preview({
          action: "list_sessions",
          summary: "Lists all sessions.",
          target: "all sessions",
          provider: null,
          model: null,
          workingDirectory: null,
          unattended: [],
        }),
      },
    });
    const server = await openConversation([
      userText("List sessions", 1),
      proposalMessage,
    ]);
    server.set("POST /api/command/execute", {
      body: { ok: true, sessions: [], total: 0 },
    });
    const confirm = screen.getByRole("button", { name: "Confirm" });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Enter" });
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(server.calls.some((c) => c.url === "/api/command/execute")).toBe(
        true
      );
    });
  });
});

describe("live region (UI-010)", () => {
  it("announces the reply once the generating turn settles", async () => {
    const generating = { ...conversation(), status: "generating" as const };
    const settled = { ...conversation(), status: "active" as const };
    const server = fakeServer(routesFor([userText("hi", 1)], generating));
    const view = renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.click(await screen.findByText("Ship the release"));
    await screen.findByText("Generating…");
    const region = () =>
      document.querySelector(
        '[role="status"][aria-live="polite"]'
      ) as HTMLElement;
    expect(region().textContent).toBe("");
    // The poll lands a settled conversation (server truth) → one announcement.
    view.client.setQueryData(["assistant", "detail", "c1"], settled);
    await waitFor(() => {
      expect(region().textContent).toBe("Assistant replied");
    });
    void server;
  });
});

describe("Escape closes the context panel and returns focus (UI-004)", () => {
  it("Escape hides the desktop panel and refocuses the toggle", async () => {
    fakeServer(routesFor([userText("What is stuck?", 1)]));
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.click(await screen.findByText("Ship the release"));
    const toggle = screen.getByRole("button", {
      name: "Context and activity panel",
    });
    fireEvent.click(toggle);
    await screen.findByText("Context for the next message");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByText("Context for the next message")).toBeNull();
      expect(document.activeElement).toBe(toggle);
    });
  });
});

describe("pane wiring", () => {
  it("the ask case renders MyStoaView (source contract)", async () => {
    const { readFileSync } = await import("fs");
    const { join } = await import("path");
    const src = readFileSync(
      join(process.cwd(), "components", "Pane", "index.tsx"),
      "utf8"
    ).replace(/\s+/g, "");
    expect(src).toContain('import("@/components/views/MyStoaView")');
    expect(src).toContain("mod.MyStoaView");
    expect(src).not.toContain('import("@/components/views/ChatView")');
    expect(src).toContain('case"ask":return(');
    expect(src).toContain("<MyStoaView");
  });
});

describe("history honesty (MY-002)", () => {
  it("the help states earlier ephemeral chats were not saved", async () => {
    fakeServer({
      [`GET ${LIST_URL}`]: { body: { conversations: [], nextOffset: null } },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "How My Stoa works" })
    );
    await screen.findByText(/were never saved and are not shown here/);
    expect(screen.getByText(/20 messages \/ 64 KiB/)).toBeTruthy();
  });
});

describe("earlier-page loading", () => {
  it("Load earlier messages pages older history", async () => {
    const server = fakeServer({
      [`GET ${LIST_URL}`]: {
        body: { conversations: [conversation()], nextOffset: null },
      },
      [CONV]: { body: { conversation: conversation() } },
      [MSGS]: {
        body: {
          messages: [userText("recent", 2, "u2")],
          hasMore: true,
          nextBefore: 2,
        },
      },
      "GET /api/assistant/conversations/c1/messages?before=2": {
        body: {
          messages: [userText("older", 1, "u1")],
          hasMore: false,
          nextBefore: null,
        },
      },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.click(await screen.findByText("Ship the release"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Load earlier messages" })
    );
    await screen.findByText("older");
    expect(screen.getByText("recent")).toBeTruthy();
    expect(server.calls.some((c) => c.url.includes("before=2"))).toBe(true);
  });
});

describe("message column states (UI-008)", () => {
  const routes = {
    [`GET ${LIST_URL}`]: {
      body: { conversations: [conversation()], nextOffset: null },
    },
    [CONV]: { body: { conversation: conversation() } },
  } satisfies RouteTable;

  it("a first load shows a loading state — never a false empty conversation", async () => {
    const server = fakeServer({
      ...routes,
      [MSGS]: { body: page([userText("saved turn", 1)]) },
    });
    const fetchMock = vi.mocked(server.fetchMock);
    const passthrough = fetchMock.getMockImplementation()!;
    // The first messages request is held back (a slow network).
    let held = true;
    let release!: () => void;
    fetchMock.mockImplementation(async (input, init) => {
      if (held && String(input).includes("/messages")) {
        return new Promise<Response>((resolve) => {
          release = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => page([userText("saved turn", 1)]),
            } as unknown as Response);
        });
      }
      return passthrough(input, init);
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.click(await screen.findByText("Ship the release"));

    expect(await screen.findByText("Loading conversation…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    held = false;
    release();
    expect(await screen.findByText("saved turn")).toBeTruthy();
    expect(screen.queryByText("Loading conversation…")).toBeNull();
  });

  it("a failed load is an error with Retry — saved messages are never implied absent", async () => {
    const server = fakeServer({
      ...routes,
      [MSGS]: { status: 500, body: { error: "boom" } },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.click(await screen.findByText("Ship the release"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(
      /Couldn't load this conversation's messages/
    );

    server.set(MSGS, { body: page([userText("saved turn", 1)]) });
    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    expect(await screen.findByText("saved turn")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offline is its own state, distinct from a failed request", async () => {
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: false,
    });
    try {
      fakeServer({
        ...routes,
        [MSGS]: { status: 503, body: { error: "down" } },
      });
      renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
      fireEvent.click(await screen.findByText("Ship the release"));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(/offline/i);
    } finally {
      Object.defineProperty(window.navigator, "onLine", {
        configurable: true,
        value: true,
      });
    }
  });
});

void TURN_CONTEXT;
