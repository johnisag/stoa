// @vitest-environment jsdom
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MyStoaView } from "@/components/views/MyStoaView";
import {
  setPendingComposerText,
  takePendingComposerText,
} from "@/lib/composer-intake";
import {
  conversation,
  fakeServer,
  page,
  renderWithClient,
  testQueryClient,
  userText,
  TURN_CONTEXT,
  type RouteTable,
} from "./my-stoa-fixtures";

const vp = vi.hoisted(() => ({ isMobile: false }));
vi.mock("@/hooks/useViewport", () => ({
  useViewport: () => ({
    isMobile: vp.isMobile,
    isDesktop: !vp.isMobile,
    isHydrated: true,
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vp.isMobile = false;
  window.localStorage.clear();
  takePendingComposerText();
});

const LIST_URL = "/api/assistant/conversations";

/** An empty-workspace server: every request is recorded and nothing else. */
function emptyServer(): ReturnType<typeof fakeServer> {
  return fakeServer({
    [`GET ${LIST_URL}`]: { body: { conversations: [], nextOffset: null } },
  } satisfies RouteTable);
}

function composerBox() {
  return screen.getByLabelText("Message My Stoa") as HTMLTextAreaElement;
}

describe("composer keyboard rules", () => {
  it("desktop: Enter sends and Shift+Enter inserts a newline", async () => {
    const server = emptyServer();
    server.set("POST /api/assistant/conversations", {
      status: 201,
      body: { conversation: conversation({ id: "cn" }) },
    });
    server.set("GET /api/assistant/conversations/cn", {
      body: { conversation: conversation({ id: "cn" }) },
    });
    server.set("GET /api/assistant/conversations/cn/messages", {
      body: page([]),
    });
    server.set("POST /api/assistant/conversations/cn/messages", {
      status: 202,
      body: {
        conversation: conversation({ id: "cn", status: "generating" }),
        turn: {
          id: "t1",
          status: "generating",
          context: TURN_CONTEXT,
          messages: [],
        },
      },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    const box = composerBox();
    fireEvent.change(box, { target: { value: "line one" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    // Shift+Enter did NOT send; the newline is inserted.
    expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
    await waitFor(() => {
      expect(
        server.calls.some(
          (c) => c.method === "POST" && c.url.endsWith("/messages")
        )
      ).toBe(true);
    });
  });

  it("phone: Enter inserts a newline and the Send button sends", async () => {
    vp.isMobile = true;
    const server = emptyServer();
    server.set("POST /api/assistant/conversations", {
      status: 201,
      body: { conversation: conversation({ id: "cn" }) },
    });
    server.set("GET /api/assistant/conversations/cn", {
      body: { conversation: conversation({ id: "cn" }) },
    });
    server.set("GET /api/assistant/conversations/cn/messages", {
      body: page([]),
    });
    server.set("POST /api/assistant/conversations/cn/messages", {
      status: 202,
      body: {
        conversation: conversation({ id: "cn", status: "generating" }),
        turn: {
          id: "t1",
          status: "generating",
          context: TURN_CONTEXT,
          messages: [],
        },
      },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.click(
      screen.getAllByRole("button", { name: "New conversation" })[0]
    );
    const box = composerBox();
    fireEvent.change(box, { target: { value: "line one" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: false });
    // Enter did NOT send on a phone — the soft keyboard's newline works.
    expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      expect(
        server.calls.some(
          (c) => c.method === "POST" && c.url.endsWith("/messages")
        )
      ).toBe(true);
    });
  });
});

describe("offline drafts (MY-016)", () => {
  it("an offline send is kept locally, marked not sent, and never queued", async () => {
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: false,
    });
    let server: ReturnType<typeof emptyServer>;
    try {
      server = emptyServer();
      renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
      const box = composerBox();
      fireEvent.change(box, { target: { value: "unsent wisdom" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      // No request at all, and no terminal prompt queue involvement: the
      // draft lives in localStorage under the conversation key.
      expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
      expect(window.localStorage.getItem("stoa:myStoaDraft:new")).toBe(
        "unsent wisdom"
      );
      // While offline the composer shows the offline wording.
      expect(
        await screen.findByText(/Offline — your draft is kept/)
      ).toBeTruthy();
    } finally {
      Object.defineProperty(window.navigator, "onLine", {
        configurable: true,
        value: true,
      });
    }
    // Back online, a reload restores the draft (marked not sent).
    cleanup();
    emptyServer();
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    expect(composerBox().value).toBe("unsent wisdom");
    expect(screen.getByText(/Draft — not sent/)).toBeTruthy();
  });

  it("a send failure keeps the draft; a successful send clears it", async () => {
    const server = emptyServer();
    server.set("POST /api/assistant/conversations", () => {
      // Network-layer failure: the fake rejects (handled by the view).
      throw new TypeError("network down");
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    const box = composerBox();
    fireEvent.change(box, { target: { value: "flaky send" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText(/kept as a draft/);
    expect(window.localStorage.getItem("stoa:myStoaDraft:new")).toBe(
      "flaky send"
    );

    // Now let it succeed: the draft clears and enters history via the server.
    server.set("POST /api/assistant/conversations", {
      status: 201,
      body: { conversation: conversation({ id: "cn" }) },
    });
    server.set("GET /api/assistant/conversations/cn", {
      body: { conversation: conversation({ id: "cn" }) },
    });
    server.set("GET /api/assistant/conversations/cn/messages", {
      body: page([]),
    });
    server.set("POST /api/assistant/conversations/cn/messages", {
      status: 202,
      body: {
        conversation: conversation({ id: "cn" }),
        turn: {
          id: "t1",
          status: "completed",
          context: TURN_CONTEXT,
          messages: [],
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      expect(
        server.calls.some(
          (c) => c.method === "POST" && c.url.endsWith("/messages")
        )
      ).toBe(true);
    });
    expect(window.localStorage.getItem("stoa:myStoaDraft:new")).toBeNull();
    expect(screen.queryByText(/Draft — not sent/)).toBeNull();
  });
});

describe("a send that is still in flight", () => {
  it("never wipes the text typed in another conversation once it is accepted", async () => {
    const first = conversation({ id: "a", title: "First" });
    const second = conversation({ id: "b", title: "Second" });
    const server = fakeServer({
      [`GET ${LIST_URL}`]: {
        body: { conversations: [first, second], nextOffset: null },
      },
      "GET /api/assistant/conversations/a": { body: { conversation: first } },
      "GET /api/assistant/conversations/a/messages": { body: page([]) },
      "GET /api/assistant/conversations/b": { body: { conversation: second } },
      "GET /api/assistant/conversations/b/messages": { body: page([]) },
    } satisfies RouteTable);
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);

    // Send from the first conversation; the server holds its answer back.
    const row = (await screen.findByText("First")).closest(
      "button"
    ) as HTMLButtonElement;
    fireEvent.click(row);
    // The detail must be loaded: a send goes against its revision.
    await screen.findByRole("button", { name: "Rename conversation: First" });
    const box = composerBox();
    await waitFor(() => expect(box.value).toBe(""));
    fireEvent.change(box, { target: { value: "sent from the first" } });
    expect(composerBox().value).toBe("sent from the first");
    let accept!: () => void;
    vi.mocked(server.fetchMock).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          accept = () =>
            resolve({
              ok: true,
              status: 202,
              json: async () => ({
                conversation: conversation({ id: "a", status: "generating" }),
                turn: {
                  id: "t1",
                  status: "generating",
                  context: TURN_CONTEXT,
                  messages: [],
                },
              }),
            } as unknown as Response);
        })
    );
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    // The send reached the (held-back) server: nothing is answered yet.
    await waitFor(() => expect(accept).toBeTypeOf("function"));
    expect(screen.queryByText("Message sent")).toBeNull();
    // Until the server answers, that composer holds exactly what was sent: it
    // takes no edits, so an acceptance clears the sent text and nothing more.
    expect(composerBox().readOnly).toBe(true);

    // The user moves on and types elsewhere while the first send is pending.
    fireEvent.click(screen.getByText("Second"));
    expect(composerBox().readOnly).toBe(false);
    fireEvent.change(composerBox(), {
      target: { value: "typed in the second" },
    });

    // The first send is accepted now: its own draft clears, the second
    // conversation's composer is untouched.
    accept();
    await screen.findByText("Message sent");
    await waitFor(() =>
      expect(window.localStorage.getItem("stoa:myStoaDraft:a")).toBeNull()
    );
    expect(composerBox().value).toBe("typed in the second");
  });

  it("keeps a palette handoff that lands while a conversation is being created", async () => {
    const created = conversation({ id: "cn" });
    const server = emptyServer();
    server.set("POST /api/assistant/conversations", {
      status: 201,
      body: { conversation: created },
    });
    server.set("POST /api/assistant/conversations/cn/messages", {
      status: 202,
      body: {
        conversation: created,
        turn: {
          id: "t1",
          status: "completed",
          context: TURN_CONTEXT,
          messages: [],
        },
      },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    await waitFor(() =>
      expect(server.calls.some((c) => c.url.split("?")[0] === LIST_URL)).toBe(
        true
      )
    );
    let create!: () => void;
    vi.mocked(server.fetchMock).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          create = () =>
            resolve({
              ok: true,
              status: 201,
              json: async () => ({ conversation: created }),
            } as unknown as Response);
        })
    );
    fireEvent.change(composerBox(), { target: { value: "first thought" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(create).toBeTypeOf("function"));
    expect(composerBox().readOnly).toBe(true);

    // A palette handoff lands on the fresh conversation while the create is
    // still pending.
    act(() => {
      setPendingComposerText("second thought");
    });
    expect(composerBox().value).toBe("second thought");

    // The conversation is created and the first message accepted: the send
    // clears only the text it sent.
    create();
    await screen.findByText("Message sent");
    expect(composerBox().value).toBe("second thought");
    // A prefill is not a draft that failed to send.
    expect(screen.queryAllByText(/Draft — not sent/)).toHaveLength(0);
    const send = server.calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/cn/messages")
    );
    expect(send?.body).toMatchObject({ text: "first thought" });
  });

  it("a failed first send stays the fresh draft after a palette handoff replaced the composer", async () => {
    const server = emptyServer();
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    await waitFor(() =>
      expect(server.calls.some((c) => c.url.split("?")[0] === LIST_URL)).toBe(
        true
      )
    );
    let fail!: () => void;
    vi.mocked(server.fetchMock).mockImplementationOnce(
      () =>
        new Promise<Response>((_, reject) => {
          fail = () => reject(new TypeError("network down"));
        })
    );
    fireEvent.change(composerBox(), { target: { value: "first thought" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(fail).toBeTypeOf("function"));

    act(() => {
      setPendingComposerText("second thought");
    });
    expect(composerBox().value).toBe("second thought");

    // The conversation could not be created: exactly what was sent is kept.
    fail();
    await screen.findByText(/kept as a draft/);
    expect(window.localStorage.getItem("stoa:myStoaDraft:new")).toBe(
      "first thought"
    );
    // The handoff on screen is not that draft, so it carries no marker.
    expect(screen.queryByText(/Draft — not sent/)).toBeNull();
    expect(composerBox().value).toBe("second thought");
  });

  it("never pulls the user back to a conversation created after they moved on", async () => {
    const first = conversation({ id: "a", title: "First" });
    const created = conversation({ id: "cn" });
    const server = fakeServer({
      [`GET ${LIST_URL}`]: {
        body: { conversations: [first], nextOffset: null },
      },
      "GET /api/assistant/conversations/a": { body: { conversation: first } },
      "GET /api/assistant/conversations/a/messages": { body: page([]) },
      "POST /api/assistant/conversations/cn/messages": {
        status: 202,
        body: {
          conversation: created,
          turn: {
            id: "t1",
            status: "completed",
            context: TURN_CONTEXT,
            messages: [],
          },
        },
      },
    } satisfies RouteTable);
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    const row = (await screen.findByText("First")).closest(
      "button"
    ) as HTMLButtonElement;
    await waitFor(() =>
      expect(server.calls.some((c) => c.url.split("?")[0] === LIST_URL)).toBe(
        true
      )
    );
    let create!: () => void;
    vi.mocked(server.fetchMock).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          create = () =>
            resolve({
              ok: true,
              status: 201,
              json: async () => ({ conversation: created }),
            } as unknown as Response);
        })
    );
    fireEvent.change(composerBox(), { target: { value: "first thought" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(create).toBeTypeOf("function"));

    // The user opens another conversation meanwhile and types there.
    fireEvent.click(row);
    await screen.findByRole("button", { name: "Rename conversation: First" });
    await waitFor(() => expect(composerBox().value).toBe(""));
    fireEvent.change(composerBox(), {
      target: { value: "typed in the first" },
    });

    create();
    await screen.findByText("Message sent");
    expect(
      screen.getByRole("button", { name: "Rename conversation: First" })
    ).toBeTruthy();
    expect(composerBox().value).toBe("typed in the first");
    expect(
      server.calls.find(
        (c) => c.method === "POST" && c.url.endsWith("/cn/messages")
      )?.body
    ).toMatchObject({ text: "first thought" });
  });

  it("an accepted send still clears an older saved version of its text", async () => {
    // Typing is not persisted: the stored draft predates the last edit.
    window.localStorage.setItem("stoa:myStoaDraft:a", "hello");
    const first = conversation({ id: "a", title: "First" });
    fakeServer({
      [`GET ${LIST_URL}`]: {
        body: { conversations: [first], nextOffset: null },
      },
      "GET /api/assistant/conversations/a": { body: { conversation: first } },
      "GET /api/assistant/conversations/a/messages": { body: page([]) },
      "POST /api/assistant/conversations/a/messages": {
        status: 202,
        body: {
          conversation: first,
          turn: {
            id: "t1",
            status: "completed",
            context: TURN_CONTEXT,
            messages: [],
          },
        },
      },
    } satisfies RouteTable);
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    const row = (await screen.findByText("First")).closest(
      "button"
    ) as HTMLButtonElement;
    fireEvent.click(row);
    await screen.findByRole("button", { name: "Rename conversation: First" });
    await waitFor(() => expect(composerBox().value).toBe("hello"));
    fireEvent.change(composerBox(), { target: { value: "hello world" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Message sent");
    expect(window.localStorage.getItem("stoa:myStoaDraft:a")).toBeNull();
    expect(composerBox().value).toBe("");
  });
});

describe("the harness choice rides on the turn (MY-018)", () => {
  it("the persisted provider/model defaults are sent with the send body", async () => {
    // The operator's persisted defaults (chat-settings localStorage keys).
    window.localStorage.setItem("stoa:chatProvider", "codex");
    window.localStorage.setItem("stoa:chatModel:codex", "gpt-5.4");
    const server = emptyServer();
    server.set("POST /api/assistant/conversations", {
      status: 201,
      body: {
        conversation: conversation({ id: "cn", defaultProvider: "codex" }),
      },
    });
    server.set("GET /api/assistant/conversations/cn", {
      body: { conversation: conversation({ id: "cn" }) },
    });
    server.set("GET /api/assistant/conversations/cn/messages", {
      body: page([]),
    });
    server.set("POST /api/assistant/conversations/cn/messages", {
      status: 202,
      body: {
        conversation: conversation({ id: "cn" }),
        turn: {
          id: "t1",
          status: "generating",
          context: TURN_CONTEXT,
          messages: [],
        },
      },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.change(composerBox(), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      const send = server.calls.find(
        (c) => c.method === "POST" && c.url.endsWith("/messages")
      );
      expect(send).toBeTruthy();
      expect(send!.body).toMatchObject({ provider: "codex", model: "gpt-5.4" });
    });
  });
});

describe("palette prefill (MY-003)", () => {
  it("the intake text prefills the composer and NOTHING is sent", async () => {
    const server = emptyServer();
    setPendingComposerText("ship the release");
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    expect(composerBox().value).toBe("ship the release");
    // Only the list GET ran; no message/executable route was touched.
    expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(takePendingComposerText()).toBeNull(); // consumed once
  });

  it("a handoff that arrives while the view is already open still prefills, and keeps the text being typed", async () => {
    const first = conversation({ id: "a", title: "First" });
    const server = fakeServer({
      [`GET ${LIST_URL}`]: {
        body: { conversations: [first], nextOffset: null },
      },
      "GET /api/assistant/conversations/a": { body: { conversation: first } },
      "GET /api/assistant/conversations/a/messages": { body: page([]) },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    // The view is already open on a conversation with unsent text.
    const row = (await screen.findByText("First")).closest(
      "button"
    ) as HTMLButtonElement;
    fireEvent.click(row);
    await screen.findByRole("button", { name: "Rename conversation: First" });
    fireEvent.change(composerBox(), {
      target: { value: "half-written thought" },
    });

    // A view tab stays mounted while hidden, so a later palette handoff is a
    // live arrival — there is no second mount.
    act(() => {
      setPendingComposerText("fix the flake");
    });

    expect(composerBox().value).toBe("fix the flake");
    // The half-written text was not overwritten: it stays as that
    // conversation's draft.
    expect(window.localStorage.getItem("stoa:myStoaDraft:a")).toBe(
      "half-written thought"
    );
    expect(takePendingComposerText()).toBeNull();
    expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("the same text handed off a second time prefills again", () => {
    emptyServer();
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    act(() => {
      setPendingComposerText("fix the flake");
    });
    expect(composerBox().value).toBe("fix the flake");
    fireEvent.change(composerBox(), { target: { value: "" } });

    act(() => {
      setPendingComposerText("fix the flake");
    });
    expect(composerBox().value).toBe("fix the flake");
  });

  it("a handoff waiting at mount survives StrictMode's double-invoked effect", () => {
    emptyServer();
    setPendingComposerText("ship the release");
    // StrictMode outermost, as the app root is: nested under a provider that
    // mounts in the same commit, React skips the double-invoke and this would
    // pass without exercising it.
    render(
      <StrictMode>
        <QueryClientProvider client={testQueryClient()}>
          <MyStoaView sessions={[]} projects={[]} />
        </QueryClientProvider>
      </StrictMode>
    );
    expect(composerBox().value).toBe("ship the release");
  });
});

describe("one active turn", () => {
  it("Send is disabled while a turn generates (409 TURN_ACTIVE never fires)", async () => {
    const server = fakeServer({
      [`GET ${LIST_URL}`]: {
        body: {
          conversations: [conversation({ status: "generating" })],
          nextOffset: null,
        },
      },
      "GET /api/assistant/conversations/c1": {
        body: { conversation: conversation({ status: "generating" }) },
      },
      "GET /api/assistant/conversations/c1/messages": {
        body: page([userText("what?", 1)]),
      },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    fireEvent.click(await screen.findByText("Ship the release"));
    await screen.findByText("Replying… (one turn at a time)");
    const send = screen.getByRole("button", {
      name: "Send message",
    }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(
      server.calls.filter(
        (c) => c.method === "POST" && c.url.endsWith("/messages")
      )
    ).toHaveLength(0);
  });
});
