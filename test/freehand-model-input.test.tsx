// @vitest-environment jsdom
/**
 * FreeHand's model field: free text PLUS autocomplete. The input carries a
 * datalist of the routing-prefix tokens (kimi:/glm:/ali:) as suggestions while
 * remaining a plain text box — any value can be typed, blank = active
 * connection.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ModelSelector } from "@/components/NewSessionDialog/ModelSelector";
import {
  FREEHAND_MODEL_PLACEHOLDER,
  FREEHAND_MODEL_SUGGESTIONS,
} from "@/lib/model-catalog";

afterEach(cleanup);

describe("ModelSelector for freehand", () => {
  it("renders a free-text input wired to the shared datalist suggestions", () => {
    render(<ModelSelector agentType="freehand" value="" onChange={() => {}} />);

    const input = screen.getByPlaceholderText(FREEHAND_MODEL_PLACEHOLDER);
    expect(input).toBeTruthy();
    const listId = input.getAttribute("list");
    expect(listId).toBeTruthy();

    const datalist = document.getElementById(listId as string);
    expect(datalist?.tagName).toBe("DATALIST");
    const options = Array.from(datalist?.querySelectorAll("option") ?? []);
    expect(options.map((o) => o.getAttribute("value"))).toEqual(
      FREEHAND_MODEL_SUGGESTIONS.map((s) => s.value)
    );
    // Every suggestion is one of the documented routing tokens.
    for (const s of FREEHAND_MODEL_SUGGESTIONS) {
      expect(s.value).toMatch(/^(kimi|glm|ali):/);
    }
  });

  it("keeps free text: typing an arbitrary model fires onChange verbatim", () => {
    const onChange = vi.fn();
    render(<ModelSelector agentType="freehand" value="" onChange={onChange} />);

    const input = screen.getByPlaceholderText(FREEHAND_MODEL_PLACEHOLDER);
    fireEvent.change(input, { target: { value: "kimi:k9-turbo[2m]" } });
    expect(onChange).toHaveBeenCalledWith("kimi:k9-turbo[2m]");
  });

  it("shows the typed value and the routing hint", () => {
    render(
      <ModelSelector
        agentType="freehand"
        value="ali:auto"
        onChange={() => {}}
      />
    );
    const input = screen.getByPlaceholderText(FREEHAND_MODEL_PLACEHOLDER);
    expect((input as HTMLInputElement).value).toBe("ali:auto");
    expect(screen.getByText(/Prefix with kimi:/)).toBeTruthy();
  });
});
