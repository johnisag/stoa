// @vitest-environment jsdom
/**
 * Settings-file selector disclosure contract:
 * - Picking a listed file sets the box and keeps its contents COLLAPSED behind an
 *   explicit "View file" button (selecting must not dump JSON into the dialog).
 * - The button toggles to "Hide file" while the masked contents are shown.
 * - An empty box IS the default file, so it stays previewable without typing the
 *   name, and the default chip reads as selected.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SettingsFileSelector } from "@/components/NewSessionDialog/SettingsFileSelector";

const FILES = ["settings.json", "settings-kimi.json"];
const MASKED = '{\n  "ANTHROPIC_API_KEY": "XXX"\n}';
// testing-library normalizes whitespace, so match the content by fragment.
const SHOWN = /ANTHROPIC_API_KEY/;

function Harness({ initial = "" }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return <SettingsFileSelector value={value} onChange={setValue} />;
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function mockFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    return url.includes("?file=")
      ? json({
          name: decodeURIComponent(url.split("?file=")[1]),
          content: MASKED,
        })
      : json({ files: FILES });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SettingsFileSelector", () => {
  it("lists the settings files the server reports", async () => {
    mockFetch();
    render(<Harness initial="settings-kimi.json" />);
    await waitFor(() =>
      expect(screen.getByText("settings-kimi.json")).toBeTruthy()
    );
    expect(screen.getByText("settings.json")).toBeTruthy();
  });

  it("selecting a file sets it without revealing its contents", async () => {
    mockFetch();
    render(<Harness initial="settings.json" />);
    await waitFor(() =>
      expect(screen.getByText("settings-kimi.json")).toBeTruthy()
    );

    fireEvent.click(screen.getByText("settings-kimi.json"));

    const box = screen.getByLabelText("Settings file") as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe("settings-kimi.json"));
    // Collapsed: no content block, and the affordance says "View".
    expect(screen.queryByText(SHOWN)).toBeNull();
    expect(
      screen.getByRole("button", {
        name: /View file \(API keys shown as XXX\)/,
      })
    ).toBeTruthy();
  });

  it("View reveals the masked contents and toggles to Hide", async () => {
    mockFetch();
    render(<Harness initial="settings-kimi.json" />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /View file/ })).toBeTruthy()
    );

    fireEvent.click(screen.getByRole("button", { name: /View file/ }));
    await waitFor(() => expect(screen.getByText(SHOWN)).toBeTruthy());
    expect(screen.getByRole("button", { name: "Hide file" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Hide file" }));
    expect(screen.queryByText(SHOWN)).toBeNull();
  });

  it("treats an empty box as the default file, still previewable", async () => {
    const fetchMock = mockFetch();
    render(<Harness initial="" />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /View file/ })).toBeTruthy()
    );

    // The default chip reads as selected because an empty box means settings.json.
    expect(
      screen
        .getByRole("button", { name: "settings.json" })
        .getAttribute("aria-pressed")
    ).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: /View file/ }));
    await waitFor(() => expect(screen.getByText(SHOWN)).toBeTruthy());
    expect(
      fetchMock.mock.calls.some(([u]) =>
        String(u).includes("file=settings.json")
      )
    ).toBe(true);
  });
});
