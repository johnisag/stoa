// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import {
  setPendingMyStoaConversation,
  takePendingMyStoaConversation,
} from "@/lib/my-stoa-intake";
import { MyStoaView } from "@/components/views/MyStoaView";
import {
  conversation,
  fakeServer,
  page,
  renderWithClient,
  userText,
  msg,
  type FetchCall,
  type RouteTable,
} from "./my-stoa-fixtures";

vi.mock("@/hooks/useViewport", () => ({
  useViewport: () => ({ isMobile: false, isDesktop: true, isHydrated: true }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  takePendingMyStoaConversation();
});

const LIST_URL = "/api/assistant/conversations";

function baseRoutes(list = [conversation()]): RouteTable {
  return {
    [`GET ${LIST_URL}`]: { body: { conversations: list, nextOffset: null } },
    "GET /api/assistant/conversations/c1": {
      body: { conversation: conversation() },
    },
    "GET /api/assistant/conversations/c1/messages": {
      body: page([
        userText("What is stuck?", 1),
        msg({ id: "a1", sequence: 2 }),
      ]),
    },
    "GET /api/assistant/conversations/c2": {
      body: { conversation: conversation({ id: "c2", title: "Second" }) },
    },
    "GET /api/assistant/conversations/c2/messages": { body: page([]) },
  };
}

async function renderView(routes: RouteTable) {
  const server = fakeServer(routes);
  renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
  // The list loads on mount.
  await screen.findByText("Ship the release");
  return server;
}

describe("My Stoa conversation list", () => {
  it("shows loading, then the recency group and row detail", async () => {
    fakeServer(baseRoutes());
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    // Loading state is distinct (skeleton with an sr-only label).
    expect(
      screen.getByText("Loading conversations…", { selector: "p" })
    ).toBeTruthy();
    await screen.findByText("Ship the release");
    expect(screen.getByText("Today")).toBeTruthy();
    // One line, like a session row: the title and its quiet recency stamp are
    // siblings inside the row (never stacked in a two-line block).
    const row = screen
      .getByText("Ship the release")
      .closest("button") as HTMLElement;
    const title = row.querySelector("[data-conversation-title]");
    const detail = row.querySelector("[data-conversation-detail]");
    expect(title?.parentElement).toBe(row);
    expect(detail?.parentElement).toBe(row);
    expect(detail?.textContent).not.toBe("");
  });

  it("the empty state never implies a failed request returned no records", async () => {
    fakeServer({
      [`GET ${LIST_URL}`]: { body: { conversations: [], nextOffset: null } },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    await screen.findByText("No conversations yet — start one above.");
  });

  it("an error shows error-with-retry, distinct from empty", async () => {
    fakeServer({
      [`GET ${LIST_URL}`]: { status: 500, body: { error: "boom" } },
    });
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    await screen.findByRole("alert");
    expect(screen.getByText(/Could not load conversations/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText("No conversations yet")).toBeNull();
  });

  it("offline is its own state with the drafts note", async () => {
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: false,
    });
    try {
      fakeServer(baseRoutes());
      renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
      await screen.findByText(/Offline — unsent text is kept as a local draft/);
    } finally {
      Object.defineProperty(window.navigator, "onLine", {
        configurable: true,
        value: true,
      });
    }
  });

  it("search hits the bounded server search (?q=)", async () => {
    const { calls } = await renderView(baseRoutes());
    fireEvent.change(screen.getByLabelText("Search conversations"), {
      target: { value: "flake" },
    });
    await waitFor(
      () => {
        expect(
          calls.some(
            (c: FetchCall) => c.method === "GET" && c.url.includes("q=flake")
          )
        ).toBe(true);
      },
      { timeout: 2000 }
    );
  });

  it("opens a Tasks conversation handoff while already mounted", async () => {
    const second = conversation({ id: "c2", title: "Second" });
    await renderView(baseRoutes([conversation(), second]));
    act(() => setPendingMyStoaConversation("c2"));
    await screen.findByRole("button", {
      name: "Rename conversation: Second",
    });
    expect(takePendingMyStoaConversation()).toBeNull();
  });

  it("New conversation clears the composer surface without selecting a project", async () => {
    const { calls } = await renderView(baseRoutes());
    const before = calls.length;
    // The list's primary action (the header title button shares the name).
    fireEvent.click(
      screen.getAllByRole("button", { name: "New conversation" })[0]
    );
    // Nothing was created yet: the conversation is created on the first send.
    expect(calls.slice(before).filter((c) => c.method === "POST")).toHaveLength(
      0
    );
    // The fresh composer surface is showing.
    expect(screen.getByLabelText("Message My Stoa")).toBeTruthy();
  });

  it("rename PATCHes the bounded title with the row's revision", async () => {
    const { calls } = await renderView({
      ...baseRoutes(),
      "PATCH /api/assistant/conversations/c1": {
        body: { conversation: conversation({ title: "Renamed" }) },
      },
    });
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Ship the release" }),
      { button: 0 }
    );
    fireEvent.click(await screen.findByText("Rename"));
    const input = await screen.findByLabelText("Conversation title");
    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const patch = calls.find(
        (c) => c.method === "PATCH" && c.url.endsWith("/c1")
      );
      expect(patch).toBeTruthy();
      expect(patch!.body).toMatchObject({ title: "Renamed", revision: 3 });
    });
  });

  it("archive DELETEs the conversation (linked sessions/runs untouched)", async () => {
    const { calls } = await renderView({
      ...baseRoutes(),
      "DELETE /api/assistant/conversations/c1": {
        body: { conversation: conversation({ status: "archived" }) },
      },
    });
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Ship the release" }),
      { button: 0 }
    );
    fireEvent.click(await screen.findByText("Archive"));
    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === "DELETE" && c.url === "/api/assistant/conversations/c1"
        )
      ).toBe(true);
    });
    // No purge call — archive is the normal removal.
    expect(calls.some((c) => c.url.endsWith("/purge"))).toBe(false);
  });

  it("a refused archive is said aloud", async () => {
    await renderView({
      ...baseRoutes(),
      "DELETE /api/assistant/conversations/c1": {
        status: 409,
        body: { error: "Cancel the active turn before archiving" },
      },
    });
    const saidAloud = vi.spyOn(toast, "error");
    try {
      fireEvent.pointerDown(
        screen.getByRole("button", { name: "Actions for Ship the release" }),
        { button: 0 }
      );
      fireEvent.click(await screen.findByText("Archive"));
      await waitFor(() =>
        expect(saidAloud).toHaveBeenCalledWith(
          "Cancel the active turn before archiving"
        )
      );
    } finally {
      saidAloud.mockRestore();
    }
  });

  it("permanent delete is confirmed with the kept-evidence wording", async () => {
    const { calls } = await renderView({
      ...baseRoutes(),
      "DELETE /api/assistant/conversations/c1/purge": { body: { id: "c1" } },
    });
    // An unsent draft must not outlive the conversation it belonged to.
    window.localStorage.setItem("stoa:myStoaDraft:c1", "never sent");
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Ship the release" }),
      { button: 0 }
    );
    fireEvent.click(await screen.findByText("Delete permanently…"));
    // The confirmation states what is KEPT.
    expect(
      screen.getByText(/Linked sessions and runs are kept\./)
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === "DELETE" &&
            c.url === "/api/assistant/conversations/c1/purge"
        )
      ).toBe(true);
    });
    await waitFor(() =>
      expect(window.localStorage.getItem("stoa:myStoaDraft:c1")).toBeNull()
    );
  });

  it("arrow keys move focus through the conversation rows", async () => {
    fakeServer(
      baseRoutes([conversation(), conversation({ id: "c2", title: "Second" })])
    );
    renderWithClient(<MyStoaView sessions={[]} projects={[]} />);
    const first = await screen.findByText("Ship the release");
    const firstRow = first.closest("button") as HTMLButtonElement;
    firstRow.focus();
    const rows = document.querySelectorAll("button[data-conversation-row]");
    expect(rows.length).toBe(2);
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.keyDown(rows[1], { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[0]);
  });
});
