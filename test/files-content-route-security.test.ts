import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

const securityState = vi.hoisted(() => ({ roots: [] as string[] }));

vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () => securityState.roots,
  };
});

import { GET, POST } from "@/app/api/files/content/route";
import * as contentRouteModule from "@/app/api/files/content/route";
import * as listRouteModule from "@/app/api/files/route";

function adminGet(url: string): NextRequest {
  return new NextRequest(url, {
    headers: { "x-stoa-scope": "admin" },
  });
}

describe("/api/files/content filesystem boundary", () => {
  let root: string;
  let outside: string;
  let link: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "stoa-content-root-"));
    outside = mkdtempSync(join(tmpdir(), "stoa-content-outside-"));
    link = join(root, "escape");
    symlinkSync(
      outside,
      link,
      process.platform === "win32" ? "junction" : "dir"
    );
    securityState.roots = [root];
  });

  afterEach(() => {
    securityState.roots = [];
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("continues to read and write ordinary workspace files", async () => {
    const existing = join(root, "existing.txt");
    const created = join(root, "created.txt");
    writeFileSync(existing, "hello");

    const read = await GET(
      adminGet(
        `http://localhost/api/files/content?path=${encodeURIComponent(existing)}`
      )
    );
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toMatchObject({ content: "hello" });

    const write = await POST(
      new NextRequest("http://localhost/api/files/content", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stoa-scope": "admin",
        },
        body: JSON.stringify({ path: created, content: "safe" }),
      })
    );
    expect(write.status).toBe(200);
    expect(readFileSync(created, "utf8")).toBe("safe");
  });

  it("refuses a write that carries no admin scope", async () => {
    // server.ts stamps the scope header, but the write route must not rely on it.
    const target = join(root, "denied.txt");
    const response = await POST(
      new NextRequest("http://localhost/api/files/content", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: target, content: "nope" }),
      })
    );

    expect(response.status).toBe(403);
    expect(existsSync(target)).toBe(false);
  });

  it("rejects escaping reads even when browse=true is supplied", async () => {
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "authority");

    for (const browse of [false, true]) {
      const response = await GET(
        adminGet(
          `http://localhost/api/files/content?path=${encodeURIComponent(
            join(link, "secret.txt")
          )}&browse=${browse}`
        )
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "Path is outside the allowed workspace",
      });
    }
  });

  it("rejects existing and new write targets through an escaping link", async () => {
    const existing = join(outside, "existing.txt");
    const created = join(outside, "created.txt");
    writeFileSync(existing, "unchanged");

    for (const path of [
      join(link, "existing.txt"),
      join(link, "created.txt"),
    ]) {
      const response = await POST(
        new NextRequest("http://localhost/api/files/content", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path, content: "attacker" }),
        })
      );
      expect(response.status).toBe(403);
    }

    expect(readFileSync(existing, "utf8")).toBe("unchanged");
    expect(existsSync(created)).toBe(false);
  });

  it("does not expose workspace file content to an observer", async () => {
    const secret = join(root, "secret.txt");
    writeFileSync(secret, "private");

    const response = await GET(
      new NextRequest(
        `http://localhost/api/files/content?path=${encodeURIComponent(secret)}`,
        { headers: { "x-stoa-scope": "observer" } }
      )
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "admin token required",
    });
  });

  it("refuses authority-store files even when an allowed root overlaps Stoa state", async () => {
    const previousHome = process.env.STOA_HOME;
    const previousDbPath = process.env.DB_PATH;
    const stoahome = join(root, ".stoa-custom-state");
    const adminPost = (target: string, content: string) =>
      POST(
        new NextRequest("http://localhost/api/files/content", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-stoa-scope": "admin",
          },
          body: JSON.stringify({ path: target, content }),
        })
      );
    const adminGetPath = (target: string) =>
      GET(
        adminGet(
          `http://localhost/api/files/content?path=${encodeURIComponent(target)}`
        )
      );

    try {
      process.env.STOA_HOME = stoahome;
      mkdirSync(stoahome, { recursive: true });
      const dbPath = join(stoahome, "custom.db");
      process.env.DB_PATH = dbPath;

      // All of these live directly inside the allowed workspace `root`.
      const protectedFiles: Array<[string, string]> = [
        [join(stoahome, "token"), "MASTER-TOKEN-CANARY"],
        [join(stoahome, "stoa-clean.db"), "default-db-canary"],
        [dbPath, "custom-db-canary"],
        [dbPath + "-wal", "wal-canary"],
        [dbPath + "-shm", "shm-canary"],
        [dbPath + "-journal", "journal-canary"],
        [join(stoahome, "other-state.json"), "other-state-canary"],
      ];
      for (const [filePath, bytes] of protectedFiles) {
        writeFileSync(filePath, bytes);
      }

      for (const [filePath, original] of protectedFiles) {
        const readRes = await adminGetPath(filePath);
        expect(readRes.status, `read ${filePath}`).toBe(403);
        const body = await readRes.json();
        expect(body.content).toBeUndefined();
        expect(JSON.stringify(body)).not.toContain(original);

        const writeRes = await adminPost(filePath, "ATTACKER-OVERWRITE");
        expect(writeRes.status, `write ${filePath}`).toBe(403);
        expect(readFileSync(filePath, "utf8")).toBe(original);
      }

      // Creating a new file inside protected Stoa state is refused as well.
      const newInsideState = join(stoahome, "brand-new-state.txt");
      expect((await adminPost(newInsideState, "attacker")).status).toBe(403);
      expect(existsSync(newInsideState)).toBe(false);

      // A junction inside the allowed root pointing at the authority dir is
      // refused via realpath identity on both read and write.
      const stateAlias = join(root, "state-alias");
      symlinkSync(
        stoahome,
        stateAlias,
        process.platform === "win32" ? "junction" : "dir"
      );
      const aliasedToken = join(stateAlias, "token");
      expect((await adminGetPath(aliasedToken)).status).toBe(403);
      expect((await adminPost(aliasedToken, "ATTACKER")).status).toBe(403);
      expect(readFileSync(join(stoahome, "token"), "utf8")).toBe(
        "MASTER-TOKEN-CANARY"
      );
    } finally {
      if (previousHome === undefined) delete process.env.STOA_HOME;
      else process.env.STOA_HOME = previousHome;
      if (previousDbPath === undefined) delete process.env.DB_PATH;
      else process.env.DB_PATH = previousDbPath;
    }
  });

  it("keeps nonexistent-path reads at 403 without creating parent directories", async () => {
    const missing = join(root, "missing-parent", "nope.txt");
    const res = await GET(
      adminGet(
        `http://localhost/api/files/content?path=${encodeURIComponent(missing)}`
      )
    );
    expect(res.status).toBe(403);
    expect(existsSync(join(root, "missing-parent"))).toBe(false);
  });

  it("exposes only supported route handlers and files routes (405 by omission)", () => {
    expect("GET" in contentRouteModule).toBe(true);
    expect("POST" in contentRouteModule).toBe(true);
    for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      expect(method in contentRouteModule, `content ${method}`).toBe(false);
    }
    expect("GET" in listRouteModule).toBe(true);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(method in listRouteModule, `files ${method}`).toBe(false);
    }

    const filesApiDir = join(process.cwd(), "app", "api", "files");
    expect(readdirSync(filesApiDir).sort()).toEqual([
      "content",
      "roots",
      "route.ts",
      "upload-temp",
    ]);
    for (const sub of ["content", "roots", "upload-temp"]) {
      expect(readdirSync(join(filesApiDir, sub))).toEqual(["route.ts"]);
    }
  });
});
