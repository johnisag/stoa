import { describe, it, expect } from "vitest";
import { getProviderDefinition } from "@/lib/providers/registry";
import {
  getModelOptions,
  getDefaultModelForAgent,
  isSupportedModelForAgent,
  resolveExactModelForAgent,
  resolveModelForAgent,
  isFreeTextModelAgent,
  nextModelOnAgentChange,
  isSafeModel,
  picksModelInSession,
} from "@/lib/model-catalog";

describe("resolveExactModelForAgent", () => {
  it("rejects unsafe and unsupported explicit static models without clamping", () => {
    expect(resolveExactModelForAgent("claude", "gpt-5.5")).toEqual({
      ok: false,
      error: "model is not supported by claude",
    });
    expect(resolveExactModelForAgent("claude", "sonnet;whoami")).toEqual({
      ok: false,
      error: "model is not a safe claude model id",
    });
  });

  it("preserves provider-owned dynamic ids and explicit defaults", () => {
    expect(
      resolveExactModelForAgent("hermes", "openrouter/vendor-model")
    ).toEqual({ ok: true, model: "openrouter/vendor-model" });
    expect(resolveExactModelForAgent("hermes", null)).toEqual({
      ok: true,
      model: "kimi-k3",
    });
    expect(resolveExactModelForAgent("kimi", null)).toEqual({
      ok: true,
      model: null,
    });
  });

  it("accepts ANY safe free-text codex slug (incl. legacy/unknown ones)", () => {
    // Codex is free-text: its --model takes arbitrary slugs, so even a slug
    // from the frozen legacy catalog (gpt-5.2-codex) or an unseen custom id
    // resolves verbatim; only unsafe or Claude-owned tokens are refused.
    expect(resolveExactModelForAgent("codex", "gpt-5.2-codex")).toEqual({
      ok: true,
      model: "gpt-5.2-codex",
    });
    expect(resolveExactModelForAgent("codex", "my-provider/custom")).toEqual({
      ok: true,
      model: "my-provider/custom",
    });
    expect(resolveExactModelForAgent("codex", null)).toEqual({
      ok: true,
      model: null,
    }); // blank → Codex's own configured default
    expect(resolveExactModelForAgent("codex", "opus")).toEqual({
      ok: false,
      error: "model belongs to a different provider catalog, not codex",
    });
  });

  it("rejects a static model owned by another provider on dynamic agents", () => {
    expect(resolveExactModelForAgent("hermes", "gpt-5.5")).toEqual({
      ok: false,
      error: "model belongs to a different provider catalog, not hermes",
    });
  });
});

describe("isSafeModel — shell-safe model-id guard (POSIX tmux `-m` injection defense)", () => {
  it("accepts catalog + provider-qualified model ids", () => {
    for (const m of [
      "sonnet",
      "opus",
      "gpt-5.4-mini",
      "claude-opus-4-8",
      "anthropic/claude-opus-4.8",
    ]) {
      expect(isSafeModel(m)).toBe(true);
    }
  });

  it("accepts gateway suffixes and routing prefixes ([1m], kimi:, glm:, ali:)", () => {
    // Exact gateway ids like glm-5.4[1m] and connection prefixes like
    // kimi:k3.1-pro[1m] must be storable — they are inert inside the
    // downstream shell-quoting (brackets are NOT in shellQuoteArg's bare-word
    // class, so the tmux path double-quotes them).
    for (const m of [
      "glm-5.4[1m]",
      "kimi:k3.1-pro[1m]",
      "glm:glm-5.4[1m]",
      "ali:auto",
      "k3.1-pro[1m]",
    ]) {
      expect(isSafeModel(m)).toBe(true);
    }
  });

  it("rejects shell metacharacters that could break out of the `-m <model>` launch", () => {
    for (const m of [
      "a b",
      "x; rm -rf /",
      "a|b",
      "$(whoami)",
      "`id`",
      'a"b',
      "a'b",
      "a&b",
      "a\nb",
      "a{b}", // braces stay rejected — only square brackets are allowed
      "a]b; touch /tmp/pwned", // a bracket does NOT launder a metacharacter
      "kimi:x$(id)",
      "kimi:",
      "glm:",
      "ali:",
    ]) {
      expect(isSafeModel(m)).toBe(false);
    }
  });
});

describe("model catalog — static agent (claude)", () => {
  it("claude: dropdown list + sonnet default + validates against the list", () => {
    expect(getModelOptions("claude").length).toBeGreaterThan(0);
    expect(getDefaultModelForAgent("claude")).toBe("sonnet");
    expect(isSupportedModelForAgent("claude", "opus")).toBe(true);
    expect(isSupportedModelForAgent("claude", "not-a-model")).toBe(false);
    expect(resolveModelForAgent("claude", "opus")).toBe("opus");
    expect(resolveModelForAgent("claude", "bogus")).toBe("sonnet"); // invalid → default
  });
});

