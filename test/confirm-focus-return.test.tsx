// @vitest-environment jsdom
/**
 * ConfirmProvider returns focus to what had it when the dialog opened (Radix
 * only returns it to a DialogTrigger, and there is none, so it fell to
 * <body>). When the confirmed action removes the opener (a deleted canvas
 * node), focus goes to its nearest focusable ancestor — the workflow
 * builder's Undo shortcut needs focus inside it.
 */
import { afterEach, describe, expect, it } from "vitest";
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
});
