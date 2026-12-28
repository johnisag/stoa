// @vitest-environment jsdom
/**
 * ConfirmProvider returns focus to what had it when the dialog opened (Radix
 * only returns it to a DialogTrigger, and there is none, so it fell to
 * <body>). When the confirmed action removes the opener (a deleted canvas
 * node), focus goes to its nearest ancestor with a tabindex that's still
 * there — the workflow builder's Undo shortcut needs focus inside it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ConfirmProvider, useConfirm } from "@/components/ConfirmProvider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

function Canvas() {
  const confirm = useConfirm();
  const [items, setItems] = useState(["a", "b"]);
  return (
    <div data-testid="root" tabIndex={-1}>
      {items.map((id) => (
        <button
          key={id}
          onClick={async () => {
            if (await confirm({ title: `Delete ${id}?` })) {
              setItems((xs) => xs.filter((x) => x !== id));
            }
          }}
        >
          {id}
        </button>
      ))}
    </div>
  );
}

async function openConfirmFrom(name: string) {
  render(
    <ConfirmProvider>
      <Canvas />
    </ConfirmProvider>
  );
  const opener = screen.getByRole("button", { name });
  opener.focus();
  await act(async () => {
    fireEvent.click(opener);
  });
  expect(screen.getByText(`Delete ${name}?`)).toBeTruthy();
  return opener;
}

afterEach(() => cleanup());

describe("ConfirmProvider focus return", () => {
  it("a deleted opener hands focus to its nearest focusable ancestor", async () => {
    const opener = await openConfirmFrom("a");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    });
    await waitFor(() => expect(screen.queryByText("Delete a?")).toBeNull());
    expect(opener.isConnected).toBe(false);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("root"))
    );
  });

  it("an opener still there gets focus back", async () => {
    const opener = await openConfirmFrom("b");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    await waitFor(() => expect(screen.queryByText("Delete b?")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("skips ancestors the action removed too, to the next one still there", async () => {
    // The workflow inspector: a panel with its own tabindex, gone once its
    // step is deleted; focus belongs in the builder root around it.
    function Inspector() {
      const confirm = useConfirm();
      const [open, setOpen] = useState(true);
      return (
        <div data-testid="root" tabIndex={-1}>
          {open && (
            <div tabIndex={-1}>
              <button
                onClick={async () => {
                  if (await confirm({ title: "Delete step?" })) setOpen(false);
                }}
              >
                step
              </button>
            </div>
          )}
        </div>
      );
    }
    render(
      <ConfirmProvider>
        <Inspector />
      </ConfirmProvider>
    );
    const opener = screen.getByRole("button", { name: "step" });
    opener.focus();
    await act(async () => {
      fireEvent.click(opener);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("root"))
    );
  });

  it("leaves focus that something else took while the dialog closed", async () => {
    const outside = document.createElement("input");
    document.body.append(outside);
    try {
      await openConfirmFrom("b");
      // Hold Radix's close-focus timer so the move lands first.
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      });
      outside.focus();
      act(() => {
        vi.runAllTimers();
      });
      expect(document.activeElement).toBe(outside);
    } finally {
      vi.useRealTimers();
      outside.remove();
    }
  });

  it("opened from a menu item, Cancel returns focus to the menu trigger", async () => {
    function FromMenu() {
      const confirm = useConfirm();
      return (
        <DropdownMenu>
          <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem
              onClick={() => {
                void confirm({ title: "Delete item?" });
              }}
            >
              Delete item
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }
    render(
      <ConfirmProvider>
        <FromMenu />
      </ConfirmProvider>
    );
    const trigger = screen.getByRole("button", { name: "Actions" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    const item = await screen.findByRole("menuitem", { name: "Delete item" });
    fireEvent.click(item);
    await screen.findByRole("dialog");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("opened from a menu item, Confirm also returns focus to the trigger when it survives", async () => {
    function FromMenu() {
      const confirm = useConfirm();
      return (
        <DropdownMenu>
          <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem
              onClick={() => {
                void confirm({ title: "Do item action?" });
              }}
            >
              Do item action
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }
    render(
      <ConfirmProvider>
        <FromMenu />
      </ConfirmProvider>
    );
    const trigger = screen.getByRole("button", { name: "Actions" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Do item action" })
    );
    await screen.findByRole("dialog");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
