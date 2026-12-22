/**
 * V3 schedule rules (SCH-001/002/003, docs/v3 §6.3/§7.1/§10): pure validation,
 * wall-clock next-run math, both DST transitions in three zones, leap-day and
 * boundary rollovers. Every expected instant is fixed or derived from Intl —
 * none depends on the host timezone, so the suite is green with TZ unset on
 * any OS.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import {
  INTERVAL_MAX_MINUTES,
  INTERVAL_MIN_MINUTES,
  isValidTimeZone,
  nextRunAt,
  resolveWallClock,
  validateScheduleRule,
  type StoaSchedule,
} from "@/lib/schedule-rules";

const NOW = Date.parse("2027-01-01T00:00:00.000Z");

/** Live-Intl wall clock of an instant in a zone — the test's independent oracle. */
function zoneWall(timeZone: string, ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

describe("validateScheduleRule", () => {
  it("accepts and normalizes every shape", () => {
    expect(
      validateScheduleRule({ kind: "once", runAt: "2027-01-01T09:00Z" }, NOW)
    ).toEqual({
      ok: true,
      rule: { kind: "once", runAt: "2027-01-01T09:00:00.000Z" },
    });
    // Offsets convert to one persisted UTC form; equal instants serialize equal.
    const viaOffset = validateScheduleRule(
      { kind: "once", runAt: "2027-03-14T11:00:00+02:00" },
      NOW
    );
    const viaZ = validateScheduleRule(
      { kind: "once", runAt: "2027-03-14T09:00:00.000Z" },
      NOW
    );
    expect(viaOffset).toEqual(viaZ);
    // Date-only parses as UTC midnight (ES spec).
    expect(
      validateScheduleRule({ kind: "once", runAt: "2027-03-14" }, NOW)
    ).toEqual({
      ok: true,
      rule: { kind: "once", runAt: "2027-03-14T00:00:00.000Z" },
    });
    expect(
      validateScheduleRule(
        {
          kind: "interval",
          everyMinutes: INTERVAL_MAX_MINUTES,
          anchorAt: "2020-06-01T00:00:00Z",
        },
        NOW
      )
    ).toEqual({
      ok: true,
      rule: {
        kind: "interval",
        everyMinutes: 43_200,
        anchorAt: "2020-06-01T00:00:00.000Z",
      },
    });
    expect(
      validateScheduleRule({ kind: "daily", hour: 0, minute: 59 }, NOW)
    ).toEqual({ ok: true, rule: { kind: "daily", hour: 0, minute: 59 } });
    expect(
      validateScheduleRule(
        { kind: "weekly", weekdays: [3, 1, 3], hour: 23, minute: 0 },
        NOW
      )
    ).toEqual({
      ok: true,
      rule: { kind: "weekly", weekdays: [1, 3], hour: 23, minute: 0 },
    });
    expect(
      validateScheduleRule(
        { kind: "weekly", weekdays: [7], hour: 9, minute: 30 },
        NOW
      )
    ).toEqual({
      ok: true,
      rule: { kind: "weekly", weekdays: [7], hour: 9, minute: 30 },
    });
  });

  it("rejects out-of-range or non-integer interval minutes", () => {
    for (const everyMinutes of [
      4,
      43_201,
      5.5,
      "5",
      null,
      undefined,
      NaN,
      Infinity,
    ]) {
      const res = validateScheduleRule(
        { kind: "interval", everyMinutes, anchorAt: "2027-01-02T00:00:00Z" },
        NOW
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain("everyMinutes");
        expect(res.error).toContain(`${INTERVAL_MIN_MINUTES}`);
        expect(res.error).toContain(`${INTERVAL_MAX_MINUTES}`);
      }
    }
  });

  it("rejects an out-of-range daily/weekly clock", () => {
    for (const [hour, minute] of [
      [24, 0],
      [-1, 0],
      [9.5, 0],
      [9, 60],
      [9, -1],
      [9, 0.5],
    ]) {
      for (const kind of ["daily", "weekly"] as const) {
        const raw =
          kind === "daily"
            ? { kind, hour, minute }
            : { kind, weekdays: [1], hour, minute };
        const res = validateScheduleRule(raw, NOW);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error).toMatch(/hour|minute/);
        }
      }
    }
  });

  it("rejects bad weekday arrays", () => {
    for (const weekdays of [
      [],
      [0],
      [8],
      [-1],
      [2.5],
      ["1"],
      [1, "2"],
      null,
      "mon",
    ]) {
      const res = validateScheduleRule(
        { kind: "weekly", weekdays, hour: 9, minute: 0 },
        NOW
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("weekdays");
    }
  });

  it("rejects a past or invalid runAt for once (a one-shot schedules for the future)", () => {
    for (const runAt of [
      "2026-12-31T23:59:59Z", // before NOW
      "2027-01-01T00:00:00Z", // exactly NOW — must be strictly future
      "junk",
      "",
      "2027-13-01T00:00:00Z", // month 13
      "2027-03-14T25:00:00Z", // hour 25
      "2027-03-14T09:00", // offset-less date-time parses as HOST-LOCAL → rejected
      "March 14 2027", // locale-style parsing is host-dependent → rejected
      123,
    ]) {
      const res = validateScheduleRule({ kind: "once", runAt }, NOW);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("runAt");
    }
  });

  it("accepts a past anchorAt (the grid reaches forward from it)", () => {
    const res = validateScheduleRule(
      { kind: "interval", everyMinutes: 10, anchorAt: "2026-06-01T00:00:00Z" },
      NOW
    );
    expect(res.ok).toBe(true);
  });

  it("rejects an invalid anchorAt", () => {
    for (const anchorAt of ["junk", "", "2027-03-14T09:00", 42]) {
      const res = validateScheduleRule(
        { kind: "interval", everyMinutes: 30, anchorAt },
        NOW
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("anchorAt");
    }
  });

  it("rejects unknown kinds, missing kinds, extra fields, and non-objects", () => {
    for (const raw of [
      { kind: "monthly", day: 1 },
      {},
      { kind: "once" }, // missing runAt
      { kind: "daily", hour: 9, minute: 0, weekdays: [1] }, // extra field
      { kind: "weekly", weekdays: [1], hour: 9, minute: 0, tz: "UTC" },
      { kind: "once", runAt: "2027-06-01T00:00:00Z", extra: true },
      { kind: "daily", hour: 9 }, // missing minute
      null,
      undefined,
      42,
      "once",
      true,
      [],
      new Date(NOW),
    ]) {
      const res = validateScheduleRule(raw, NOW);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.length).toBeGreaterThan(0);
    }
    const extra = validateScheduleRule(
      { kind: "daily", hour: 9, minute: 0, foo: 1 },
      NOW
    );
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.error).toContain('"foo"');
  });
});

