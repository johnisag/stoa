// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

afterEach(cleanup);

function closeButton(sheet: boolean) {
  render(
    <Dialog open>
      <DialogContent sheet={sheet} aria-describedby={undefined}>
        <DialogTitle>Panel</DialogTitle>
      </DialogContent>
    </Dialog>
  );
  return screen.getByRole("button", { name: "Close" });
}

// jsdom has no layout, so the classes stand in for the sizes: size-11 is 44 px,
// and a 44 px box 2 px from the corner centres the 16 px icon where top-4 right-4 put it.
describe("dialog Close", () => {
  it("is a 44 px target on a phone sheet, with the icon where it was", () => {
    const { className } = closeButton(true);
    expect(className).toMatch(/\bsize-11\b/);
    expect(className).toMatch(/\btop-0\.5\b/);
    expect(className).toMatch(/\bright-0\.5\b/);
    expect(className).not.toMatch(/\btop-4\b/);
    // The sheet clips its content: an offset ring 2 px from the edge would be cut off.
    expect(className).toMatch(/\bfocus:ring-offset-0\b/);
    expect(className).not.toMatch(/focus:ring-offset-2/);
  });

  it("stays the corner icon in a centred dialog", () => {
    const { className } = closeButton(false);
    expect(className).toMatch(/\btop-4\b/);
    expect(className).toMatch(/\bright-4\b/);
    expect(className).not.toMatch(/\bsize-11\b/);
  });
});
