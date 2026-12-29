// @vitest-environment jsdom
/**
 * Hermes New Session provider + model dropdowns, and the end-to-end launch
 * plumbing that turns the chosen `<provider>:<model>` token into
 * `hermes --provider <slug> -m <model>`.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { ModelSelector } from "@/components/NewSessionDialog/ModelSelector";
import { useNewSessionForm } from "@/components/NewSessionDialog/hooks/useNewSessionForm";
import {
  HERMES_PROVIDER_OPTIONS,
  formatHermesModelToken,
  parseHermesModelSelection,
  resolveHermesLaunch,
} from "@/lib/providers/hermes";
import {
  HERMES_DEFAULT_MODEL,
  isSafeModel,
  resolveModelForAgent,
} from "@/lib/model-catalog";
import { buildAgentArgs, spawnToShellCommand } from "@/lib/providers";
import { buildAgentArgsForSession } from "@/lib/session-launch";
import type { Session } from "@/lib/db";
import type { CreateSessionInput } from "@/data/sessions";

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
}));

vi.mock("@/data/sessions", () => ({
  useCreateSession: () => ({
    mutate: mocks.mutate,
    reset: mocks.reset,
    isPending: false,
    isSuccess: false,
    error: null,
  }),
}));

vi.mock("@/stores/initialPrompt", () => ({
  setPendingPrompt: vi.fn(),
}));

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  localStorage.clear();
  mocks.mutate.mockReset();
  mocks.reset.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ isGitRepo: false, homeDir: "/home/ada" }),
          {
            status: 200,
          }
        )
    )
  );
});

afterEach(cleanup);

function chooseOption(comboboxName: string, optionName: string) {
  fireEvent.keyDown(screen.getByLabelText(comboboxName), { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name: optionName }));
}

function StatefulHermesSelector({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  return (
    <form>
      <ModelSelector agentType="hermes" value={value} onChange={setValue} />
    </form>
  );
}

describe("Hermes provider/model catalog", () => {
  it("offers z.ai with GLM 5.4 and canonical provider slugs; every token is write-safe", () => {
    const ids = HERMES_PROVIDER_OPTIONS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    const zai = HERMES_PROVIDER_OPTIONS.find((p) => p.id === "zai");
    expect(zai).toBeTruthy();
    expect(zai!.models.some((m) => m.value === "glm-5.4")).toBe(true);

    // Every selectable pair survives the server's isSafeModel write guard and
    // passes resolveModelForAgent verbatim.
    for (const provider of HERMES_PROVIDER_OPTIONS) {
      expect(provider.models.length).toBeGreaterThan(0);
      for (const model of provider.models) {
        const token = formatHermesModelToken(provider.id, model.value);
        expect(isSafeModel(token)).toBe(true);
        expect(token.length).toBeLessThanOrEqual(200);
        expect(token.startsWith("-")).toBe(false);
        expect(resolveModelForAgent("hermes", token)).toBe(token);
      }
    }
  });
});

describe("ModelSelector for Hermes — two dropdowns", () => {
  it("renders labeled Provider and Model dropdowns (no text box), defaulting to Z.AI / GLM 5.4", () => {
    render(<StatefulHermesSelector initial={HERMES_DEFAULT_MODEL} />);
    expect(HERMES_DEFAULT_MODEL).toBe("zai:glm-5.4");
    expect(screen.getByLabelText("Provider").textContent).toContain("Z.AI");
    expect(screen.getByLabelText("Model").textContent).toContain("GLM 5.4");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("updates the model list when provider changes and emits provider:model tokens", () => {
    render(<StatefulHermesSelector initial="zai:glm-5.3" />);
    expect(screen.getByLabelText("Provider").textContent).toContain("Z.AI");
    expect(screen.getByLabelText("Model").textContent).toContain("GLM 5.3");

    // Switch provider Z.AI -> Kimi / Moonshot: model resets to that provider's default.
    chooseOption("Provider", "Kimi / Moonshot");
    expect(screen.getByLabelText("Provider").textContent).toContain(
      "Kimi / Moonshot"
    );
    expect(screen.getByLabelText("Model").textContent).toContain("Kimi K3");
    expect(
      screen.getByText(/hermes --provider kimi-coding -m kimi-k3/)
    ).toBeTruthy();

    // Model dropdown now lists Kimi models, NOT Z.AI's GLM models.
    fireEvent.keyDown(screen.getByLabelText("Model"), { key: "Enter" });
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options).toContain("Kimi K2.7 Code");
    expect(options).not.toContain("GLM 5.4");
    fireEvent.click(screen.getByRole("option", { name: "Kimi K2.7 Code" }));
    expect(screen.getByLabelText("Model").textContent).toContain(
      "Kimi K2.7 Code"
    );
    expect(
      screen.getByText(/hermes --provider kimi-coding -m kimi-k2.7-code/)
    ).toBeTruthy();

    // Switch back to Z.AI and pick GLM 5.4.
    chooseOption("Provider", "Z.AI");
    chooseOption("Model", "GLM 5.4");
    expect(screen.getByLabelText("Provider").textContent).toContain("Z.AI");
    expect(screen.getByLabelText("Model").textContent).toContain("GLM 5.4");
    expect(screen.getByText(/hermes --provider zai -m glm-5.4/)).toBeTruthy();
  });

  it("lists Z.AI models including GLM 5.4 under the Z.AI Model dropdown", () => {
    render(<StatefulHermesSelector initial="zai:glm-5.4" />);
    fireEvent.keyDown(screen.getByLabelText("Model"), { key: "Enter" });
    expect(screen.getByRole("option", { name: "GLM 5.4" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "GLM 5.3" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Kimi K3" })).toBeNull();
  });

  it("leaves other harnesses' model controls unchanged", () => {
    const { rerender } = render(
      <ModelSelector agentType="claude" value="sonnet" onChange={() => {}} />
    );
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(screen.queryByLabelText("Provider")).toBeNull();

    rerender(<ModelSelector agentType="codex" value="" onChange={() => {}} />);
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect(screen.queryByLabelText("Provider")).toBeNull();
  });
});

describe("useNewSessionForm Hermes selection → create payload", () => {
  it("submits the chosen provider:model token as model for hermes", async () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        open: true,
        projects: [],
        onCreated: vi.fn(),
        onClose: vi.fn(),
      })
    );

    act(() => result.current.handleAgentTypeChange("hermes"));
    expect(result.current.model).toBe("zai:glm-5.4");

    act(() => result.current.setModel("zai:glm-5.4"));
    await act(async () => {
      await result.current.handleSubmit({
        preventDefault: () => {},
      } as unknown as React.FormEvent);
    });

    const payload = mocks.mutate.mock.calls.at(-1)?.[0] as CreateSessionInput;
    expect(payload.agentType).toBe("hermes");
    expect(payload.model).toBe("zai:glm-5.4");
  });
});

describe("buildAgentArgs / session launch for Hermes", () => {
  it("passes --provider and stripped -m for provider-qualified tokens", () => {
    expect(buildAgentArgs("hermes", { model: "zai:glm-5.4" })).toEqual({
      binary: "hermes",
      args: ["--provider", "zai", "-m", "glm-5.4"],
    });
    expect(
      buildAgentArgs("hermes", { autoApprove: true, model: "zai:glm-5.4" }).args
    ).toEqual(["--yolo", "--provider", "zai", "-m", "glm-5.4"]);
    expect(
      buildAgentArgs("hermes", {
        model: "kimi-coding:kimi-k3",
        sessionId: "20260531_133925_98d9fc",
      }).args
    ).toEqual([
      "--provider",
      "kimi-coding",
      "-m",
      "kimi-k3",
      "--resume",
      "20260531_133925_98d9fc",
    ]);
  });

  it("splits only on the first colon and only for known provider slugs", () => {
    expect(
      buildAgentArgs("hermes", {
        model: "openrouter:poolside/laguna-m.1:free",
      }).args
    ).toEqual(["--provider", "openrouter", "-m", "poolside/laguna-m.1:free"]);
    expect(resolveHermesLaunch("moa:some-preset")).toEqual({
      provider: null,
      model: "moa:some-preset",
    });
    // Non-allowlisted / unknown prefix stays an ordinary free-text model.
    expect(
      buildAgentArgs("hermes", { model: "custom-endpoint:my-model" }).args
    ).toEqual(["-m", "custom-endpoint:my-model"]);
  });

  it("preserves legacy bare model behavior (no --provider) and empty model", () => {
    expect(buildAgentArgs("hermes", { model: "kimi-k3" }).args).toEqual([
      "-m",
      "kimi-k3",
    ]);
    expect(
      buildAgentArgs("hermes", { model: "anthropic/claude-sonnet-4.6" }).args
    ).toEqual(["-m", "anthropic/claude-sonnet-4.6"]);
    expect(buildAgentArgs("hermes", {}).args).toEqual([]);
    expect(buildAgentArgs("hermes", { model: "" }).args).toEqual([]);
  });

  it("flows from a persisted Session row through buildAgentArgsForSession and shell quoting", () => {
    const row = {
      id: "s1",
      name: "Hermes GLM",
      tmux_name: "hermes-s1",
      created_at: "",
      updated_at: "",
      status: "idle",
      working_directory: "/repo",
      current_directory: null,
      parent_session_id: null,
      claude_session_id: null,
      model: "zai:glm-5.4",
      project_id: null,
      worktree_id: null,
      worktree_path: null,
      branch_name: null,
      agent_type: "hermes",
      auto_approve: true,
      approval_mode: "auto",
      settings_file: null,
      launch_options_json: null,
      task_occurrence_id: null,
    } as unknown as Session;

    const spawn = buildAgentArgsForSession(row);
    expect(spawn.binary).toBe("hermes");
    expect(spawn.args).toEqual([
      "--yolo",
      "--provider",
      "zai",
      "-m",
      "glm-5.4",
    ]);
    expect(spawnToShellCommand(spawn)).toBe(
      "hermes --yolo --provider zai -m glm-5.4"
    );
  });
});

describe("parseHermesModelSelection", () => {
  it("maps bare legacy default models to their owning provider", () => {
    expect(parseHermesModelSelection("kimi-k3")).toEqual({
      providerId: "kimi-coding",
      model: "kimi-k3",
    });
    expect(parseHermesModelSelection("zai:glm-5.4")).toEqual({
      providerId: "zai",
      model: "glm-5.4",
    });
  });
});