describe("isValidTimeZone", () => {
  it("accepts IANA zone names", () => {
    for (const tz of [
      "UTC",
      "Europe/Athens",
      "America/New_York",
      "Australia/Lord_Howe",
    ]) {
      expect(isValidTimeZone(tz)).toBe(true);
    }
  });

  it("rejects offsets, junk, and non-strings", () => {
    for (const tz of [
      "",
      "+02:00",
      "UTC+2",
      "Not/AZone",
      "Athens",
      5,
      null,
      undefined,
      {},
      [],
    ]) {
      expect(isValidTimeZone(tz)).toBe(false);
    }
  });
});

describe("nextRunAt: once", () => {
  const once: StoaSchedule = {
    kind: "once",
    runAt: "2027-06-01T09:00:00.000Z",
  };

  it("returns the instant when still in the future", () => {
    expect(nextRunAt(once, "UTC", NOW)).toBe(
      Date.parse("2027-06-01T09:00:00.000Z")
    );
  });

  it("returns null at/after the instant — strictly after", () => {
    expect(
      nextRunAt(once, "UTC", Date.parse("2027-06-01T09:00:00.000Z"))
    ).toBeNull();
    expect(
      nextRunAt(once, "UTC", Date.parse("2027-06-01T09:00:00.001Z"))
    ).toBeNull();
  });
});

