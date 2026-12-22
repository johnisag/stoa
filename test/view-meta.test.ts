import { describe, expect, it } from "vitest";
import {
  LayoutGrid,
  Sparkles,
  Columns3,
  CalendarClock,
  FolderKanban,
} from "lucide-react";
import { viewMeta } from "@/components/views/view-meta";
import type { ViewKind } from "@/lib/panes";

describe("viewMeta", () => {
  it("labels a Live Wall tab instead of falling back to 'New Tab'", () => {
    expect(viewMeta("live-wall")).toEqual({
      label: "Live Wall",
      Icon: LayoutGrid,
    });
  });

  it("labels the V3 primary destinations (MY Stoa keeps the 'ask' id)", () => {
    expect(viewMeta("ask")).toEqual({ label: "My Stoa", Icon: Sparkles });
    expect(viewMeta("fleet-board")).toEqual({ label: "Runs", Icon: Columns3 });
    expect(viewMeta("tasks")).toEqual({ label: "Tasks", Icon: CalendarClock });
    expect(viewMeta("projects")).toEqual({
      label: "Projects",
      Icon: FolderKanban,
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
