/**
 * Pure schedule rules for V3 scheduled tasks (docs/v3 §6.3, §7.1, §10): the
 * StoaSchedule union's validation and its wall-clock next-run math. No I/O, no
 * DB, no process env, no hardcoded offsets — zone offsets are derived from
 * Node Intl with an explicit IANA timeZone (formatToParts), so every host
 * timezone and OS gives the same answers. Epoch ms in, epoch ms out; persisted
 * instants stay UTC ISO strings at the caller's edge.
 *
 * Distinct from the legacy fixed-interval math in lib/dispatch/recurrence.ts
 * (hourly/daily/weekly there are plain UTC interval additions with their own
 * documented DST drift); this module is the new civil-time rule, not a
 * migration of it. Server-side only.
 */

export type StoaSchedule =
  | { kind: "once"; runAt: string }
  | { kind: "interval"; everyMinutes: number; anchorAt: string }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekdays: number[]; hour: number; minute: number };

export const INTERVAL_MIN_MINUTES = 5;
/** 30 days. */
export const INTERVAL_MAX_MINUTES = 43_200;

export type ScheduleRuleValidation =
  { ok: true; rule: StoaSchedule } | { ok: false; error: string };

export type WallClockResolution =
  "normal" | "skipped_gap" | "ambiguous_earlier";

/** Max candidate local days when searching for the next daily/weekly run — a
 * backstop so no pathological zone can make the search loop forever. */
const MAX_DAY_PROBES = 400;
const DAY_MS = 86_400_000;
/** Upper edge of the ECMAScript date range — beyond it toISOString throws. */
const MAX_DATE_MS = 8.64e15;

const UTC_INSTANT_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

const KIND_FIELDS: Record<string, readonly string[]> = {
  once: ["runAt"],
  interval: ["everyMinutes", "anchorAt"],
  daily: ["hour", "minute"],
  weekly: ["weekdays", "hour", "minute"],
};

/** Intl.DateTimeFormat construction is expensive and the zone set is finite
 * (valid IANA names), so formatters are memoized per zone. */
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = FORMATTERS.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    FORMATTERS.set(timeZone, fmt);
  }
  return fmt;
}

interface ZoneParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function zoneParts(timeZone: string, ms: number): ZoneParts {
  const parts = zoneFormatter(timeZone).formatToParts(new Date(ms));
  const num = (type: string): number =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    year: num("year"),
    month: num("month"),
    day: num("day"),
    hour: num("hour"),
    minute: num("minute"),
  };
}

/** The zone's offset in whole minutes east of UTC at `ms`. Modern offsets are
 * whole minutes; rounding also drops the sub-minute remainder that `ms`'s own
 * seconds contribute (pre-1900 LMT second-level offsets are out of scope). */
