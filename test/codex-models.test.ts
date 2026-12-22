import { beforeEach, describe, it, expect, vi } from "vitest";

// lib/codex-models runs the REAL `codex` CLI — never in tests. Mock execFile
// (callback style) and the platform lookups (resolveBinary / isWindows); the
// pure spawn-routing helper is exercised directly for the Windows shim case.
const execFileMock = vi.hoisted(() => vi.fn());
const platform = vi.hoisted(() => ({
  isWindows: false,
  binary: "/usr/bin/codex" as string | null,
}));

vi.mock("child_process", () => ({ execFile: execFileMock }));
vi.mock("@/lib/platform", () => ({
  get isWindows() {
    return platform.isWindows;
  },
  resolveBinary: () => platform.binary,
}));

import {
  getCodexModelOptions,
  clearCodexModelsCache,
  parseCodexModels,
  resolveCodexDebugSpawn,
  CODEX_MODELS_MAX_BUFFER,
  CODEX_MODELS_TIMEOUT_MS,
} from "@/lib/codex-models";

const MODELS_JSON = JSON.stringify({
  models: [
    {
      slug: "gpt-5.5",
      display_name: "GPT-5.5",
      visibility: "public",
      // Fields we must NEVER echo/read (catalog instructions etc.):
      instructions: "a very long server-controlled text",
      supported_in_api_version: 3,
    },
    { slug: "gpt-5.4", display_name: "GPT-5.4", visibility: "listable" },
    { slug: "internal-thing", display_name: "Internal", visibility: "hidden" },
  ],
});

/** Make execFile answer `stdout` (or an error) via the callback interface. */
function mockExecResult(stdout: string | null, error: Error | null = null) {
  execFileMock.mockImplementation(
    (
      _file: string,
      _args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      cb(error, stdout ?? "", "");
    }
  );
}

function execCalls() {
  return execFileMock.mock.calls as Array<
    [string, string[], Record<string, unknown>, unknown]
  >;
}

beforeEach(() => {
  execFileMock.mockReset();
  platform.isWindows = false;
  platform.binary = "/usr/bin/codex";
  clearCodexModelsCache();
});

describe("parseCodexModels — validation/filter of `codex debug models` JSON", () => {
  it("keeps slug/display_name for visible models only", () => {
    expect(parseCodexModels(MODELS_JSON)).toEqual([
      { value: "gpt-5.5", label: "GPT-5.5" },
      { value: "gpt-5.4", label: "GPT-5.4" },
    ]);
  });

  it("falls back to the slug when display_name is missing or blank", () => {
    expect(
      parseCodexModels(
        JSON.stringify({
          models: [
            { slug: "custom-x" },
            { slug: "custom-y", display_name: "  " },
          ],
        })
      )
    ).toEqual([
      { value: "custom-x", label: "custom-x" },
      { value: "custom-y", label: "custom-y" },
    ]);
  });

  it("drops unsafe slugs (defense in depth) and duplicates", () => {
    expect(
      parseCodexModels(
        JSON.stringify({
          models: [
            { slug: "ok-model", display_name: "OK" },
            { slug: "evil; rm -rf /", display_name: "Evil" },
            { slug: "$(id)", display_name: "Evil2" },
            { slug: "ok-model", display_name: "Dup" },
            { slug: "  ", display_name: "Blank" },
            "not-an-object",
            { display_name: "no slug" },
          ],
        })
      )
    ).toEqual([{ value: "ok-model", label: "OK" }]);
  });

  it("treats an absent visibility as listable and only hides explicit 'hidden'", () => {
    expect(
      parseCodexModels(
        JSON.stringify({
          models: [
            { slug: "a" },
            { slug: "b", visibility: "Hidden" },
            { slug: "c", visibility: "preview" },
          ],
        })
      ).map((o) => o.value)
    ).toEqual(["a", "c"]);
  });

  it("returns [] for a valid-but-empty catalog and throws only on malformed JSON", () => {
    expect(parseCodexModels(JSON.stringify({ models: [] }))).toEqual([]);
    expect(parseCodexModels(JSON.stringify({ not_models: true }))).toEqual([]);
    expect(() => parseCodexModels("{not json")).toThrow();
  });

  it("caps the catalog at a bounded number of suggestions", () => {
    const many = Array.from({ length: 250 }, (_, i) => ({
      slug: `model-${i}`,
      display_name: `M${i}`,
    }));
    expect(parseCodexModels(JSON.stringify({ models: many }))).toHaveLength(
      100
    );
  });
});

