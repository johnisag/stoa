// @vitest-environment jsdom
/**
 * Regression: the DESKTOP Files editor must offer a direct, visible,
 * dirty-gated Save button with an accessible name, using the exact same save
 * path (`saveFile` -> POST /api/files/content, toast on failure) as mobile's
 * Save button and Mod+S — with no unsaved-close workaround.
 *
 * Hidden when clean, disabled while saving, visible again (still dirty) after
 * a failed save. Uses the real FileExplorer, useFileEditor and FileTabs; mocks
 * sit at the server boundary (fetch) plus CodeMirror's DOM editor surface.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Extension } from "@codemirror/state";

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  extensions: [] as unknown[],
  saveRequests: [] as Array<{ path: string; content: string }>,
  saveHandler: null as null | (() => Promise<unknown>),
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: vi.fn() },
}));

// Replace only CodeMirror's DOM surface so jsdom never measures CM6 geometry;
// keep `extensions` so Mod-s can be driven exactly as FileEditor wired it.
vi.mock("@uiw/react-codemirror", () => ({
  default: ({
    value,
    onChange,
    extensions,
    readOnly,
  }: {
    value: string;
    onChange: (value: string) => void;
    extensions?: Extension[];
    readOnly?: boolean;
  }) => {
    mocks.extensions.push(extensions ?? []);
    return (
      <textarea
        aria-label="Code editor"
        value={value}
        readOnly={readOnly}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  },
}));

import { FileExplorer } from "@/components/FileExplorer";
import { useFileEditor } from "@/hooks/useFileEditor";

const FILE_PATH = "/repo/a.ts";
const INITIAL_CONTENT = "const a = 1;\n";

function jsonResponse(data: unknown) {
  return {
    ok: true,
    json: async () => data,
  } as Response;
}

const fetchMock = vi.fn(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/files/content") && init?.method === "POST") {
      mocks.saveRequests.push(JSON.parse(String(init.body)));
      if (mocks.saveHandler) {
        return jsonResponse(await mocks.saveHandler());
      }
      return jsonResponse({ success: true });
    }
    if (url.startsWith("/api/files/content")) {
      return jsonResponse({
        path: FILE_PATH,
        content: INITIAL_CONTENT,
        isBinary: false,
        size: INITIAL_CONTENT.length,
      });
    }
    if (url.startsWith("/api/files")) {
      return jsonResponse({
        files: [{ name: "a.ts", path: FILE_PATH, type: "file" }],
      });
    }
    return jsonResponse({});
  }
);

function findModSRun(
  node: unknown,
  seen = new Set<unknown>()
): (() => boolean) | null {
  if (node == null || typeof node !== "object") return null;
  if (seen.has(node)) return null;
  seen.add(node);
  const obj = node as Record<string, unknown>;
  if (obj.key === "Mod-s" && typeof obj.run === "function") {
    return obj.run as () => boolean;
  }
  for (const value of Object.values(obj)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findModSRun(item, seen);
        if (found) return found;
      }
    } else if (value && typeof value === "object") {
      const found = findModSRun(value, seen);
      if (found) return found;
    }
  }
  return null;
}

function Harness() {
  const fileEditor = useFileEditor();
  return <FileExplorer workingDirectory="/repo" fileEditor={fileEditor} />;
}

async function openDirtyEditor() {
  fireEvent.click(
    await screen.findByRole("button", { name: "Open file a.ts" })
  );
  const editor = await screen.findByLabelText("Code editor");
  await waitFor(() =>
    expect((editor as HTMLTextAreaElement).value).toBe(INITIAL_CONTENT)
  );
  return editor as HTMLTextAreaElement;
}

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", {
    value: 1280,
    configurable: true,
    writable: true,
  });
  mocks.toastError.mockReset();
  mocks.extensions.length = 0;
  mocks.saveRequests.length = 0;
  mocks.saveHandler = null;
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Desktop FileExplorer — dirty-gated Save button", () => {
  it("is hidden when clean, saves the dirty content via POST /api/files/content, and hides once saved", async () => {
    render(<Harness />);
    const editor = await openDirtyEditor();

    // Clean file -> no Save button on desktop (previously only mobile had one).
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    fireEvent.change(editor, { target: { value: "const a = 2;\n" } });
    const saveButton = screen.getByRole("button", { name: "Save" });
    expect((saveButton as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull()
    );
    expect(mocks.saveRequests).toEqual([
      { path: FILE_PATH, content: "const a = 2;\n" },
    ]);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("is disabled while saving and stays visible until the save resolves clean", async () => {
    let release!: (value: unknown) => void;
    mocks.saveHandler = () =>
      new Promise((resolve) => {
        release = resolve;
      });

    render(<Harness />);
    const editor = await openDirtyEditor();
    fireEvent.change(editor, { target: { value: "const a = 3;\n" } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // While saving: button is still there (still dirty) but disabled.
    const savingButton = screen.getByRole("button", { name: "Save" });
    expect((savingButton as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      release({ success: true });
    });

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull()
    );
    expect(mocks.saveRequests).toEqual([
      { path: FILE_PATH, content: "const a = 3;\n" },
    ]);
  });

  it("uses the exact same save path as Mod+S and keeps error behavior (toast + stays dirty, no close dialog)", async () => {
    render(<Harness />);
    const editor = await openDirtyEditor();

    // First via Mod+S keymap handler from FileEditor.
    fireEvent.change(editor, { target: { value: "const viaModS = true;\n" } });
    const runModS = findModSRun(mocks.extensions.at(-1));
    expect(runModS).not.toBeNull();
    let handled = false;
    await act(async () => {
      handled = runModS!();
    });
    expect(handled).toBe(true);

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull()
    );
    expect(mocks.saveRequests).toEqual([
      { path: FILE_PATH, content: "const viaModS = true;\n" },
    ]);

    // Now fail a button save: must toast, keep the buffer dirty, and NOT open
    // the unsaved-changes close dialog.
    mocks.saveHandler = async () => ({ error: "Permission denied" });
    fireEvent.change(editor, { target: { value: "const failed = true;\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't save file", {
        description: "Permission denied",
      })
    );
    expect(mocks.saveRequests[1]).toEqual({
      path: FILE_PATH,
      content: "const failed = true;\n",
    });
    const afterFail = await screen.findByRole("button", { name: "Save" });
    expect((afterFail as HTMLButtonElement).disabled).toBe(false);
    expect((editor as HTMLTextAreaElement).value).toBe(
      "const failed = true;\n"
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
