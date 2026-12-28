import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import type { TestSandbox } from "./support/sandbox";
import { isLexicallyInside, samePath } from "./support/git";
import {
  ensureDesktopSidebarExpanded,
  openApp,
  openSessionInUi,
} from "./support/ui";

const INITIAL_HELLO = "canary-text-123";
const SEARCH_SCOPE_LABELS = [
  "Content",
  "File names",
  "Sessions",
  "Projects",
  "Tasks",
];

interface FileListNodeJson {
  name: string;
  path: string;
  type: string;
  children?: FileListNodeJson[];
}

interface FilesListBody {
  files?: FileListNodeJson[];
  path?: string;
  error?: string;
}

interface CapturedFilesResponse {
  reqPath: string;
  recursive: boolean;
  status: number;
  body: FilesListBody | null;
}

interface CodeSearchBody {
  results?: Array<{
    file: string;
    line: number;
    lineText: string;
    matchText: string;
  }>;
  error?: string;
}

interface FileContentBody {
  content?: string;
  isBinary?: boolean;
  size?: number;
  path?: string;
}

function safeSamePath(a: string | null | undefined, b: string): boolean {
  if (!a || !b) return false;
  try {
    return samePath(a, b);
  } catch {
    return false;
  }
}

/**
 * Fixture per docs/acceptance.md line 112: `workspace` (the ONLY registered
 * project root and the ONLY session cwd created here) plus `workspace-sibling`
 * (outside projects, sessions, and worktrees, sharing the string prefix of
 * `workspace`). Never register the sandbox parent or sibling, which would add
 * the sibling to the server's allowed roots via projects/sessions.
 */
async function seedWorkspace(sandbox: TestSandbox) {
  const workspace = sandbox.makeDir("workspace");
  const siblingDir = sandbox.makeDir("workspace-sibling");
  const subDir = path.join(workspace, "sub");
  fs.mkdirSync(subDir, { recursive: true });

  fs.writeFileSync(path.join(workspace, ".env"), "KEY=1\n", "utf8");
  fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".git", "config"),
    "[core]\n\trepositoryformatversion = 0\n",
    "utf8"
  );
  fs.mkdirSync(path.join(workspace, "node_modules", "pkg"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(workspace, "node_modules", "pkg", "index.js"),
    "module.exports = 'excluded-dep';\n",
    "utf8"
  );

  const helloPath = path.join(subDir, "hello.txt");
  fs.writeFileSync(helloPath, INITIAL_HELLO, "utf8");

  const blobPath = path.join(workspace, "blob.bin");
  const blobBytes = Buffer.alloc(4096, 0x41);
  blobBytes[0] = 0;
  blobBytes[1024] = 0;
  blobBytes[2048] = 0xff;
  blobBytes[4095] = 0;
  fs.writeFileSync(blobPath, blobBytes);

  const bigPath = path.join(workspace, "big.txt");
  const bigSize = Math.floor(1.5 * 1024 * 1024);
  fs.writeFileSync(bigPath, Buffer.alloc(bigSize, 0x78)); // "x" * 1.5 MiB

  // Token only inside the outside sibling; filename also contains "hello" so
  // File names query "hello" would catch it if sibling leaked into root search.
  const siblingToken = `SIBLING_ONLY_TOKEN_${sandbox.tag}`;
  const siblingBodyMarker = `SIBLING_RAW_BYTES_${sandbox.tag}_NEVER_LEAK`;
  const siblingSecretFile = path.join(siblingDir, "sibling-hello-secret.txt");
  fs.writeFileSync(
    siblingSecretFile,
    `${siblingToken} ${siblingBodyMarker}\n`,
    "utf8"
  );

  const project = await sandbox.createProject("workspace", workspace);
  const session = await sandbox.createShellSession({
    workingDirectory: workspace,
    projectId: project.id,
  });

  return {
    workspace,
    siblingDir,
    subDir,
    helloPath,
    blobPath,
    bigPath,
    bigSize,
    siblingSecretFile,
    siblingToken,
    siblingBodyMarker,
    project,
    session,
  };
}

