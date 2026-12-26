import { describe, expect, it } from "vitest";
import {
  Terminal,
  CalendarClock,
  FolderKanban,
  FolderOpen,
  GitBranch,
  Search,
} from "lucide-react";
import { viewMeta } from "@/components/views/view-meta";
import type { ViewKind } from "@/lib/panes";

describe("viewMeta", () => {
  it("labels all six primary view kinds (Sessions uses terminal)", () => {
    expect(viewMeta("terminal")).toEqual({
      label: "Sessions",
      Icon: Terminal,
    });
    expect(viewMeta("projects")).toEqual({
      label: "Projects",
      Icon: FolderKanban,
    });
    expect(viewMeta("tasks")).toEqual({ label: "Tasks", Icon: CalendarClock });
    expect(viewMeta("search")).toEqual({ label: "Search", Icon: Search });
    expect(viewMeta("files")).toEqual({ label: "Files", Icon: FolderOpen });
    expect(viewMeta("git")).toEqual({ label: "Git", Icon: GitBranch });
  });

  it("returns nothing for removed view kinds or tabs without a view", () => {
    for (const retired of [
      "live-wall",
      "fleet-board",
      "workflows",
      "dispatch",
      "analytics",
    ]) {
      expect(viewMeta(retired as ViewKind)).toBeUndefined();
    }
    expect(viewMeta(undefined)).toBeUndefined();
  });

  it("ignores inherited keys from a corrupted persisted view", () => {
    expect(viewMeta("constructor" as ViewKind)).toBeUndefined();
    expect(viewMeta("toString" as ViewKind)).toBeUndefined();
  });
});
