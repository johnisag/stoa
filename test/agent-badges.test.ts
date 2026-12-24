import { describe, expect, it, vi } from "vitest";
import { PROVIDER_IDS } from "@/lib/providers/registry";
import {
  AGENT_BADGE,
  LENS_BADGE,
  VERDICT_BADGE,
} from "@/components/views/agent-badges";
import {
  AGENT_BADGE as DISPATCH_AGENT_BADGE,
  STATUS_META,
  timeAgo,
} from "@/components/views/DispatchView/shared";
import { AGENT_BADGE as WORKFLOW_AGENT_BADGE } from "@/components/views/WorkflowsView/shared";

describe("agent-badges shared palette", () => {
  it("covers every PROVIDER_ID exhaustively, including shell and prime", () => {
    expect(Object.keys(AGENT_BADGE).sort()).toEqual([...PROVIDER_IDS].sort());
    for (const id of PROVIDER_IDS) {
      expect(AGENT_BADGE[id]).toMatch(/^bg-\S+\/15 text-/);
    }
    expect(AGENT_BADGE.shell).toBe(
      "bg-slate-500/15 text-slate-600 dark:text-slate-400"
    );
    expect(AGENT_BADGE.prime).toBe(
      "bg-cyan-500/15 text-cyan-600 dark:text-cyan-400"
    );
  });

  it("preserves the common agent palette and muted fallback for unknown ids", () => {
    expect(AGENT_BADGE.claude).toBe(
      "bg-amber-500/15 text-amber-600 dark:text-amber-400"
    );
    expect(AGENT_BADGE.codex).toBe(
      "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
    );
    expect(AGENT_BADGE.opencode).toBe(
      "bg-teal-500/15 text-teal-600 dark:text-teal-400"
    );
    const agentType = "not-a-provider";
    expect(AGENT_BADGE[agentType] ?? "bg-muted text-muted-foreground").toBe(
      "bg-muted text-muted-foreground"
    );
  });

  it("is re-exported unchanged from Dispatch and Workflow shared modules", () => {
    expect(DISPATCH_AGENT_BADGE).toBe(AGENT_BADGE);
    expect(WORKFLOW_AGENT_BADGE).toBe(AGENT_BADGE);
    expect(STATUS_META.dispatched.label).toBe("Working");
  });

  it("shares lens and review verdict badge colors", () => {
    expect(LENS_BADGE).toEqual({
      correctness: "bg-red-500/15 text-red-600 dark:text-red-400",
      conventions: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
      simplicity: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
    });
    expect(VERDICT_BADGE).toEqual({
      APPROVED: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
      CHANGES_REQUESTED: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
    });
  });
});

describe("timeAgo", () => {
  it("parses SQLite UTC timestamps independent of the viewer's time zone", () => {
    try {
      vi.stubEnv("TZ", "Europe/Athens");
      const iso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const sqliteTime = iso.slice(0, 19).replace("T", " ");
      expect(timeAgo(sqliteTime)).toBe(timeAgo(iso));
      expect(timeAgo(sqliteTime)).toBe("2h ago");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