describe("nextRunAt: interval (DST-independent, anchor-grid)", () => {
  const rule: StoaSchedule = {
    kind: "interval",
    everyMinutes: 60,
    anchorAt: "2027-03-14T05:00:00.000Z",
  };

  it("anchors at the first scheduled instant, then +everyMinutes on the grid", () => {
    const t0 = Date.parse("2027-03-14T05:00:00.000Z");
    expect(nextRunAt(rule, "UTC", t0 - 1)).toBe(t0); // anchor is the first run
    expect(nextRunAt(rule, "UTC", t0)).toBe(t0 + 3_600_000); // === afterMs → one period
    expect(nextRunAt(rule, "UTC", t0 + 1_800_000)).toBe(t0 + 3_600_000);
  });

  it("skips missed occurrences in one jump (no catch-up storm)", () => {
    const anchored: StoaSchedule = {
      kind: "interval",
      everyMinutes: 60,
      anchorAt: "2027-01-01T00:00:00.000Z",
    };
    // afterMs sits mid-grid (06:30) → the next future grid point is 07:00.
    expect(
      nextRunAt(anchored, "UTC", Date.parse("2027-01-01T06:30:00.000Z"))
    ).toBe(Date.parse("2027-01-01T07:00:00.000Z"));
  });

  it("yields the same instants as UTC across DST days in New_York and Athens", () => {
    const t0 = Date.parse("2027-03-14T05:00:00.000Z"); // NY springs forward mid-window
    let atNy = t0 - 1;
    let atUtc = t0 - 1;
    const hops: number[] = [];
    for (let i = 0; i < 4; i++) {
      atNy = nextRunAt(rule, "America/New_York", atNy) ?? NaN;
      atUtc = nextRunAt(rule, "UTC", atUtc) ?? NaN;
      hops.push(atNy);
      expect(atNy).toBe(atUtc);
    }
    expect(hops).toEqual([t0, t0 + 3_600_000, t0 + 7_200_000, t0 + 10_800_000]);
    // Athens springs forward 2027-03-28T01:00Z — same grid either side.
    const athensRule: StoaSchedule = {
      kind: "interval",
      everyMinutes: 30,
      anchorAt: "2027-03-28T00:30:00.000Z",
    };
    let a = Date.parse("2027-03-28T00:30:00.000Z") - 1;
    let u = a;
    for (let i = 0; i < 3; i++) {
      a = nextRunAt(athensRule, "Europe/Athens", a) ?? NaN;
      u = nextRunAt(athensRule, "UTC", u) ?? NaN;
      expect(a).toBe(u);
    }
    // NY fall-back day (2027-11-07T06:00Z) — still pure arithmetic.
    const fallRule: StoaSchedule = {
      kind: "interval",
      everyMinutes: 60,
      anchorAt: "2027-11-07T04:00:00.000Z",
    };
    let f = Date.parse("2027-11-07T04:00:00.000Z") - 1;
    let fu = f;
    for (let i = 0; i < 4; i++) {
      f = nextRunAt(fallRule, "America/New_York", f) ?? NaN;
      fu = nextRunAt(fallRule, "UTC", fu) ?? NaN;
      expect(f).toBe(fu);
    }
  });
});