function zoneOffsetMinutes(timeZone: string, ms: number): number {
  const p = zoneParts(timeZone, ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return Math.round((asUtc - ms) / 60_000);
}

/** ISO weekday 1 (Monday) … 7 (Sunday) of a calendar date. */
function isoWeekday(year: number, month: number, day: number): number {
  return ((new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7) + 1;
}

/** True only for a string that is a valid IANA zone NAME Intl accepts. Recent
 * ICU also accepts bare offset ids like "+02:00" — those are not names, so the
 * letter check excludes them. */
export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || !/[A-Za-z]/.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Parse a UTC ISO instant string to epoch ms, else null. Requires an explicit
 * UTC designator (Z or ±hh:mm; a date-only form is UTC by spec) because an
 * offset-less date-time parses as HOST-LOCAL time and would make the instant
 * host-dependent. */
function parseUtcInstant(raw: unknown): number | null {
  if (typeof raw !== "string" || !UTC_INSTANT_RE.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

/** hour/minute sub-validation shared by daily and weekly. */
function hourMinute(
  obj: Record<string, unknown>
): { hour: number; minute: number } | { error: string } {
  const { hour, minute } = obj;
  if (!isInt(hour) || hour < 0 || hour > 23) {
    return { error: "hour must be an integer from 0 to 23" };
  }
  if (!isInt(minute) || minute < 0 || minute > 59) {
    return { error: "minute must be an integer from 0 to 59" };
  }
  return { hour, minute };
}

/** Structural validation + normalization. Never throws; every rejection names
 * the offending field and its allowed range. */
export function validateScheduleRule(
  raw: unknown,
  nowMs: number
): ScheduleRuleValidation {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "schedule must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  if (typeof kind !== "string" || !Object.hasOwn(KIND_FIELDS, kind)) {
    return {
      ok: false,
      error: 'kind must be one of "once", "interval", "daily", "weekly"',
    };
  }
  const allowed = new Set(["kind", ...KIND_FIELDS[kind]]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return { ok: false, error: `unknown field "${key}" for kind "${kind}"` };
    }
  }
  switch (kind) {
    case "once": {
      const ms = parseUtcInstant(obj.runAt);
      if (ms === null) {
        return {
          ok: false,
          error: "runAt must be a UTC ISO instant, e.g. 2027-01-01T09:00:00Z",
        };
      }
      if (ms <= nowMs) {
        return { ok: false, error: "runAt must be in the future" };
      }
      return {
        ok: true,
        rule: { kind: "once", runAt: new Date(ms).toISOString() },
      };
    }
    case "interval": {
      const every = obj.everyMinutes;
      if (
        !isInt(every) ||
        every < INTERVAL_MIN_MINUTES ||
        every > INTERVAL_MAX_MINUTES
      ) {
        return {
          ok: false,
          error: `everyMinutes must be an integer from ${INTERVAL_MIN_MINUTES} to ${INTERVAL_MAX_MINUTES}`,
        };
      }
      const anchor = parseUtcInstant(obj.anchorAt);
      if (anchor === null) {
        return {
          ok: false,
          error:
            "anchorAt must be a UTC ISO instant, e.g. 2027-01-01T09:00:00Z",
        };
      }
      return {
        ok: true,
        rule: {
          kind: "interval",
          everyMinutes: every,
          anchorAt: new Date(anchor).toISOString(),
        },
      };
    }
    case "daily": {
      const hm = hourMinute(obj);
      if ("error" in hm) return { ok: false, error: hm.error };
      return { ok: true, rule: { kind: "daily", ...hm } };
    }
    case "weekly": {
      const { weekdays } = obj;
      if (!Array.isArray(weekdays) || weekdays.length === 0) {
        return {
          ok: false,
          error:
            "weekdays must be a non-empty array of integers 1 (Monday) through 7 (Sunday)",
        };
      }
      const seen = new Set<number>();
      for (const d of weekdays) {
        if (!isInt(d) || d < 1 || d > 7) {
          return {
            ok: false,
            error:
              "weekdays must contain integers 1 (Monday) through 7 (Sunday)",
          };
        }
        seen.add(d);
      }
      const hm = hourMinute(obj);
      if ("error" in hm) return { ok: false, error: hm.error };
      return {
        ok: true,
        rule: {
          kind: "weekly",
          weekdays: Array.from(seen).sort((a, b) => a - b),
          hour: hm.hour,
          minute: hm.minute,
        },
      };
    }
    default:
      return {
        ok: false,
        error: 'kind must be one of "once", "interval", "daily", "weekly"',
      };
  }
}

/**
 * How one local wall-clock time resolves in `timeZone`. The zone offset is
 * probed on both sides of the wall time and a candidate counts only if it
 * formats BACK to the exact requested wall clock:
 *  - both candidates round-trip → the fall-back overlap; the EARLIER instant
 *    is returned and the local day therefore schedules only once;
 *  - neither does → the spring-forward gap; the time does not exist;
 *  - otherwise the single round-tripping instant is it.
 */
export function resolveWallClock(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number
): { utcMs: number | null; resolution: WallClockResolution } {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set([
    zoneOffsetMinutes(timeZone, guess - DAY_MS),
    zoneOffsetMinutes(timeZone, guess + DAY_MS),
  ]);
  const candidates: number[] = [];
  for (const offset of offsets) {
    const ts = guess - offset * 60_000;
    const p = zoneParts(timeZone, ts);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    ) {
      candidates.push(ts);
    }
  }
  if (candidates.length === 0) {
    return { utcMs: null, resolution: "skipped_gap" };
  }
  return {
    utcMs: Math.min(...candidates),
    resolution: candidates.length === 2 ? "ambiguous_earlier" : "normal",
  };
}

/**
 * The next UTC instant (epoch ms) STRICTLY after `afterMs`, or null when the
 * rule has no future occurrence (a spent `once`). `once`/`interval` are pure
 * UTC arithmetic — DST-independent. daily/weekly walk local calendar days in
 * `timeZone`: gap times skip to the next scheduled day, ambiguous times fire
 * once at the earlier instant. Throws only for an invalid `timeZone` (callers
 * gate that with isValidTimeZone).
 */
export function nextRunAt(
  rule: StoaSchedule,
  timeZone: string,
  afterMs: number
): number | null {
  switch (rule.kind) {
    case "once": {
      const ms = parseUtcInstant(rule.runAt);
      return ms !== null && ms > afterMs ? ms : null;
    }
    case "interval": {
      const anchor = parseUtcInstant(rule.anchorAt);
      if (anchor === null) return null;
      const period = rule.everyMinutes * 60_000;
      const step = Math.max(0, Math.floor((afterMs - anchor) / period) + 1);
      const next = anchor + step * period;
      return Number.isFinite(next) && next <= MAX_DATE_MS ? next : null;
    }
    case "daily":
    case "weekly": {
      const weekdays = rule.kind === "weekly" ? rule.weekdays : null;
      const start = zoneParts(timeZone, afterMs);
      let { year, month, day } = start;
      for (let i = 0; i < MAX_DAY_PROBES; i++) {
        if (!weekdays || weekdays.includes(isoWeekday(year, month, day))) {
          const { utcMs } = resolveWallClock(
            timeZone,
            year,
            month,
            day,
            rule.hour,
            rule.minute
          );
          if (utcMs !== null && utcMs > afterMs) return utcMs;
        }
        const nextDay = new Date(Date.UTC(year, month - 1, day + 1));
        year = nextDay.getUTCFullYear();
        month = nextDay.getUTCMonth() + 1;
        day = nextDay.getUTCDate();
      }
      return null;
    }
  }
}
