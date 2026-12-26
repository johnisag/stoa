/**
 * Acceptance tests for the shipped file explorer boundary:
 *   - GET /api/files (shallow lazy listings, depth-bounded recursive listings,
 *     mega-directory exclusions, folder-picker browse listing rules)
 *   - GET /api/files/content (admin-only UTF-8 text reads, honest binary and
 *     oversize reporting, realpath workspace containment)
 *   - POST /api/files/content (the one supported workspace file mutation:
 *     contained text writes/creates, confined by realpath write resolution)
 *
 * Uses real temp directories on disk and invokes the route handlers directly
 * with only `getAllowedPathRoots()` pinned to a temp workspace root, so the
 * real sandbox resolution and filesystem helpers are exercised end to end.
 */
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
import { basename, dirname, join, parse, relative, resolve } from "path";
import { flattenFileNodes, type FileNode } from "@/lib/file-utils";

const sandboxState = vi.hoisted(() => ({ roots: [] as string[] }));

vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () => sandboxState.roots,
  };
});

import { GET as listFilesRoute } from "@/app/api/files/route";
import {
  GET as readContentRoute,
  POST as writeContentRoute,
} from "@/app/api/files/content/route";

type Scope = "admin" | "observer";

function listReq(
  params: Record<string, string>,
  scope: Scope = "admin"
): NextRequest {
  const url = new URL("http://localhost/api/files");
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return new NextRequest(url.toString(), {
    headers: { "x-stoa-scope": scope },
  });
}

function readReq(
  targetPath: string,
  extraParams: Record<string, string> = {},
  scope: Scope = "admin"
): NextRequest {
  const url = new URL("http://localhost/api/files/content");
  url.searchParams.set("path", targetPath);
  for (const [key, value] of Object.entries(extraParams)) {
    url.searchParams.set(key, value);
  }
  return new NextRequest(url.toString(), {
    headers: { "x-stoa-scope": scope },
  });
}

function writeReq(
  body: unknown,
  rawBody?: string,
  scope: Scope | null = "admin"
): NextRequest {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (scope) headers["x-stoa-scope"] = scope;
  return new NextRequest("http://localhost/api/files/content", {
    method: "POST",
    headers,
    body: rawBody ?? JSON.stringify(body),
  });
}

const dirLinkType = process.platform === "win32" ? "junction" : "dir";

/** File symlinks can be privilege-gated on Windows; return false when so. */
function tryFileSymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, "file");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP") {
      return false;
    }
    throw error;
  }
}

function allNodeNames(nodes: FileNode[]): string[] {
  const names: string[] = [];
  for (const node of nodes) {
    names.push(node.name);
    if (node.children) names.push(...allNodeNames(node.children));
  }
  return names;
}

