// @vitest-environment jsdom
/**
 * A project saved with an agent Stoa no longer has (Cline, removed in #440)
 * must open Project Settings on Claude instead of crashing it: the dialog looks
 * the agent up with getProviderDefinition while rendering, which throws on an
 * unknown id, and the app has no error boundary to catch that.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Component, type ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectSettingsDialog } from "@/components/Projects/ProjectSettingsDialog";
import type { ProjectWithRepositories } from "@/lib/projects";

class Boundary extends Component<
  { onError: (e: Error) => void; children?: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function makeProject(
  agentType: string | null,
  defaultModel = ""
): ProjectWithRepositories {
  return {
    id: "p-" + agentType,
    name: agentType + " project",
    working_directory: "~/work",
    agent_type: agentType,
    default_model: defaultModel,
    initial_prompt: null,
    verify_command: null,
    expanded: true,
    sort_order: 0,
    is_uncategorized: false,
    created_at: "2026-12-11",
    updated_at: "2026-12-11",
    devServers: [],
    startupCommands: [],
    repositories: [],
  } as unknown as ProjectWithRepositories;
}

function mount(project: ProjectWithRepositories) {
  const errors: Error[] = [];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Boundary onError={(e) => errors.push(e)}>
        <ProjectSettingsDialog
          project={project}
          open
          onClose={() => {}}
          onSave={() => {}}
        />
      </Boundary>
    </QueryClientProvider>
  );
  return errors;
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json([]))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Project Settings with a project whose agent was removed", () => {
  it("renders on Claude, with Claude's default model", async () => {
    const errors = mount(makeProject("cline"));
    await new Promise((r) => setTimeout(r, 50));
    expect(errors.map((e) => e.message)).toEqual([]);
    expect(screen.getByText("Default Agent")).toBeTruthy();
    expect(screen.getAllByText("Sonnet").length).toBeGreaterThan(0);
  });

  it("keeps a legacy project with no agent on Claude and its model", async () => {
    const errors = mount(makeProject(null, "opus"));
    await new Promise((r) => setTimeout(r, 50));
    expect(errors.map((e) => e.message)).toEqual([]);
    expect(screen.getAllByText("Opus").length).toBeGreaterThan(0);
  });
});
