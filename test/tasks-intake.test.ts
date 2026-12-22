import { describe, expect, it } from "vitest";
import {
  setPendingTasksTarget,
  subscribePendingTasksTarget,
  takePendingTasksTarget,
} from "@/lib/tasks-intake";

describe("tasks-intake", () => {
  it("hands the target over once, then reads empty", () => {
    setPendingTasksTarget({ scheduleId: "s1", occurrenceId: "o1" });
    expect(takePendingTasksTarget()).toEqual({
      scheduleId: "s1",
      occurrenceId: "o1",
    });
    expect(takePendingTasksTarget()).toBeNull();
  });

  it("is empty before any handoff", () => {
    expect(takePendingTasksTarget()).toBeNull();
  });

  it("carries explicit nulls for a bare /?action=tasks link", () => {
    setPendingTasksTarget({ scheduleId: null, occurrenceId: null });
    expect(takePendingTasksTarget()).toEqual({
      scheduleId: null,
      occurrenceId: null,
    });
  });

  it("a later handoff replaces an unconsumed one", () => {
    setPendingTasksTarget({ scheduleId: "a", occurrenceId: null });
    setPendingTasksTarget({ scheduleId: "b", occurrenceId: "o" });
    expect(takePendingTasksTarget()).toEqual({
      scheduleId: "b",
      occurrenceId: "o",
    });
  });

  it("notifies a mounted consumer and stops after unsubscribe", () => {
    let arrivals = 0;
    const unsubscribe = subscribePendingTasksTarget(() => {
      arrivals++;
      expect(takePendingTasksTarget()?.scheduleId).toBe("live");
    });
    setPendingTasksTarget({ scheduleId: "live", occurrenceId: "run" });
    unsubscribe();
    setPendingTasksTarget({ scheduleId: "later", occurrenceId: null });
    expect(arrivals).toBe(1);
    expect(takePendingTasksTarget()?.scheduleId).toBe("later");
  });
});