describe("resolveCodexDebugSpawn — Windows .cmd shim routing", () => {
  it("pass a POSIX path through unchanged (argv array, no shell)", () => {
    expect(
      resolveCodexDebugSpawn("/usr/bin/codex", ["debug", "models"], false)
    ).toEqual({ file: "/usr/bin/codex", args: ["debug", "models"] });
  });

  it("routes a Windows .cmd/.bat through cmd.exe /c WITHOUT shell:true", () => {
    for (const shim of ["C:/npm/codex.cmd", "C:/npm/codex.bat"]) {
      const spawn = resolveCodexDebugSpawn(shim, ["debug", "models"], true);
      expect(spawn.file).toBe(process.env.ComSpec || "cmd.exe");
      expect(spawn.args).toEqual(["/c", shim, "debug", "models"]);
    }
    // A native .exe needs no wrapper.
    expect(
      resolveCodexDebugSpawn("C:/codex/codex.exe", ["debug", "models"], true)
    ).toEqual({ file: "C:/codex/codex.exe", args: ["debug", "models"] });
  });
});

describe("getCodexModelOptions — exec argv, cache, fallback, failure", () => {
  it("execs `codex debug models` with the exact safe argv and bounded opts", async () => {
    mockExecResult(MODELS_JSON);
    const options = await getCodexModelOptions(1_000);
    expect(options).toEqual([
      { value: "gpt-5.5", label: "GPT-5.5" },
      { value: "gpt-5.4", label: "GPT-5.4" },
    ]);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, opts] = execCalls()[0];
    expect(file).toBe("/usr/bin/codex");
    expect(args).toEqual(["debug", "models"]);
    expect(opts).toEqual({
      timeout: CODEX_MODELS_TIMEOUT_MS,
      maxBuffer: CODEX_MODELS_MAX_BUFFER,
      windowsHide: false,
    });
  });

  it("serves the in-memory cache within the TTL (one exec for N calls)", async () => {
    mockExecResult(MODELS_JSON);
    await getCodexModelOptions(1_000);
    await getCodexModelOptions(1_000 + 30_000); // same TTL window
    expect(execFileMock).toHaveBeenCalledTimes(1);
    // After the TTL it re-execs.
    mockExecResult(MODELS_JSON);
    await getCodexModelOptions(1_000 + 60_001);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("falls back to `debug models --bundled` when the live call fails", async () => {
    execFileMock
      .mockImplementationOnce((_f, _a, _o, cb) => cb(new Error("boom"), "", ""))
      .mockImplementationOnce((_f, _a, _o, cb) =>
        cb(null, JSON.stringify({ models: [{ slug: "gpt-5.5" }] }), "")
      );
    const options = await getCodexModelOptions(1_000);
    expect(options).toEqual([{ value: "gpt-5.5", label: "gpt-5.5" }]);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(execCalls()[1][1]).toEqual(["debug", "models", "--bundled"]);
  });

  it("falls back to --bundled on malformed JSON, then yields [] when that fails too", async () => {
    execFileMock
      .mockImplementationOnce((_f, _a, _o, cb) => cb(null, "{not json", ""))
      .mockImplementationOnce((_f, _a, _o, cb) =>
        cb(new Error("nope"), "", "")
      );
    expect(await getCodexModelOptions(1_000)).toEqual([]);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("yields [] when the binary is missing (no exec attempted)", async () => {
    platform.binary = null;
    expect(await getCodexModelOptions(1_000)).toEqual([]);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("yields [] when the live call returns an empty catalog and --bundled is empty", async () => {
    mockExecResult(JSON.stringify({ models: [] }));
    expect(await getCodexModelOptions(1_000)).toEqual([]);
  });

  it("routes a resolved .cmd shim through cmd.exe on Windows", async () => {
    platform.isWindows = true;
    platform.binary = "C:/npm/codex.cmd";
    mockExecResult(MODELS_JSON);
    await getCodexModelOptions(1_000);
    const [file, args, opts] = execCalls()[0];
    expect(file).toBe(process.env.ComSpec || "cmd.exe");
    expect(args).toEqual(["/c", "C:/npm/codex.cmd", "debug", "models"]);
    expect(opts.windowsHide).toBe(true);
  });
});
