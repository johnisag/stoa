import { describe, expect, it } from "vitest";
import {
  filterFleetUnattendedProviders,
  isFleetUnattendedProvider,
} from "@/lib/fleet/provider-eligibility";
import { getProviderDefinition } from "@/lib/providers/registry";

describe("Fleet unattended provider eligibility", () => {
  it("derives eligibility from verified auto-approve AND launch-model capabilities", () => {
    expect(isFleetUnattendedProvider("claude")).toBe(true);
    expect(isFleetUnattendedProvider("codex")).toBe(true);
    expect(isFleetUnattendedProvider("hermes")).toBe(true);
    expect(isFleetUnattendedProvider("kimi")).toBe(true);
    // --yolo + -m + an interactive launch prompt: Qwen can run unattended on
    // the persisted model.
    expect(getProviderDefinition("qwen").autoApproveFlag).toBe("--yolo");
    expect(getProviderDefinition("qwen").modelFlag).toBe("-m");
    expect(getProviderDefinition("qwen").initialPromptFlag).toBe(
      "--prompt-interactive"
    );
    expect(isFleetUnattendedProvider("qwen")).toBe(true);
    expect(isFleetUnattendedProvider("kilo")).toBe(false);
    expect(isFleetUnattendedProvider("prime")).toBe(false);
    // Main TUI has --auto but no model flag: Fleet couldn't launch the model it
    // persisted, so OpenCode stays interactive-only.
    expect(getProviderDefinition("opencode").autoApproveFlag).toBe("--auto");
    expect(getProviderDefinition("opencode").modelFlag).toBeUndefined();
    expect(isFleetUnattendedProvider("opencode")).toBe(false);
    expect(isFleetUnattendedProvider("freehand")).toBe(false);
    expect(isFleetUnattendedProvider("shell")).toBe(false);
    expect(isFleetUnattendedProvider("unknown")).toBe(false);
  });

  it("filters unsupported providers and duplicates without reordering", () => {
    expect(
      filterFleetUnattendedProviders([
        "kilo",
        "codex",
        "codex",
        "shell",
        "opencode",
        "freehand",
        "prime",
        "claude",
        "qwen",
      ])
    ).toEqual(["codex", "claude", "qwen"]);
  });
});