describe("model catalog — free-text agent (codex)", () => {
  it("is flagged free-text and offers no static list", () => {
    expect(isFreeTextModelAgent("codex")).toBe(true);
    expect(getModelOptions("codex")).toEqual([]); // free-text early return
    expect(picksModelInSession("codex")).toBe(false); // --model drives the launch
  });

  it("defaults BLANK so a missing model delegates to Codex's own config", () => {
    expect(getDefaultModelForAgent("codex")).toBe("");
    expect(resolveModelForAgent("codex", "")).toBe("");
    expect(resolveModelForAgent("codex", null)).toBe("");
    expect(resolveModelForAgent("codex", undefined)).toBe("");
  });

  it("accepts any non-empty safe model verbatim (incl. legacy catalog slugs)", () => {
    expect(isSupportedModelForAgent("codex", "gpt-5.5")).toBe(true);
    expect(isSupportedModelForAgent("codex", "my-provider/custom")).toBe(true);
    expect(isSupportedModelForAgent("codex", "")).toBe(false);
    expect(resolveModelForAgent("codex", "  gpt-5.3-codex  ")).toBe(
      "gpt-5.3-codex"
    );
    // A legacy stored codex slug still launches verbatim: the frozen legacy
    // catalog is FOREIGN-detection only, never a constraint on codex itself.
    expect(resolveModelForAgent("codex", "gpt-5.5")).toBe("gpt-5.5");
    expect(resolveModelForAgent("codex", "bogus-but-safe")).toBe(
      "bogus-but-safe"
    );
  });

  it("drops a FOREIGN static model (Claude's) to the blank default", () => {
    // A project's Claude-centric default_model ('sonnet'/'opus') must not leak
    // into codex — blank means Codex launches on its own configured default.
    expect(resolveModelForAgent("codex", "opus")).toBe("");
    expect(resolveModelForAgent("codex", "sonnet")).toBe("");
    expect(resolveModelForAgent("codex", "haiku")).toBe("");
  });

  it("legacy codex slugs stay FOREIGN for OTHER agents (detector role)", () => {
    // The frozen CODEX_MODEL_OPTIONS table exists so a legacy stored codex
    // model is still recognized as another provider's catalog entry…
    expect(resolveModelForAgent("hermes", "gpt-5.4")).toBe("kimi-k3");
    expect(resolveModelForAgent("kilo", "gpt-5.5")).toBe("");
    expect(resolveModelForAgent("freehand", "gpt-5.3-codex")).toBe("");
    // …while for codex itself the same slug is its own (not foreign).
    expect(resolveModelForAgent("codex", "gpt-5.4")).toBe("gpt-5.4");
  });
});

describe("model catalog — free-text agents (hermes, kilo, kimi)", () => {
  it("is flagged free-text (vs. static agents)", () => {
    expect(isFreeTextModelAgent("hermes")).toBe(true);
    expect(isFreeTextModelAgent("codex")).toBe(true);
    expect(isFreeTextModelAgent("claude")).toBe(false);
  });

  it("offers no static list but has an explicit default model", () => {
    expect(getModelOptions("hermes")).toEqual([]);
    // Hermes is free-text (no dropdown) but Stoa gives it an explicit default so
    // a fresh session launches `hermes -m kimi-k3` (Moonshot AI / Kimi K3).
    expect(getDefaultModelForAgent("hermes")).toBe("kimi-k3");
  });

  it("accepts any non-empty model verbatim; empty → the configured default", () => {
    expect(
      isSupportedModelForAgent("hermes", "anthropic/claude-sonnet-4.6")
    ).toBe(true);
    expect(isSupportedModelForAgent("hermes", "")).toBe(false);
    // free-text passes through (trimmed), never coerced to a catalog value
    expect(resolveModelForAgent("hermes", "  openrouter/x  ")).toBe(
      "openrouter/x"
    );
    // empty/missing → the configured Hermes default
    expect(resolveModelForAgent("hermes", "")).toBe("kimi-k3");
    expect(resolveModelForAgent("hermes", null)).toBe("kimi-k3");
    expect(resolveModelForAgent("hermes", undefined)).toBe("kimi-k3");
  });

  it("does NOT inherit another agent's static model (the opus 404 bug)", () => {
    // A project's default_model column defaults to "sonnet" (Claude-centric) and
    // can be "opus"/a Codex id. Passing that to Hermes would yield `hermes -m
    // opus` → Anthropic 404 model: opus. resolveModelForAgent must drop a
    // foreign static model and fall back to Hermes's own default instead.
    expect(resolveModelForAgent("hermes", "opus")).toBe("kimi-k3");
    expect(resolveModelForAgent("hermes", "sonnet")).toBe("kimi-k3");
    expect(resolveModelForAgent("hermes", "haiku")).toBe("kimi-k3");
    expect(resolveModelForAgent("hermes", "gpt-5.4")).toBe("kimi-k3");
    // but a genuine provider-qualified Hermes model still passes through
    expect(resolveModelForAgent("hermes", "anthropic/claude-opus-4.8")).toBe(
      "anthropic/claude-opus-4.8"
    );
  });
});

