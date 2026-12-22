import { describe, it, expect } from "vitest";
import { APP_ACTIONS, parseAppAction } from "@/lib/share-intake";

describe("parseAppAction (shortcut/tasks deep-link grammar)", () => {
  it("parses each known action, with or without a leading '?'", () => {
    for (const action of APP_ACTIONS) {
      expect(parseAppAction(`?action=${action}`)).toEqual({ action });
      expect(parseAppAction(`action=${action}`)).toEqual({ action });
    }
  });

  it("returns null for no action / unknown action / empty search", () => {
    expect(parseAppAction("")).toBeNull();
    expect(parseAppAction("?foo=bar")).toBeNull();
    expect(parseAppAction("?action=hack-the-planet")).toBeNull();
    expect(parseAppAction("?action=")).toBeNull();
  });

  it("ignores a prompt param — the share-to-prompt intake is retired", () => {
    expect(parseAppAction("?action=new-session&prompt=hi")).toEqual({
      action: "new-session",
    });
    // a prompt on any other action is ignored too
    expect(parseAppAction("?action=board&prompt=hi")).toEqual({
      action: "board",
    });
    expect(
      parseAppAction(
        `?action=new-session&prompt=${encodeURIComponent(" Fix this bug ")}`
      )
    ).toEqual({ action: "new-session" });
  });
});

describe("parseAppAction tasks deep link (V3-10 — scheduled-task occurrence)", () => {
  it("round-trips the exact deep link a schedule push carries", () => {
    // Same shape lib/schedule-notifications builds (ids are charset-safe, so
    // encodeURIComponent is the identity on them).
    const url =
      "/?action=tasks&schedule=" +
      encodeURIComponent("sched_9") +
      "&run=" +
      encodeURIComponent("occ.7-1");
    expect(parseAppAction(url.slice(url.indexOf("?")))).toEqual({
      action: "tasks",
      scheduleId: "sched_9",
      occurrenceId: "occ.7-1",
    });
  });

  it("tolerates a missing param — each id drops independently, action survives", () => {
    expect(parseAppAction("?action=tasks")).toEqual({ action: "tasks" });
    expect(parseAppAction("?action=tasks&schedule=s1")).toEqual({
      action: "tasks",
      scheduleId: "s1",
    });
    expect(parseAppAction("?action=tasks&run=r1")).toEqual({
      action: "tasks",
      occurrenceId: "r1",
    });
  });

  it("drops an unsafe id (too long, spaces, separators, traversal) — never a selector", () => {
    const bad = [
      `schedule=${"a".repeat(129)}`, // over the 128-char bound
      "schedule=has%20space", // space decodes outside the charset
      "schedule=a%2Fb", // encoded path separator decodes to "/"
      "schedule=a%5Cb", // encoded backslash
      "schedule=..", // traversal
      "schedule=a%2E%2Eb", // encoded ".." decodes to "a..b"
      "schedule=", // empty
    ];
    for (const q of bad) {
      expect(parseAppAction(`?action=tasks&${q}`)).toEqual({ action: "tasks" });
    }
  });

  it("accepts the full safe charset (letters, digits, dash, underscore, dot)", () => {
    expect(
      parseAppAction("?action=tasks&schedule=Sch-9_x.y&run=RUN_0123789-az.Z")
    ).toEqual({
      action: "tasks",
      scheduleId: "Sch-9_x.y",
      occurrenceId: "RUN_0123789-az.Z",
    });
    expect(parseAppAction(`?action=tasks&schedule=${"a".repeat(128)}`)).toEqual(
      { action: "tasks", scheduleId: "a".repeat(128) }
    );
  });

  it("leaves the pre-existing actions parsing exactly as before", () => {
    expect(parseAppAction("?action=new-session")).toEqual({
      action: "new-session",
    });
    expect(parseAppAction("?action=board")).toEqual({ action: "board" });
    // The retired My Stoa shortcut degrades to a normal app open.
    expect(parseAppAction("?action=ask")).toBeNull();
    expect(parseAppAction("?action=live-wall")).toEqual({
      action: "live-wall",
    });
    // a prompt param is dropped on any action
    expect(parseAppAction("?action=tasks&prompt=hi")).toEqual({
      action: "tasks",
    });
  });
});
