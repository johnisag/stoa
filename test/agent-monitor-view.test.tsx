// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AgentMonitorView } from "@/components/views/AgentMonitorView";
import { LiveWallView } from "@/components/views/LiveWallView";
import type { Session } from "@/lib/db";

vi.mock("@/hooks/useSessionCosts", () => ({
  useSessionCosts: () => ({ data: undefined }),
}));
vi.mock("@/hooks/useMonitorProcesses", () => ({
  useMonitorProcesses: () => ({ data: undefined }),
}));
vi.mock("@/hooks/useBackendType", () => ({
  useBackendType: () => "pty",
}));
vi.mock("@/components/MiniTerminal", () => ({
  MiniTerminal: () => null,
}));
vi.mock("@/hooks/useWakeLock", () => ({
  useWakeLock: () => {},
}));

afterEach(cleanup);

const makeSession = (id: string, name: string): Session =>
  ({
    id,
    name,
    tmux_name: `tmux-${id}`,
    status: "idle",
    agent_type: "claude",
    model: "claude-sonnet-4",
    worker_status: null,
  }) as Session;

const sessions = [makeSession("alpha", "Alpha"), makeSession("zulu", "Zulu")];
const sessionStatuses = {
  zulu: { sessionName: "z", status: "waiting" as const },
};

describe("AgentMonitorView live statuses", () => {
  it("sorts and colors rows by live sessionStatuses instead of the DB row", () => {
    render(
      <AgentMonitorView sessions={sessions} sessionStatuses={sessionStatuses} />
    );
    const first = document.querySelector('button[title^="Open "]');
    expect(first?.getAttribute("title")).toBe("Open Zulu");
    expect(first?.querySelector("span")?.className).toContain("bg-amber-500");
  });
});

describe("LiveWallView live statuses", () => {
  it("colors dots by live sessionStatuses instead of the DB row", () => {
    render(
      <LiveWallView sessions={sessions} sessionStatuses={sessionStatuses} />
    );
    const zuluButton = screen.getByTitle("Open Zulu");
    expect(zuluButton.querySelector("span")?.className).toContain(
      "bg-amber-500"
    );
  });
});