describe("model catalog — free-text agents (kilo + kimi)", () => {
  it("is flagged free-text", () => {
    expect(isFreeTextModelAgent("kilo")).toBe(true);
    expect(isFreeTextModelAgent("kimi")).toBe(true);
  });

  it("offers no static list and falls back to the agent's own default", () => {
    expect(getModelOptions("kilo")).toEqual([]);
    expect(getModelOptions("kimi")).toEqual([]);
    // Empty model → agent default (empty string means "use the agent's config").
    expect(getDefaultModelForAgent("kilo")).toBe("");
    expect(getDefaultModelForAgent("kimi")).toBe("");
  });

  it("accepts any non-empty model verbatim; empty → the agent default", () => {
    for (const agent of ["kilo", "kimi"] as const) {
      expect(isSupportedModelForAgent(agent, "provider/model-name")).toBe(true);
      expect(isSupportedModelForAgent(agent, "")).toBe(false);
      expect(resolveModelForAgent(agent, "  openai/gpt-5  ")).toBe(
        "openai/gpt-5"
      );
      expect(resolveModelForAgent(agent, "")).toBe("");
      expect(resolveModelForAgent(agent, null)).toBe("");
    }
  });

  it("does NOT inherit another agent's static model", () => {
    for (const agent of ["kilo", "kimi"] as const) {
      expect(resolveModelForAgent(agent, "opus")).toBe("");
      expect(resolveModelForAgent(agent, "sonnet")).toBe("");
      expect(resolveModelForAgent(agent, "gpt-5.4")).toBe("");
      // but a genuine provider-qualified model still passes through
      expect(resolveModelForAgent(agent, "anthropic/claude-opus-4.8")).toBe(
        "anthropic/claude-opus-4.8"
      );
    }
  });
});

describe("model catalog — OpenCode and FreeHand defaults", () => {
  it("OpenCode picks its model in-session, so Stoa records none", () => {
    expect(picksModelInSession("opencode")).toBe(true);
    expect(isFreeTextModelAgent("opencode")).toBe(true); // never Claude's list
    expect(getModelOptions("opencode")).toEqual([]);
    expect(getDefaultModelForAgent("opencode")).toBe("");
    expect(resolveModelForAgent("opencode", null)).toBe("");
    // A typed or stale project model would never reach the launch: dropped.
    expect(resolveModelForAgent("opencode", "kimi/k3.1-pro")).toBe("");
    expect(resolveModelForAgent("opencode", "sonnet")).toBe("");
    expect(nextModelOnAgentChange("opencode", "opus")).toBe("");
  });

  it("Prime defaults to Kimi K3.1 Pro and keeps a typed provider/model", () => {
    expect(getDefaultModelForAgent("prime")).toBe("kimi-coding/k3.1-pro");
    expect(resolveModelForAgent("prime", null)).toBe("kimi-coding/k3.1-pro");
    expect(resolveModelForAgent("prime", "zai/glm-5.4")).toBe("zai/glm-5.4");
  });

  it("only an agent without a launch model flag picks it in-session", () => {
    for (const agent of [
      "claude",
      "codex",
      "hermes",
      "kilo",
      "kimi",
      "prime",
      "freehand",
      "qwen",
    ] as const) {
      expect(picksModelInSession(agent)).toBe(false);
    }
    expect(picksModelInSession("shell")).toBe(false); // no agent model at all
    // A legacy/unknown stored agent type must not throw.
    expect(picksModelInSession("legacy-agent" as never)).toBe(false);
    expect(() =>
      resolveModelForAgent("legacy-agent" as never, "opus")
    ).not.toThrow();
  });

  it("FreeHand defaults to blank (its own active connection) with prefix-routed models", () => {
    expect(isFreeTextModelAgent("freehand")).toBe(true);
    expect(getModelOptions("freehand")).toEqual([]);
    // No Stoa-owned default: blank delegates to FreeHand's own connection.
    expect(getDefaultModelForAgent("freehand")).toBe("");
    expect(resolveModelForAgent("freehand", null)).toBe("");
    expect(resolveModelForAgent("freehand", "")).toBe("");
    // A foreign static model still falls back to blank (never forwarded).
    expect(resolveModelForAgent("freehand", "sonnet")).toBe("");
    // Connection-routing prefixes and gateway [1m] suffixes pass through
    // verbatim — the launch boundary (resolveFreehandLaunch) routes them.
    expect(resolveModelForAgent("freehand", "kimi:k3.1-pro[1m]")).toBe(
      "kimi:k3.1-pro[1m]"
    );
    expect(resolveModelForAgent("freehand", "glm:glm-5.4[1m]")).toBe(
      "glm:glm-5.4[1m]"
    );
    expect(resolveModelForAgent("freehand", "glm-5.4")).toBe("glm-5.4");
    expect(getProviderDefinition("freehand").supportsInitialPrompt).toBe(false);
  });

  it("qwen is free-text with a blank default (its own config) and no static list", () => {
    expect(isFreeTextModelAgent("qwen")).toBe(true);
    expect(getModelOptions("qwen")).toEqual([]);
    expect(getDefaultModelForAgent("qwen")).toBe("");
    expect(resolveModelForAgent("qwen", null)).toBe("");
    expect(resolveModelForAgent("qwen", "qwen3-coder-plus")).toBe(
      "qwen3-coder-plus"
    );
    // A foreign static model must NOT leak in.
    expect(resolveModelForAgent("qwen", "opus")).toBe("");
    expect(resolveModelForAgent("qwen", "gpt-5.5")).toBe("");
    expect(resolveExactModelForAgent("qwen", null)).toEqual({
      ok: true,
      model: null,
    });
  });
});