describe("nextRunAt: daily/weekly across DST in America/New_York", () => {
  it("skips the spring-forward gap (2027-03-14, 02:00→03:00) to the next day", () => {
    const daily: StoaSchedule = { kind: "daily", hour: 2, minute: 30 };
    // Fired just before the transition day: 02:30 doesn't exist on Mar 14.
    expect(
      nextRunAt(
        daily,
        "America/New_York",
        Date.parse("2027-03-13T12:00:00.000Z")
      )
    ).toBe(Date.parse("2027-03-15T06:30:00.000Z"));
    // And from mid-gap: still Mar 15.
    expect(
      nextRunAt(
        daily,
        "America/New_York",
        Date.parse("2027-03-14T06:00:00.000Z")
      )
    ).toBe(Date.parse("2027-03-15T06:30:00.000Z"));
    // The minute before the gap exists normally (01:59 EST).
    expect(resolveWallClock("America/New_York", 2027, 3, 14, 1, 59)).toEqual({
      utcMs: Date.parse("2027-03-14T06:59:00.000Z"),
      resolution: "normal",
    });
  });

  it("keeps a non-gap time on the transition day at its EDT instant", () => {
    const daily: StoaSchedule = { kind: "daily", hour: 5, minute: 0 };
    expect(
      nextRunAt(
        daily,
        "America/New_York",
        Date.parse("2027-03-13T12:00:00.000Z")
      )
    ).toBe(Date.parse("2027-03-14T09:00:00.000Z"));
  });

  it("fires once at the EARLIER instant in the fall overlap (2027-11-07, 02:00→01:00)", () => {
    const daily: StoaSchedule = { kind: "daily", hour: 1, minute: 30 };
    const earlier = nextRunAt(
      daily,
      "America/New_York",
      Date.parse("2027-11-06T12:00:00.000Z")
    );
    expect(earlier).toBe(Date.parse("2027-11-07T05:30:00.000Z"));
    // The next call after that instant moves to the NEXT day — never the
    // duplicate 01:30 (which would be 06:30Z the same day).
    expect(nextRunAt(daily, "America/New_York", earlier as number)).toBe(
      Date.parse("2027-11-08T06:30:00.000Z")
    );
  });
});

describe("nextRunAt: daily across DST in Europe/Athens", () => {
  const daily: StoaSchedule = { kind: "daily", hour: 3, minute: 30 };

  it("skips the spring gap (2027-03-28, 03:00→04:00)", () => {
    expect(
      nextRunAt(daily, "Europe/Athens", Date.parse("2027-03-27T12:00:00.000Z"))
    ).toBe(Date.parse("2027-03-29T00:30:00.000Z"));
  });

  it("fires once at the earlier instant in the fall overlap (2027-10-31)", () => {
    const earlier = nextRunAt(
      daily,
      "Europe/Athens",
      Date.parse("2027-10-30T12:00:00.000Z")
    );
    expect(earlier).toBe(Date.parse("2027-10-31T00:30:00.000Z"));
    expect(nextRunAt(daily, "Europe/Athens", earlier as number)).toBe(
      Date.parse("2027-11-01T01:30:00.000Z")
    );
  });
});

describe("nextRunAt: daily across DST in Australia/Lord_Howe (30-minute zone)", () => {
  it("skips the 30-minute spring gap (2027-10-03, 02:00→02:30)", () => {
    expect(resolveWallClock("Australia/Lord_Howe", 2027, 10, 3, 2, 10)).toEqual(
      {
        utcMs: null,
        resolution: "skipped_gap",
      }
    );
    const daily: StoaSchedule = { kind: "daily", hour: 2, minute: 10 };
    expect(
      nextRunAt(
        daily,
        "Australia/Lord_Howe",
        Date.parse("2027-10-02T12:00:00.000Z")
      )
    ).toBe(Date.parse("2027-10-03T15:10:00.000Z"));
  });

  it("fires once at the earlier instant in the fall overlap (2027-04-04)", () => {
    const daily: StoaSchedule = { kind: "daily", hour: 1, minute: 45 };
    const earlier = nextRunAt(
      daily,
      "Australia/Lord_Howe",
      Date.parse("2027-04-03T12:00:00.000Z")
    );
    expect(earlier).toBe(Date.parse("2027-04-03T14:45:00.000Z"));
    expect(nextRunAt(daily, "Australia/Lord_Howe", earlier as number)).toBe(
      Date.parse("2027-04-04T15:15:00.000Z")
    );
  });

  it("maps 09:00 standard time to 22:30 UTC the previous calendar day (verified against Intl)", () => {
    const daily: StoaSchedule = { kind: "daily", hour: 9, minute: 0 };
    const next = nextRunAt(
      daily,
      "Australia/Lord_Howe",
      Date.parse("2027-06-14T12:00:00.000Z")
    );
    expect(next).toBe(Date.parse("2027-06-14T22:30:00.000Z"));
    // Independent oracle: the instant IS 09:00 on Jun 15 in Lord_Howe.
    expect(zoneWall("Australia/Lord_Howe", next as number)).toBe(
      "06/15/2027, 09:00"
    );
  });
});

