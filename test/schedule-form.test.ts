/**
 * Pure form + shared validation helpers for Durable Tasks:
 * two action kinds, four schedule rule kinds, no auto-approve toggle, no legacy
 * recurrence or action aliases.
 */
import { describe, expect, it } from "vitest";
import {
  ACTION_KIND_LABELS,
  AUTO_APPROVE_OFF_NOTE,
  OCCURRENCE_STATUS_LABELS,
  OVERLAP_NOTE,
  SCHEDULE_KIND_LABELS,
  SERVER_REQUIRED_NOTE,
  buildTaskWriteBody,
  describeCadence,
  describeNextRun,
  describeTarget,
  emptyTaskForm,
  formFromTask,
  localDateTimeToUtcIso,
  occurrenceStatusLabel,
  occurrenceStatusNote,
  utcIsoToLocalParts,
  validateTaskForm,
  type TaskFormState,
} from "@/lib/schedule-form";
import {
  SESSION_AGENT_IDS,
  TASK_ACTION_KINDS,
  TASK_OCCURRENCE_STATUSES,
  TASK_SESSION_NAME_MAX_CHARS,
  type TaskDefinition,
} from "@/lib/schedule-contract";
import {
  parseTaskCreate,
  parseTaskPatch,
  validateTaskAction,
} from "@/lib/schedule-validation";

const NOW = Date.parse("2026-06-10T12:00:00.000Z");

function baseForm(overrides: Partial<TaskFormState> = {}): TaskFormState {
  return {
    ...emptyTaskForm("UTC"),
    sessionId: "sess-1",
    prompt: "hello world",
    timezone: "UTC",
    ...overrides,
  };
}