describe("nextModelOnAgentChange (model carry-over on agent switch)", () => {
  it("static -> free-text: resets to the free-text agent's default (no leak)", () => {
    // No static model name leaks into Hermes; it resets to Hermes's own default.
    expect(nextModelOnAgentChange("hermes", "sonnet")).toBe("kimi-k3");
    expect(nextModelOnAgentChange("hermes", "gpt-5.4")).toBe("kimi-k3");
    // Codex has NO Stoa-owned default: switching to it resets to blank so a
    // static name can't leak in as a bogus `--model`.
    expect(nextModelOnAgentChange("codex", "sonnet")).toBe("");
    expect(nextModelOnAgentChange("codex", "gpt-5.4")).toBe("");
  });

  it("free-text -> static: drops the free-text value for the static default", () => {
    expect(
      nextModelOnAgentChange("claude", "anthropic/claude-sonnet-4.6")
    ).toBe("sonnet");
  });

  it("static -> static: keeps a valid model, else the new agent's default", () => {
    expect(nextModelOnAgentChange("claude", "opus")).toBe("opus");
  });
});

describe("model catalog — free-text agents (kilo + kimi)", () => {
  it.each(["kilo", "kimi"] as const)(
    "%s: is flagged free-text, has no static list, defaults to empty",
    (agent) => {
      expect(isFreeTextModelAgent(agent)).toBe(true);
      expect(getModelOptions(agent)).toEqual([]);
      expect(getDefaultModelForAgent(agent)).toBe("");
    }
  );

  it.each(["kilo", "kimi"] as const)(
    "%s: accepts any non-empty model verbatim; drops foreign static models",
    (agent) => {
      expect(
        isSupportedModelForAgent(agent, "anthropic/claude-sonnet-4.6")
      ).toBe(true);
      // A static Claude/Codex model must NOT leak in.
      expect(resolveModelForAgent(agent, "opus")).toBe("");
      expect(resolveModelForAgent(agent, "sonnet")).toBe("");
      expect(resolveModelForAgent(agent, "gpt-5.5")).toBe("");
      // A genuine free-text model passes through.
      expect(resolveModelForAgent(agent, "openrouter/x")).toBe("openrouter/x");
      // Empty → agent picks its own default (no model flag).
      expect(resolveModelForAgent(agent, "")).toBe("");
      expect(resolveModelForAgent(agent, null)).toBe("");
    }
  );

  it("nextModelOnAgentChange resets to empty when switching to a free-text agent", () => {
    expect(nextModelOnAgentChange("kilo", "sonnet")).toBe("");
    expect(nextModelOnAgentChange("kimi", "gpt-5.5")).toBe("");
    expect(nextModelOnAgentChange("qwen", "sonnet")).toBe("");
    expect(nextModelOnAgentChange("freehand", "glm-5.4")).toBe("");
  });
});
