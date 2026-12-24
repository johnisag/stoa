import { describe, it, expect, vi, afterEach } from "vitest";
import { partitionUploads, uploadFilesBatch } from "@/lib/file-upload";
import { formatPathsForAgent } from "@/lib/path-display";

// Helpers to build the PromiseSettledResult shapes partitionUploads consumes.
const ok = (value: string | null): PromiseSettledResult<string | null> => ({
  status: "fulfilled",
  value,
});
const rejected = (reason: unknown): PromiseSettledResult<string | null> => ({
  status: "rejected",
  reason,
});

describe("partitionUploads", () => {
  it("collects fulfilled paths and preserves order", () => {
    const { paths, failures } = partitionUploads([
      ok("/a/x.png"),
      ok("/a/y.png"),
      ok("/a/z.png"),
    ]);
    expect(paths).toEqual(["/a/x.png", "/a/y.png", "/a/z.png"]);
    expect(failures).toBe(0);
  });

  it("survives a partial failure: keeps the paths that landed, counts the rest", () => {
    const { paths, failures } = partitionUploads([
      ok("/a/x.png"),
      rejected(new Error("boom")),
      ok("/a/z.png"),
    ]);
    expect(paths).toEqual(["/a/x.png", "/a/z.png"]);
    expect(failures).toBe(1);
  });

  it("treats a resolved null (server returned no path) as a failure", () => {
    const { paths, failures } = partitionUploads([ok(null), ok("/a/y.png")]);
    expect(paths).toEqual(["/a/y.png"]);
    expect(failures).toBe(1);
  });

  it("handles an all-failure batch", () => {
    const { paths, failures } = partitionUploads([rejected("nope"), ok(null)]);
    expect(paths).toEqual([]);
    expect(failures).toBe(2);
  });

  it("handles an empty batch", () => {
    expect(partitionUploads([])).toEqual({ paths: [], failures: 0 });
  });

  it("feeds the surviving paths into one formatPathsForAgent injection", () => {
    // The bulk-attach contract: every successful path goes in as a single
    // space-joined injection, quoting only the path that needs it.
    const { paths } = partitionUploads([
      ok("/a/x.png"),
      rejected(new Error("dropped")),
      ok("/a/my dir/y.png"),
    ]);
    expect(formatPathsForAgent(paths)).toBe('/a/x.png "/a/my dir/y.png" ');
  });
});

describe("uploadFilesBatch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const file = (name: string) =>
    new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });

  it("uploads all files via /api/files/upload-temp and partitions mixed results", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { filename: string };
      if (body.filename === "a.png") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ path: "/t/a.png" }),
        };
      }
      if (body.filename === "b.png") {
        // Server returned 200 but no path -> uploadFileToTemp resolves null.
        return { ok: true, status: 200, json: async () => ({}) };
      }
      throw new Error("network down"); // rejected fetch -> allSettled rejection
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await uploadFilesBatch([
      file("a.png"),
      file("b.png"),
      file("c.png"),
    ]);

    expect(result).toEqual({ paths: ["/t/a.png"], failures: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const call of fetchMock.mock.calls) {
      expect(call[0]).toBe("/api/files/upload-temp");
      expect((call[1] as RequestInit).method).toBe("POST");
    }
  });

  it("preserves input path order even when later uploads finish first", async () => {
    const pending: Array<() => void> = [];
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((resolve) => {
          const { filename } = JSON.parse(String(init?.body)) as {
            filename: string;
          };
          pending.push(() =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ path: `/t/${filename}` }),
            })
          );
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const batch = uploadFilesBatch([file("first.png"), file("second.png")]);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1](); // resolve second first
    pending[0]();

    await expect(batch).resolves.toEqual({
      paths: ["/t/first.png", "/t/second.png"],
      failures: 0,
    });
  });

  it("returns an empty result for an empty batch without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(uploadFilesBatch([])).resolves.toEqual({
      paths: [],
      failures: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
