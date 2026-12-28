// @vitest-environment jsdom
/**
 * Projects delete confirmation focus + disclosure wiring:
 * - Cancel from the Actions menu returns focus to the visible Project actions
 *   trigger (not <body> or the unmounted menu item).
 * - Confirming deletion moves focus to a stable neighbor's Project actions (or
 *   the Projects list container when none remain), without stealing focus when
 *   an unrelated control owns it.
 * - The project disclosure button's aria-controls points at its session panel id.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { ConfirmProvider, useConfirm } from "@/components/ConfirmProvider";
import { ProjectsSection } from "@/components/Projects/ProjectsSection";
import type { Project } from "@/lib/projects";

vi.mock("@/components/SessionCard", () => ({
  SessionCard: ({ session }: { session: { name: string } }) => (
    <button type="button">{session.name}</button>
  ),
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
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function UnrelatedConfirm() {
  const confirm = useConfirm();
  return (
    <button
      type="button"
      onClick={() => void confirm({ title: "Unrelated action?" })}
    >
      Unrelated action
    </button>
  );
}

const makeProject = (id: string): Project => ({
  id,
  name: `Project ${id}`,
  directory: `/projects/${id}`,
  created_at: "2026-01-01 00:00:00",
  updated_at: "2026-01-01 00:00:00",
});

function Harness({
  initialIds = ["a", "b", "c"],
  deleteDelayMs = 0,
}: {
  initialIds?: string[];
  deleteDelayMs?: number;
}) {
  const confirm = useConfirm();
  const [ids, setIds] = useState(initialIds);
  return (
    <div>
      <button type="button">Outside control</button>
      <UnrelatedConfirm />
      <ProjectsSection
        projects={ids.map(makeProject)}
        sessions={[]}
        onDeleteProject={(projectId) => {
          void (async () => {
            if (!(await confirm({ title: "Delete project?" }))) return;
            if (deleteDelayMs > 0) {
              await new Promise((r) => setTimeout(r, deleteDelayMs));
            }
            setIds((prev) => prev.filter((id) => id !== projectId));
          })();
        }}
        onSelectSession={() => {}}
      />
    </div>
  );
}

async function openDeleteConfirmFromActions(projectId: string) {
  const cardName = screen.getByRole("button", { name: `Project ${projectId}` });
  const row = cardName.parentElement as HTMLElement;
  const trigger = within(row).getByRole("button", { name: "Project actions" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  const item = await screen.findByRole("menuitem", { name: "Delete project" });
  fireEvent.click(item);
  await screen.findByRole("dialog");
  return trigger;
}

const actionsTriggers = () =>
  screen.getAllByRole("button", { name: "Project actions" });

const waitSettled = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

describe("Projects delete confirmation focus", () => {
  it("Cancel returns focus to the visible Project actions trigger", async () => {
    render(
      <ConfirmProvider>
        <Harness />
      </ConfirmProvider>
    );
    const trigger = await openDeleteConfirmFromActions("b");
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitSettled();

    expect(trigger.isConnected).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it("Confirm deletion moves focus to the next project's Project actions once removal lands", async () => {
    render(
      <ConfirmProvider>
        {/* Simulate async DELETE + refetch completing after the dialog closes. */}
        <Harness deleteDelayMs={20} />
      </ConfirmProvider>
    );
    const trigger = await openDeleteConfirmFromActions("b");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Project b" })).toBeNull()
    );
    await waitSettled();

    expect(trigger.isConnected).toBe(false);
    // "c" takes b's slot (index 1).
    expect(document.activeElement).toBe(actionsTriggers()[1]);
    expect(document.activeElement).toBe(
      within(
        screen.getByRole("button", { name: "Project c" })
          .parentElement as HTMLElement
      ).getByRole("button", { name: "Project actions" })
    );
  });

  it("Confirm deletion of the last project moves to the previous project's actions, and to the list container when none remain", async () => {
    const { container } = render(
      <ConfirmProvider>
        <Harness initialIds={["a", "b"]} />
      </ConfirmProvider>
    );
    await openDeleteConfirmFromActions("b");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Project b" })).toBeNull()
    );
    await waitSettled();

    const remainingActions = within(
      screen.getByRole("button", { name: "Project a" })
        .parentElement as HTMLElement
    ).getByRole("button", { name: "Project actions" });
    expect(document.activeElement).toBe(remainingActions);

    await openDeleteConfirmFromActions("a");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Project a" })).toBeNull()
    );
    await waitSettled();

    const sectionContainer =
      container.querySelector<HTMLElement>('div[tabindex="-1"]');
    expect(sectionContainer).not.toBeNull();
    expect(document.activeElement).toBe(sectionContainer);
  });

  it("Escape cancels back to the Project actions trigger", async () => {
    render(
      <ConfirmProvider>
        <Harness />
      </ConfirmProvider>
    );
    const trigger = await openDeleteConfirmFromActions("a");
    const dialog = screen.getByRole("dialog");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true)
    );

    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitSettled();
    expect(document.activeElement).toBe(trigger);
  });

  it("an unrelated confirm still restores its own opener and leaves Projects focus alone", async () => {
    render(
      <ConfirmProvider>
        <Harness deleteDelayMs={20} />
      </ConfirmProvider>
    );
    const unrelated = screen.getByRole("button", { name: "Unrelated action" });
    unrelated.focus();
    fireEvent.click(unrelated);
    await screen.findByRole("dialog", { name: "Unrelated action?" });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitSettled();
    expect(document.activeElement).toBe(unrelated);
  });

  it.each([
    { initialIds: ["a", "b", "c"], expected: "neighbor" as const },
    { initialIds: ["b"], expected: "container" as const },
  ])(
    "recovers to $expected when removal lands during the dialog's exit animation",
    async ({ initialIds, expected }) => {
      // In a real browser DialogContent animates out for 200ms before unmounting;
      // jsdom's animationName is "none" so Radix unmounts immediately. Simulate
      // enter/exit animation names so removal lands while focus is still on the
      // closing dialog's Delete button.
      const originalGetComputedStyle = window.getComputedStyle.bind(window);
      const spy = vi
        .spyOn(window, "getComputedStyle")
        .mockImplementation((el, pseudo) => {
          const cs = originalGetComputedStyle(el as Element, pseudo);
          if (
            el instanceof Element &&
            el.getAttribute("data-slot") === "dialog-content"
          ) {
            const animationName =
              el.getAttribute("data-state") === "closed" ? "exit" : "enter";
            return new Proxy(cs, {
              get(target, prop) {
                if (prop === "animationName") return animationName;
                const value = Reflect.get(target, prop) as unknown;
                return typeof value === "function"
                  ? (value as (...args: unknown[]) => unknown).bind(target)
                  : value;
              },
            });
          }
          return cs;
        });
      const hadCss = "CSS" in globalThis;
      const prevCss = (globalThis as Record<string, unknown>).CSS;
      (globalThis as Record<string, unknown>).CSS = {
        escape: (s: string) => s,
      };

      const { container } = render(
        <ConfirmProvider>
          <Harness initialIds={initialIds} deleteDelayMs={20} />
        </ConfirmProvider>
      );
      try {
        await openDeleteConfirmFromActions("b");
        const dialog = screen.getByRole("dialog");
        fireEvent.click(screen.getByRole("button", { name: "Delete" }));

        // Removal lands while the closing dialog is still mounted.
        await waitFor(() =>
          expect(
            screen.queryByRole("button", { name: "Project b", hidden: true })
          ).toBeNull()
        );
        expect(dialog.isConnected).toBe(true);
        expect(dialog.getAttribute("data-state")).toBe("closed");

        // Exit animation finishes -> Radix unmounts dialog and runs close focus.
        await new Promise((r) => setTimeout(r, 60));
        const end = new Event("animationend", { bubbles: true });
        (end as Event & { animationName: string }).animationName = "exit";
        act(() => {
          dialog.dispatchEvent(end);
        });

        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        if (expected === "neighbor") {
          await waitFor(() =>
            expect(document.activeElement).toBe(actionsTriggers()[1])
          );
        } else {
          const sectionContainer =
            container.querySelector<HTMLElement>('div[tabindex="-1"]');
          expect(sectionContainer).not.toBeNull();
          await waitFor(() =>
            expect(document.activeElement).toBe(sectionContainer)
          );
        }
      } finally {
        spy.mockRestore();
        if (hadCss) (globalThis as Record<string, unknown>).CSS = prevCss;
        else delete (globalThis as Record<string, unknown>).CSS;
      }
    }
  );

  it("does not steal focus from another control after an unrelated removal", async () => {
    render(
      <ConfirmProvider>
        <Harness deleteDelayMs={20} />
      </ConfirmProvider>
    );
    await openDeleteConfirmFromActions("a");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const outside = screen.getByRole("button", { name: "Outside control" });
    outside.focus();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Project a" })).toBeNull()
    );
    await waitSettled();
    expect(document.activeElement).toBe(outside);
  });
});

