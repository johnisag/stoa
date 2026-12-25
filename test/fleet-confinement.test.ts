import { describe, expect, it } from "vitest";
import { DEFAULT_FLEET_AUTOMATION_POLICY } from "@/lib/fleet/automation-policy";
import {
  fleetAgentApprovalMode,
  fleetUnattendedAgentLaunchAllowed,
} from "@/lib/fleet/confinement";

describe("Fleet confinement approval", () => {
  it("requires explicit consent for unconfined prompt bypass", () => {
    expect(fleetAgentApprovalMode(DEFAULT_FLEET_AUTOMATION_POLICY)).toBe(
      "prompt"
    );
    expect(
      fleetUnattendedAgentLaunchAllowed(DEFAULT_FLEET_AUTOMATION_POLICY)
    ).toBe(false);

    const consented = {
      ...DEFAULT_FLEET_AUTOMATION_POLICY,
      allowUnconfinedAgents: true,
    };
    expect(fleetAgentApprovalMode(consented)).toBe("full-bypass");
    expect(fleetUnattendedAgentLaunchAllowed(consented)).toBe(true);
  });
});
