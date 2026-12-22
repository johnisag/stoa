// @vitest-environment jsdom
/**
 * The Agents panel (Settings & tools > Agents) and its data layer. The server half runs the
 * updaters; here `fetch` is faked, so no agent CLI is ever started. Each POST waits until the
 * test replies, which is how "one request in flight at a time" is observed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  AgentsDialog,
  describeOutcome,
  summarizeRun,
} from "@/components/Agents/AgentsDialog";
import {
  agentKeys,
  fetchAgents,
  postAgentUpdate,
  type UpdateOutcome,
} from "@/data/agents/queries";
import { createQueryClient } from "@/lib/query-client";
import type {
  AgentInfo,
  AgentsPayload,
  AgentUpdateResult,
} from "@/data/agents/types";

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
});

const UNEXPECTED = "Stoa sent an answer this page does not understand.";

const answer = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;
// server.ts:248-254 answers an observer's POST in plain text, and a denied request gets an
// HTML page: json() throws.
const textAnswer = (status: number) =>
  ({
    ok: false,
    status,
    json: async () => {
      throw new SyntaxError("not JSON");
    },
  }) as unknown as Response;

/** GET answers at once (or when a returned promise settles); each POST waits until the test calls
 *  reply(), so the test sees what is in flight. */
function fakeServer(
  list: AgentsPayload | (() => Response | Promise<Response>)
) {
  const posts: { agent: string; reply: (res: Response) => void }[] = [];
  const fetchMock = vi.fn(
    (url: string, init?: RequestInit): Promise<Response> => {
      if (url === "/api/agents")
        return Promise.resolve(
          typeof list === "function" ? list() : answer(200, list)
        );
      if (url === "/api/agents/update")
        return new Promise<Response>((resolve) =>
          posts.push({
            agent: JSON.parse(String(init?.body)).agent,
            reply: resolve,
          })
        );
      return Promise.reject(new Error(`unexpected ${url}`));
    }
  );
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    posts,
    gets: () =>
      fetchMock.mock.calls.filter(([url]) => url === "/api/agents").length,
  };
}

function renderDialog(open = true) {
  // The app's own defaults (retry: 2 among them), so the tests see what useAgents overrides.
  const client = createQueryClient();
  const onOpenChange = vi.fn();
  const ui = (isOpen: boolean) => (
    <QueryClientProvider client={client}>
      <AgentsDialog open={isOpen} onOpenChange={onOpenChange} />
    </QueryClientProvider>
  );
  const view = render(ui(open));
  return {
    client,
    onOpenChange,
    setOpen: (isOpen: boolean) => view.rerender(ui(isOpen)),
  };
}

// Real provider ids only: AgentId is a union of provider ids.
function agent(
  over: Partial<AgentInfo> & Pick<AgentInfo, "id" | "name" | "cli">
): AgentInfo {
  return {
    installed: true,
    version: "1.0.0",
    starts: true,
    versionError: null,
    canUpdate: true,
    liveSessions: [],
    ...over,
  };
}
function result(
  over: Partial<AgentUpdateResult> & Pick<AgentUpdateResult, "agent" | "status">
): AgentUpdateResult {
  return { before: null, after: null, exitCode: 0, output: "", ...over };
}
const ok = (
  over: Partial<AgentUpdateResult> & Pick<AgentUpdateResult, "agent" | "status">
): UpdateOutcome => ({ ok: true, result: result(over) });
const payload = (
  agents: AgentInfo[],
  running: AgentsPayload["running"] = null
): AgentsPayload => ({ agents, running });

// Versions as found on the mapping PC (agents map Appendix A).
const CLAUDE = agent({
  id: "claude",
  name: "Claude Code",
  cli: "claude",
  version: "2.1.337",
});
const CODEX = agent({
  id: "codex",
  name: "Codex",
  cli: "codex",
  version: "0.144.0",
});
const KIMI = agent({
  id: "kimi",
  name: "Kimi Code",
  cli: "kimi",
  version: "0.14.3",
});
const PRIME = agent({
  id: "prime",
  name: "Prime Agent",
  cli: "prime-agent",
  version: "0.10.8",
});
const FREEHAND = agent({
  id: "freehand",
  name: "FreeHand",
  cli: "freehand",
  version: "0.1.6",
});
const QWEN = agent({
  id: "qwen",
  name: "Qwen Code",
  cli: "qwen",
  version: "0.31.0",
});
const HERMES = agent({
  id: "hermes",
  name: "Hermes Agent",
  cli: "hermes",
  installed: false,
  version: null,
  starts: null,
});