describe("ProjectCard disclosure aria-controls", () => {
  it("each disclosure's aria-controls matches its session panel id and toggles aria-expanded", () => {
    render(
      <ProjectsSection
        projects={[makeProject("p1"), makeProject("p2")]}
        sessions={[]}
        onSelectSession={() => {}}
      />
    );
    for (const name of ["Project p1", "Project p2"]) {
      const disclosure = screen.getByRole("button", { name });
      const controls = disclosure.getAttribute("aria-controls");
      expect(controls).toBeTruthy();
      const panel = document.getElementById(controls!)!;
      expect(panel).toBeTruthy();
      expect(disclosure.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(disclosure);
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    }
  });

  it("keeps aria-controls ids unique when sidebar and ProjectsView mount the same projects", () => {
    render(
      <>
        {[0, 1].map((instance) => (
          <div key={instance} data-testid={`section-${instance}`}>
            <ProjectsSection
              projects={[makeProject("p1"), makeProject("p2")]}
              sessions={[]}
              onSelectSession={() => {}}
            />
          </div>
        ))}
      </>
    );
    const ids = screen
      .getAllByRole("button", { name: /Project p[12]/ })
      .map((btn) => btn.getAttribute("aria-controls"));
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) {
      const matches = Array.from(document.querySelectorAll("[id]")).filter(
        (el) => el.id === id
      );
      expect(matches).toHaveLength(1);
    }
  });
});