/** Capture non-browse GET /api/files JSON payloads in the page for assertions. */
function watchFilesResponses(page: Page): CapturedFilesResponse[] {
  const captured: CapturedFilesResponse[] = [];
  page.on("response", (res) => {
    if (res.request().method() !== "GET") return;
    const url = new URL(res.url());
    if (url.pathname !== "/api/files") return;
    if (url.searchParams.get("browse") === "true") return;
    const reqPath = url.searchParams.get("path") ?? "";
    const recursive = url.searchParams.get("recursive") === "true";
    const status = res.status();
    void res
      .json()
      .then((json) => {
        captured.push({
          reqPath,
          recursive,
          status,
          body: json as FilesListBody,
        });
      })
      .catch(() => {
        // Response body discarded/aborted; assertions poll only parsed entries.
      });
  });
  return captured;
}

test.describe("Files and Search UI root containment (desktop browser)", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Line 112 desktop scenario runs on desktop-chromium only"
  );

  test("Files lazy root/child JSON, exclusions, direct desktop Save exact fs bytes, binary/oversized notices, and traversal 403", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const fx = await seedWorkspace(sandbox);
    const captured = watchFilesResponses(page);

    await openApp(page);
    await openSessionInUi(page, fx.session);
    await ensureDesktopSidebarExpanded(page);

    // Open Files from primary navigation for the workspace-rooted session.
    const primaryNav = page
      .locator('nav[aria-label="Main navigation"]:visible')
      .first();
    await primaryNav
      .getByRole("button", { name: "Files", exact: true })
      .click();
    await expect(
      page.getByRole("textbox", { name: "Search filenames", exact: true })
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByRole("button", { name: "Open file .env", exact: true })
    ).toBeVisible({ timeout: 30_000 });

    // ── Lazy root JSON via page.on('response') ──
    const rootResponses = () =>
      captured.filter(
        (r) =>
          !r.recursive &&
          r.status === 200 &&
          safeSamePath(r.reqPath, fx.workspace)
      );
    await expect.poll(() => rootResponses().length).toBeGreaterThan(0);
    const rootFiles = rootResponses().at(0)?.body?.files ?? [];
    expect(rootFiles.length).toBeGreaterThan(0);
    const rootNames = rootFiles.map((n) => n.name);
    expect(rootNames).toContain(".env");
    expect(rootNames).toContain("sub");
    expect(rootNames).toContain("blob.bin");
    expect(rootNames).toContain("big.txt");
    expect(rootNames).not.toContain("node_modules");
    expect(rootNames).not.toContain(".git");
    // Nested hello.txt is not preloaded into the shallow root listing.
    expect(rootNames).not.toContain("hello.txt");
    for (const node of rootFiles) {
      expect(node).not.toHaveProperty("children");
      expect(isLexicallyInside(node.path, fx.workspace)).toBe(true);
    }
    const subNode = rootFiles.find((n) => n.name === "sub");
    expect(subNode?.type).toBe("directory");

    // Exclusions and dotfile visibility in the rendered tree as well.
    await expect(
      page.getByRole("button", {
        name: "Expand folder node_modules",
        exact: true,
      })
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Expand folder .git", exact: true })
    ).toHaveCount(0);

    // ── Expand `sub` via click → new lazy child response ──
    const subResponses = () =>
      captured.filter(
        (r) =>
          !r.recursive && r.status === 200 && safeSamePath(r.reqPath, fx.subDir)
      );
    const childCountBefore = subResponses().length;
    await page
      .getByRole("button", { name: "Expand folder sub", exact: true })
      .click();
    await expect
      .poll(() => subResponses().length)
      .toBeGreaterThan(childCountBefore);

    const childList = subResponses();
    for (const res of childList) {
      for (const node of res.body?.files ?? []) {
        expect(node).not.toHaveProperty("children");
        expect(isLexicallyInside(node.path, fx.subDir)).toBe(true);
      }
    }
    const childNames = childList.flatMap((r) =>
      (r.body?.files ?? []).map((n) => n.name)
    );
    expect(childNames).toContain("hello.txt");

    // ── Open hello.txt → exact editor content → edit → direct desktop Save ──
    const helloButton = page.getByRole("button", {
      name: "Open file hello.txt",
      exact: true,
    });
    await expect(helloButton).toBeVisible({ timeout: 20_000 });
    await helloButton.click();

    await expect(page.locator(".cm-editor:visible")).toHaveCount(1);
    await expect(
      page.locator(".cm-editor:visible .cm-content .cm-line")
    ).toHaveCount(1);
    await expect(
      page.locator(".cm-editor:visible .cm-content .cm-line").first()
    ).toHaveText(INITIAL_HELLO);

    const editedHello = `canary-text-123 edited-${sandbox.tag}\nsecond exact line λ`;
    await page.locator(".cm-editor:visible .cm-content").click();
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+A" : "Control+A"
    );
    await page.keyboard.insertText(editedHello);
    await expect
      .poll(async () =>
        page
          .locator(".cm-editor:visible .cm-content .cm-line")
          .allTextContents()
      )
      .toEqual(editedHello.split("\n"));

    const saveButton = page
      .getByRole("button", { name: "Save", exact: true })
      .first();
    await expect(saveButton).toBeVisible({ timeout: 10_000 });
    const saveResponsePromise = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/files/content" &&
        r.request().method() === "POST",
      { timeout: 30_000 }
    );
    await saveButton.click();
    const saveResponse = await saveResponsePromise;
    expect(saveResponse.status()).toBe(200);
    const saveBody = (await saveResponse.json()) as {
      success?: boolean;
      error?: string;
    };
    expect(saveBody.error).toBeUndefined();
    expect(saveBody.success).not.toBe(false);
    // Dirty gate clears after a successful save.
    await expect(
      page.getByRole("button", { name: "Save", exact: true })
    ).toHaveCount(0);
    expect(fs.readFileSync(fx.helloPath, "utf8")).toBe(editedHello);

    // ── Binary file: honest binary notice, no raw-byte editor ──
    const blobContentPromise = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/files/content" &&
        r.request().method() === "GET" &&
        safeSamePath(new URL(r.url()).searchParams.get("path"), fx.blobPath),
      { timeout: 30_000 }
    );
    await page
      .getByRole("button", { name: "Open file blob.bin", exact: true })
      .click();
    const blobRes = await blobContentPromise;
    expect(blobRes.status()).toBe(200);
    const blobBody = (await blobRes.json()) as FileContentBody;
    expect(blobBody.isBinary).toBe(true);
    expect(blobBody.content ?? "").not.toContain("\0");
    await expect(
      page.getByText("Binary file cannot be displayed", { exact: true })
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByText("Binary content cannot be previewed or edited as text.", {
        exact: true,
      })
    ).toBeVisible();
    await expect(page.locator(".cm-editor:visible")).toHaveCount(0);
    await expect(page.locator(".cm-content:visible")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Save", exact: true })
    ).toHaveCount(0);
    expect(fs.statSync(fx.blobPath).size).toBe(4096);

    // ── Oversized (>1 MiB) file: size-limit notice, not truncated bytes ──
    const bigContentPromise = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/files/content" &&
        r.request().method() === "GET" &&
        safeSamePath(new URL(r.url()).searchParams.get("path"), fx.bigPath),
      { timeout: 30_000 }
    );
    await page
      .getByRole("button", { name: "Open file big.txt", exact: true })
      .click();
    const bigRes = await bigContentPromise;
    expect(bigRes.status()).toBe(200);
    const bigBody = (await bigRes.json()) as FileContentBody;
    expect(bigBody.isBinary).toBe(false);
    expect(bigBody.size).toBe(fx.bigSize);
    expect(bigBody.content ?? "").toContain("File too large");
    expect((bigBody.content ?? "").length).toBeLessThan(200);
    await expect(page.getByText(/File too large \(1\.50MB\)/)).toBeVisible({
      timeout: 20_000,
    });
    await expect(
      page.getByText(/exceeds the 1 MB editing limit/)
    ).toBeVisible();
    await expect(page.locator(".cm-editor:visible")).toHaveCount(0);
    await expect(page.locator(".cm-content:visible")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Save", exact: true })
    ).toHaveCount(0);
    expect(await page.locator("body").innerText()).not.toContain(
      "x".repeat(500)
    );
    expect(fs.statSync(fx.bigPath).size).toBe(fx.bigSize);

    // ── In-page fetch path traversal to sibling: 403 + no outside bytes ──
    const siblingName = path.basename(fx.siblingDir);
    const traversalDir = `${fx.workspace}/../${siblingName}`;
    const traversalFile = `${traversalDir}/${path.basename(fx.siblingSecretFile)}`;
    const traversalReads = await page.evaluate(
      async (targets: string[]) => {
        return Promise.all(
          targets.map(async (target) => {
            const res = await fetch(
              `/api/files/content?path=${encodeURIComponent(target)}`
            );
            const text = await res.text();
            return { status: res.status, text };
          })
        );
      },
      [traversalDir, traversalFile]
    );
    for (const r of traversalReads) {
      expect(r.status).toBe(403);
      expect(r.text).not.toContain(fx.siblingToken);
      expect(r.text).not.toContain(fx.siblingBodyMarker);
    }

    // Positive control: in-page fetch inside root succeeds and returns exact text.
    const insideRead = await page.evaluate(async (target: string) => {
      const res = await fetch(
        `/api/files/content?path=${encodeURIComponent(target)}`
      );
      const json = (await res.json()) as { content?: string };
      return { status: res.status, content: json.content };
    }, fx.helloPath);
    expect(insideRead.status).toBe(200);
    expect(insideRead.content).toBe(editedHello);
    expect(fs.readFileSync(fx.siblingSecretFile, "utf8")).toContain(
      fx.siblingToken
    );
  });

  test("Search primary nav five tabs, content match opens contained editor, sibling absent/403, bounded File names tab", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const fx = await seedWorkspace(sandbox);

    await openApp(page);
    await openSessionInUi(page, fx.session);
    await ensureDesktopSidebarExpanded(page);

    // ── Search primary nav opens SearchView with the five scope tabs ──
    const primaryNav = page
      .locator('nav[aria-label="Main navigation"]:visible')
      .first();
    await primaryNav
      .getByRole("button", { name: "Search", exact: true })
      .click();

    const scopeTablist = page.getByRole("tablist", { name: "Search scope" });
    await expect(scopeTablist).toBeVisible({ timeout: 30_000 });
    const scopeTabs = scopeTablist.getByRole("tab");
    await expect(scopeTabs).toHaveText(SEARCH_SCOPE_LABELS);
    for (const label of SEARCH_SCOPE_LABELS) {
      await expect(
        scopeTablist.getByRole("tab", { name: label, exact: true })
      ).toHaveCount(1);
    }

    // Approved Search root: workspace offered; sibling and parent never offered.
    const rootSelect = page.getByRole("combobox", { name: "Search root" });
    await expect(rootSelect).toBeVisible();
    const optionValues = await rootSelect
      .locator("option")
      .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
    const workspaceValue = optionValues.find((v) =>
      safeSamePath(v, fx.workspace)
    );
    if (!workspaceValue) {
      throw new Error("Workspace root missing from Search root options");
    }
    for (const value of optionValues) {
      if (!value) continue;
      expect(safeSamePath(value, fx.siblingDir)).toBe(false);
      expect(safeSamePath(value, sandbox.rootDir)).toBe(false);
    }
    await rootSelect.selectOption(workspaceValue);
    await expect(rootSelect).toHaveValue(workspaceValue);

    // ── Content tab finds sub/hello.txt with match line ──
    const contentTab = scopeTablist.getByRole("tab", {
      name: "Content",
      exact: true,
    });
    await contentTab.click();
    await expect(contentTab).toHaveAttribute("aria-selected", "true");

    const contentInput = page.getByRole("textbox", {
      name: "Search file contents",
      exact: true,
    });
    const contentSearchPromise = page.waitForResponse(
      (r) => {
        const u = new URL(r.url());
        return (
          u.pathname === "/api/code-search" &&
          u.searchParams.get("query") === INITIAL_HELLO &&
          safeSamePath(u.searchParams.get("path"), fx.workspace)
        );
      },
      { timeout: 30_000 }
    );
    await contentInput.fill(INITIAL_HELLO);
    const contentSearchRes = await contentSearchPromise;
    expect(contentSearchRes.status()).toBe(200);
    const contentSearchBody = (await contentSearchRes.json()) as CodeSearchBody;
    const matches = contentSearchBody.results ?? [];
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      expect(path.isAbsolute(m.file)).toBe(false);
      expect(m.file.startsWith("..")).toBe(false);
      expect(m.line).toBeGreaterThanOrEqual(1);
    }
    const helloMatch = matches.find(
      (m) => m.file.replace(/\\/g, "/") === "sub/hello.txt"
    );
    expect(helloMatch).toBeTruthy();
    expect(helloMatch?.line).toBe(1);
    expect(helloMatch?.lineText).toContain(INITIAL_HELLO);

    const contentResultItem = page
      .locator("ul li")
      .filter({ hasText: "sub/hello.txt" })
      .first();
    await expect(contentResultItem).toBeVisible({ timeout: 20_000 });
    await expect(contentResultItem).toContainText("sub/hello.txt");
    await expect(contentResultItem).toContainText(
      `Line ${helloMatch?.line ?? 1}`
    );
    await expect(contentResultItem.locator("code")).toContainText(
      INITIAL_HELLO
    );

    // Clicking the result opens the file inside the Files contained editor
    // (FileExplorer tree + CodeMirror overlay), not merely Search preview.
    await contentResultItem.locator("button").first().click();
    await expect(scopeTablist).toBeHidden();
    await expect(
      page.getByRole("textbox", { name: "Search filenames", exact: true })
    ).toBeVisible();
    await expect(page.locator(".cm-editor:visible")).toHaveCount(1);
    await expect(page.locator(".cm-editor:visible .cm-content")).toContainText(
      INITIAL_HELLO
    );
    await expect
      .poll(async () =>
        page
          .locator(".cm-editor:visible .cm-content .cm-line")
          .allTextContents()
      )
      .toEqual(fs.readFileSync(fx.helloPath, "utf8").split("\n"));
    expect(fs.readFileSync(fx.helloPath, "utf8")).toBe(INITIAL_HELLO);

    // Return from the pane's Files overlay back to the (still active) Search tab.
    const backToTerminal = page.getByRole("button", {
      name: "Back to terminal",
      exact: true,
    });
    await expect(backToTerminal).toBeVisible();
    await backToTerminal.click();
    await expect(scopeTablist).toBeVisible();
    await expect(rootSelect).toHaveValue(workspaceValue);

    // ── Sibling-only token: zero matches in workspace + direct 403 for sibling ──
    await contentTab.click();
    const siblingInRootSearchPromise = page.waitForResponse(
      (r) => {
        const u = new URL(r.url());
        return (
          u.pathname === "/api/code-search" &&
          u.searchParams.get("query") === fx.siblingToken &&
          safeSamePath(u.searchParams.get("path"), fx.workspace)
        );
      },
      { timeout: 30_000 }
    );
    await contentInput.fill(fx.siblingToken);
    const siblingInRootRes = await siblingInRootSearchPromise;
    expect(siblingInRootRes.status()).toBe(200);
    const siblingInRootBody = (await siblingInRootRes.json()) as CodeSearchBody;
    expect(siblingInRootBody.results ?? []).toHaveLength(0);
    await expect(
      page.getByText(`No content matches for "${fx.siblingToken}".`, {
        exact: true,
      })
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      page.locator("ul li").filter({ hasText: "sibling-hello-secret.txt" })
    ).toHaveCount(0);

    // Positive API control from the workspace root: sibling token has 0 results,
    // while in-root token still matches (rules out a broken search backend).
    const rootTokenSearch = await page.evaluate(async (target: string) => {
      const params = new URLSearchParams({
        path: target,
        query: "canary-text-123",
        fixedStrings: "true",
      });
      const res = await fetch(`/api/code-search?${params.toString()}`);
      const json = (await res.json()) as CodeSearchBody;
      return { status: res.status, results: json.results ?? [] };
    }, fx.workspace);
    expect(rootTokenSearch.status).toBe(200);
    expect(rootTokenSearch.results.length).toBeGreaterThan(0);

    const siblingSearchQuery = new URLSearchParams({
      path: fx.siblingDir,
      query: fx.siblingToken,
      fixedStrings: "true",
    }).toString();
    const traversalSearchQuery = new URLSearchParams({
      path: `${fx.workspace}/../${path.basename(fx.siblingDir)}`,
      query: fx.siblingToken,
      fixedStrings: "true",
    }).toString();
    const directSearches = await page.evaluate(
      async (queries: string[]) => {
        return Promise.all(
          queries.map(async (qs) => {
            const res = await fetch(`/api/code-search?${qs}`);
            const text = await res.text();
            return { status: res.status, text };
          })
        );
      },
      [siblingSearchQuery, traversalSearchQuery]
    );
    for (const r of directSearches) {
      expect(r.status).toBe(403);
      expect(r.text).not.toContain(fx.siblingToken);
      expect(r.text).not.toContain(fx.siblingBodyMarker);
    }

    // ── File names tab: bounded sub/hello.txt, no sibling files, not sidebar box ──
    const fileNamesTab = scopeTablist.getByRole("tab", {
      name: "File names",
      exact: true,
    });
    const recursiveFilesPromise = page.waitForResponse(
      (r) => {
        const u = new URL(r.url());
        return (
          u.pathname === "/api/files" &&
          r.request().method() === "GET" &&
          u.searchParams.get("recursive") === "true" &&
          safeSamePath(u.searchParams.get("path"), fx.workspace)
        );
      },
      { timeout: 30_000 }
    );
    await fileNamesTab.click();
    await expect(fileNamesTab).toHaveAttribute("aria-selected", "true");

    const searchNamesInput = page.getByRole("textbox", {
      name: "Search file names",
      exact: true,
    });
    await expect(searchNamesInput).toBeVisible();
    // Search's "Search file names" box is NOT Files sidebar's "Search filenames".
    await expect(
      page.getByRole("textbox", { name: "Search filenames", exact: true })
    ).toHaveCount(0);

    const recursiveRes = await recursiveFilesPromise;
    expect(recursiveRes.status()).toBe(200);
    const recursiveDepth = Number(
      new URL(recursiveRes.url()).searchParams.get("depth")
    );
    expect(recursiveDepth).toBeGreaterThanOrEqual(1);
    expect(recursiveDepth).toBeLessThanOrEqual(8);

    const recursiveBody = (await recursiveRes.json()) as FilesListBody;
    const flattenNodes = (nodes: FileListNodeJson[]): FileListNodeJson[] =>
      nodes.flatMap((n) => [n, ...flattenNodes(n.children ?? [])]);
    const listedNodes = flattenNodes(recursiveBody.files ?? []);
    expect(listedNodes.length).toBeGreaterThan(0);
    for (const node of listedNodes) {
      expect(isLexicallyInside(node.path, fx.workspace)).toBe(true);
    }

    await searchNamesInput.fill("hello");
    const nameResultsList = page
      .locator("ul")
      .filter({ has: page.getByText("sub/hello.txt", { exact: true }) })
      .first();
    await expect(nameResultsList).toBeVisible({ timeout: 20_000 });
    const nameItems = nameResultsList.locator("li");
    await expect(nameItems).toHaveCount(1);
    await expect(nameItems.first()).toContainText("hello.txt");
    await expect(nameItems.first()).toContainText("sub/hello.txt");
    expect(await nameItems.count()).toBeLessThanOrEqual(100);
    await expect(page.getByText(/^1 file(\s|$)/).first()).toBeVisible();
    await expect(
      page.locator("ul li").filter({ hasText: "sibling-hello-secret.txt" })
    ).toHaveCount(0);
    await expect(nameResultsList).not.toContainText("workspace-sibling");
  });
});