// Rows that cannot update now: two in use, one whose CLI does not start.
const CANNOT_UPDATE_NOW = payload([
  { ...KIMI, liveSessions: ["api-fix", "docs"] },
  { ...PRIME, starts: false, version: null, versionError: "exit 0xC0000005" },
  { ...CLAUDE, liveSessions: ["ui", "api", "db", "auth", "cli"] },
]);

const row = (name: string) =>
  within(screen.getByRole("list", { name: "Agent CLIs" }))
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(name))!;
const statusText = () => screen.getByRole("status").textContent;
const tokens = (element: Element) => element.className.split(" ");
const showList = () => screen.findByRole("list", { name: "Agent CLIs" });

describe("data/agents/queries", () => {
  it("fetchAgents returns the list, null on 403, and the server's words otherwise", async () => {
    const list = payload([CLAUDE, HERMES]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(200, list))
    );
    await expect(fetchAgents()).resolves.toEqual(list);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(403, { error: "admin token required" }))
    );
    await expect(fetchAgents()).resolves.toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(500, { error: "boom" }))
    );
    await expect(fetchAgents()).rejects.toHaveProperty(
      "message",
      "The request failed: boom."
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(200, {}))
    );
    await expect(fetchAgents()).rejects.toHaveProperty("message", UNEXPECTED);

    // A JSON `null` body and an HTML 401 page still end in words, not a TypeError.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(200, null))
    );
    await expect(fetchAgents()).rejects.toHaveProperty("message", UNEXPECTED);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => textAnswer(401))
    );
    await expect(fetchAgents()).rejects.toHaveProperty(
      "message",
      "Stoa did not accept this device's token. Open Stoa again from its tokenized link."
    );

    // A lost connection is put into words, not the browser's TypeError text.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      })
    );
    await expect(fetchAgents()).rejects.toHaveProperty(
      "message",
      "Lost the connection to Stoa. Press Refresh to try again."
    );
  });

  it("postAgentUpdate sends one JSON request and returns every handled outcome", async () => {
    const updated = result({
      agent: "codex",
      status: "updated",
      before: "0.144.0",
      after: "0.145.0",
    });
    const fetchMock = vi.fn(async () => answer(200, updated));
    vi.stubGlobal("fetch", fetchMock);
    await expect(postAgentUpdate("codex")).resolves.toEqual({
      ok: true,
      result: updated,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/agents/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: "codex" }),
    });

    const skipped = result({
      agent: "kimi",
      status: "skipped",
      liveSessions: ["api-fix"],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(200, skipped))
    );
    await expect(postAgentUpdate("kimi")).resolves.toEqual({
      ok: true,
      result: skipped,
    });
  });

  it("postAgentUpdate puts refusals into words and never throws", async () => {
    const outcomeOf = (reply: Response | Error) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          if (reply instanceof Error) throw reply;
          return reply;
        })
      );
      return postAgentUpdate("kimi");
    };

    expect(
      await outcomeOf(answer(409, { error: "busy", running: "kimi" }))
    ).toEqual({
      ok: false,
      status: 409,
      error: "Another update is running. Try again when it is done.",
    });
    expect(await outcomeOf(textAnswer(403))).toEqual({
      ok: false,
      status: 403,
      error: "Not allowed: agent updates are admin-only.",
    });
    expect(
      await outcomeOf(answer(403, { error: "cross-origin request refused" }))
    ).toEqual({
      ok: false,
      status: 403,
      error: "Not allowed: cross-origin request refused.",
    });
    expect(
      await outcomeOf(answer(400, { error: "agent is not installed" }))
    ).toEqual({
      ok: false,
      status: 400,
      error: "The request failed: agent is not installed.",
    });
    expect(await outcomeOf(answer(200, { status: "done" }))).toEqual({
      ok: false,
      status: 200,
      error: UNEXPECTED,
    });
    expect(await outcomeOf(answer(200, null))).toEqual({
      ok: false,
      status: 200,
      error: UNEXPECTED,
    });
    expect(await outcomeOf(textAnswer(401))).toEqual({
      ok: false,
      status: 401,
      error:
        "Stoa did not accept this device's token. Open Stoa again from its tokenized link.",
    });

    const lost = await outcomeOf(new TypeError("Failed to fetch"));
    expect(lost.ok).toBe(false);
    expect(lost).toMatchObject({ status: null });
    expect(lost.ok ? "" : lost.error).toContain("press Refresh to check");

    // A proxy or tunnel that gives up on a long update answers itself, without Stoa's JSON:
    // the update may still be running, so it reads like a lost connection.
    expect(await outcomeOf(textAnswer(524))).toEqual({
      ok: false,
      status: 524,
      error:
        "Lost the connection to Stoa (HTTP 524). The update may still finish; press Refresh to check.",
    });
    // Stoa's own answer keeps its words, whatever the status.
    expect(await outcomeOf(answer(503, { error: "busy restarting" }))).toEqual({
      ok: false,
      status: 503,
      error: "The request failed: busy restarting.",
    });
  });
});