describe("resolveWallClock", () => {
  it("resolves an ordinary time normally", () => {
    expect(resolveWallClock("UTC", 2027, 6, 15, 9, 0)).toEqual({
      utcMs: Date.UTC(2027, 5, 15, 9, 0),
      resolution: "normal",
    });
  });

  it("classifies gap and overlap times in New_York", () => {
    expect(resolveWallClock("America/New_York", 2027, 3, 14, 2, 30)).toEqual({
      utcMs: null,
      resolution: "skipped_gap",
    });
    const ambiguous = resolveWallClock("America/New_York", 2027, 11, 7, 1, 30);
    expect(ambiguous.resolution).toBe("ambiguous_earlier");
    expect(ambiguous.utcMs).toBe(Date.parse("2027-11-07T05:30:00.000Z"));
    // The EARLIER of the two overlapping instants (05:30Z EDT, 06:30Z EST).
    expect(ambiguous.utcMs as number).toBeLessThan(
      Date.parse("2027-11-07T06:30:00.000Z")
    );
  });

  it("classifies Athens and Lord_Howe transitions", () => {
    expect(
      resolveWallClock("Europe/Athens", 2027, 3, 28, 3, 30).resolution
    ).toBe("skipped_gap");
    expect(resolveWallClock("Europe/Athens", 2027, 10, 31, 3, 30)).toEqual({
      utcMs: Date.parse("2027-10-31T00:30:00.000Z"),
      resolution: "ambiguous_earlier",
    });
    expect(
      resolveWallClock("Australia/Lord_Howe", 2027, 10, 3, 2, 10).resolution
    ).toBe("skipped_gap");
    expect(resolveWallClock("Australia/Lord_Howe", 2027, 4, 4, 1, 45)).toEqual({
      utcMs: Date.parse("2027-04-03T14:45:00.000Z"),
      resolution: "ambiguous_earlier",
    });
  });
});

describe("nextRunAt: calendar boundaries (2027–2028)", () => {
  const utcDaily: StoaSchedule = { kind: "daily", hour: 9, minute: 0 };

  it("advances over leap day 2028-02-29", () => {
    expect(
      nextRunAt(utcDaily, "UTC", Date.parse("2028-02-28T10:00:00.000Z"))
    ).toBe(Date.parse("2028-02-29T09:00:00.000Z"));
    const nyDaily: StoaSchedule = { kind: "daily", hour: 9, minute: 0 };
    expect(
      nextRunAt(
        nyDaily,
        "America/New_York",
        Date.parse("2028-02-28T14:00:00.000Z")
      )
    ).toBe(Date.parse("2028-02-29T14:00:00.000Z"));
  });

  it("lands a weekly rule on leap day when it is the scheduled weekday", () => {
    const monday: StoaSchedule = {
      kind: "weekly",
      weekdays: [1],
      hour: 9,
      minute: 0,
    };
    // 2028-02-28 (Monday) hasn't fired yet.
    expect(
      nextRunAt(
        monday,
        "America/New_York",
        Date.parse("2028-02-27T20:00:00.000Z")
      )
    ).toBe(Date.parse("2028-02-28T14:00:00.000Z"));
    // Fired exactly at it → strictly after → next Monday.
    expect(
      nextRunAt(
        monday,
        "America/New_York",
        Date.parse("2028-02-28T14:00:00.000Z")
      )
    ).toBe(Date.parse("2028-03-06T14:00:00.000Z"));
  });

  it("rolls over month end and year boundary", () => {
    expect(
      nextRunAt(utcDaily, "UTC", Date.parse("2027-01-31T09:00:00.000Z"))
    ).toBe(Date.parse("2027-02-01T09:00:00.000Z"));
    expect(
      nextRunAt(utcDaily, "UTC", Date.parse("2027-01-31T08:59:59.000Z"))
    ).toBe(Date.parse("2027-01-31T09:00:00.000Z"));
    expect(
      nextRunAt(utcDaily, "UTC", Date.parse("2027-12-31T09:00:00.000Z"))
    ).toBe(Date.parse("2028-01-01T09:00:00.000Z"));
    // Weekly Saturday across the year boundary: 2028-01-01 is a Saturday.
    const saturday: StoaSchedule = {
      kind: "weekly",
      weekdays: [6],
      hour: 9,
      minute: 0,
    };
    expect(
      nextRunAt(saturday, "UTC", Date.parse("2027-12-31T09:00:00.000Z"))
    ).toBe(Date.parse("2028-01-01T09:00:00.000Z"));
  });
});

