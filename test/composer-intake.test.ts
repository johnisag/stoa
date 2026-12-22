import { describe, expect, it, vi } from "vitest";
import {
  setPendingComposerText,
  subscribePendingComposerText,
  takePendingComposerText,
} from "@/lib/composer-intake";

describe("composer-intake", () => {
  it("hands the text over once, then reads empty", () => {
    setPendingComposerText("fix the flaky vitest");
    expect(takePendingComposerText()).toBe("fix the flaky vitest");
    expect(takePendingComposerText()).toBeNull();
  });

  it("is empty before any handoff", () => {
    expect(takePendingComposerText()).toBeNull();
  });

  it("a later handoff replaces an unconsumed one", () => {
    setPendingComposerText("first");
    setPendingComposerText("second");
    expect(takePendingComposerText()).toBe("second");
  });

  it("clamps to 64 KiB instead of storing an unbounded paste", () => {
    setPendingComposerText("x".repeat(64 * 1024 + 100));
    expect(takePendingComposerText()).toHaveLength(64 * 1024);
  });

  it("stores an empty string as a real value (clear-composer handoff)", () => {
    setPendingComposerText("");
    expect(takePendingComposerText()).toBe("");
  });

  it("tells a view that is already open about a new handoff, once per arrival", () => {
    const notify = vi.fn();
    const unsubscribe = subscribePendingComposerText(notify);
    try {
      setPendingComposerText("first");
      setPendingComposerText("second");
      expect(notify).toHaveBeenCalledTimes(2);
      expect(takePendingComposerText()).toBe("second");
    } finally {
      unsubscribe();
    }
    setPendingComposerText("after unsubscribe");
    expect(notify).toHaveBeenCalledTimes(2);
    expect(takePendingComposerText()).toBe("after unsubscribe");
  });
});
