// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { ProjectsSection } from "@/components/Projects/ProjectsSection";
import { selectionActions } from "@/stores/sessionSelection";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";

const sessionCard = vi.hoisted(() => ({
  props: {} as Record<string, any>,
}));

vi.mock("@/components/SessionCard", async () => {
  const React = await import("react");
  return {
    // A button, so a test can put focus inside a row.
    SessionCard: (props: { session: Session }) => {
      sessionCard.props[props.session.id] = props;
      return React.createElement(
        "button",
        {
          type: "button",
          "data-testid": "session",
          onClick: (e: MouseEvent) => {
            const p = props as unknown as {
              session: Session;
              onSelect?: (id: string) => void;
              onToggleSelect?: (id: string, shift: boolean) => void;
            };
            if (e.shiftKey) p.onToggleSelect?.(p.session.id, true);
            else p.onSelect?.(p.session.id);
          },
        },
        props.session.name
      );
    },
  };
});
vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "dark", resolvedTheme: "dark" }),
}));

beforeAll(() => {
  // Radix Popper measures its anchor; jsdom has no ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  selectionActions.clear();
  sessionCard.props = {};
});

type Props = Parameters<typeof ProjectsSection>[0];
type Status = "idle" | "running" | "waiting" | "error" | "dead";

const project = (id: string): Project => ({
  id,
  name: `Project ${id}`,
  directory: `/projects/${id}`,
  created_at: "2026-01-01 00:00:00",
  updated_at: "2026-01-01 00:00:00",
});

const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id,
  name: id,
  tmux_name: `stoa-${id}`,
  created_at: "2026-01-01 00:00:00",
  updated_at: "2026-01-01 00:00:00",
  status: "idle",
  working_directory: "/projects/p1",
  current_directory: null,
  project_id: "p1",
  worktree_id: null,
  worktree_path: null,
  branch_name: null,
  parent_session_id: null,
  claude_session_id: null,
  model: "sonnet",
  agent_type: "claude",
  auto_approve: false,
  approval_mode: "prompt",
  settings_file: null,
  launch_options_json: null,
  task_occurrence_id: null,
  ...extra,
});

/** `${prefix}1` … `${prefix}N` in project `projectId`. */
const idle = (n: number, prefix = "s", projectId: string | null = "p1") =>
  Array.from({ length: n }, (_, i) =>
    session(`${prefix}${i + 1}`, { project_id: projectId })
  );

const statuses = (map: Record<string, Status>) =>
  Object.fromEntries(
    Object.entries(map).map(([id, status]) => [id, { sessionName: id, status }])
  );

function renderSection(overrides: Partial<Props> = {}) {
  return render(
    <ProjectsSection
      projects={[project("p1")]}
      sessions={idle(8)}
      onSelectSession={vi.fn()}
      {...overrides}
    />
  );
}

const rows = () => screen.queryAllByTestId("session").map((r) => r.textContent);
const showButtons = () => screen.queryAllByRole("button", { name: /^Show/ });

