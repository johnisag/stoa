/**
 * Command Stoa scheduled-task actions: the fail-closed validator matrix
 * (lib/command/actions.ts — the schedule kinds a proposal may carry), the
 * planner-prompt teaching lock (lib/command/plan.ts) and the context-catalog
 * import lock. The executors, previews and propose path were removed with the
 * My Stoa assistant backend; the schedule API routes own task writes now.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  validateProposal,
  describeProposal,
  type CommandProposal,
} from "@/lib/command/actions";
import { buildCommandPrompt } from "@/lib/command/plan";
import { SCHEDULE_PROMPT_MAX_CHARS } from "@/lib/schedule-contract";

const PROJECT = {
  id: "proj_test",
  name: "the-grid",
  working_directory: "~/work/the-grid",
  default_model: "sonnet" as string | null,
};

const HOUR = 3_600_000;
function futureIso(): string {
  return new Date(Date.now() + HOUR).toISOString();
}

const CREATE_BASE: Record<string, unknown> = {
  name: "Nightly tests",
  action: { kind: "send_prompt", sessionId: "sess-1", prompt: "run tests" },
  schedule: { kind: "once", runAt: futureIso() },
};

function validated(
  action: string,
  params: Record<string, unknown>
): CommandProposal {
  const res = validateProposal({ action, params });
  if (!res.ok) throw new Error(`fixture invalid: ${res.reason}`);
  return res.proposal;
}

// ─── validator matrix (pure) ──────────────────────────────────────────────────

describe("validateProposal — scheduled-task matrix", () => {
  it("accepts the minimal valid shape of each action", () => {
    expect(
      validateProposal({ action: "create_schedule", params: CREATE_BASE }).ok
    ).toBe(true);
    expect(
      validateProposal({
        action: "edit_schedule",
        params: {
          scheduleId: "t-1",
          expectedVersion: 2,
          patch: { name: "Renamed" },
        },
      }).ok
    ).toBe(true);
    for (const action of ["pause_schedule", "resume_schedule"]) {
      expect(
        validateProposal({
          action,
          params: { scheduleId: "t-1", expectedVersion: 1 },
        }).ok
      ).toBe(true);
    }
    expect(
      validateProposal({
        action: "run_schedule_now",
        params: { scheduleId: "t-1", expectedVersion: 1, idempotencyKey: "k" },
      }).ok
    ).toBe(true);
    expect(
      validateProposal({
        action: "run_schedule_now",
        params: { scheduleId: "t-1", expectedVersion: 1 },
      }).ok
    ).toBe(true);
    // The legacy recurrence keyword replaces the rule.
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, schedule: undefined, recurrence: "daily" },
      }).ok
    ).toBe(true);
  });

  it("accepts tasks as an open_view target and still rejects unknown views", () => {
    const res = validateProposal({
      action: "open_view",
      params: { view: "tasks" },
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.proposal.action === "open_view") {
      expect(res.proposal.params.view).toBe("tasks");
    }
    expect(
      validateProposal({ action: "open_view", params: { view: "nope" } }).ok
    ).toBe(false);
  });

  it("rejects an enabled key on create and inside a patch (MY-024)", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, enabled: true },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "edit_schedule",
        params: {
          scheduleId: "t-1",
          expectedVersion: 1,
          patch: { name: "x", enabled: true },
        },
      }).ok
    ).toBe(false);
    // And a version key never rides in a patch (MY-021).
    expect(
      validateProposal({
        action: "edit_schedule",
        params: {
          scheduleId: "t-1",
          expectedVersion: 1,
          patch: { name: "x", version: 9 },
        },
      }).ok
    ).toBe(false);
  });

  it("rejects a non-integer or sub-1 expectedVersion on every id-bound action", () => {
    const actions = [
      ["edit_schedule", { scheduleId: "t", patch: { name: "x" } }],
      ["pause_schedule", {}],
      ["resume_schedule", {}],
      ["run_schedule_now", {}],
    ] as const;
    for (const [action, extra] of actions) {
      for (const expectedVersion of [0, -1, 1.5, "2", null, undefined]) {
        expect(
          validateProposal({
            action,
            params: { scheduleId: "t", expectedVersion, ...extra },
          }).ok
        ).toBe(false);
      }
    }
  });

  it("rejects an empty patch and a missing patch object", () => {
    expect(
      validateProposal({
        action: "edit_schedule",
        params: { scheduleId: "t", expectedVersion: 1, patch: {} },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "edit_schedule",
        params: { scheduleId: "t", expectedVersion: 1 },
      }).ok
    ).toBe(false);
  });

  it("rejects a bad task action kind and its bad fields", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, action: { kind: "delete_session" } },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, action: "send_prompt" },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          action: { kind: "send_prompt", sessionId: "s", prompt: "  " },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          action: {
            kind: "start_workflow",
            workflowId: "wf",
            revision: "latest",
          },
        },
      }).ok
    ).toBe(false);
  });

  it("rejects a bad rule shape, a past runAt, and a daily rule without a zone", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, schedule: { kind: "yearly" } },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          schedule: { kind: "daily", hour: 24, minute: 0 },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          schedule: {
            kind: "once",
            runAt: new Date(Date.now() - HOUR).toISOString(),
          },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          schedule: { kind: "daily", hour: 9, minute: 0 },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          schedule: { kind: "daily", hour: 9, minute: 0 },
          timezone: "Europe/Athens",
        },
      }).ok
    ).toBe(true);
  });

  it("demands exactly one of schedule or recurrence, with a known keyword", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { name: "t", action: CREATE_BASE.action },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          recurrence: "hourly",
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, schedule: undefined, recurrence: "minutely" },
      }).ok
    ).toBe(false);
  });

  it("rejects an oversized prompt but keeps one at the cap", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          action: {
            kind: "send_prompt",
            sessionId: "s",
            prompt: "x".repeat(SCHEDULE_PROMPT_MAX_CHARS + 1),
          },
        },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: {
          ...CREATE_BASE,
          action: {
            kind: "send_prompt",
            sessionId: "s",
            prompt: "x".repeat(SCHEDULE_PROMPT_MAX_CHARS),
          },
        },
      }).ok
    ).toBe(true);
  });

  it("strips control bytes from free text and rejects empty-after-strip text", () => {
    const NUL = String.fromCharCode(0);
    const stripped = validateProposal({
      action: "create_schedule",
      params: { ...CREATE_BASE, name: `Night${NUL}ly` },
    });
    expect(stripped.ok).toBe(true);
    if (stripped.ok && stripped.proposal.action === "create_schedule") {
      expect(stripped.proposal.params.name).toBe("Nightly");
    }
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, name: `${NUL} ${NUL}` },
      }).ok
    ).toBe(false);
    const prompt = validateProposal({
      action: "create_schedule",
      params: {
        ...CREATE_BASE,
        action: {
          kind: "send_prompt",
          sessionId: "s",
          prompt: `run${NUL}tests`,
        },
      },
    });
    expect(prompt.ok).toBe(true);
    if (prompt.ok && prompt.proposal.action === "create_schedule") {
      const action = prompt.proposal.params.action;
      if (action.kind === "send_prompt") expect(action.prompt).toBe("runtests");
    }
  });

  it("clamps a task create_session model to the static catalog", () => {
    const res = validateProposal({
      action: "create_schedule",
      params: {
        ...CREATE_BASE,
        action: {
          kind: "create_session",
          projectId: PROJECT.id,
          agentType: "claude",
          model: "not-a-real-model",
          name: "x",
          prompt: "go",
        },
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.proposal.action === "create_schedule") {
      const action = res.proposal.params.action;
      if (action.kind === "create_session") expect(action.model).toBeNull();
    }
  });

  it("rejects a bad missedPolicy and an unknown task id shape", () => {
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, missedPolicy: "retry_all" },
      }).ok
    ).toBe(false);
    expect(
      validateProposal({
        action: "create_schedule",
        params: { ...CREATE_BASE, missedPolicy: "catchup_once" },
      }).ok
    ).toBe(true);
    for (const params of [
      { scheduleId: "  ", expectedVersion: 1 },
      { expectedVersion: 1 },
    ]) {
      expect(validateProposal({ action: "pause_schedule", params }).ok).toBe(
        false
      );
    }
  });

  it("describes each action naming the task", () => {
    const create = describeProposal(
      validated("create_schedule", CREATE_BASE),
      ""
    );
    expect(create).toContain("Nightly tests");
    expect(create).toContain("paused");
    const edit = describeProposal(
      validated("edit_schedule", {
        scheduleId: "t-1",
        expectedVersion: 2,
        patch: { name: "x" },
      }),
      "Nightly tests"
    );
    expect(edit).toContain("Nightly tests");
    expect(edit).toContain("2");
    const resume = describeProposal(
      validated("resume_schedule", { scheduleId: "t-1", expectedVersion: 3 }),
      "Nightly tests"
    );
    expect(resume).toContain("Enable");
    expect(resume).toContain("3");
    expect(
      describeProposal(
        validated("pause_schedule", { scheduleId: "t-1", expectedVersion: 1 }),
        "Nightly tests"
      )
    ).toContain("Pause");
    expect(
      describeProposal(
        validated("run_schedule_now", {
          scheduleId: "t-1",
          expectedVersion: 1,
        }),
        "Nightly tests"
      )
    ).toContain("once now");
  });
});

describe("buildCommandPrompt — the scheduled-task actions are taught", () => {
  it("names all five actions, the tasks view, and the id rules", () => {
    const prompt = buildCommandPrompt({
      context: "ctx",
      projects: [
        { id: "p1", name: "P", directory: "~/p", agentType: "claude" },
      ],
      message: "m",
    });
    for (const action of [
      "create_schedule",
      "edit_schedule",
      "pause_schedule",
      "resume_schedule",
      "run_schedule_now",
    ]) {
      expect(prompt).toContain(action);
    }
    expect(prompt).toContain('"tasks"');
    expect(prompt).toContain("SCHEDULED TASKS");
    expect(prompt).toContain("SAVED WORKFLOWS");
    expect(prompt).toContain("follow_latest");
    expect(prompt).toContain("starts paused");
    expect(prompt).toContain("never invent");
  });
});

// ─── the context-catalog import lock ─────────────────────────────────────────

describe("context-catalog import lock", () => {
  it("imports nothing that imports the assistant (no cycle through propose)", () => {
    const src = readFileSync(
      join(process.cwd(), "lib", "command", "context-catalog.ts"),
      "utf8"
    );
    expect(src).not.toMatch(/from "@\/lib\/assistant\//);
    expect(src).not.toMatch(/from "@\/lib\/schedule-service"/);
    expect(src).not.toMatch(/from "@\/lib\/schedule-targets"/);
    expect(src).not.toMatch(/from "\.\.\/assistant\//);
  });
});
