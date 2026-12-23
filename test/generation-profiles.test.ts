/**
 * Execution-profile rules for "Generate from specifications" (WF-011, WF-014):
 * the harness lists come from the provider registries, and a profile is
 * normalized against the trusted catalogs — never swapped silently.
 */
import { describe, expect, it } from "vitest";
import { ASK_PROVIDERS } from "@/lib/ask-provider";
import { PROVIDER_IDS, getProviderDefinition } from "@/lib/providers/registry";
import { isClientId } from "@/lib/pipeline/generation-contract";
import {
  CONDUCTOR_AGENTS,
  profileHidesModel,
  profileModelOptions,
  resolveExecutionProfile,
  SAME_FOR_ALL_AGENTS,
  WORKER_AGENTS,
} from "@/lib/pipeline/generation-profiles";

function resolve(raw: unknown, role: "conductor" | "worker") {
  const out = resolveExecutionProfile(raw, role);
  return out.ok ? out.profile : `REFUSED: ${out.error}`;
}

describe("harness lists", () => {
  it("workers may be any provider except the bare shell", () => {
    expect([...WORKER_AGENTS]).toEqual(
      PROVIDER_IDS.filter((id) => id !== "shell")
    );
  });

  it("the conductor set is the existing one-shot Ask set", () => {
    expect([...CONDUCTOR_AGENTS]).toEqual([...ASK_PROVIDERS]);
  });

  it("same-for-all is the generator ∩ unattended-worker intersection", () => {
    const expected = ASK_PROVIDERS.filter((id) =>
      Boolean(getProviderDefinition(id).autoApproveFlag)
    );
    expect([...SAME_FOR_ALL_AGENTS]).toEqual(expected);
    for (const id of SAME_FOR_ALL_AGENTS) {
      expect(WORKER_AGENTS).toContain(id);
      expect(getProviderDefinition(id).autoApproveFlag).toBeTruthy();
    }
  });

  it("keeps the verified static harnesses and drops harnesses that prompt", () => {
    expect(SAME_FOR_ALL_AGENTS).toContain("claude");
    expect(SAME_FOR_ALL_AGENTS).toContain("codex");
    // No auto-approve flag: it would stop mid-run on a permission prompt.
    expect(SAME_FOR_ALL_AGENTS).not.toContain("prime");
  });
});

describe("conductor profile", () => {
  it("keeps a blank model as the harness default", () => {
    expect(resolve({ agent: "codex" }, "conductor")).toEqual({
      agent: "codex",
      model: null,
    });
    expect(resolve({ agent: "claude", model: "  " }, "conductor")).toEqual({
      agent: "claude",
      model: null,
    });
  });

  it("accepts a catalog model and refuses a foreign one", () => {
    expect(resolve({ agent: "claude", model: "opus" }, "conductor")).toEqual({
      agent: "claude",
      model: "opus",
    });
    // "sonnet" is a Claude token; it is not a Codex model.
    expect(resolve({ agent: "codex", model: "sonnet" }, "conductor")).toMatch(
      /^REFUSED: /
    );
  });

  it("offers a dynamic harness only its trusted generator model", () => {
    expect(resolve({ agent: "hermes", model: "kimi-k3" }, "conductor")).toEqual(
      { agent: "hermes", model: "kimi-k3" }
    );
    expect(
      resolve({ agent: "hermes", model: "zai/glm-9.9" }, "conductor")
    ).toMatch(/^REFUSED: /);
  });

  it("refuses a harness outside the one-shot set and non-string models", () => {
    expect(resolve({ agent: "kimi" }, "conductor")).toMatch(/^REFUSED: /);
    expect(resolve({ agent: "claude", model: 7 }, "conductor")).toMatch(
      /^REFUSED: /
    );
    expect(resolve(null, "conductor")).toMatch(/^REFUSED: /);
    expect(resolve({ agent: "shell" }, "conductor")).toMatch(/^REFUSED: /);
  });
});

describe("worker profile", () => {
  it("accepts any spawnable harness, including ones the generator lacks", () => {
    expect(resolve({ agent: "kimi", model: "kimi-k2" }, "worker")).toEqual({
      agent: "kimi",
      model: "kimi-k2",
    });
    expect(
      resolve({ agent: "prime", model: "kimi-coding/k3.1-pro" }, "worker")
    ).toEqual({ agent: "prime", model: "kimi-coding/k3.1-pro" });
  });

  it("accepts qwen as a worker with a free-text model (blank keeps its own config)", () => {
    expect(
      resolve({ agent: "qwen", model: "qwen3-coder-plus" }, "worker")
    ).toEqual({ agent: "qwen", model: "qwen3-coder-plus" });
    expect(resolve({ agent: "qwen" }, "worker")).toEqual({
      agent: "qwen",
      model: null,
    });
    // A foreign static model is refused (qwen has no static catalog).
    expect(resolve({ agent: "qwen", model: "opus" }, "worker")).toMatch(
      /^REFUSED: /
    );
  });

  it("accepts a FreeHand connection-prefixed model with a [1m] gateway suffix", () => {
    expect(
      resolve({ agent: "freehand", model: "glm:glm-5.4[1m]" }, "worker")
    ).toEqual({ agent: "freehand", model: "glm:glm-5.4[1m]" });
    // The Alibaba route survives the same contract check: "auto" is not a
    // foreign static model, so a Fleet/workflow role can hold it verbatim.
    expect(resolve({ agent: "freehand", model: "ali:auto" }, "worker")).toEqual(
      {
        agent: "freehand",
        model: "ali:auto",
      }
    );
  });

  it("refuses the shell and a foreign static model on a dynamic harness", () => {
    expect(resolve({ agent: "shell" }, "worker")).toMatch(/^REFUSED: /);
    // "opus" belongs to Claude's static catalog, not to Hermes.
    expect(resolve({ agent: "hermes", model: "opus" }, "worker")).toMatch(
      /^REFUSED: /
    );
  });

  it("refuses a model token that is not shell-safe", () => {
    expect(
      resolve({ agent: "kilo", model: "openai/gpt; rm -rf /" }, "worker")
    ).toMatch(/^REFUSED: /);
  });

  it("hides and drops the model for a harness without a launch model flag", () => {
    expect(profileHidesModel("opencode", "worker")).toBe(true);
    expect(profileHidesModel("opencode", "conductor")).toBe(false);
    expect(profileModelOptions("opencode", "worker")).toEqual([]);
    expect(resolve({ agent: "opencode" }, "worker")).toEqual({
      agent: "opencode",
      model: null,
    });
  });

  it("clamps a static harness to its own catalog", () => {
    expect(resolve({ agent: "claude", model: "gpt-5.5" }, "worker")).toMatch(
      /^REFUSED: /
    );
    expect(resolve({ agent: "claude", model: "haiku" }, "worker")).toEqual({
      agent: "claude",
      model: "haiku",
    });
  });
});

describe("client-minted ids", () => {
  it("accepts UUID-shaped tokens only", () => {
    expect(isClientId("3f2a9c1e-7b4d-4e0a-9c11-2f6b8d5a0c77")).toBe(true);
    expect(isClientId("draft_01")).toBe(true);
    // Too short, or carrying anything outside [A-Za-z0-9_-].
    expect(isClientId("short")).toBe(false);
    expect(isClientId("../../etc/passwd".padEnd(20, "x"))).toBe(false);
    expect(isClientId("has space in it")).toBe(false);
    expect(isClientId("a".repeat(65))).toBe(false);
    expect(isClientId(undefined)).toBe(false);
  });
});