describe("nextRunAt: timezone changes and weekday sets", () => {
  it("the same daily rule fires at different UTC instants per zone", () => {
    const daily: StoaSchedule = { kind: "daily", hour: 9, minute: 0 };
    const after = Date.parse("2027-06-14T00:00:00.000Z");
    const ny = nextRunAt(daily, "America/New_York", after) as number;
    const athens = nextRunAt(daily, "Europe/Athens", after) as number;
    const utc = nextRunAt(daily, "UTC", after) as number;
    expect(ny).toBe(Date.parse("2027-06-14T13:00:00.000Z")); // EDT = -4
    expect(athens).toBe(Date.parse("2027-06-14T06:00:00.000Z")); // EEST = +3
    expect(utc).toBe(Date.parse("2027-06-14T09:00:00.000Z"));
    expect(new Set([ny, athens, utc]).size).toBe(3);
  });

  it("Monday-only waits for the next Monday", () => {
    const monday: StoaSchedule = {
      kind: "weekly",
      weekdays: [1],
      hour: 9,
      minute: 0,
    };
    expect(
      nextRunAt(
        monday,
        "America/New_York",
        Date.parse("2027-03-13T12:00:00.000Z")
      ) // Sat
    ).toBe(Date.parse("2027-03-15T13:00:00.000Z"));
  });

  it("skips days outside the set", () => {
    const tueThu: StoaSchedule = {
      kind: "weekly",
      weekdays: [2, 4],
      hour: 9,
      minute: 0,
    };
    expect(
      nextRunAt(tueThu, "UTC", Date.parse("2027-06-14T00:00:00.000Z")) // Mon
    ).toBe(Date.parse("2027-06-15T09:00:00.000Z"));
    expect(
      nextRunAt(tueThu, "UTC", Date.parse("2027-06-15T09:00:00.000Z")) // just fired Tue
    ).toBe(Date.parse("2027-06-17T09:00:00.000Z")); // Thu
  });

  it("a set straddling the spring gap skips it; one straddling the overlap fires once", () => {
    // Sun+Mon around NY spring-forward: Sunday's 02:30 doesn't exist → Monday.
    const sunMon: StoaSchedule = {
      kind: "weekly",
      weekdays: [7, 1],
      hour: 2,
      minute: 30,
    };
    expect(
      nextRunAt(
        sunMon,
        "America/New_York",
        Date.parse("2027-03-13T12:00:00.000Z")
      )
    ).toBe(Date.parse("2027-03-15T06:30:00.000Z"));
    // Sun+Mon around NY fall-back: Sunday 01:30 fires once at the earlier
    // instant, Monday moves on.
    const overlapSet: StoaSchedule = {
      kind: "weekly",
      weekdays: [7, 1],
      hour: 1,
      minute: 30,
    };
    const earlier = nextRunAt(
      overlapSet,
      "America/New_York",
      Date.parse("2027-11-06T12:00:00.000Z")
    );
    expect(earlier).toBe(Date.parse("2027-11-07T05:30:00.000Z"));
    expect(nextRunAt(overlapSet, "America/New_York", earlier as number)).toBe(
      Date.parse("2027-11-08T06:30:00.000Z")
    );
  });
});

describe("purity guard", () => {
  it("never touches host-locale Date APIs or process.env.TZ", () => {
    const source = readFileSync(
      join(process.cwd(), "lib", "schedule-rules.ts"),
      "utf8"
    );
    for (const banned of [
      "getTimezoneOffset",
      "toLocaleString",
      "toLocaleDateString",
      "toLocaleTimeString",
      "process.env.TZ",
    ]) {
      expect(source).not.toContain(banned);
    }
  });
});