describe("files containment acceptance", () => {
  let tempBase: string;
  let root: string;
  let outside: string;
  let prefixSibling: string;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    tempBase = mkdtempSync(join(tmpdir(), "stoa-files-contain-"));
    root = join(tempBase, "workspace");
    outside = join(tempBase, "outside");
    prefixSibling = join(tempBase, "workspace-sibling");
    for (const dir of [root, outside, prefixSibling]) mkdirSync(dir);
    mkdirSync(join(root, "sub"));
    sandboxState.roots = [root];
  });

  afterEach(() => {
    sandboxState.roots = [];
    errorSpy.mockRestore();
    rmSync(tempBase, { recursive: true, force: true });
  });

  describe("lazy shallow directory reads", () => {
    it("lists direct children only by default without preloading child directories", async () => {
      writeFileSync(join(root, "top.txt"), "top");
      writeFileSync(join(root, ".env"), "A=1\n");
      writeFileSync(join(root, "sub", "nested.txt"), "nested");
      mkdirSync(join(root, "sub", "inner"));
      writeFileSync(join(root, "sub", "inner", "leaf.txt"), "leaf");

      const res = await listFilesRoute(listReq({ path: root }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.path).toBe(resolve(root));
      expect(body.files.map((f: { name: string }) => f.name)).toEqual([
        "sub",
        ".env",
        "top.txt",
      ]);

      const subNode = body.files.find(
        (f: { name: string }) => f.name === "sub"
      );
      expect(subNode).toMatchObject({
        type: "directory",
        path: join(root, "sub"),
      });
      expect(subNode.children).toBeUndefined();

      const topNode = body.files.find(
        (f: { name: string }) => f.name === "top.txt"
      );
      expect(topNode).toMatchObject({
        type: "file",
        extension: "txt",
        size: 3,
      });
      expect(topNode.children).toBeUndefined();
      expect(JSON.stringify(body.files)).not.toContain("nested.txt");
      expect(JSON.stringify(body.files)).not.toContain("leaf.txt");
    });

    it("loads child entries lazily when a directory path is expanded", async () => {
      writeFileSync(join(root, "sub", "nested.txt"), "nested");
      mkdirSync(join(root, "sub", "inner"));
      writeFileSync(join(root, "sub", "inner", "leaf.txt"), "leaf");

      const subRes = await listFilesRoute(listReq({ path: join(root, "sub") }));
      expect(subRes.status).toBe(200);
      const subBody = await subRes.json();
      expect(subBody.files.map((f: { name: string }) => f.name)).toEqual([
        "inner",
        "nested.txt",
      ]);
      expect(
        subBody.files.find((f: { name: string }) => f.name === "inner").children
      ).toBeUndefined();

      const innerRes = await listFilesRoute(
        listReq({ path: join(root, "sub", "inner") })
      );
      expect(innerRes.status).toBe(200);
      const innerBody = await innerRes.json();
      expect(innerBody.files.map((f: { name: string }) => f.name)).toEqual([
        "leaf.txt",
      ]);
    });

    it("forces admin browse listings shallow and gates browse behind admin", async () => {
      writeFileSync(join(root, "sub", "nested.txt"), "nested");

      const browseRes = await listFilesRoute(
        listReq({
          path: root,
          browse: "true",
          recursive: "true",
          depth: "8",
        })
      );
      expect(browseRes.status).toBe(200);
      const body = await browseRes.json();
      expect(body.files).toHaveLength(1);
      expect(body.files[0]).toMatchObject({ name: "sub", type: "directory" });
      expect(body.files[0].children).toBeUndefined();

      const observerRes = await listFilesRoute(
        listReq({ path: root, browse: "true" }, "observer")
      );
      expect(observerRes.status).toBe(403);
      await expect(observerRes.json()).resolves.toEqual({
        error: "admin token required",
      });
    });

    it("requires a path parameter", async () => {
      const res = await listFilesRoute(listReq({}));
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({
        error: "Path parameter is required",
      });
    });
  });

  describe("bounded entries and recursion", () => {
    function buildDeepChain(levels: number): void {
      let dir = root;
      for (let level = 1; level <= levels; level++) {
        const next = join(dir, `d${level}`);
        mkdirSync(next);
        writeFileSync(join(next, `level-${level}.txt`), `level ${level}`);
        dir = next;
      }
    }

    it("defaults recursive listings to depth 2", async () => {
      buildDeepChain(5);
      const res = await listFilesRoute(
        listReq({ path: root, recursive: "true" })
      );
      expect(res.status).toBe(200);
      const { files } = await res.json();
      const fileNames = flattenFileNodes(files).map((n) => n.name);
      expect(fileNames).toHaveLength(2);
      expect(fileNames).toEqual(
        expect.arrayContaining(["level-1.txt", "level-2.txt"])
      );
    });

    it("clamps excessive recursive depth to 8 levels", async () => {
      buildDeepChain(12);
      const res = await listFilesRoute(
        listReq({ path: root, recursive: "true", depth: "999" })
      );
      expect(res.status).toBe(200);
      const { files } = await res.json();
      const names = allNodeNames(files);
      for (let level = 1; level <= 8; level++) {
        expect(names).toContain(`level-${level}.txt`);
      }
      for (let level = 9; level <= 12; level++) {
        expect(names).not.toContain(`level-${level}.txt`);
      }
    });

    it("honors an explicit small depth bound", async () => {
      buildDeepChain(4);
      const res = await listFilesRoute(
        listReq({ path: root, recursive: "true", depth: "1" })
      );
      expect(res.status).toBe(200);
      const { files } = await res.json();
      const fileNames = flattenFileNodes(files).map((n) => n.name);
      expect(fileNames).toEqual(["level-1.txt"]);
    });

    it("excludes pathological mega-directories from shallow and recursive listings", async () => {
      mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(root, "node_modules", "pkg", "dep-index.js"), "dep");
      mkdirSync(join(root, ".git", "objects"), { recursive: true });
      writeFileSync(join(root, ".git", "objects", "packfile"), "git");
      mkdirSync(join(root, ".venv"), { recursive: true });
      writeFileSync(join(root, ".venv", "pyvenv.cfg"), "venv");
      mkdirSync(join(root, "venv"), { recursive: true });
      writeFileSync(join(root, "venv", "pyvenv.cfg"), "venv");
      mkdirSync(join(root, "dist"));
      writeFileSync(join(root, "dist", "bundle.js"), "bundle");

      const shallow = await (
        await listFilesRoute(listReq({ path: root }))
      ).json();
      const shallowNames = shallow.files.map(
        (n: { name: string }) => n.name
      ) as string[];
      for (const excluded of ["node_modules", ".git", ".venv", "venv"]) {
        expect(shallowNames).not.toContain(excluded);
      }
      expect(shallowNames).toContain("dist");

      const recursive = await (
        await listFilesRoute(
          listReq({ path: root, recursive: "true", depth: "8" })
        )
      ).json();
      const names = allNodeNames(recursive.files);
      for (const excluded of ["node_modules", ".git", ".venv", "venv"]) {
        expect(names).not.toContain(excluded);
      }
      expect(names).not.toContain("dep-index.js");
      expect(names).not.toContain("packfile");
      expect(names).toContain("bundle.js");
    });
  });

  describe("expand and read text file", () => {
    it("reads UTF-8 text with exact content, byte size, and resolved path", async () => {
      const text = "# Notes\nhéllo ✓\nsecond line\n";
      const file = join(root, "notes.md");
      writeFileSync(file, text, "utf8");

      const res = await readContentRoute(readReq(file));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({
        content: text,
        isBinary: false,
        size: Buffer.byteLength(text, "utf8"),
        path: resolve(file),
      });
    });

    it("reads dotfiles and gitignored files inside the workspace", async () => {
      const file = join(root, ".env.local");
      writeFileSync(file, "LOCAL_FLAG=1\n");
      const res = await readContentRoute(readReq(file));
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({
        content: "LOCAL_FLAG=1\n",
        isBinary: false,
      });
    });

    it("denies observers and missing path parameter on content reads", async () => {
      const file = join(root, "private.txt");
      writeFileSync(file, "private-body");

      const observer = await readContentRoute(readReq(file, {}, "observer"));
      expect(observer.status).toBe(403);
      await expect(observer.json()).resolves.toEqual({
        error: "admin token required",
      });

      const missing = await readContentRoute(
        new NextRequest("http://localhost/api/files/content", {
          headers: { "x-stoa-scope": "admin" },
        })
      );
      expect(missing.status).toBe(400);
      await expect(missing.json()).resolves.toEqual({
        error: "Path parameter is required",
      });
    });
  });

  describe("honest binary, oversize, and unsupported behavior", () => {
    it("reports binary files by content without returning raw bytes as text", async () => {
      const bytes = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from([0x00, 0x01, 0xff, 0x00, 0x7f]),
      ]);
      // A misleading .txt extension must still be reported binary (null bytes).
      const file = join(root, "payload.txt");
      writeFileSync(file, bytes);

      const res = await readContentRoute(readReq(file));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.isBinary).toBe(true);
      expect(body.size).toBe(bytes.length);
      expect(body.content).toMatch(/^Binary file \(/);
      expect(body.content).not.toBe(bytes.toString("utf-8"));
    });

    it("caps oversized reads with an honest size message instead of partial text", async () => {
      const size = 1024 * 1024 + 257;
      const file = join(root, "huge.log");
      writeFileSync(file, Buffer.alloc(size, 0x61));

      const res = await readContentRoute(readReq(file));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.isBinary).toBe(false);
      expect(body.size).toBe(size);
      expect(body.content).toContain("File too large");
      expect(body.content.length).toBeLessThan(200);
    });

    it("returns an error rather than fake content when asked to read a directory", async () => {
      const res = await readContentRoute(readReq(root));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(typeof body.error).toBe("string");
      expect(body.error.length).toBeGreaterThan(0);
      expect(body.content).toBeUndefined();
      expect(body.isBinary).toBeUndefined();
    });

    it("fails honestly on nonexistent targets without creating parent dirs", async () => {
      const readMissing = await readContentRoute(
        readReq(join(root, "does-not-exist.txt"))
      );
      expect(readMissing.status).toBe(403);
      await expect(readMissing.json()).resolves.toEqual({
        error: "Path is outside the allowed workspace",
      });

      const nestedMissingDir = join(root, "missing-dir");
      const writeMissingParent = await writeContentRoute(
        writeReq({
          path: join(nestedMissingDir, "new.txt"),
          content: "hello",
        })
      );
      expect(writeMissingParent.status).toBe(500);
      const body = await writeMissingParent.json();
      expect(typeof body.error).toBe("string");
      expect(existsSync(nestedMissingDir)).toBe(false);
    });

    it("refuses malformed, incomplete, and oversized writes without partial mutation", async () => {
      const existing = join(root, "keep.txt");
      writeFileSync(existing, "original-content");

      const noPath = await writeContentRoute(writeReq({ content: "x" }));
      expect(noPath.status).toBe(400);

      const noContent = await writeContentRoute(writeReq({ path: existing }));
      expect(noContent.status).toBe(400);
      await expect(noContent.json()).resolves.toEqual({
        error: "Content is required",
      });
      expect(readFileSync(existing, "utf8")).toBe("original-content");

      const badJson = await writeContentRoute(writeReq({}, "{broken-json"));
      expect(badJson.status).toBe(400);
      await expect(badJson.json()).resolves.toEqual({
        error: "Invalid JSON body",
      });

      const oversized = await writeContentRoute(
        writeReq({ path: existing, content: "a".repeat(1024 * 1024 + 1) })
      );
      expect(oversized.status).toBe(500);
      const oversizedBody = await oversized.json();
      expect(oversizedBody.error).toContain("Content too large");
      expect(readFileSync(existing, "utf8")).toBe("original-content");
    });
  });

  describe("path traversal and absolute-path escape refusal", () => {
    it("refuses traversal, parent, filesystem-root, and sibling-prefix listings", async () => {
      writeFileSync(join(outside, "marker.txt"), "outside-marker");
      writeFileSync(join(prefixSibling, "sibling.txt"), "sibling");
      const fsRoot = parse(root).root;
      const cwdRelativeOutside = relative(process.cwd(), outside);

      const escapingPaths = [
        outside,
        fsRoot,
        join(root, "..", basename(outside)),
        join(root, "sub", "..", "..", basename(outside)),
        `${root}/sub/../../${basename(outside)}`,
        join(root, ".."),
        join(dirname(root), basename(prefixSibling)),
        cwdRelativeOutside,
      ];

      for (const candidate of escapingPaths) {
        const res = await listFilesRoute(listReq({ path: candidate }));
        expect(res.status, `listing ${candidate}`).toBe(403);
        const body = await res.json();
        expect(body).toEqual({
          error: "Path is outside the allowed workspace",
        });
        expect(body.files).toBeUndefined();

        const rec = await listFilesRoute(
          listReq({ path: candidate, recursive: "true", depth: "8" })
        );
        expect(rec.status, `recursive listing ${candidate}`).toBe(403);
      }
    });

    it("refuses traversal and absolute outside file reads even with browse=true", async () => {
      const secret = join(outside, "secret.txt");
      writeFileSync(secret, "outside-secret-body");
      writeFileSync(join(prefixSibling, "sibling.txt"), "sibling-secret");

      const escapingFiles = [
        secret,
        join(root, "..", basename(outside), "secret.txt"),
        join(root, "sub", "..", "..", basename(outside), "secret.txt"),
        relative(process.cwd(), secret),
        join(prefixSibling, "sibling.txt"),
      ];

      for (const candidate of escapingFiles) {
        for (const extra of [{}, { browse: "true" }] as Array<
          Record<string, string>
        >) {
          const res = await readContentRoute(readReq(candidate, extra));
          expect(res.status, `reading ${candidate}`).toBe(403);
          const body = await res.json();
          expect(body).toEqual({
            error: "Path is outside the allowed workspace",
          });
          expect(body.content).toBeUndefined();
        }
      }
      expect(readFileSync(secret, "utf8")).toBe("outside-secret-body");
    });

    it("refuses traversal and absolute outside writes without changing outside disk state", async () => {
      const outsideExisting = join(outside, "existing.txt");
      writeFileSync(outsideExisting, "untouched");
      const beforeNames = readdirSync(outside).sort();

      const escapingTargets = [
        outsideExisting,
        join(outside, "absolute-new.txt"),
        join(root, "..", basename(outside), "traversal-new.txt"),
        join(root, "sub", "..", "..", basename(outside), "nested-new.txt"),
        join(prefixSibling, "sibling-new.txt"),
      ];

      for (const target of escapingTargets) {
        const res = await writeContentRoute(
          writeReq({ path: target, content: "attacker-controlled" })
        );
        expect(res.status, `writing ${target}`).toBe(403);
        await expect(res.json()).resolves.toEqual({
          error: "Path is outside the allowed workspace",
        });
      }

      expect(readFileSync(outsideExisting, "utf8")).toBe("untouched");
      expect(readdirSync(outside).sort()).toEqual(beforeNames);
      expect(existsSync(join(prefixSibling, "sibling-new.txt"))).toBe(false);
    });
  });

  describe("symlink and junction escape refusal", () => {
    it("refuses listings and reads through an escaping directory junction/symlink", async () => {
      writeFileSync(join(outside, "secret.txt"), "junction-secret");
      mkdirSync(join(outside, "deep"));
      writeFileSync(join(outside, "deep", "nested.txt"), "deep-secret");
      const escapeLink = join(root, "escape-link");
      symlinkSync(outside, escapeLink, dirLinkType);

      for (const dirPath of [
        escapeLink,
        join(escapeLink, "deep"),
        join(escapeLink, "..", basename(outside)),
      ]) {
        const res = await listFilesRoute(listReq({ path: dirPath }));
        expect(res.status, `listing ${dirPath}`).toBe(403);
        const body = await res.json();
        expect(body.error).toBe("Path is outside the allowed workspace");
        expect(body.files).toBeUndefined();
      }

      const filePath = join(escapeLink, "deep", "nested.txt");
      for (const extra of [{}, { browse: "true" }] as Array<
        Record<string, string>
      >) {
        const res = await readContentRoute(readReq(filePath, extra));
        expect(res.status).toBe(403);
        await expect(res.json()).resolves.toEqual({
          error: "Path is outside the allowed workspace",
        });
      }
      expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe(
        "junction-secret"
      );
    });

    it("refuses writes to existing and new targets through an escaping junction/symlink", async () => {
      const outsideExisting = join(outside, "existing.txt");
      writeFileSync(outsideExisting, "keep-me");
      mkdirSync(join(outside, "sub"));
      const beforeNames = readdirSync(outside).sort();
      const escapeLink = join(root, "escape-link");
      symlinkSync(outside, escapeLink, dirLinkType);

      for (const target of [
        join(escapeLink, "existing.txt"),
        join(escapeLink, "created.txt"),
        join(escapeLink, "sub", "deep-created.txt"),
      ]) {
        const res = await writeContentRoute(
          writeReq({ path: target, content: "attacker" })
        );
        expect(res.status, `writing ${target}`).toBe(403);
      }

      expect(readFileSync(outsideExisting, "utf8")).toBe("keep-me");
      expect(readdirSync(outside).sort()).toEqual(beforeNames);
      expect(existsSync(join(outside, "sub", "deep-created.txt"))).toBe(false);
    });

    it("refuses file symlink escapes for read and overwrite when permitted by OS", async () => {
      const target = join(outside, "target.txt");
      writeFileSync(target, "outside-target");
      const linkPath = join(root, "linked.txt");
      if (!tryFileSymlink(target, linkPath)) return;

      const read = await readContentRoute(readReq(linkPath));
      expect(read.status).toBe(403);
      await expect(read.json()).resolves.toEqual({
        error: "Path is outside the allowed workspace",
      });

      const write = await writeContentRoute(
        writeReq({ path: linkPath, content: "overwrite" })
      );
      expect(write.status).toBe(403);
      expect(readFileSync(target, "utf8")).toBe("outside-target");
    });

    it("allows links and .. segments that resolve back inside the workspace", async () => {
      const realDir = join(root, "real-sub");
      mkdirSync(realDir);
      writeFileSync(join(realDir, "inside.txt"), "inside-body");
      const internalLink = join(root, "internal-alias");
      symlinkSync(realDir, internalLink, dirLinkType);

      const list = await listFilesRoute(listReq({ path: internalLink }));
      expect(list.status).toBe(200);
      const listBody = await list.json();
      expect(listBody.files.map((f: { name: string }) => f.name)).toEqual([
        "inside.txt",
      ]);

      const read = await readContentRoute(
        readReq(join(internalLink, "inside.txt"))
      );
      expect(read.status).toBe(200);
      await expect(read.json()).resolves.toMatchObject({
        content: "inside-body",
        isBinary: false,
      });

      const writeViaLink = await writeContentRoute(
        writeReq({
          path: join(internalLink, "created-via-link.txt"),
          content: "via-link",
        })
      );
      expect(writeViaLink.status).toBe(200);
      expect(readFileSync(join(realDir, "created-via-link.txt"), "utf8")).toBe(
        "via-link"
      );

      const dotDotTarget = join(realDir, "..", "dotdot-created.txt");
      const dotDotWrite = await writeContentRoute(
        writeReq({ path: dotDotTarget, content: "contained-dotdot" })
      );
      expect(dotDotWrite.status).toBe(200);
      expect(readFileSync(join(root, "dotdot-created.txt"), "utf8")).toBe(
        "contained-dotdot"
      );
    });
  });

  describe("no recursive directory-symlink following", () => {
    it("lists an escaping junction/symlink node without enumerating its target", async () => {
      writeFileSync(join(outside, "outside-only-marker.txt"), "secret");
      mkdirSync(join(outside, "outside-child-dir"));
      symlinkSync(outside, join(root, "escape-link"), dirLinkType);

      mkdirSync(join(root, "real-dir"));
      writeFileSync(join(root, "real-dir", "real-file.txt"), "real");

      const res = await listFilesRoute(
        listReq({ path: root, recursive: "true", depth: "8" })
      );
      expect(res.status).toBe(200);
      const { files } = await res.json();

      const linkNode = files.find(
        (f: { name: string }) => f.name === "escape-link"
      );
      expect(linkNode).toMatchObject({
        name: "escape-link",
        type: "directory",
      });
      expect(linkNode.children).toBeUndefined();

      const realNode = files.find(
        (f: { name: string }) => f.name === "real-dir"
      );
      expect(realNode.children).toHaveLength(1);
      expect(realNode.children[0].name).toBe("real-file.txt");

      const names = allNodeNames(files);
      expect(names).not.toContain("outside-only-marker.txt");
      expect(names).not.toContain("outside-child-dir");
    });

    it("does not follow internal directory links or symlink cycles when recursing", async () => {
      const realDir = join(root, "real-dir");
      mkdirSync(join(realDir, "nested"), { recursive: true });
      writeFileSync(join(realDir, "nested", "deep.txt"), "deep");

      // Internal alias duplicates content if followed; cycle would recurse forever.
      symlinkSync(realDir, join(root, "internal-alias"), dirLinkType);
      symlinkSync(realDir, join(realDir, "loop"), dirLinkType);

      const res = await listFilesRoute(
        listReq({ path: root, recursive: "true", depth: "8" })
      );
      expect(res.status).toBe(200);
      const { files } = await res.json();

      const aliasNode = files.find(
        (f: { name: string }) => f.name === "internal-alias"
      );
      expect(aliasNode.type).toBe("directory");
      expect(aliasNode.children).toBeUndefined();

      const realNode = files.find(
        (f: { name: string }) => f.name === "real-dir"
      );
      expect(realNode.children).toBeDefined();
      const loopNode = realNode.children.find(
        (f: { name: string }) => f.name === "loop"
      );
      expect(loopNode.type).toBe("directory");
      expect(loopNode.children).toBeUndefined();

      const deepFiles = flattenFileNodes(files).filter(
        (n) => n.name === "deep.txt"
      );
      expect(deepFiles).toHaveLength(1);
      expect(deepFiles[0].path).toBe(join(realDir, "nested", "deep.txt"));
    });
  });

  describe("supported contained text mutations", () => {
    it("creates, reads back, lists, and overwrites text files inside the root", async () => {
      const createdPath = join(root, "sub", "created.txt");
      const content = "hello\nhéllo ✓\n";
      const createRes = await writeContentRoute(
        writeReq({ path: createdPath, content })
      );
      expect(createRes.status).toBe(200);
      await expect(createRes.json()).resolves.toEqual({
        success: true,
        size: Buffer.byteLength(content, "utf8"),
        path: resolve(createdPath),
      });
      expect(readFileSync(createdPath, "utf8")).toBe(content);

      const listRes = await listFilesRoute(
        listReq({ path: join(root, "sub") })
      );
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      expect(listBody.files.map((f: { name: string }) => f.name)).toContain(
        "created.txt"
      );

      const readRes = await readContentRoute(readReq(createdPath));
      expect(readRes.status).toBe(200);
      await expect(readRes.json()).resolves.toMatchObject({
        content,
        isBinary: false,
      });

      const updated = "updated content";
      const updateRes = await writeContentRoute(
        writeReq({ path: createdPath, content: updated })
      );
      expect(updateRes.status).toBe(200);
      await expect(updateRes.json()).resolves.toMatchObject({
        success: true,
        size: Buffer.byteLength(updated, "utf8"),
      });
      expect(readFileSync(createdPath, "utf8")).toBe(updated);
    });

    it("creates a contained file whose nearest existing parent is nested under root", async () => {
      const existingDir = join(root, "real-sub");
      mkdirSync(existingDir);
      const target = join(existingDir, "brand-new.ts");
      const res = await writeContentRoute(
        writeReq({ path: target, content: "export const ok = true;\n" })
      );
      expect(res.status).toBe(200);
      expect(readFileSync(target, "utf8")).toBe("export const ok = true;\n");
    });
  });
});
