// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProjectsSection } from "@/components/Projects/ProjectsSection";
import { SidebarTop } from "@/components/SessionList/SidebarTop";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";

vi.mock("@/lib/client/backend", () => ({
  getActiveBackend: vi.fn(async () => "pty" as const),
  launchTmuxSession: vi.fn(async () => {}),
}));
vi.mock("@/lib/clipboard", () => ({
  copyText: vi.fn(async () => true),
}));
vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));
vi.mock("@/components/SessionDiffModal", () => ({
  SessionDiffModal: () => null,
}));
vi.mock("@/components/PromptQueueModal", () => ({
  PromptQueueModal: () => null,
}));

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(cleanup);

const project = (id: string, name: string): Project => ({
  id,
  name,
  directory: `/projects/${id}`,
  created_at: "2026-01-01 00:00:00",
  updated_at: "2026-01-01 00:00:00",
});

const session = (id: string, projectId: string | null): Session => ({
  id,
  name: `Session ${id}`,
  tmux_name: `stoa-${id}`,
  created_at: "2026-01-01 00:00:00",
  updated_at: "2026-01-01 00:00:00",
  status: "idle",
  working_directory: "/projects/p1",
  current_directory: null,
  project_id: projectId,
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
});

function expectTextSm(el: HTMLElement, row: HTMLElement = el) {
  expect(el.className.split(/\s+/)).not.toContain("text-xs");
  expect(row.className.split(/\s+/)).toContain("text-sm");
  expect(row.className.split(/\s+/)).not.toContain("text-xs");
}

describe("left sidebar font sizes", () => {
  it("nav rows, project names, and session names all use the same text-sm size", () => {
    render(
      <TooltipProvider>
        <SidebarTop onNewSession={vi.fn()} onOpenProject={vi.fn()} />
        <ProjectsSection
          projects={[project("p1", "Alpha"), project("p2", "EmptyProj")]}
          sessions={[
            ...Array.from({ length: 7 }, (_, i) => session(`s${i + 1}`, "p1")),
            session("u1", null),
          ]}
          onSelectSession={vi.fn()}
          onNewSession={vi.fn()}
        />
      </TooltipProvider>
    );

    for (const label of [
      "New session",
      "Projects",
      "Tasks",
      "Search",
      "Files",
      "Git",
    ]) {
      const btn = screen.getAllByRole("button", { name: label })[0];
      expectTextSm(btn, btn);
    }

    for (const name of ["Alpha", "EmptyProj"]) {
      const span = screen.getByText(name);
      expectTextSm(span, span.closest("button")!);
    }

    for (let i = 1; i <= 5; i++) {
      const span = screen.getByText(`Session s${i}`);
      expectTextSm(span);
      expect(span.className.split(/\s+/)).toContain("text-sm");
    }

    const unfiledLabel = screen.getByText("Unfiled sessions");
    expectTextSm(unfiledLabel, unfiledLabel.parentElement!);

    const showMore = screen.getByRole("button", { name: "Show 2 more" });
    expectTextSm(showMore, showMore);

    // The extra "New session" inside the empty project's panel also matches.
    for (const btn of screen.getAllByRole("button", { name: "New session" })) {
      expectTextSm(btn, btn);
    }
  });

  it("separates projects (chevron + folder icon, medium weight) from nested sessions (guide rail + status dot)", () => {
    render(
      <TooltipProvider>
        <ProjectsSection
          projects={[project("p1", "Alpha")]}
          sessions={[session("s1", "p1"), session("u1", null)]}
          onSelectSession={vi.fn()}
        />
      </TooltipProvider>
    );

    const projectBtn = screen.getByRole("button", { name: "Alpha" });
    expect(projectBtn.getAttribute("aria-expanded")).toBe("true");
    expect(projectBtn.className.split(/\s+/)).toContain("font-medium");
    // Chevron + folder icons; chevron rotated open and never hidden with opacity-0.
    const icons = projectBtn.querySelectorAll("svg");
    expect(icons.length).toBeGreaterThanOrEqual(2);
    expect(icons[0].className.baseVal).toContain("rotate-90");
    expect(icons[0].getAttribute("class")).not.toContain("opacity-0");

    const sessionName = screen.getByText("Session s1");
    const sessionRow = sessionName.closest("[data-session-row]")!;
    expect(sessionRow).toBeTruthy();
    const rail = sessionRow.parentElement?.parentElement as HTMLElement;
    expect(rail.className.split(/\s+/)).toContain("border-l");
    expect(rail.className).toContain("pl-1.5");
  });
});
