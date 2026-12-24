// @vitest-environment jsdom
/**
 * ProjectSelector lists registered projects plus a folder-derived "Automatic"
 * state — never inline project creation or the legacy Uncategorized option.
 * Inside a <form>, a blank Radix Select emission ("") is not a menu choice and
 * must not reach the form's handler.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ProjectWithDevServers } from "@/lib/projects";
import { ProjectSelector } from "@/components/NewSessionDialog/ProjectSelector";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollIntoView = vi.fn();
});

const projects = ["alpha", "beta"].map(
  (id) =>
    ({
      id,
      name: id,
      working_directory: "/work/" + id,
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

  it("shows automatic from-folder state for an unmatched folder", () => {
    renderSelector(null);
    const trigger = screen.getByRole("combobox");
    expect(trigger.textContent).toContain("Automatic (from working folder)");
    expect(
      screen.getByText("Project set automatically from folder: /work/alpha")
    ).toBeTruthy();
  });

  it("lists registered projects plus Automatic, with no Uncategorized or inline create", () => {
    const { onProjectChange } = renderSelector("alpha");
    expect(
      screen.queryByRole("button", { name: /create new project/i })
    ).toBeNull();
    expect(screen.queryByPlaceholderText("Project name")).toBeNull();
    expect(screen.getByText(/Project folder: \/work\/alpha/)).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    const options = screen.getAllByRole("option").map((el) => el.textContent);
    expect(options).toEqual([
      "Automatic (from working folder)",
      "alpha",
      "beta",
    ]);
    expect(options.some((o) => o && /uncategorized/i.test(o))).toBe(false);

    fireEvent.click(screen.getByRole("option", { name: "beta" }));
    expect(onProjectChange).toHaveBeenCalledWith("beta");
    expect(onProjectChange).not.toHaveBeenCalledWith(null);
  });

  it("choosing Automatic reports null (no project override) without blank strings", () => {
    const { onProjectChange } = renderSelector("beta");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    fireEvent.click(
      screen.getByRole("option", { name: "Automatic (from working folder)" })
    );
    expect(onProjectChange).toHaveBeenCalledTimes(1);
    expect(onProjectChange).toHaveBeenCalledWith(null);
  });
});