describe("ProjectsSection idle cap", () => {
  it("shows five idle sessions and Show 3 more", () => {
    renderSection();
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    const more = screen.getByRole("button", { name: "Show 3 more" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("stopped sessions and sessions with no status count as idle", () => {
    renderSection({
      sessionStatuses: statuses({ s1: "dead", s2: "idle", s3: "dead" }),
    });
    expect(rows()).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Show 3 more" })).toBeTruthy();
  });

  it("Show N more reveals all, Show less caps again", () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
    expect(rows()).toHaveLength(8);
    const less = screen.getByRole("button", { name: "Show less" });
    expect(less.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(less);
    expect(rows()).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Show 3 more" })).toBeTruthy();
  });

  it("the session in view always shows", () => {
    renderSection({ activeSessionId: "s8" });
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "s8"]);
    expect(screen.getByRole("button", { name: "Show 2 more" })).toBeTruthy();
  });

  it("running, needs-you and failed sessions always show and do not use up the cap", () => {
    // The busy sessions sit after eight idle ones, beyond the cap.
    renderSection({
      sessions: [...idle(8), ...idle(3, "b")],
      sessionStatuses: statuses({ b1: "running", b2: "waiting", b3: "error" }),
    });
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "b1", "b2", "b3"]);
    expect(screen.getByRole("button", { name: "Show 3 more" })).toBeTruthy();
  });

  it("a fork child has no special pin of its own: only status, active, and focus pin", () => {
    renderSection({
      sessions: [...idle(8), session("fork1", { parent_session_id: "s1" })],
    });
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(screen.getByRole("button", { name: "Show 4 more" })).toBeTruthy();
  });

  it("a status tick never hides a row; a new list caps again", () => {
    const sessions = [...idle(5), session("a")];
    const props: Props = {
      projects: [project("p1")],
      sessions,
      onSelectSession: vi.fn(),
    };
    const { rerender } = render(
      <ProjectsSection
        {...props}
        sessionStatuses={statuses({ a: "running" })}
      />
    );
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "a"]);
    // a's turn ends, same list: its row stays.
    rerender(
      <ProjectsSection {...props} sessionStatuses={statuses({ a: "idle" })} />
    );
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "a"]);
    // The next poll brings a new list: the cap applies again.
    rerender(
      <ProjectsSection
        {...props}
        sessions={[...sessions]}
        sessionStatuses={statuses({ a: "idle" })}
      />
    );
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(screen.getByRole("button", { name: "Show 1 more" })).toBeTruthy();
  });

  it("switching sessions caps again", () => {
    const props: Props = {
      projects: [project("p1")],
      sessions: idle(8),
      onSelectSession: vi.fn(),
    };
    const { rerender } = render(
      <ProjectsSection {...props} activeSessionId="s8" />
    );
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "s8"]);
    // Same list: the session left is capped again, the one in view shows.
    rerender(<ProjectsSection {...props} activeSessionId="s7" />);
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "s7"]);
  });

  it("a row that holds focus stays when a new list would cap it", () => {
    const props: Props = {
      projects: [project("p1")],
      sessions: idle(5),
      onSelectSession: vi.fn(),
    };
    const { rerender } = render(<ProjectsSection {...props} />);
    // The user works in the fifth idle row (a rename, or its menu open).
    act(() => screen.getByRole("button", { name: "s5" }).focus());
    // Another session ends a turn and the next poll moves it to the top:
    // s5 is now the sixth idle row.
    const bumped = [session("n"), ...idle(5)];
    rerender(<ProjectsSection {...props} sessions={bumped} />);
    expect(rows()).toEqual(["n", "s1", "s2", "s3", "s4", "s5"]);
    // Same element, never remounted: a rename in it would survive.
    expect(document.activeElement?.textContent).toBe("s5");
    // Once focus leaves the row, the next list caps it again.
    act(() => screen.getByRole("button", { name: "Project p1" }).focus());
    rerender(<ProjectsSection {...props} sessions={[...bumped]} />);
    expect(rows()).toEqual(["n", "s1", "s2", "s3", "s4"]);
    expect(screen.getByRole("button", { name: "Show 1 more" })).toBeTruthy();
  });

  it("moving focus from row to row shows at most one extra row", () => {
    renderSection();
    // Tab down the list, same sessions list throughout.
    for (const name of ["s1", "s2", "s3"]) {
      act(() => screen.getByRole("button", { name }).focus());
      expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
      expect(screen.getByRole("button", { name: "Show 2 more" })).toBeTruthy();
    }
  });

  it("rows that held focus do not stop Show less from capping again", () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
    for (const name of ["s6", "s7", "s8"]) {
      act(() => screen.getByRole("button", { name }).focus());
    }
    const less = screen.getByRole("button", { name: "Show less" });
    // A click focuses the button first.
    act(() => less.focus());
    fireEvent.click(less);
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(screen.getByRole("button", { name: "Show 3 more" })).toBeTruthy();
  });

  it("Show less stays while a row holds focus, with one row past the cap", () => {
    renderSection({ sessions: idle(6) });
    fireEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
    for (const name of ["s1", "s3", "s6"]) {
      act(() => screen.getByRole("button", { name }).focus());
      expect(rows()).toHaveLength(6);
      expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();
    }
    const less = screen.getByRole("button", { name: "Show less" });
    act(() => less.focus());
    fireEvent.click(less);
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(screen.getByRole("button", { name: "Show 1 more" })).toBeTruthy();
  });

  it("a row keeps its pin while focus crosses to its menu, for one render", () => {
    const props: Props = {
      projects: [project("p1")],
      sessions: idle(5),
      onSelectSession: vi.fn(),
    };
    const { rerender } = render(<ProjectsSection {...props} />);
    const s5 = screen.getByRole("button", { name: "s5" });
    act(() => s5.focus());
    const bumped = [session("n"), ...idle(5)];
    rerender(<ProjectsSection {...props} sessions={bumped} />);
    // The row's menu renders in a portal, outside the row. The browser fires focusout and
    // focusin as two events, and React renders between them.
    const menu = document.body.appendChild(document.createElement("div"));
    fireEvent.focusOut(s5, { relatedTarget: menu });
    expect(rows()).toEqual(["n", "s1", "s2", "s3", "s4", "s5"]);
    fireEvent.focusIn(s5);
    expect(rows()).toEqual(["n", "s1", "s2", "s3", "s4", "s5"]);
    // Focus leaves and does not come back: the next render, even with the same list, caps it.
    fireEvent.focusOut(s5, { relatedTarget: menu });
    rerender(<ProjectsSection {...props} sessions={bumped} />);
    expect(rows()).toEqual(["n", "s1", "s2", "s3", "s4"]);
    menu.remove();
  });

  it("focus that goes nowhere keeps the pin", () => {
    const props: Props = {
      projects: [project("p1")],
      sessions: idle(5),
      onSelectSession: vi.fn(),
    };
    const { rerender } = render(<ProjectsSection {...props} />);
    const s5 = screen.getByRole("button", { name: "s5" });
    act(() => s5.focus());
    // A click on the text of a view open in the row (diff) sends focus to <body>.
    act(() => s5.blur());
    rerender(
      <ProjectsSection {...props} sessions={[session("n"), ...idle(5)]} />
    );
    expect(rows()).toEqual(["n", "s1", "s2", "s3", "s4", "s5"]);
  });

  it("status ticks with the same list neither hide nor add rows", () => {
    const props: Props = {
      projects: [project("p1")],
      sessions: idle(8),
      onSelectSession: vi.fn(),
    };
    const { rerender } = render(
      <ProjectsSection
        {...props}
        sessionStatuses={statuses({ s2: "running" })}
      />
    );
    // s2 is pinned, so it does not use up the cap: s6 shows too.
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
    for (let i = 0; i < 3; i++) {
      rerender(
        <ProjectsSection
          {...props}
          sessionStatuses={statuses({ s2: "idle" })}
        />
      );
    }
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
    expect(screen.getByRole("button", { name: "Show 2 more" })).toBeTruthy();
  });

  it("five idle sessions show no extra row", () => {
    renderSection({ sessions: idle(5) });
    expect(rows()).toHaveLength(5);
    expect(showButtons()).toHaveLength(0);
  });

  it("multi-select turns the cap off", async () => {
    renderSection();
    expect(rows()).toHaveLength(5);
    // valtio notifies subscribers after a microtask, so flush it inside act.
    await act(async () => {
      selectionActions.toggle("s1");
    });
    expect(rows()).toHaveLength(8);
    expect(showButtons()).toHaveLength(0);
  });

  it("each project caps on its own", () => {
    renderSection({
      projects: [project("p1"), project("p2")],
      sessions: [...idle(8, "a", "p1"), ...idle(8, "b", "p2")],
    });
    expect(rows()).toHaveLength(10);
    const buttons = screen.getAllByRole("button", { name: "Show 3 more" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    expect(rows()).toHaveLength(13);
    expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Show 3 more" })).toHaveLength(
      1
    );
    expect(screen.queryByText("a8")).not.toBeNull();
    expect(screen.queryByText("b8")).toBeNull();
  });

  it("an empty project offers one New session row", () => {
    const onNewSession = vi.fn();
    renderSection({ sessions: [], onNewSession });
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(onNewSession).toHaveBeenCalledWith("p1");
  });

  it("the project label toggles collapse state internally and shows the count while collapsed", () => {
    renderSection({ onEditProject: vi.fn() });
    // The actions menu sits beside the toggle, not inside it.
    expect(
      screen.getByRole("button", { name: "Project actions" })
    ).toBeTruthy();
    const label = screen.getByRole("button", { name: "Project p1" });
    expect(label.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(label)
        .getByText("Project p1")
        .classList.contains("text-foreground")
    ).toBe(true);
    expect(within(label).queryByText("8")).toBeNull();

    fireEvent.click(label);
    const collapsed = screen.getByRole("button", { name: "Project p1" });
    expect(collapsed.getAttribute("aria-expanded")).toBe("false");
    expect(within(collapsed).getByText("8")).toBeTruthy();

    fireEvent.click(collapsed);
    expect(
      screen
        .getByRole("button", { name: "Project p1" })
        .getAttribute("aria-expanded")
    ).toBe("true");
  });

  it("a collapsed project's rows are inert, so Tab skips them", () => {
    renderSection();
    const label = screen.getByRole("button", { name: "Project p1" });
    expect(
      screen.getByRole("button", { name: "Show 3 more" }).closest("[inert]")
    ).toBeNull();

    fireEvent.click(label);
    // getByText still finds the row toggle inside the inert container.
    expect(screen.getByText("Show 3 more").closest("[inert]")).not.toBeNull();
    expect(label.closest("[inert]")).toBeNull();
    expect(label.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(label);
    expect(
      screen.getByRole("button", { name: "Show 3 more" }).closest("[inert]")
    ).toBeNull();
  });

  it("the rename input says what it edits", () => {
    renderSection({ onRenameProject: vi.fn() });
    fireEvent.keyDown(screen.getByRole("button", { name: "Project actions" }), {
      key: "Enter",
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(screen.getByRole("textbox", { name: "Project name" })).toBeTruthy();
  });

  it("choosing Rename from a menu keeps focus in the input", async () => {
    // A closing menu returns focus: Actions to its trigger, the context menu to what was
    // focused before it opened. The input takes focus in a timeout, so wait for it.
    for (const path of ["Actions", "context menu"] as const) {
      renderSection({ onRenameProject: vi.fn() });
      const actions = screen.getByRole("button", { name: "Project actions" });
      if (path === "Actions") {
        fireEvent.keyDown(actions, { key: "Enter" });
      } else {
        act(() => actions.focus());
        fireEvent.contextMenu(
          screen.getByRole("button", { name: "Project p1" })
        );
      }
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
      const input = screen.getByRole("textbox", { name: "Project name" });
      await waitFor(() => expect(document.activeElement, path).toBe(input));
      cleanup();
    }
  });
});

describe("ProjectsSection unfiled sessions", () => {
  it("renders a presentational Unfiled sessions section with null-project sessions, without project chrome", () => {
    renderSection({
      sessions: [
        session("a1"),
        session("u1", { project_id: null }),
        session("u2", { project_id: null }),
        session("u3", { project_id: null }),
      ],
      onEditProject: vi.fn(),
    });
    const label = screen.getByText("Unfiled sessions");
    expect(label).toBeTruthy();
    expect(screen.queryByText("Uncategorized")).toBeNull();
    // Presentational header: no toggle, no Project actions menu of its own.
    const header = label.parentElement as HTMLElement;
    expect(within(header).queryByRole("button")).toBeNull();
    expect(header.getAttribute("aria-expanded")).toBeNull();
    expect(
      screen.getAllByRole("button", { name: "Project actions" })
    ).toHaveLength(1);
    expect(rows()).toEqual(["a1", "u1", "u2", "u3"]);
  });

  it("omits the Unfiled section when every session has a project", () => {
    renderSection();
    expect(screen.queryByText("Unfiled sessions")).toBeNull();
  });

  it("passes launch, fork, delete and move handlers to unfiled SessionCards", () => {
    const onSelectSession = vi.fn();
    const onForkSession = vi.fn();
    const onDeleteSession = vi.fn();
    const onMoveSession = vi.fn();
    renderSection({
      sessions: [session("u1", { project_id: null })],
      onSelectSession,
      onForkSession,
      onDeleteSession,
      onMoveSession,
    });
    expect(sessionCard.props.u1).not.toHaveProperty("groups");
    expect(sessionCard.props.u1).not.toHaveProperty("onMove");
    fireEvent.click(screen.getByRole("button", { name: "u1" }));
    expect(onSelectSession).toHaveBeenCalledWith("u1");

    act(() => sessionCard.props.u1.onFork("u1"));
    expect(onForkSession).toHaveBeenCalledWith("u1");
    act(() => sessionCard.props.u1.onDelete("u1"));
    expect(onDeleteSession).toHaveBeenCalledWith("u1");
    act(() => sessionCard.props.u1.onMoveToProject("u1", "p1"));
    expect(onMoveSession).toHaveBeenCalledWith("u1", "p1");
  });

  it("busy unfiled sessions pin past the cap just like project sessions", () => {
    renderSection({
      sessions: idle(7, "u", null),
      sessionStatuses: statuses({ u7: "waiting" }),
    });
    // u7 is busy so it stays visible in addition to the 5 idle cap.
    expect(rows()).toEqual(["u1", "u2", "u3", "u4", "u5", "u7"]);
    expect(screen.getByRole("button", { name: "Show 1 more" })).toBeTruthy();
  });

  it("caps idle unfiled sessions, disables the cap in multi-select, and range-selects across project and unfiled rows", async () => {
    renderSection({ sessions: [...idle(2), ...idle(7, "u", null)] });
    expect(rows()).toEqual(["s1", "s2", "u1", "u2", "u3", "u4", "u5"]);
    expect(screen.getByRole("button", { name: "Show 2 more" })).toBeTruthy();

    // Shift-select from a project row to an unfiled row spans both sections.
    fireEvent.click(screen.getByRole("button", { name: "s1" }), {
      shiftKey: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "u3" }), {
      shiftKey: true,
    });
    await act(async () => {});
    expect(selectionActions.getSelectedIds().sort()).toEqual([
      "s1",
      "s2",
      "u1",
      "u2",
      "u3",
    ]);
    // Multi-select shows every unfiled row, not just the first five.
    expect(rows()).toHaveLength(9);
    expect(showButtons()).toHaveLength(0);
    expect(sessionCard.props.u7.isInSelectMode).toBe(true);
  });
});
