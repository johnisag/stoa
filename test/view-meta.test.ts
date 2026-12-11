import { describe, expect, it } from "vitest";
import { LayoutGrid } from "lucide-react";
import { viewMeta } from "@/components/views/view-meta";
import type { ViewKind } from "@/lib/panes";

describe("viewMeta", () => {
  it("labels a Live Wall tab instead of falling back to 'New Tab'", () => {
    expect(viewMeta("live-wall")).toEqual({
      label: "Live Wall",
      Icon: LayoutGrid,
    });
  });

  it("returns nothing for terminal tabs and legacy tabs without a view", () => {
    expect(viewMeta("terminal")).toBeUndefined();
    expect(viewMeta(undefined)).toBeUndefined();
  });

  it("ignores inherited keys from a corrupted persisted view", () => {
    expect(viewMeta("constructor" as ViewKind)).toBeUndefined();
    expect(viewMeta("toString" as ViewKind)).toBeUndefined();
  });
});