describe("describeOutcome and summarizeRun", () => {
  it("describeOutcome says what happened, with before and after", () => {
    expect(
      describeOutcome(
        ok({
          agent: "codex",
          status: "updated",
          before: "0.144.0",
          after: "0.145.0",
        })
      )
    ).toEqual({ text: "Updated from 0.144.0 to 0.145.0.", danger: false });
    expect(
      describeOutcome(
        ok({ agent: "codex", status: "updated", after: "0.145.0" })
      ).text
    ).toBe("Updated from an unknown version to 0.145.0.");
    expect(
      describeOutcome(
        ok({ agent: "claude", status: "unchanged", before: "2.1.337" })
      )
    ).toEqual({ text: "No new version: still 2.1.337.", danger: false });
    expect(
      describeOutcome(
        ok({
          agent: "kimi",
          status: "skipped",
          liveSessions: ["api-fix", "docs"],
        })
      )
    ).toEqual({
      text: "Skipped: in use by api-fix, docs.",
      danger: false,
    });
    expect(
      describeOutcome(
        ok({ agent: "kimi", status: "skipped", liveSessions: ["api-fix"] })
      ).text
    ).toBe("Skipped: in use by api-fix.");
    expect(
      describeOutcome(
        ok({
          agent: "kimi",
          status: "skipped",
          liveSessions: ["ui", "api", "db", "auth", "cli"],
        })
      ).text
    ).toBe("Skipped: in use by ui, api, db and 2 more.");
    expect(
      describeOutcome(
        ok({
          agent: "kimi",
          status: "failed",
          before: "0.14.3",
          error: "exit 1",
          exitCode: 1,
        })
      )
    ).toEqual({ text: "Update failed: exit 1. Still 0.14.3.", danger: true });
    expect(
      describeOutcome(
        ok({ agent: "kimi", status: "failed", error: "exit 1", exitCode: 1 })
      )
    ).toEqual({ text: "Update failed: exit 1.", danger: true });
    expect(
      describeOutcome(
        ok({
          agent: "kimi",
          status: "broken",
          before: "0.14.3",
          error: "exit 0xC0000005",
        })
      )
    ).toEqual({
      text: "The new version does not start (exit 0xC0000005). It was 0.14.3 before. Stoa does not roll back; reinstall a working version by hand.",
      danger: true,
    });
    expect(
      describeOutcome({
        ok: false,
        status: 409,
        error: "Refused for a reason.",
      })
    ).toEqual({ text: "Refused for a reason.", danger: true });
  });

  it("summarizeRun names every agent under what happened to it", () => {
    expect(
      summarizeRun([
        { name: "Codex", outcome: ok({ agent: "codex", status: "updated" }) },
        {
          name: "Claude Code",
          outcome: ok({ agent: "claude", status: "unchanged" }),
        },
        {
          name: "Kimi Code",
          outcome: ok({ agent: "kimi", status: "skipped" }),
        },
        {
          name: "Prime Agent",
          outcome: ok({ agent: "prime", status: "failed" }),
        },
        {
          name: "OpenCode",
          outcome: {
            ok: false,
            status: 500,
            error: "The request failed: boom.",
          },
        },
        {
          name: "Hermes Agent",
          outcome: ok({ agent: "hermes", status: "broken" }),
        },
      ])
    ).toBe(
      "Updated: Codex. No new version: Claude Code. Skipped (in use): Kimi Code. Failed: Prime Agent, OpenCode. Does not start: Hermes Agent."
    );
    expect(
      summarizeRun([
        { name: "Codex", outcome: ok({ agent: "codex", status: "updated" }) },
      ])
    ).toBe("Updated: Codex.");
  });
});

