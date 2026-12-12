// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { statusGlyph } from "@/components/status-glyph";

afterEach(cleanup);

type Status = Parameters<typeof statusGlyph>[0];

const STATUSES: Status[] = [
  "running",
  "waiting",
  "error",
  "idle",
  "dead",
  undefined,
];

function renderGlyph(status: Status) {
  const { container } = render(statusGlyph(status));
  const el = container.firstElementChild as HTMLElement;
  return { container, el, classes: Array.from(el.classList) };
}

describe("statusGlyph", () => {
  it("one static shape per status", () => {
    const expected: [Status, string[]][] = [
      ["running", ["bg-status-running", "ring-2"]],
      ["waiting", ["bg-status-waiting"]],
      ["error", ["bg-status-error", "rotate-45"]],
      ["idle", ["bg-muted-foreground"]],
      ["dead", ["border"]],
      [undefined, ["border"]],
      ["unknown" as unknown as Status, ["border"]],
    ];
    for (const [status, tokens] of expected) {
      const { classes } = renderGlyph(status);
      for (const token of [...tokens, "size-2"]) {
        expect(classes).toContain(token);
      }
      cleanup();
    }
    // Idle is the most common row state: full strength, not the faint stopped tone.
    expect(renderGlyph("idle").classes).not.toContain("bg-muted-foreground/50");
  });

  it("filled dots keep their colours in forced-colours mode", () => {
    // Windows High Contrast would paint a filled dot in the page colour and it
    // would vanish; the stopped ring's border is forced to a visible colour, so
    // it must not opt out.
    const filled: Status[] = ["running", "waiting", "error", "idle"];
    for (const status of filled) {
      expect(renderGlyph(status).classes).toContain("forced-color-adjust-none");
      cleanup();
    }
    for (const status of ["dead", undefined] as Status[]) {
      expect(renderGlyph(status).classes).not.toContain(
        "forced-color-adjust-none"
      );
      cleanup();
    }
  });

  it("nothing animates", () => {
    for (const status of STATUSES) {
      const { container } = renderGlyph(status);
      for (const node of container.querySelectorAll("*")) {
        expect(node.getAttribute("class") ?? "").not.toContain("animate-");
      }
      cleanup();
    }
  });

  it("decorative", () => {
    for (const status of STATUSES) {
      const { container, el } = renderGlyph(status);
      expect(el.getAttribute("aria-hidden")).toBe("true");
      expect(container.querySelector("svg")).toBeNull();
      cleanup();
    }
  });
});
