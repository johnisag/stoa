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
      ["idle", ["bg-muted-foreground/50"]],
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
