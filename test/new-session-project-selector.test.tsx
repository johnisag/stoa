// @vitest-environment jsdom
/**
 * Inside a <form>, Radix Select reports "" whenever its value changes to one
 * that has no option — a project created inline reaches the list a render
 * after the form selects it, and a deleted project never does. "" is not a
 * menu choice, so the form must not hear it as one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { ProjectWithDevServers } from "@/lib/projects";
import { ProjectSelector } from "@/components/NewSessionDialog/ProjectSelector";

const projects = ["alpha", "beta"].map(
  (id) =>
    ({
      id,
      name: id,
      working_directory: "/work/" + id,
      is_uncategorized: false,
    }) as unknown as ProjectWithDevServers
);

function renderSelector(projectId: string | null) {
  const onProjectChange = vi.fn();
  const selector = (id: string | null) => (
    <ProjectSelector
      projects={projects}
      projectId={id}
      onProjectChange={onProjectChange}
      workingDirectory="/work/alpha"
      agentType="codex"
      showNewProject={false}
      onShowNewProjectChange={vi.fn()}
      newProjectName=""
      onNewProjectNameChange={vi.fn()}
      creatingProject={false}
      onCreateProject={vi.fn()}
      canCreateProject
    />
  );
  const view = render(selector(projectId), {
    wrapper: ({ children }) => <form>{children}</form>,
  });
  return {
    onProjectChange,
    rerender: (id: string | null) => view.rerender(selector(id)),
  };
}

afterEach(cleanup);

describe("ProjectSelector", () => {
  it("stays silent while its value changes to a project that has no option yet", () => {
    const { onProjectChange, rerender } = renderSelector("alpha");
    rerender("just-created");
    expect(onProjectChange).not.toHaveBeenCalled();
  });

  it("stays silent while its value changes to a project that is gone", () => {
    const { onProjectChange, rerender } = renderSelector("alpha");
    rerender("deleted");
    expect(onProjectChange).not.toHaveBeenCalled();
  });

  it("reports nothing on its own for a listed project or none", () => {
    expect(renderSelector("beta").onProjectChange).not.toHaveBeenCalled();
    expect(renderSelector(null).onProjectChange).not.toHaveBeenCalled();
  });
});