describe("two action kinds and four schedule rules", () => {
  it("exposes exactly queue_prompt/create_session and once/interval/daily/weekly, and 9 agents (never shell)", () => {
    expect([...TASK_ACTION_KINDS]).toEqual(["queue_prompt", "create_session"]);
    expect(Object.keys(ACTION_KIND_LABELS).sort()).toEqual([
      "create_session",
      "queue_prompt",
    ]);
    expect(SCHEDULE_KIND_LABELS.map((k) => k.value)).toEqual([
      "once",
      "interval",
      "daily",
      "weekly",
    ]);
    expect(SESSION_AGENT_IDS).toHaveLength(9);
    expect(SESSION_AGENT_IDS).not.toContain("shell");
  });

  it("builds valid write bodies for all four schedule kinds in queue_prompt", () => {
    const once = buildTaskWriteBody(
      baseForm({
        scheduleKind: "once",
        onceDate: "2026-06-12",
        onceTime: "09:30",
      }),
      NOW
    );
    expect(once.errors).toEqual({});
    expect(once.body?.schedule).toEqual({
      kind: "once",
      runAt: "2026-06-12T09:30:00.000Z",
    });
    expect(once.body?.action).toEqual({
      kind: "queue_prompt",
      sessionId: "sess-1",
      prompt: "hello world",
    });
    expect(once.body).not.toHaveProperty("autoApprove");
    expect(once.body).not.toHaveProperty("recurrence");

    const interval = buildTaskWriteBody(
      baseForm({ scheduleKind: "interval", intervalMinutes: "45" }),
      NOW
    );
    expect(interval.errors).toEqual({});
    expect(interval.body?.schedule).toMatchObject({
      kind: "interval",
      everyMinutes: 45,
    });

    const daily = buildTaskWriteBody(
      baseForm({
        scheduleKind: "daily",
        dailyTime: "07:05",
        timezone: "Europe/Athens",
      }),
      NOW
    );
    expect(daily.errors).toEqual({});
    expect(daily.body?.schedule).toEqual({
      kind: "daily",
      hour: 7,
      minute: 5,
    });
    expect(daily.body?.timezone).toBe("Europe/Athens");

    const weekly = buildTaskWriteBody(
      baseForm({
        scheduleKind: "weekly",
        weeklyDays: [5, 1, 3, 1],
        weeklyTime: "18:20",
        timezone: "UTC",
      }),
      NOW
    );
    expect(weekly.errors).toEqual({});
    expect(weekly.body?.schedule).toEqual({
      kind: "weekly",
      weekdays: [1, 3, 5],
      hour: 18,
      minute: 20,
    });
  });

  it("validates boundary cases per rule kind (past once, DST gap, interval min/max, bad time, empty weekdays, bad IANA zone)", () => {
    expect(
      validateTaskForm(
        baseForm({
          scheduleKind: "once",
          onceDate: "2026-06-01",
          onceTime: "09:00",
        }),
        NOW
      ).onceDate
    ).toMatch(/future/i);

    // 2026-03-29 03:30 does not exist in Europe/Athens (spring forward 03:00 -> 04:00).
    const dstGap = validateTaskForm(
      baseForm({
        scheduleKind: "once",
        onceDate: "2026-03-29",
        onceTime: "03:30",
        timezone: "Europe/Athens",
      }),
      Date.parse("2026-03-01T00:00:00.000Z")
    );
    expect(dstGap.onceTime).toMatch(/DST gap/i);

    expect(
      validateTaskForm(
        baseForm({ scheduleKind: "interval", intervalMinutes: "4" }),
        NOW
      ).intervalMinutes
    ).toBeTruthy();
    expect(
      validateTaskForm(
        baseForm({ scheduleKind: "interval", intervalMinutes: "43201" }),
        NOW
      ).intervalMinutes
    ).toBeTruthy();
    expect(
      validateTaskForm(
        baseForm({ scheduleKind: "daily", dailyTime: "24:00" }),
        NOW
      ).dailyTime
    ).toBeTruthy();
    expect(
      validateTaskForm(
        baseForm({ scheduleKind: "weekly", weeklyDays: [] }),
        NOW
      ).weeklyDays
    ).toBeTruthy();
    expect(
      validateTaskForm(baseForm({ timezone: "Mars/Olympus" }), NOW).timezone
    ).toBeTruthy();
  });

  it("validates both target shapes and rejects unknown kinds/fields via shared validator", () => {
    // queue_prompt requires sessionId and non-empty prompt.
    expect(
      validateTaskForm(baseForm({ sessionId: " " }), NOW).sessionId
    ).toBeTruthy();
    expect(
      validateTaskForm(baseForm({ prompt: "   " }), NOW).prompt
    ).toBeTruthy();

    const csForm = baseForm({
      kind: "create_session",
      projectId: "proj-1",
      agentType: "codex",
      model: "gpt-5-codex",
      sessionName: "Codex worker",
      prompt: "build it",
    });
    const { body, errors } = buildTaskWriteBody(csForm, NOW);
    expect(errors).toEqual({});
    expect(body?.action).toMatchObject({
      kind: "create_session",
      projectId: "proj-1",
      agentType: "codex",
      name: "Codex worker",
      prompt: "build it",
    });
    expect(body).not.toHaveProperty("autoApprove");

    expect(
      validateTaskForm(baseForm({ kind: "create_session", projectId: "" }), NOW)
        .projectId
    ).toBeTruthy();
    expect(
      validateTaskForm(
        baseForm({
          kind: "create_session",
          projectId: "p1",
          agentType: "shell" as never,
        }),
        NOW
      ).agentType
    ).toBeTruthy();

    // Model safety: unsafe characters rejected; foreign static model dropped to null.
    expect(
      validateTaskAction({
        kind: "create_session",
        projectId: "p1",
        agentType: "claude",
        model: "bad;model",
        prompt: "x",
      }).ok
    ).toBe(false);
    const foreignModel = validateTaskAction({
      kind: "create_session",
      projectId: "p1",
      agentType: "claude",
      model: "totally-made-up-model",
      prompt: "x",
    });
    expect(foreignModel.ok).toBe(true);
    if (foreignModel.ok && foreignModel.value.kind === "create_session") {
      expect(foreignModel.value.model).toBeNull();
    }

    for (const kind of ["send_prompt", "assistant_turn", "start_workflow"]) {
      const r = validateTaskAction({ kind, sessionId: "s1", prompt: "x" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("queue_prompt");
    }

    const create = parseTaskCreate(
      {
        name: "ok",
        action: { kind: "queue_prompt", sessionId: "s1", prompt: "x" },
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: "UTC",
      },
      NOW
    );
    expect(create.ok).toBe(true);
    if (create.ok) {
      const patched = parseTaskPatch(
        create.value,
        {
          action: {
            kind: "queue_prompt",
            sessionId: "s1",
            prompt: "x",
            autoApprove: true,
          },
        },
        NOW
      );
      expect(patched.ok).toBe(false);
    }

    // daily/weekly require a valid IANA timezone on the wire.
    expect(
      parseTaskCreate(
        {
          action: { kind: "queue_prompt", sessionId: "s1", prompt: "x" },
          schedule: { kind: "weekly", weekdays: [1], hour: 9, minute: 0 },
          timezone: "UTC+3",
        },
        NOW
      ).ok
    ).toBe(false);
  });

  it("formFromTask round-trips both actions and four schedules, and plain-words helpers render cleanly", () => {
    const forms = [
      baseForm({
        scheduleKind: "once",
        onceDate: "2026-06-15",
        onceTime: "10:00",
      }),
      baseForm({ scheduleKind: "interval", intervalMinutes: "90" }),
      baseForm({ scheduleKind: "daily", dailyTime: "08:45", timezone: "UTC" }),
      baseForm({
        scheduleKind: "weekly",
        weeklyDays: [2, 4],
        weeklyTime: "16:10",
      }),
    ];
    for (const f of forms) {
      const { body } = buildTaskWriteBody(f, NOW);
      expect(body).not.toBeNull();
      const def: TaskDefinition = {
        id: "task-1",
        name: body!.name ?? "",
        enabled: body!.enabled ?? true,
        version: 1,
        action: body!.action,
        actionHash: "h",
        schedule: body!.schedule,
        timezone: body!.timezone ?? null,
        missedPolicy: body!.missedPolicy ?? "skip",
        nextRunAt: "2026-06-11T08:45:00.000Z",
        lastRunAt: null,
        lastOccurrenceId: null,
        lastOccurrenceStatus: null,
        lastError: null,
        createdAt: "2026-06-10T00:00:00.000Z",
        updatedAt: "2026-06-10T00:00:00.000Z",
      };
      const back = formFromTask(def);
      const rebuilt = buildTaskWriteBody(back, NOW);
      expect(rebuilt.errors).toEqual({});
      expect(rebuilt.body?.action).toEqual(def.action);
      expect(rebuilt.body?.schedule.kind).toBe(def.schedule.kind);
      if (
        def.schedule.kind === "weekly" &&
        rebuilt.body?.schedule.kind === "weekly"
      ) {
        expect(rebuilt.body.schedule.weekdays).toEqual(def.schedule.weekdays);
      }
      expect(describeTarget(def.action)).toContain("Prompt");
      expect(describeCadence(def).length).toBeGreaterThan(3);
      expect(describeNextRun(def)).not.toBe("");
      expect(describeNextRun({ ...def, enabled: false })).toBe("Paused");
    }

    const csBody = buildTaskWriteBody(
      baseForm({
        kind: "create_session",
        projectId: "p9",
        agentType: "kimi",
        prompt: "run",
        name: "CS",
      }),
      NOW
    ).body!;
    expect(
      describeTarget(csBody.action, {
        sessionName: () => undefined,
        projectName: (id) => (id === "p9" ? "Stoa" : undefined),
        agentLabel: (id) => (id === "kimi" ? "Kimi Code" : undefined),
      })
    ).toBe("New Kimi Code session in Stoa");

    for (const status of TASK_OCCURRENCE_STATUSES) {
      expect(OCCURRENCE_STATUS_LABELS[status]).toBeTruthy();
      expect(occurrenceStatusLabel(status)).toBeTruthy();
      expect(typeof occurrenceStatusNote(status)).toBe("string");
    }
    expect(occurrenceStatusLabel("delivered")).toContain("queue");
    expect(AUTO_APPROVE_OFF_NOTE).toMatch(/auto-approve/i);
    expect(AUTO_APPROVE_OFF_NOTE).toContain("approval_mode: prompt");
    expect(SERVER_REQUIRED_NOTE).toMatch(/server is running/i);
    expect(OVERLAP_NOTE).toMatch(/skipped/i);
    expect(TASK_SESSION_NAME_MAX_CHARS).toBe(80);
    void describeNextRun;
  });

  it("localDateTimeToUtcIso / utcIsoToLocalParts respect IANA timezone offsets", () => {
    const iso = localDateTimeToUtcIso("2026-06-10", "09:00", "Europe/Athens");
    expect(iso).toBe("2026-06-10T06:00:00.000Z");
    expect(utcIsoToLocalParts(iso!, "Europe/Athens")).toEqual({
      date: "2026-06-10",
      time: "09:00",
    });
    expect(localDateTimeToUtcIso("2026-06-10", "99:99", "UTC")).toBeNull();
  });
});