describe("AgentsDialog", () => {
  it("fetches nothing while closed, and once per open within a minute", async () => {
    const server = fakeServer(payload([CODEX]));
    const { setOpen } = renderDialog(false);
    expect(server.fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();

    setOpen(true);
    expect(await screen.findByText("0.144.0")).toBeTruthy();
    expect(server.gets()).toBe(1);

    setOpen(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    setOpen(true);
    expect(await screen.findByText("0.144.0")).toBeTruthy();
    expect(server.gets()).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.fetchMock).toHaveBeenCalledTimes(1);

    // Reused for a full minute, past the app's 10 s default; then fetched again.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(now + 30_000);
      setOpen(false);
      setOpen(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(server.gets()).toBe(1);

      clock.mockReturnValue(now + 61_000);
      setOpen(false);
      setOpen(true);
      await waitFor(() => expect(server.gets()).toBe(2));
    } finally {
      clock.mockRestore();
    }
  });

  it("lists installed agents with binary and version, and names the missing ones", async () => {
    fakeServer(payload([CLAUDE, CODEX, FREEHAND, QWEN, HERMES]));
    renderDialog();
    await showList();

    const claude = row("Claude Code");
    expect(within(claude).getByText("2.1.337")).toBeTruthy();
    expect(within(claude).getByText("claude")).toBeTruthy();
    expect(row("Hermes Agent")).toBeUndefined();
    expect(
      screen.getByText("Not found on Stoa's PATH: Hermes Agent.")
    ).toBeTruthy();

    // FreeHand and Qwen Code have their own updaters now, so both rows get an
    // Update button — the panel's old "no known updater" line is gone.
    const freehand = row("FreeHand");
    expect(
      within(freehand).getByRole("button", { name: "Update FreeHand" })
    ).toBeTruthy();
    const qwen = row("Qwen Code");
    expect(within(qwen).getByText("qwen")).toBeTruthy();
    expect(
      within(qwen).getByRole("button", { name: "Update Qwen Code" })
    ).toBeTruthy();
    expect(screen.queryByText(/No known updater/)).toBeNull();
  });

  it("explains a row that cannot update now", async () => {
    const server = fakeServer(CANNOT_UPDATE_NOW);
    renderDialog();
    await showList();

    const kimi = row("Kimi Code");
    expect(
      within(kimi).getByText(
        "In use by api-fix, docs. Stop those sessions, press Refresh, then Update."
      )
    ).toBeTruthy();
    // The visible reason is also the dimmed button's description, so a screen reader hears it.
    const update = within(kimi).getByRole("button", {
      name: "Update Kimi Code",
      description:
        "In use by api-fix, docs. Stop those sessions, press Refresh, then Update.",
    });
    expect(update.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(update);
    expect(server.posts).toHaveLength(0);

    // Many sessions: the first few names, then a count.
    expect(
      within(row("Claude Code")).getByText(
        "In use by ui, api, db and 2 more. Stop those sessions, press Refresh, then Update."
      )
    ).toBeTruthy();

    const prime = row("Prime Agent");
    expect(tokens(within(prime).getByText("does not start"))).toContain(
      "text-status-error"
    );
    expect(
      within(prime).getByText("prime-agent --version failed: exit 0xC0000005.")
    ).toBeTruthy();
  });

  it("Update posts that agent once and shows before and after", async () => {
    const server = fakeServer(payload([CODEX]));
    renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Codex" })
    );
    expect(server.posts.map((post) => post.agent)).toEqual(["codex"]);
    expect(statusText()).toBe("Updating Codex… This can take a few minutes.");
    expect(
      screen.getByRole("button", { name: "Updating… Codex" })
    ).toBeTruthy();

    await act(async () =>
      server.posts[0].reply(
        answer(
          200,
          result({
            agent: "codex",
            status: "updated",
            before: "0.144.0",
            after: "0.145.0",
            output: "installed 0.145.0",
          })
        )
      )
    );
    const line = await within(row("Codex")).findByText(
      "Updated from 0.144.0 to 0.145.0."
    );
    expect(tokens(line)).toContain("text-foreground");
    expect(statusText()).toBe("Codex: Updated from 0.144.0 to 0.145.0.");
    await waitFor(() => expect(server.gets()).toBe(2));
    expect(server.posts).toHaveLength(1);

    const output = screen.getByText("installed 0.145.0").closest("details");
    expect(output?.querySelector("summary")?.textContent).toBe(
      "Updater output"
    );
  });

  it("keeps the row of an agent that its update left off PATH until a read finds it again", async () => {
    // The re-read after the run no longer finds Codex, nor does the first Refresh; by the second
    // Refresh it has been reinstalled by hand.
    const offPath = payload([
      { ...CODEX, installed: false, version: null, starts: null },
      CLAUDE,
    ]);
    const reads = [
      answer(200, payload([CODEX, CLAUDE])),
      answer(200, offPath),
      answer(200, offPath),
      answer(200, payload([CODEX, CLAUDE])),
    ];
    let read = 0;
    const server = fakeServer(() => reads[Math.min(read++, reads.length - 1)]);
    renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Codex" })
    );
    await act(async () =>
      server.posts[0].reply(
        answer(
          200,
          result({
            agent: "codex",
            status: "broken",
            before: "0.144.0",
            error: "not found on PATH",
          })
        )
      )
    );
    await waitFor(() => expect(server.gets()).toBe(2));
    expect(
      await within(row("Codex")).findByText("not found on PATH")
    ).toBeTruthy();
    expect(
      within(row("Codex")).getByText(
        "The new version does not start (not found on PATH). It was 0.144.0 before. Stoa does not roll back; reinstall a working version by hand."
      )
    ).toBeTruthy();
    expect(
      within(row("Codex")).queryByRole("button", { name: "Update Codex" })
    ).toBeNull();
    expect(screen.queryByText(/^Not found on Stoa's PATH/)).toBeNull();

    const broken =
      "The new version does not start (not found on PATH). It was 0.144.0 before. Stoa does not roll back; reinstall a working version by hand.";

    // Still off PATH: the line that names the last working version stays; the status line goes.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(statusText()).toBe(""));
    expect(server.gets()).toBe(3);
    expect(within(row("Codex")).getByText(broken)).toBeTruthy();
    expect(screen.queryByText(/^Not found on Stoa's PATH/)).toBeNull();

    // Reinstalled by hand: the row is an ordinary row again.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(
      await within(row("Codex")).findByRole("button", { name: "Update Codex" })
    ).toBeTruthy();
    expect(server.gets()).toBe(4);
    expect(within(row("Codex")).getByText("0.144.0")).toBeTruthy();
    expect(screen.queryByText(broken)).toBeNull();
  });

  it("a Refresh whose read fails changes nothing", async () => {
    const reads = [
      answer(200, payload([CODEX])),
      answer(200, payload([{ ...CODEX, version: "0.145.0" }])),
      answer(500, { error: "boom" }),
    ];
    let read = 0;
    const server = fakeServer(() => reads[Math.min(read++, reads.length - 1)]);
    renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Codex" })
    );
    await act(async () =>
      server.posts[0].reply(
        answer(
          200,
          result({
            agent: "codex",
            status: "updated",
            before: "0.144.0",
            after: "0.145.0",
          })
        )
      )
    );
    await waitFor(() => expect(server.gets()).toBe(2));

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(
      await screen.findByText(
        "Could not list the agent CLIs. The request failed: boom."
      )
    ).toBeTruthy();
    expect(server.gets()).toBe(3);
    expect(
      within(row("Codex")).getByText("Updated from 0.144.0 to 0.145.0.")
    ).toBeTruthy();
    expect(statusText()).toBe("Codex: Updated from 0.144.0 to 0.145.0.");
  });

  it("an update started while a Refresh reads keeps its result and its status line", async () => {
    // The Refresh's read (the fourth) is never answered: the update's own re-read cancels it, and
    // React Query settles the Refresh with that re-read instead.
    let read = 0;
    const server = fakeServer(() =>
      ++read === 4
        ? new Promise<Response>(() => {})
        : answer(200, payload([CLAUDE, CODEX]))
    );
    const unchanged = (agentId: "claude" | "codex", version: string) =>
      answer(
        200,
        result({
          agent: agentId,
          status: "unchanged",
          before: version,
          after: version,
        })
      );
    renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Claude Code" })
    );
    await act(async () =>
      server.posts[0].reply(unchanged("claude", "2.1.337"))
    );
    fireEvent.click(screen.getByRole("button", { name: "Update Codex" }));
    await act(async () => server.posts[1].reply(unchanged("codex", "0.144.0")));
    const said = "Codex: No new version: still 0.144.0.";
    expect(statusText()).toBe(said);

    // Refresh; while its read is out, update Codex again, which ends with the same sentence.
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(server.gets()).toBe(4));
    fireEvent.click(screen.getByRole("button", { name: "Update Codex" }));
    await act(async () => server.posts[2].reply(unchanged("codex", "0.144.0")));
    await waitFor(() => expect(server.gets()).toBe(5));

    // What was on screen at the press goes; what the update put in since stays.
    await waitFor(() =>
      expect(screen.queryByText("No new version: still 2.1.337.")).toBeNull()
    );
    expect(
      within(row("Codex")).getByText("No new version: still 0.144.0.")
    ).toBeTruthy();
    expect(statusText()).toBe(said);
  });

  it("a Refresh whose read lands during an update leaves the update alone", async () => {
    // The Refresh's read (the third) is answered while Codex is still updating.
    let release!: (res: Response) => void;
    const held = new Promise<Response>((resolve) => (release = resolve));
    let read = 0;
    const server = fakeServer(() =>
      ++read === 3 ? held : answer(200, payload([CLAUDE, CODEX]))
    );
    renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Claude Code" })
    );
    await act(async () =>
      server.posts[0].reply(
        answer(
          200,
          result({
            agent: "claude",
            status: "unchanged",
            before: "2.1.337",
            after: "2.1.337",
          })
        )
      )
    );
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(server.gets()).toBe(3));
    fireEvent.click(screen.getByRole("button", { name: "Update Codex" }));
    const updating = "Updating Codex… This can take a few minutes.";
    expect(statusText()).toBe(updating);

    await act(async () => release(answer(200, payload([CLAUDE, CODEX]))));
    await waitFor(() =>
      expect(screen.queryByText("No new version: still 2.1.337.")).toBeNull()
    );
    expect(statusText()).toBe(updating);
    expect(
      screen.getByRole("button", { name: "Updating… Codex" })
    ).toBeTruthy();

    await act(async () =>
      server.posts[1].reply(
        answer(
          200,
          result({
            agent: "codex",
            status: "updated",
            before: "0.144.0",
            after: "0.145.0",
          })
        )
      )
    );
    expect(
      await within(row("Codex")).findByText("Updated from 0.144.0 to 0.145.0.")
    ).toBeTruthy();
    expect(statusText()).toBe("Codex: Updated from 0.144.0 to 0.145.0.");
  });

  it("a running update locks every button without taking focus away", async () => {
    const server = fakeServer(payload([CLAUDE, CODEX]));
    renderDialog();
    const update = await screen.findByRole("button", { name: "Update Codex" });
    update.focus();
    fireEvent.click(update);
    expect(server.posts).toHaveLength(1);

    const all = screen.getByRole("button", { name: "Update all" });
    const other = screen.getByRole("button", { name: "Update Claude Code" });
    for (const button of [update, all, other]) {
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.hasAttribute("disabled")).toBe(false);
    }
    expect(document.activeElement).toBe(update);

    fireEvent.click(all);
    fireEvent.click(other);
    fireEvent.click(update);
    expect(server.posts).toHaveLength(1);
  });

  it("Update all goes one agent at a time, in list order, and keeps going after a failure", async () => {
    const server = fakeServer(
      payload([
        CLAUDE,
        CODEX,
        { ...KIMI, liveSessions: ["api-fix"] },
        PRIME,
        FREEHAND,
        HERMES,
      ])
    );
    renderDialog();
    await showList();
    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    expect(statusText()).toBe(
      "Updating Claude Code (1 of 5)… This can take a few minutes."
    );

    const replies = [
      answer(
        200,
        result({
          agent: "claude",
          status: "updated",
          before: "2.1.337",
          after: "2.1.340",
        })
      ),
      answer(500, { error: "boom" }),
      answer(
        200,
        result({ agent: "kimi", status: "skipped", liveSessions: ["api-fix"] })
      ),
      answer(
        200,
        result({
          agent: "prime",
          status: "broken",
          before: "0.10.8",
          error: "exit 0xC0000005",
        })
      ),
      answer(
        200,
        result({
          agent: "freehand",
          status: "unchanged",
          before: "0.1.6",
          after: "0.1.6",
        })
      ),
    ];
    for (let i = 0; i < replies.length; i++) {
      // Exactly one request in flight: the next one is sent only after this reply.
      expect(server.posts).toHaveLength(i + 1);
      await act(async () => server.posts[i].reply(replies[i]));
      if (i + 1 < replies.length)
        await waitFor(() => expect(server.posts).toHaveLength(i + 2));
    }
    expect(server.posts.map((post) => post.agent)).toEqual([
      "claude",
      "codex",
      "kimi",
      "prime",
      "freehand",
    ]);

    await waitFor(() =>
      expect(statusText()).toBe(
        "Update all finished. Updated: Claude Code. No new version: FreeHand. Skipped (in use): Kimi Code. Failed: Codex. Does not start: Prime Agent."
      )
    );
    expect(
      tokens(within(row("Codex")).getByText("The request failed: boom."))
    ).toContain("text-status-error");
    expect(
      tokens(
        within(row("Prime Agent")).getByText(
          "The new version does not start (exit 0xC0000005). It was 0.10.8 before. Stoa does not roll back; reinstall a working version by hand."
        )
      )
    ).toContain("text-status-error");
    expect(
      within(row("Kimi Code")).getByText("Skipped: in use by api-fix.")
    ).toBeTruthy();
    // One instruction per row: what to do next is the in-use line's alone.
    expect(
      within(row("Kimi Code")).getByText(
        "In use by api-fix. Stop that session, press Refresh, then Update."
      )
    ).toBeTruthy();
    expect(
      within(row("FreeHand")).getByText("No new version: still 0.1.6.")
    ).toBeTruthy();
    await waitFor(() => expect(server.gets()).toBe(2));
    expect(server.posts).toHaveLength(5);
  });

  it.each([
    {
      when: "another update holds the lock",
      refusal: () => answer(409, { error: "busy", running: "kimi" }),
      said: "Update all stopped. Another update is running. Try again when it is done.",
    },
    {
      // server.ts answers a denied request with an HTML page.
      when: "the token is refused",
      refusal: () => textAnswer(401),
      said: "Update all stopped. Stoa did not accept this device's token. Open Stoa again from its tokenized link.",
    },
  ])("Update all stops when $when", async ({ refusal, said }) => {
    const server = fakeServer(payload([CLAUDE, CODEX]));
    renderDialog();
    await showList();
    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    await act(async () => server.posts[0].reply(refusal()));
    await waitFor(() => expect(statusText()).toBe(said));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.posts.map((post) => post.agent)).toEqual(["claude"]);
  });

  it("an update running elsewhere locks the panel and says so", async () => {
    const server = fakeServer(
      payload([CLAUDE, { ...KIMI, starts: null, version: null }], "kimi")
    );
    renderDialog();
    await showList();
    expect(within(row("Kimi Code")).getByText("updating…")).toBeTruthy();
    expect(statusText()).toBe(
      "Kimi Code is updating. Press Refresh to see when it is done."
    );

    for (const name of ["Update all", "Update Claude Code"]) {
      const button = screen.getByRole("button", { name });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(button);
    }
    expect(server.posts).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(server.gets()).toBe(2));
  });

  it("Refresh during Update all keeps the results already in", async () => {
    const server = fakeServer(payload([CLAUDE, CODEX]));
    renderDialog();
    await showList();
    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    await act(async () =>
      server.posts[0].reply(
        answer(
          200,
          result({
            agent: "claude",
            status: "updated",
            before: "2.1.337",
            after: "2.1.340",
          })
        )
      )
    );
    await waitFor(() => expect(server.posts).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(server.gets()).toBe(2));
    expect(
      within(row("Claude Code")).getByText("Updated from 2.1.337 to 2.1.340.")
    ).toBeTruthy();
    expect(statusText()).toBe(
      "Updating Codex (2 of 2)… This can take a few minutes."
    );
  });

  it("a list read during this panel's own update does not keep the panel locked after it", async () => {
    // The first read; a Refresh while Codex updates (the server names it as running); the re-read
    // after the run, which fails.
    const reads = [
      answer(200, payload([CODEX])),
      answer(
        200,
        payload([{ ...CODEX, starts: null, version: null }], "codex")
      ),
      answer(500, { error: "boom" }),
    ];
    let read = 0;
    const server = fakeServer(() => reads[read++]);
    renderDialog();
    fireEvent.click(
      await screen.findByRole("button", { name: "Update Codex" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await within(row("Codex")).findByText("updating…")).toBeTruthy();

    await act(async () =>
      server.posts[0].reply(
        answer(
          200,
          result({
            agent: "codex",
            status: "updated",
            before: "0.144.0",
            after: "0.145.0",
          })
        )
      )
    );
    expect(
      await screen.findByText(
        "Could not list the agent CLIs. The request failed: boom."
      )
    ).toBeTruthy();
    expect(server.gets()).toBe(3);
    expect(statusText()).toBe("Codex: Updated from 0.144.0 to 0.145.0.");
    for (const name of ["Update Codex", "Update all"])
      expect(
        screen.getByRole("button", { name }).getAttribute("aria-disabled")
      ).toBeNull();
  });

  it("observers get an explanation, not buttons", async () => {
    fakeServer(() => answer(403, { error: "admin token required" }));
    renderDialog();
    expect(
      await screen.findByText(
        "This is a read-only link. Agent versions and updates are admin-only."
      )
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
    expect(screen.queryAllByRole("button", { name: /^Update / })).toHaveLength(
      0
    );
  });

  it("a failed list says why, is never retried, and keeps Refresh", async () => {
    const server = fakeServer(() => answer(500, { error: "boom" }));
    const { client } = renderDialog();
    expect(
      await screen.findByText(
        "Could not list the agent CLIs. The request failed: boom."
      )
    ).toBeTruthy();
    // Announced: nothing else on screen changes when a read fails.
    expect(screen.getByRole("alert").textContent).toBe(
      "Could not list the agent CLIs. The request failed: boom."
    );
    // Each read starts every agent CLI, so the app default of 2 retries must not apply.
    expect(server.gets()).toBe(1);
    expect(
      client.getQueryCache().find({ queryKey: agentKeys.all })?.options.retry
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(server.gets()).toBe(2));
  });

  it("opens with focus on Refresh, and Escape is Radix's", async () => {
    fakeServer(payload([CODEX]));
    const { onOpenChange } = renderDialog();
    await showList();
    // Radix focuses the first button: Refresh, so a stray Enter on open cannot start an update.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Refresh" })
    );
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closing the dialog does not stop Update all", async () => {
    const server = fakeServer(payload([CLAUDE, CODEX]));
    const { setOpen } = renderDialog();
    await showList();
    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    setOpen(false);
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () =>
      server.posts[0].reply(
        answer(
          200,
          result({
            agent: "claude",
            status: "unchanged",
            before: "2.1.337",
            after: "2.1.337",
          })
        )
      )
    );
    await waitFor(() =>
      expect(server.posts.map((post) => post.agent)).toEqual([
        "claude",
        "codex",
      ])
    );
  });

  it("phones get the bottom sheet and 44 px targets", async () => {
    vp.isMobile = true;
    fakeServer(payload([CODEX]));
    renderDialog();
    await showList();
    const content = document.querySelector('[data-slot="dialog-content"]');
    expect(content && tokens(content)).toContain("rounded-t-xl");
    for (const name of ["Update all", "Refresh", "Update Codex"]) {
      const classes = tokens(screen.getByRole("button", { name }));
      expect(classes).toContain("h-11");
      expect(classes).toContain("md:h-8");
    }
  });

  it("calm colours and help in the panel", async () => {
    fakeServer(CANNOT_UPDATE_NOW);
    renderDialog();
    await showList();
    const html = document.body.innerHTML;
    expect(html).not.toMatch(
      /(amber|yellow|blue|green|emerald|violet|purple|red|rose)-\d/
    );
    expect(html).not.toContain("primary");

    const help = screen.getByText("How updates work").closest("details");
    const helpText = help?.querySelector("ul")?.textContent ?? "";
    expect(helpText).toContain("is skipped");
    expect(helpText).toContain("one agent at a time");
    expect(helpText).toContain("does not roll back");

    // On a short screen the whole panel scrolls, so the list and this help are never cut off.
    const content = document.querySelector('[data-slot="dialog-content"]');
    expect(content && tokens(content)).toContain("overflow-y-auto");
    expect(content && tokens(content)).not.toContain("overflow-hidden");
  });
});
