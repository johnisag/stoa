import { describe, it, expect } from "vitest";
import {
  APP_ACTIONS,
  parseAppAction,
  buildSharePrompt,
  shareRedirectPath,
  MAX_SHARE_PROMPT_CHARS,
} from "@/lib/share-intake";

describe("parseAppAction (#17 — shortcut/share deep-link grammar)", () => {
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

  it("carries a prompt ONLY for new-session, trimmed and decoded", () => {
    expect(
      parseAppAction(
        `?action=new-session&prompt=${encodeURIComponent(" Fix this bug: https://x/y ")}`
      )
    ).toEqual({ action: "new-session", prompt: "Fix this bug: https://x/y" });
    // a prompt on a non-new-session action is ignored
    expect(parseAppAction("?action=board&prompt=hi")).toEqual({
      action: "board",
    });
    // empty prompt → no prompt key
    expect(parseAppAction("?action=new-session&prompt=")).toEqual({
      action: "new-session",
    });
  });

  it("clamps an oversized prompt to MAX_SHARE_PROMPT_CHARS", () => {
    const big = "x".repeat(MAX_SHARE_PROMPT_CHARS + 500);
    const parsed = parseAppAction(
      `?action=new-session&prompt=${encodeURIComponent(big)}`
    );
    expect(parsed?.prompt).toHaveLength(MAX_SHARE_PROMPT_CHARS);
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

  it("leaves the pre-existing four actions parsing exactly as before", () => {
    expect(parseAppAction("?action=new-session")).toEqual({
      action: "new-session",
    });
    expect(parseAppAction("?action=board")).toEqual({ action: "board" });
    expect(parseAppAction("?action=ask")).toEqual({ action: "ask" });
    expect(parseAppAction("?action=live-wall")).toEqual({
      action: "live-wall",
    });
    // a prompt still rides only on new-session
    expect(parseAppAction("?action=tasks&prompt=hi")).toEqual({
      action: "tasks",
    });
  });
});

describe("buildSharePrompt (#17 — share payload → seeded prompt)", () => {
  it("joins title, text, and url on their own lines", () => {
    expect(
      buildSharePrompt({
        title: "Cool article",
        text: "Look at this",
        url: "https://example.com/a",
      })
    ).toBe("Cool article\nLook at this\nhttps://example.com/a");
  });

  it("handles any subset (url-only share, text-only share)", () => {
    expect(buildSharePrompt({ url: "https://x" })).toBe("https://x");
    expect(buildSharePrompt({ text: "just text" })).toBe("just text");
  });

  it("returns null for an empty/whitespace-only share", () => {
    expect(buildSharePrompt({})).toBeNull();
    expect(buildSharePrompt({ title: "  ", text: "", url: null })).toBeNull();
  });

  it("clamps the composed prompt", () => {
    const out = buildSharePrompt({
      text: "y".repeat(MAX_SHARE_PROMPT_CHARS * 2),
    });
    expect(out).toHaveLength(MAX_SHARE_PROMPT_CHARS);
  });
});

describe("shareRedirectPath (#17 — /share → app shell)", () => {
  it("routes a prompt into /?action=new-session&prompt=… (encoded)", () => {
    const path = shareRedirectPath("fix this & that?");
    expect(path).toBe(
      `/?action=new-session&prompt=${encodeURIComponent("fix this & that?")}`
    );
  });

  it("round-trips through parseAppAction (encode → parse)", () => {
    const prompt = "Review https://ex.com/pr?id=1&x=2 — thanks!";
    const path = shareRedirectPath(prompt);
    const search = path.slice(path.indexOf("?"));
    expect(parseAppAction(search)).toEqual({
      action: "new-session",
      prompt,
    });
  });

  it("a null prompt opens the dialog empty", () => {
    expect(shareRedirectPath(null)).toBe("/?action=new-session");
  });
});
