/**
 * V3-10 scheduled-task push plumbing. The send path is mocked (no network, no
 * real subscriptions); the wire shape is locked fail-closed: only the four §8
 * attention statuses push, the payload never binds a session and never carries
 * buttons, and the deep link targets the exact occurrence.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const sendPushToAll = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../lib/push", () => ({ sendPushToAll }));

import {
  SCHEDULE_ATTENTION_STATUSES,
  buildSchedulePush,
  notifyScheduleOccurrence,
} from "@/lib/schedule-notifications";
import { notificationTag } from "@/lib/notification-policy";

const BASE = {
  scheduleId: "sch_1",
  scheduleName: "Nightly backup",
  occurrenceId: "run-42",
};

const ATTENTION = [
  "waiting_approval",
  "failed",
  "interrupted",
  "missed",
] as const;

// §6.4's other statuses — delivery/completion must stay quiet.
const QUIET = [
  "scheduled",
  "dispatching",
  "running",
  "delivered",
  "completed",
  "succeeded",
  "skipped_overlap",
  "canceled",
] as const;

describe("SCHEDULE_ATTENTION_STATUSES", () => {
  it("is exactly the four §8 statuses", () => {
    expect([...SCHEDULE_ATTENTION_STATUSES]).toEqual([...ATTENTION]);
  });
});

describe("buildSchedulePush", () => {
  it("returns null for every non-attention status", () => {
    for (const status of QUIET) {
      expect(buildSchedulePush({ ...BASE, status })).toBeNull();
    }
  });

  it("builds attention payloads with exact title/body/tag/url", () => {
    expect(buildSchedulePush({ ...BASE, status: "waiting_approval" })).toEqual({
      title: "Stoa",
      body: "Nightly backup needs approval",
      tag: "stoa-schedule-run-42",
      url: "/?action=tasks&schedule=sch_1&run=run-42",
      kind: "schedule",
    });
    expect(buildSchedulePush({ ...BASE, status: "failed" })).toEqual({
      title: "Stoa",
      body: "Nightly backup failed",
      tag: "stoa-schedule-run-42",
      url: "/?action=tasks&schedule=sch_1&run=run-42",
      kind: "schedule",
    });
    expect(buildSchedulePush({ ...BASE, status: "interrupted" })).toEqual({
      title: "Stoa",
      body: "Nightly backup interrupted",
      tag: "stoa-schedule-run-42",
      url: "/?action=tasks&schedule=sch_1&run=run-42",
      kind: "schedule",
    });
    expect(buildSchedulePush({ ...BASE, status: "missed" })).toEqual({
      title: "Stoa",
      body: "Nightly backup missed",
      tag: "stoa-schedule-run-42",
      url: "/?action=tasks&schedule=sch_1&run=run-42",
      kind: "schedule",
    });
  });

  it("never binds a session and never carries buttons", () => {
    for (const status of ATTENTION) {
      const payload = buildSchedulePush({ ...BASE, status });
      expect(payload).not.toHaveProperty("sessionId");
      expect(payload).not.toHaveProperty("actions");
    }
  });

  it("URL-encodes both ids in the deep link", () => {
    const payload = buildSchedulePush({
      scheduleId: "a&b",
      scheduleName: "x",
      occurrenceId: "r 1",
      status: "missed",
    });
    expect(payload?.url).toBe("/?action=tasks&schedule=a%26b&run=r%201");
  });

  it("the tag is stable per occurrence, never another task's or a session's", () => {
    const a = buildSchedulePush({ ...BASE, status: "failed" });
    // Same occurrence from another schedule row → same tag (OS replaces it).
    expect(
      buildSchedulePush({
        scheduleId: "other",
        scheduleName: "Other task",
        occurrenceId: "run-42",
        status: "missed",
      })?.tag
    ).toBe(a?.tag);
    // A different occurrence never collapses into it.
    expect(
      buildSchedulePush({ ...BASE, occurrenceId: "run-43", status: "failed" })
        ?.tag
    ).not.toBe(a?.tag);
    // Own namespace: clear of session tags and the diagnostic test tag.
    expect(a?.tag).not.toBe(notificationTag(BASE.scheduleId));
    expect(a?.tag).not.toBe("stoa-test");
  });

  it("sanitizes an untrusted task name in the body", () => {
    const ESC = String.fromCharCode(0x1b);
    const payload = buildSchedulePush({
      ...BASE,
      scheduleName: `${ESC}[32mDeploy${ESC}[0m`,
      status: "failed",
    });
    expect(payload?.body).toBe("Deploy failed");
  });

  it("falls back to a generic name when the name is empty/garbage", () => {
    const BAR = String.fromCharCode(0x2502);
    expect(
      buildSchedulePush({ ...BASE, scheduleName: BAR, status: "missed" })
    ).toEqual({
      title: "Stoa",
      body: "Scheduled task missed",
      tag: "stoa-schedule-run-42",
      url: "/?action=tasks&schedule=sch_1&run=run-42",
      kind: "schedule",
    });
  });
});

describe("notifyScheduleOccurrence", () => {
  beforeEach(() => {
    sendPushToAll.mockClear();
  });

  it("sends exactly one push per attention status, with the built payload", async () => {
    for (const status of ATTENTION) {
      sendPushToAll.mockClear();
      await expect(notifyScheduleOccurrence({ ...BASE, status })).resolves.toBe(
        true
      );
      expect(sendPushToAll).toHaveBeenCalledTimes(1);
      expect(sendPushToAll).toHaveBeenCalledWith(
        buildSchedulePush({ ...BASE, status })
      );
    }
  });

  it("sends nothing for a quiet status and resolves false", async () => {
    for (const status of QUIET) {
      await expect(notifyScheduleOccurrence({ ...BASE, status })).resolves.toBe(
        false
      );
    }
    expect(sendPushToAll).not.toHaveBeenCalled();
  });

  it("logs only the occurrence id and status", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await notifyScheduleOccurrence({ ...BASE, status: "failed" });
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(line).toContain("run-42");
      expect(line).toContain("failed");
    } finally {
      log.mockRestore();
    }
  });
});
