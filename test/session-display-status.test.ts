import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { toDisplayStatuses } from "@/lib/session-display-status";
import {
  nextAttentionSession,
  type SessionStatusValue,
} from "@/lib/session-attention";
import type { SessionStatus } from "@/components/views/types";

type Entry = { status: SessionStatusValue; hasPrompt?: boolean };

describe("toDisplayStatuses", () => {
  it("a finished turn shows as idle", () => {
    const out = toDisplayStatuses<Entry>({ a: { status: "waiting" } });
    expect(out.a.status).toBe("idle");
  });

  it("hasPrompt false is a finished turn too", () => {
    const out = toDisplayStatuses<Entry>({
      a: { status: "waiting", hasPrompt: false },
    });
    expect(out.a.status).toBe("idle");
  });

  it("a prompt on screen stays waiting and nothing is copied", () => {
    const input: Record<string, Entry> = {
      a: { status: "waiting", hasPrompt: true },
    };
    const out = toDisplayStatuses(input);
    expect(out).toBe(input);
    expect(out.a).toBe(input.a);
    expect(out.a.status).toBe("waiting");
  });

  it("running, error, idle and dead pass through", () => {
    const input: Record<string, Entry> = {
      r: { status: "running" },
      e: { status: "error" },
      i: { status: "idle" },
      d: { status: "dead" },
    };
    const out = toDisplayStatuses(input);
    expect(out).toBe(input);
    for (const id of Object.keys(input)) expect(out[id]).toBe(input[id]);
  });

  it("reuses every unchanged entry", () => {
    const input: Record<string, Entry> = {
      a: { status: "waiting" },
      b: { status: "running" },
      c: { status: "waiting", hasPrompt: true },
      d: { status: "error" },
    };
    const out = toDisplayStatuses(input);
    expect(out).not.toBe(input);
    expect(out.b).toBe(input.b);
    expect(out.c).toBe(input.c);
    expect(out.d).toBe(input.d);
    expect(out.a).not.toBe(input.a);
    expect(out.a.status).toBe("idle");
  });

  it("keeps every other field of a mapped entry", () => {
    const entry: SessionStatus = {
      sessionName: "s",
      status: "waiting",
      hasPrompt: false,
      lastLine: "Done.",
      verifyStatus: "pass",
    };
    const out = toDisplayStatuses({ a: entry });
    expect(out.a).toEqual({ ...entry, status: "idle" });
  });

  it("never mutates its input", () => {
    const input: Record<string, Entry> = Object.freeze({
      a: Object.freeze<Entry>({ status: "waiting" }),
      b: Object.freeze<Entry>({ status: "running" }),
    });
    expect(() => toDisplayStatuses(input)).not.toThrow();
    expect(input.a.status).toBe("waiting");
    expect(Object.keys(input)).toEqual(["a", "b"]);
  });

  it("the frozen empty map comes back as is", () => {
    const empty: Record<string, Entry> = Object.freeze({});
    expect(toDisplayStatuses(empty)).toBe(empty);
  });

  it("waiting means what the tab badge counts", () => {
    // The tab title and app badge count `waiting && hasPrompt`
    // (hooks/useNotifications.ts); the shell must agree with them.
    const cases: Entry[] = [
      { status: "idle" },
      { status: "running" },
      { status: "waiting" },
      { status: "error" },
      { status: "dead" },
      { status: "waiting", hasPrompt: true },
      { status: "waiting", hasPrompt: false },
      { status: "waiting", hasPrompt: undefined },
    ];
    for (const raw of cases) {
      const out = toDisplayStatuses({ x: raw });
      expect(out.x.status === "waiting").toBe(
        raw.status === "waiting" && raw.hasPrompt === true
      );
    }
  });

  it("the next-attention jump skips a finished turn", () => {
    const raw: Record<string, Entry> = {
      a: { status: "waiting" },
      b: { status: "waiting", hasPrompt: true },
      c: { status: "error" },
      d: { status: "running" },
    };
    const display = toDisplayStatuses(raw);
    const order = ["a", "b", "c", "d"];
    expect(nextAttentionSession(order, undefined, display)).toBe("b");
    expect(nextAttentionSession(order, "b", display)).toBe("c");
    expect(nextAttentionSession(order, "c", display)).toBe("b");
  });
});

describe("app/page.tsx maps the statuses once (D10)", () => {
  // Whitespace is stripped so a prettier reflow cannot break the pin.
  const squash = (code: string) => code.replace(/\s+/g, "");

  it("the views get display statuses; the poll and notifications keep the raw ones", () => {
    const page = squash(
      readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8")
    );
    expect(page).toContain(
      squash(
        "const { sessionStatuses: rawSessionStatuses } = useSessionStatuses("
      )
    );
    expect(page).toContain(
      squash(
        "const sessionStatuses = useMemo(() => toDisplayStatuses(rawSessionStatuses), [rawSessionStatuses]);"
      )
    );
    // Nothing else reads the raw map: the destructure, the map, the memo deps.
    expect(page.split("rawSessionStatuses").length - 1).toBe(3);
  });
});
