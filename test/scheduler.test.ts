/**
 * Scheduler — the service layer over a real in-memory SQLite (real schema +
 * migrations + queries, the `db` proxy mocked) plus the pure cadence helpers.
 * Locks: create (once + recurring) with session validation, the first-run-time
 * computation, and enable/disable + delete (including internal-target hiding).
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { internalSessionProfile } from "./internal-session-fixture";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => state.db,
    get db() {
      return state.db;
    },
  };
});

import {
  createSchedule,
  getSchedule,
  setScheduleEnabled,
  deleteSchedule,
  computeFirstRunAt,
  computeNextRunAfterFire,
  validateSchedulePrompt,
  normalizeScheduleName,
  normalizeRunAt,
  ScheduleValidationError,
  SCHEDULE_PROMPT_MAX_LENGTH,
  SCHEDULE_NAME_MAX_LENGTH,
  SCHEDULE_MAX_PER_SESSION,
} from "@/lib/scheduler";

function db() {
  return state.db as InstanceType<typeof Database>;
}
function addSession(id: string, role = "interactive") {
  const profile = role === "interactive" ? null : internalSessionProfile(role);
  db()
    .prepare(
      `INSERT INTO sessions
       (id, name, session_role, launch_profile_json, launch_profile_hash)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      id,
      id,
      role,
      profile?.profileJson ?? null,
      profile?.profileHash ?? null
    );
}

const HOUR = 3_600_000;
const T0 = Date.parse("2026-06-27T12:00:00.000Z");

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().prepare("DELETE FROM schedules").run();
  db().prepare("DELETE FROM sessions").run();
  addSession("sess-1");
});

describe("pure helpers", () => {
  it("validateSchedulePrompt rejects empty/non-string/over-long", () => {
    expect(() => validateSchedulePrompt("")).toThrow(ScheduleValidationError);
    expect(() => validateSchedulePrompt(5)).toThrow(ScheduleValidationError);
    expect(() =>
      validateSchedulePrompt("x".repeat(SCHEDULE_PROMPT_MAX_LENGTH + 1))
    ).toThrow(/exceeds/);
    expect(validateSchedulePrompt("  hi  ")).toBe("hi");
  });

  it("normalizeScheduleName: null → empty, non-string throws, over-long throws", () => {
    expect(normalizeScheduleName(null)).toBe("");
    expect(normalizeScheduleName(undefined)).toBe("");
    expect(normalizeScheduleName("  nightly  ")).toBe("nightly");
    expect(() => normalizeScheduleName(5)).toThrow(ScheduleValidationError);
    expect(() =>
      normalizeScheduleName("x".repeat(SCHEDULE_NAME_MAX_LENGTH + 1))
    ).toThrow(/exceeds/);
  });

  it("normalizeRunAt parses ISO, rejects garbage/non-string, allows null", () => {
    expect(normalizeRunAt(null)).toBeNull();
    expect(normalizeRunAt("")).toBeNull();
    expect(normalizeRunAt("2026-06-27T12:00:00Z")).toBe(
      "2026-06-27T12:00:00.000Z"
    );
    expect(() => normalizeRunAt("not a date")).toThrow(/valid date/);
    expect(() => normalizeRunAt(5)).toThrow(ScheduleValidationError); // non-string
  });

  it("computeFirstRunAt: future runAt wins; no-runAt recurring = now+interval, once = now", () => {
    // A FUTURE explicit runAt is used verbatim (recurring or one-shot).
    expect(computeFirstRunAt("daily", "2026-12-01T00:00:00.000Z", T0)).toBe(
      "2026-12-01T00:00:00.000Z"
    );
    expect(computeFirstRunAt(null, "2026-12-01T00:00:00.000Z", T0)).toBe(
      "2026-12-01T00:00:00.000Z"
    );
    // No runAt: recurring fires one interval out; one-shot fires now.
    expect(computeFirstRunAt("hourly", null, T0)).toBe(
      new Date(T0 + HOUR).toISOString()
    );
    expect(computeFirstRunAt(null, null, T0)).toBe(new Date(T0).toISOString());
  });

  it("computeFirstRunAt: a PAST runAt advances a recurring to its next grid slot, but fires a one-shot ASAP", () => {
    const pastNine = "2026-06-27T09:00:00.000Z"; // 3h before T0 (12:00)
    // Recurring "daily" anchored at a past 09:00 → next fire is tomorrow 09:00,
    // NOT immediately on create.
    expect(computeFirstRunAt("daily", pastNine, T0)).toBe(
      new Date(Date.parse(pastNine) + 86_400_000).toISOString()
    );
    // A one-shot with a past runAt is "run once, now" → used verbatim (due ASAP).
    expect(computeFirstRunAt(null, pastNine, T0)).toBe(pastNine);
  });

  it("computeNextRunAfterFire: once → null (stop); recurring → next occurrence", () => {
    expect(
      computeNextRunAfterFire(null, new Date(T0).toISOString(), T0)
    ).toBeNull();
    expect(
      computeNextRunAfterFire("hourly", new Date(T0).toISOString(), T0)
    ).toBe(new Date(T0 + HOUR).toISOString());
  });
});

describe("createSchedule", () => {
  it("creates a one-shot with an explicit runAt", () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "run the tests",
      runAt: "2026-06-28T02:00:00Z",
      name: "nightly",
      nowMs: T0,
    });
    expect(s.id).toBeTruthy();
    expect(s.session_id).toBe("sess-1");
    expect(s.prompt).toBe("run the tests");
    expect(s.recurrence).toBeNull();
    expect(s.next_run_at).toBe("2026-06-28T02:00:00.000Z");
    expect(s.enabled).toBe(1);
  });

  it("creates a recurring schedule firing one interval out by default", () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "daily summary",
      recurrence: "daily",
      nowMs: T0,
    });
    expect(s.recurrence).toBe("daily");
    expect(s.next_run_at).toBe(new Date(T0 + 86_400_000).toISOString());
  });

  it("rejects an unknown session, a missing sessionId, and a missing prompt", () => {
    expect(() => createSchedule({ sessionId: "ghost", prompt: "p" })).toThrow(
      /no session with id/
    );
    expect(() => createSchedule({ sessionId: "", prompt: "p" })).toThrow(
      /sessionId is required/
    );
    expect(() => createSchedule({ sessionId: "sess-1", prompt: "" })).toThrow(
      /prompt is required/
    );
  });

  it("rejects internal and future-role target sessions", () => {
    addSession("internal", "fleet_supervisor");
    addSession("future", "future_internal_role");

    for (const sessionId of ["internal", "future"]) {
      expect(() =>
        createSchedule({ sessionId, prompt: "must not run" })
      ).toThrow(/no session with id/);
    }
  });

  it("caps the number of enabled schedules per session", () => {
    const createdIds: string[] = [];
    for (let i = 0; i < SCHEDULE_MAX_PER_SESSION; i++) {
      createdIds.push(
        createSchedule({ sessionId: "sess-1", prompt: `p${i}`, nowMs: T0 }).id
      );
    }
    expect(() =>
      createSchedule({ sessionId: "sess-1", prompt: "one too many" })
    ).toThrow(/too many active schedules/);
    // A disabled schedule frees a slot (only ENABLED ones count).
    setScheduleEnabled(createdIds[0], false);
    expect(() =>
      createSchedule({ sessionId: "sess-1", prompt: "now there's room" })
    ).not.toThrow();
  });
});

describe("get / enable / delete", () => {
  it("hides a legacy internal-target schedule from get/enable/delete", () => {
    addSession("internal", "fleet_supervisor");
    db()
      .prepare(
        `INSERT INTO schedules
          (id, name, session_id, prompt, recurrence, next_run_at, enabled)
         VALUES ('legacy-internal', '', 'internal', 'secret', NULL, ?, 1)`
      )
      .run(new Date(T0).toISOString());

    expect(getSchedule("legacy-internal")).toBeNull();
    // An enable attempt returns null and still disables the internal-target row.
    expect(setScheduleEnabled("legacy-internal", true)).toBeNull();
    expect(
      db()
        .prepare("SELECT enabled FROM schedules WHERE id = 'legacy-internal'")
        .get()
    ).toEqual({ enabled: 0 });
    expect(deleteSchedule("legacy-internal")).toBe(false);
  });

  it("enable/disable round-trips and delete removes", () => {
    const s = createSchedule({
      sessionId: "sess-1",
      prompt: "p",
      recurrence: "daily",
      nowMs: T0,
    });
    expect(setScheduleEnabled(s.id, false)?.enabled).toBe(0);
    expect(setScheduleEnabled(s.id, true)?.enabled).toBe(1);
    expect(setScheduleEnabled("nope", true)).toBeNull();
    expect(deleteSchedule(s.id)).toBe(true);
    expect(getSchedule(s.id)).toBeNull();
    expect(deleteSchedule(s.id)).toBe(false);
  });
});
