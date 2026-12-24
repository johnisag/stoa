import { describe, expect, it } from "vitest";
import {
  ACTION_KIND_LABELS,
  ENABLE_APPROVAL_NOTE,
  MISSED_POLICY_LABELS,
  MISSED_POLICY_NOTES,
  OVERLAP_NOTE,
  RUN_STATUS_LABELS,
  RUN_STATUS_NOTES,
  SERVER_REQUIRED_NOTE,
  SCHEDULE_KIND_LABELS,
  WEEKDAY_LABELS,
  buildWriteBody,
  browserTimeZone,
  describeCadence,
  describeNextRun,
  describeTarget,
  emptyTaskForm,
  formatInstant,
  formFromSchedule,
  localDateTimeToUtcIso,
  occurrenceStatusLabel,
  utcIsoToLocalParts,
  validateTaskForm,
} from "@/lib/schedule-form";
import {
  SCHEDULE_MISSED_POLICIES,
  SCHEDULE_RUN_STATUSES,
  type ScheduleDefinition,
} from "@/lib/schedule-contract";
import { isValidTimeZone } from "@/lib/schedule-rules";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const FUTURE = "2027-03-01T09:00:00.000Z";

function makeSchedule(
  overrides: Partial<ScheduleDefinition> = {}
): ScheduleDefinition {
  return {
    id: "sched-1",
    name: "Nightly check",
    enabled: true,
    version: 3,
    action: {
      kind: "send_prompt",
      sessionId: "sess-1",
      prompt: "run the check",
    },
    actionHash: "hash",
    schedule: { kind: "daily", hour: 9, minute: 0 },
    recurrence: null,
    timezone: "UTC",
    missedPolicy: "skip",
    nextRunAt: "2026-12-22T09:00:00.000Z",
    lastOccurrenceId: null,
    lastError: null,
    actor: "operator",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

const LOOKUPS = {
  sessionName: (id: string) => (id === "sess-1" ? "api-fixes" : undefined),
  projectName: (id: string) => (id === "proj-1" ? "Stoa" : undefined),
  workflowName: (id: string) => (id === "wf-1" ? "Nightly suite" : undefined),
  agentLabel: (id: string) => (id === "claude" ? "Claude Code" : undefined),
};

describe("status labels and notes", () => {
  it("labels every contract status exactly once, including the twelve precise names", () => {
    expect(Object.keys(RUN_STATUS_LABELS).sort()).toEqual(
      [...SCHEDULE_RUN_STATUSES].sort()
    );
    expect(Object.keys(RUN_STATUS_NOTES).sort()).toEqual(
      [...SCHEDULE_RUN_STATUSES].sort()
    );
    expect(RUN_STATUS_LABELS.skipped_overlap).toBe("Skipped (overlap)");
    expect(RUN_STATUS_LABELS.waiting_approval).toBe("Waiting for approval");
  });

  it("a status this build has no label for reads as its own word — even one named like an inherited property", () => {
    expect(occurrenceStatusLabel("failed")).toBe("Failed");
    expect(occurrenceStatusLabel("paused_by_operator")).toBe(
      "paused_by_operator"
    );
    // A plain object lookup would answer with one of Object's own members.
    expect(occurrenceStatusLabel("constructor")).toBe("constructor");
    expect(occurrenceStatusLabel("toString")).toBe("toString");
    expect(occurrenceStatusLabel("__proto__")).toBe("__proto__");
  });

  it("delivered never reads as finished work; succeeded never reads as tests passed", () => {
    expect(RUN_STATUS_NOTES.delivered).toMatch(/not.*finished|accepted/i);
    expect(RUN_STATUS_NOTES.delivered).toMatch(/accepted/i);
    expect(RUN_STATUS_NOTES.succeeded).toMatch(/tests/i);
    expect(RUN_STATUS_NOTES.completed).toMatch(/assistant response/i);
  });

  it("ships the static explanations", () => {
    expect(SERVER_REQUIRED_NOTE).toMatch(/server must be running/i);
    expect(ENABLE_APPROVAL_NOTE).toMatch(/never bypasses/i);
    expect(ENABLE_APPROVAL_NOTE).toMatch(/approval/i);
    expect(OVERLAP_NOTE).toMatch(/overlap/i);
    expect(MISSED_POLICY_LABELS.skip).toBeTruthy();
    expect(MISSED_POLICY_NOTES.skip).toMatch(/missed/i);
    expect(MISSED_POLICY_NOTES.catchup_once).toMatch(/15 minutes/i);
    expect(SCHEDULE_KIND_LABELS.map((k) => k.value)).toEqual([
      "once",
      "interval",
      "daily",
      "weekly",
    ]);
  });
});

describe("empty form defaults", () => {
  it("defaults to the browser zone, skip policy, paused, and a prompt task", () => {
    const form = emptyTaskForm();
    expect(form.timezone).toBe(browserTimeZone());
    expect(isValidTimeZone(form.timezone)).toBe(true);
    expect(form.missedPolicy).toBe(SCHEDULE_MISSED_POLICIES[0]);
    expect(form.missedPolicy).toBe("skip");
    expect(form.enabled).toBe(false);
    expect(form.kind).toBe("send_prompt");
    expect(form.workflowRevisionMode).toBe("pinned");
    expect(form.scheduleKind).toBe("daily");
  });
});

describe("describeTarget — the target in plain words", () => {
  it("names each of the live kinds and labels a legacy assistant row retired", () => {
    expect(
      describeTarget(
        { kind: "send_prompt", sessionId: "sess-1", prompt: "p" },
        LOOKUPS
      )
    ).toBe("Prompt → api-fixes");
    expect(
      describeTarget(
        { kind: "assistant_turn", conversationId: "conv-1", prompt: "p" },
        LOOKUPS
      )
    ).toBe("Retired assistant task (conv-1)");
    expect(
      describeTarget(
        {
          kind: "create_session",
          projectId: "proj-1",
          agentType: "claude",
          model: null,
          name: "",
          prompt: "p",
        },
        LOOKUPS
      )
    ).toBe("New Claude Code session in Stoa");
    expect(
      describeTarget(
        { kind: "start_workflow", workflowId: "wf-1", revision: 4 },
        LOOKUPS
      )
    ).toBe("Workflow Nightly suite (revision 4)");
    expect(
      describeTarget(
        {
          kind: "start_workflow",
          workflowId: "wf-1",
          revision: "follow_latest",
        },
        LOOKUPS
      )
    ).toBe("Workflow Nightly suite (follows latest)");
  });

  it("falls back to the raw id when a lookup misses", () => {
    expect(
      describeTarget({ kind: "send_prompt", sessionId: "gone", prompt: "p" })
    ).toBe("Prompt → gone");
  });

  it("labels every creatable action kind", () => {
    expect(Object.keys(ACTION_KIND_LABELS).sort()).toEqual([
      "create_session",
      "send_prompt",
      "start_workflow",
    ]);
  });
});

describe("describeCadence and describeNextRun", () => {
  it("renders each schedule kind", () => {
    expect(describeCadence(makeSchedule(), "UTC")).toBe("Daily at 9:00");
    expect(
      describeCadence(
        makeSchedule({
          schedule: { kind: "weekly", weekdays: [1, 5], hour: 8, minute: 5 },
        })
      )
    ).toBe(`Weekly ${WEEKDAY_LABELS[1]}, ${WEEKDAY_LABELS[5]} at 8:05`);
    expect(
      describeCadence(
        makeSchedule({ schedule: { kind: "once", runAt: FUTURE } })
      )
    ).toBe("Once — Mar 1, 09:00");
    expect(
      describeCadence(
        makeSchedule({
          schedule: {
            kind: "interval",
            everyMinutes: 30,
            anchorAt: FUTURE,
          },
        })
      )
    ).toBe("Every 30 minutes");
    expect(
      describeCadence(
        makeSchedule({
          schedule: {
            kind: "interval",
            everyMinutes: 43200,
            anchorAt: FUTURE,
          },
        })
      )
    ).toBe("Every 30 days");
  });

  it("marks a legacy row", () => {
    expect(
      describeCadence(makeSchedule({ schedule: null, recurrence: "hourly" }))
    ).toBe("Legacy hourly cadence");
  });

  it("describes a legacy one-shot without a recurrence as Once", () => {
    expect(
      describeCadence(makeSchedule({ schedule: null, recurrence: null }))
    ).toBe("Once");
  });

  it("next run: formatted, Paused, or No future run", () => {
    expect(describeNextRun(makeSchedule())).toBe("Dec 22, 09:00");
    expect(describeNextRun(makeSchedule({ enabled: false }))).toBe("Paused");
    expect(describeNextRun(makeSchedule({ nextRunAt: null }))).toBe(
      "No future run"
    );
  });
});

describe("formatInstant and local conversions", () => {
  it("formats a UTC instant in the asked zone (host-independent)", () => {
    expect(formatInstant("2026-12-22T09:00:00.000Z", "UTC")).toBe(
      "Dec 22, 09:00"
    );
    expect(formatInstant("2026-12-22T09:00:00.000Z", "America/New_York")).toBe(
      "Dec 22, 04:00"
    );
    expect(formatInstant("not-a-date", "UTC")).toBe("not-a-date");
  });

  it("converts a local date+time to a UTC ISO instant", () => {
    expect(localDateTimeToUtcIso("2027-03-01", "09:00", "UTC")).toBe(
      "2027-03-01T09:00:00.000Z"
    );
    expect(localDateTimeToUtcIso("2027-03-01", "09:00", "Asia/Jerusalem")).toBe(
      "2027-03-01T07:00:00.000Z"
    );
  });

  it("returns null for a DST spring-forward gap", () => {
    // 02:30 does not exist in New York on 2027-03-14.
    expect(
      localDateTimeToUtcIso("2027-03-14", "02:30", "America/New_York")
    ).toBeNull();
  });

  it("round-trips an instant through local parts", () => {
    const parts = utcIsoToLocalParts("2027-03-01T09:00:00.000Z", "UTC");
    expect(parts).toEqual({ date: "2027-03-01", time: "09:00" });
    expect(localDateTimeToUtcIso(parts!.date, parts!.time, "UTC")).toBe(
      "2027-03-01T09:00:00.000Z"
    );
  });
});

describe("validateTaskForm — errors name the field", () => {
  it("accepts a complete prompt task", () => {
    const form = {
      ...emptyTaskForm(),
      name: "Nightly",
      sessionId: "sess-1",
      prompt: "run",
      timezone: "UTC",
    };
    expect(validateTaskForm(form, NOW)).toEqual({});
  });

  it("requires a name within the cap", () => {
    const errors = validateTaskForm({ ...emptyTaskForm(), name: "   " }, NOW);
    expect(errors.name).toMatch(/required/i);
    const long = validateTaskForm(
      { ...emptyTaskForm(), name: "x".repeat(257) },
      NOW
    );
    expect(long.name).toMatch(/256/);
  });

  it("requires the per-kind target", () => {
    const base = {
      ...emptyTaskForm(),
      name: "n",
      prompt: "p",
      timezone: "UTC",
    };
    expect(validateTaskForm(base, NOW).sessionId).toMatch(/session/i);
    expect(
      validateTaskForm({ ...base, kind: "assistant_turn" }, NOW).kind
    ).toMatch(/retired/i);
    expect(
      validateTaskForm({ ...base, kind: "create_session" }, NOW).projectId
    ).toMatch(/project/i);
    expect(
      validateTaskForm({ ...base, kind: "start_workflow" }, NOW).workflowId
    ).toMatch(/workflow/i);
  });

  it("requires a non-empty prompt except for workflow tasks", () => {
    const base = { ...emptyTaskForm(), name: "n", sessionId: "s", prompt: " " };
    expect(validateTaskForm(base, NOW).prompt).toMatch(/required/i);
    expect(
      validateTaskForm(
        { ...base, kind: "start_workflow", workflowId: "wf-1" },
        NOW
      ).prompt
    ).toBeUndefined();
  });

  it("rejects an invalid timezone and names the field", () => {
    const errors = validateTaskForm(
      {
        ...emptyTaskForm(),
        name: "n",
        sessionId: "s",
        prompt: "p",
        timezone: "Mars/Olympus",
      },
      NOW
    );
    expect(errors.timezone).toMatch(/IANA/i);
  });

  it("bounds the interval minutes", () => {
    const mk = (minutes: string) =>
      validateTaskForm(
        {
          ...emptyTaskForm(),
          name: "n",
          sessionId: "s",
          prompt: "p",
          timezone: "UTC",
          scheduleKind: "interval",
          intervalMinutes: minutes,
        },
        NOW
      );
    expect(mk("4").intervalMinutes).toMatch(/5 to 43200/);
    expect(mk("43201").intervalMinutes).toMatch(/5 to 43200/);
    expect(mk("30").intervalMinutes).toBeUndefined();
    expect(mk("43200").intervalMinutes).toBeUndefined();
  });

  it("requires weekly days and a valid time", () => {
    const errors = validateTaskForm(
      {
        ...emptyTaskForm(),
        name: "n",
        sessionId: "s",
        prompt: "p",
        timezone: "UTC",
        scheduleKind: "weekly",
        weeklyDays: [],
        weeklyTime: "25:99",
      },
      NOW
    );
    expect(errors.weeklyDays).toMatch(/at least one/i);
    expect(errors.weeklyTime).toMatch(/HH:mm/);
  });

  it("rejects a past once run and names the date field", () => {
    const errors = validateTaskForm(
      {
        ...emptyTaskForm(),
        name: "n",
        sessionId: "s",
        prompt: "p",
        timezone: "UTC",
        scheduleKind: "once",
        onceDate: "2026-01-01",
        onceTime: "09:00",
      },
      NOW
    );
    expect(errors.onceDate).toMatch(/future/i);
  });

  it("flags a DST-gap once time", () => {
    const errors = validateTaskForm(
      {
        ...emptyTaskForm(),
        name: "n",
        sessionId: "s",
        prompt: "p",
        timezone: "America/New_York",
        scheduleKind: "once",
        onceDate: "2027-03-14",
        onceTime: "02:30",
      },
      NOW
    );
    expect(errors.onceTime).toMatch(/does not exist/i);
  });
});

describe("buildWriteBody — the wire body", () => {
  it("builds a send_prompt task with an explicit enabled/paused choice", () => {
    const enabled = buildWriteBody(
      {
        ...emptyTaskForm(),
        name: "Nightly",
        sessionId: "sess-1",
        prompt: "run",
        timezone: "UTC",
        enabled: true,
      },
      NOW
    );
    expect(enabled.errors).toEqual({});
    expect(enabled.body).toEqual({
      name: "Nightly",
      enabled: true,
      action: { kind: "send_prompt", sessionId: "sess-1", prompt: "run" },
      missedPolicy: "skip",
      schedule: { kind: "daily", hour: 9, minute: 0 },
      timezone: "UTC",
    });
    const paused = buildWriteBody(
      {
        ...emptyTaskForm(),
        name: "Nightly",
        sessionId: "sess-1",
        prompt: "run",
        timezone: "UTC",
        enabled: false,
      },
      NOW
    );
    expect(paused.body?.enabled).toBe(false);
  });

  it("refuses to build an assistant_turn body (retired kind)", () => {
    const { body, errors } = buildWriteBody(
      {
        ...emptyTaskForm(),
        name: "n",
        kind: "assistant_turn",
        prompt: "check",
        timezone: "UTC",
      },
      NOW
    );
    expect(body).toBeNull();
    expect(errors.kind).toMatch(/retired/i);
  });

  it("builds a create_session body; an empty model stays null and the name trims", () => {
    const { body, errors } = buildWriteBody(
      {
        ...emptyTaskForm(),
        name: "n",
        kind: "create_session",
        projectId: "proj-1",
        agentType: "claude",
        model: "",
        sessionName: "  fresh one  ",
        prompt: "go",
        timezone: "UTC",
      },
      NOW
    );
    expect(errors).toEqual({});
    expect(body?.action).toEqual({
      kind: "create_session",
      projectId: "proj-1",
      agentType: "claude",
      model: null,
      name: "fresh one",
      prompt: "go",
    });
  });

  it("builds a start_workflow body pinned by default, follow latest explicitly", () => {
    const pinned = buildWriteBody(
      {
        ...emptyTaskForm(),
        name: "n",
        kind: "start_workflow",
        workflowId: "wf-1",
        workflowRevision: 7,
        timezone: "UTC",
      },
      NOW
    );
    expect(pinned.body?.action).toEqual({
      kind: "start_workflow",
      workflowId: "wf-1",
      revision: 7,
    });
    const follow = buildWriteBody(
      {
        ...formFromSchedule(
          makeSchedule({
            action: { kind: "start_workflow", workflowId: "wf-1", revision: 7 },
            schedule: { kind: "daily", hour: 9, minute: 0 },
            timezone: "UTC",
          })
        ),
        workflowRevisionMode: "follow_latest",
      },
      NOW
    );
    expect(follow.body?.action).toMatchObject({
      kind: "start_workflow",
      revision: "follow_latest",
    });
  });

  it("anchors a new interval at save time and keeps an edited anchor", () => {
    const fresh = buildWriteBody(
      {
        ...emptyTaskForm(),
        name: "n",
        sessionId: "s",
        prompt: "p",
        timezone: "UTC",
        scheduleKind: "interval",
        intervalMinutes: "90",
      },
      NOW
    );
    expect(fresh.body?.schedule).toEqual({
      kind: "interval",
      everyMinutes: 90,
      anchorAt: new Date(NOW).toISOString(),
    });
    const anchor = "2026-12-01T00:00:00.000Z";
    const edited = buildWriteBody(
      {
        ...emptyTaskForm(),
        name: "n",
        sessionId: "s",
        prompt: "p",
        timezone: "UTC",
        scheduleKind: "interval",
        intervalMinutes: "120",
        intervalAnchorAt: anchor,
      },
      NOW
    );
    expect(edited.body?.schedule).toEqual({
      kind: "interval",
      everyMinutes: 120,
      anchorAt: anchor,
    });
  });

  it("omits the cadence for a legacy row so the server keeps it", () => {
    const legacy = formFromSchedule(
      makeSchedule({ schedule: null, recurrence: "daily" })
    );
    const { body, errors } = buildWriteBody(
      { ...legacy, name: "Renamed legacy", timezone: "UTC" },
      NOW
    );
    expect(errors).toEqual({});
    expect(Object.keys(body!)).not.toContain("schedule");
    expect(Object.keys(body!)).not.toContain("recurrence");
    expect(body?.name).toBe("Renamed legacy");
  });

  it("returns null body with field errors when invalid", () => {
    const { body, errors } = buildWriteBody(emptyTaskForm(), NOW);
    expect(body).toBeNull();
    expect(Object.keys(errors).length).toBeGreaterThan(0);
  });
});

describe("formFromSchedule — edit prefill", () => {
  it("prefills kind, schedule, policy and paused state", () => {
    const form = formFromSchedule(
      makeSchedule({
        enabled: false,
        missedPolicy: "catchup_once",
        action: {
          kind: "create_session",
          projectId: "proj-1",
          agentType: "codex",
          model: "gpt-5.5",
          name: "nightly",
          prompt: "sweep",
        },
      })
    );
    expect(form.kind).toBe("create_session");
    expect(form.projectId).toBe("proj-1");
    expect(form.agentType).toBe("codex");
    expect(form.model).toBe("gpt-5.5");
    expect(form.sessionName).toBe("nightly");
    expect(form.prompt).toBe("sweep");
    expect(form.enabled).toBe(false);
    expect(form.missedPolicy).toBe("catchup_once");
    expect(form.dailyTime).toBe("09:00");
    expect(form.timezone).toBe("UTC");
    expect(form.legacyRecurrence).toBeNull();
  });

  it("prefills a weekly rule and a once rule in the definition zone", () => {
    const weekly = formFromSchedule(
      makeSchedule({
        schedule: { kind: "weekly", weekdays: [3, 7], hour: 20, minute: 30 },
        timezone: "UTC",
      })
    );
    expect(weekly.scheduleKind).toBe("weekly");
    expect(weekly.weeklyDays).toEqual([3, 7]);
    expect(weekly.weeklyTime).toBe("20:30");

    const once = formFromSchedule(
      makeSchedule({
        schedule: { kind: "once", runAt: "2027-06-01T10:30:00.000Z" },
        timezone: "UTC",
      })
    );
    expect(once.scheduleKind).toBe("once");
    expect(once.onceDate).toBe("2027-06-01");
    expect(once.onceTime).toBe("10:30");
  });

  it("marks a legacy recurrence row", () => {
    const form = formFromSchedule(
      makeSchedule({ schedule: null, recurrence: "weekly" })
    );
    expect(form.legacyRecurrence).toBe("weekly");
  });

  it("prefills a legacy one-shot without a rule or recurrence from nextRunAt", () => {
    const form = formFromSchedule(
      makeSchedule({
        schedule: null,
        recurrence: null,
        timezone: "UTC",
        nextRunAt: "2027-06-01T10:30:00.000Z",
      })
    );
    expect(form.scheduleKind).toBe("once");
    expect(form.onceDate).toBe("2027-06-01");
    expect(form.onceTime).toBe("10:30");
  });

  it("keeps a follow-latest workflow policy and a pinned revision", () => {
    const follow = formFromSchedule(
      makeSchedule({
        action: {
          kind: "start_workflow",
          workflowId: "wf-1",
          revision: "follow_latest",
        },
      })
    );
    expect(follow.workflowRevisionMode).toBe("follow_latest");
    const pinned = formFromSchedule(
      makeSchedule({
        action: { kind: "start_workflow", workflowId: "wf-1", revision: 2 },
      })
    );
    expect(pinned.workflowRevisionMode).toBe("pinned");
    expect(pinned.workflowRevision).toBe(2);
  });
});
