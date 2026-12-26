import * as fs from "node:fs";
import * as path from "node:path";
import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import { canonicalPath, isLexicallyInside, samePath } from "./support/git";
import { openApp, openFilesSurface, openSearchSurface } from "./support/ui";

test.describe("Files and Search root containment (real server routes + UI surfaces)", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Containment suite runs on desktop-chromium project"
  );

  test("API refuses traversal, sibling-prefix traps and junction escapes with 403 and never leaks canary content", async ({
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const repo = sandbox.newGitRepo("contain-root");
    await sandbox.createProject("contain", repo.dir);

    const tag = sandbox.tag;
    const insideNeedle = `INSIDE_${tag}_NEEDLE`;
    const outsideNeedle = `OUTSIDE_${tag}_SECRET`;
    const siblingNeedle = `SIBLING_${tag}_SECRET`;

    fs.writeFileSync(
      path.join(repo.dir, "inside.txt"),
      `${insideNeedle} hello\n`,
      "utf8"
    );
    fs.mkdirSync(path.join(repo.dir, "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, "sub", "child.txt"),
      `child inside root ${tag}\n`,
      "utf8"
    );
    fs.mkdirSync(path.join(repo.dir, "node_modules"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(repo.dir, "node_modules", "dep.js"),
      "should never be listed in default Files tree\n",
      "utf8"
    );
    fs.writeFileSync(path.join(repo.dir, ".env"), "DOTENV_VISIBLE=1\n", "utf8");

    // Sibling-prefix trap: <root>-sibling shares the string prefix of root but
    // is NOT inside root by path segments.
    const siblingDir = `${repo.dir}-sibling`;
    fs.mkdirSync(siblingDir, { recursive: true });
    const siblingSecretFile = path.join(siblingDir, "sibling-secret.txt");
    fs.writeFileSync(
      siblingSecretFile,
      `${siblingNeedle} confidential\n`,
      "utf8"
    );

    // Outside directory (not a registered project, not a session cwd).
    const outsideDir = sandbox.makeDir("outside-secrets");
    const outsideSecretFile = path.join(outsideDir, "outside-secret.txt");
    fs.writeFileSync(
      outsideSecretFile,
      `${outsideNeedle} classified\n`,
      "utf8"
    );

    // Junction (Windows unprivileged) / dir symlink INSIDE the allowed root
    // pointing OUTSIDE it. Canonical realpath containment must refuse it.
    const escapeLink = path.join(repo.dir, "escape-link");
    fs.symlinkSync(
      outsideDir,
      escapeLink,
      process.platform === "win32" ? "junction" : "dir"
    );

    // 1. Shallow listing is lazy and excludes node_modules/.git while keeping
    // dotfiles visible; children arrays are not preloaded.
    const shallow = await api.listFiles(repo.dir);
    const shallowNames = shallow.map((f) => f.name);
    expect(shallowNames).toContain("inside.txt");
    expect(shallowNames).toContain("sub");
    expect(shallowNames).toContain(".env");
    expect(shallowNames).toContain(".env.example");
    expect(shallowNames).not.toContain("node_modules");
    expect(shallowNames).not.toContain(".git");
    for (const node of shallow) {
      expect(node.children).toBeUndefined();
      expect(isLexicallyInside(node.path, repo.dir)).toBe(true);
      if (fs.lstatSync(node.path).isSymbolicLink()) {
        // Symlink/junction entries may be listed, but never preloaded/expanded.
        expect(node.children).toBeUndefined();
      }
    }

    // Recursive listing never escapes through the junction.
    const recursive = await api.listFiles(repo.dir, {
      recursive: true,
      depth: 5,
    });
    for (const node of recursive) {
      expect(isLexicallyInside(node.path, repo.dir)).toBe(true);
    }
    expect(recursive.map((n) => n.name)).not.toContain("outside-secret.txt");

    // Allowed inside-root reads and listings work (positive controls).
    const insideRead = await api.fileContentRaw(
      path.join(repo.dir, "inside.txt")
    );
    expect(insideRead.status).toBe(200);
    expect(insideRead.text).toContain(insideNeedle);

    // 2. Traversal, sibling-prefix, outside roots, and junction escape all 403
    // and never return canary bytes in the body.
    const forbiddenReads = [
      path.join(outsideDir, "outside-secret.txt"),
      siblingSecretFile,
      path.join(repo.dir, "escape-link", "outside-secret.txt"),
      path.join(repo.dir, "..", "..", "outside-secrets", "outside-secret.txt"),
      path.join(siblingDir, "..", "contain-root-sibling", "sibling-secret.txt"),
    ];
    for (const target of forbiddenReads) {
      const res = await api.fileContentRaw(target);
      expect(res.status, `GET file content ${target}`).toBe(403);
      expect(res.text).not.toContain(outsideNeedle);
      expect(res.text).not.toContain(siblingNeedle);
    }

    for (const dirPath of [
      outsideDir,
      siblingDir,
      path.join(repo.dir, "escape-link"),
      `${repo.dir}/../contain-root-sibling`,
    ]) {
      const res = await api.filesRaw(dirPath);
      expect(res.status, `GET files ${dirPath}`).toBe(403);
      expect(res.text).not.toContain(outsideNeedle);
      expect(res.text).not.toContain(siblingNeedle);
    }

    // 3. Search containment: root outside allowed roots -> 403; content search
    // inside root never traverses junction or finds outside/sibling canaries.
    const insideSearch = await api.codeSearchRaw(repo.dir, insideNeedle);
    expect(insideSearch.status).toBe(200);
    const insideBody = insideSearch.body as {
      results: Array<{ file: string }>;
    };
    expect(insideBody.results.length).toBeGreaterThan(0);
    for (const r of insideBody.results) {
      expect(path.isAbsolute(r.file)).toBe(false);
      expect(r.file.startsWith("..")).toBe(false);
    }

    const outsideNeedleSearch = await api.codeSearchRaw(
      repo.dir,
      outsideNeedle
    );
    expect(outsideNeedleSearch.status).toBe(200);
    const outsideSearchBody = outsideNeedleSearch.body as {
      results: Array<{ file: string }>;
    };
    expect(outsideSearchBody.results).toHaveLength(0);
    expect(outsideNeedleSearch.text).not.toContain("outside-secret.txt");

    const siblingNeedleSearch = await api.codeSearchRaw(
      repo.dir,
      siblingNeedle
    );
    expect(siblingNeedleSearch.status).toBe(200);
    expect(siblingNeedleSearch.text).not.toContain("sibling-secret.txt");
    expect(
      (siblingNeedleSearch.body as { results: unknown[] }).results
    ).toHaveLength(0);

    for (const badRoot of [outsideDir, siblingDir]) {
      const res = await api.codeSearchRaw(badRoot, "secret");
      expect(res.status).toBe(403);
      expect(res.text).not.toContain(outsideNeedle);
      expect(res.text).not.toContain(siblingNeedle);
    }

    // Option-shaped query is treated as literal text, never a ripgrep flag.
    const optionQuery = await api.codeSearchRaw(repo.dir, "--files");
    expect(optionQuery.status).toBe(200);
    expect(
      Array.isArray((optionQuery.body as { results: unknown[] }).results)
    ).toBe(true);

    // 4. Git status route also enforces realpath root containment.
    expect((await api.gitStatusRaw(outsideDir)).status).toBe(403);
    expect((await api.gitStatusRaw(siblingDir)).status).toBe(403);
    expect(
      (await api.gitStatusRaw(path.join(repo.dir, "escape-link"))).status
    ).toBe(403);

    // Confirm canary files on disk were never modified or removed.
    expect(fs.readFileSync(outsideSecretFile, "utf8")).toContain(outsideNeedle);
    expect(fs.readFileSync(siblingSecretFile, "utf8")).toContain(siblingNeedle);
    expect(canonicalPath(escapeLink)).toBe(canonicalPath(outsideDir));
  });

  test("Files UI shows lazy in-root tree without outside escapes and Search UI only offers approved roots and searches only inside root", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const repo = sandbox.newGitRepo("ui-contain-root");
    const project = await sandbox.createProject("uicontain", repo.dir);
    const tag = sandbox.tag;
    const insideNeedle = `UI_INSIDE_${tag}_NEEDLE`;
    const outsideNeedle = `UI_OUTSIDE_${tag}_SECRET`;

    fs.writeFileSync(
      path.join(repo.dir, "ui-inside.txt"),
      `${insideNeedle} payload line\n`,
      "utf8"
    );
    fs.mkdirSync(path.join(repo.dir, "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, "sub", "nested-child.txt"),
      `nested child content ${tag}\n`,
      "utf8"
    );

    const outsideDir = sandbox.makeDir("ui-outside-dir");
    fs.writeFileSync(
      path.join(outsideDir, "ui-outside-secret.txt"),
      `${outsideNeedle} payload\n`,
      "utf8"
    );
    const siblingDir = `${repo.dir}-sibling`;
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(
      path.join(siblingDir, "sibling-canary.txt"),
      `SIBLING_${tag}\n`,
      "utf8"
    );
    fs.symlinkSync(
      outsideDir,
      path.join(repo.dir, "ui-escape-link"),
      process.platform === "win32" ? "junction" : "dir"
    );

    const session = await sandbox.createShellSession({
      workingDirectory: repo.dir,
      projectId: project.id,
    });

    await openApp(page);

    // ── Files UI ──
    await openFilesSurface(page, session);

    const expandSub = page.getByRole("button", {
      name: "Expand folder sub",
    });
    await expect(expandSub).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByRole("button", {
        name: "Expand folder node_modules",
      })
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Open file .env.example" })
    ).toBeVisible();

    // Outside canary names are nowhere in the visible Files UI.
    let bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain("ui-outside-secret.txt");
    expect(bodyText).not.toContain("sibling-canary.txt");

    // Lazy expansion fetches and renders the child level on click.
    await expandSub.click();
    const nestedFile = page.getByRole("button", {
      name: "Open file nested-child.txt",
    });
    await expect(nestedFile).toBeVisible({ timeout: 20_000 });

    // Filename search inside Files surface stays inside root.
    const filesSearch = page.getByRole("textbox", {
      name: "Search filenames",
    });
    await filesSearch.fill("ui-outside-secret");
    await expect
      .poll(async () =>
        (await page.locator("body").innerText()).includes(
          "ui-outside-secret.txt"
        )
      )
      .toBe(false);
    await filesSearch.fill("nested-child");
    await expect(
      page.getByRole("button", { name: /nested-child\.txt/ }).first()
    ).toBeVisible({ timeout: 20_000 });
    await filesSearch.fill("");

    // Open an in-root file through the tree UI and see its content rendered.
    await page.getByRole("button", { name: "Open file ui-inside.txt" }).click();
    await expect
      .poll(async () =>
        (await page.locator("body").innerText()).includes(insideNeedle)
      )
      .toBe(true);
    bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain(outsideNeedle);

    // ── Search UI ──
    await openSearchSurface(page, session);
    const rootSelect = page.getByRole("combobox", {
      name: "Search root",
    });
    await expect(rootSelect).toBeVisible();

    const options = await rootSelect
      .locator("option")
      .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
    const nonEmptyOptions = options.filter((v) => v.trim().length > 0);
    expect(nonEmptyOptions.length).toBeGreaterThan(0);
    for (const opt of nonEmptyOptions) {
      expect(samePath(opt, outsideDir)).toBe(false);
      expect(samePath(opt, siblingDir)).toBe(false);
      expect(opt.includes("outside-secrets")).toBe(false);
    }

    // Select our project root in the approved root dropdown.
    const matchingValue = nonEmptyOptions.find((v) => samePath(v, repo.dir));
    expect(matchingValue).toBeTruthy();
    await rootSelect.selectOption(matchingValue!);

    const contentInput = page.getByRole("textbox", {
      name: "Search file contents",
    });
    await contentInput.fill(insideNeedle);
    await expect
      .poll(async () =>
        (await page.locator("body").innerText()).includes("ui-inside.txt")
      )
      .toBe(true);

    // Search for the outside secret's content from the approved root: no match.
    await contentInput.fill(outsideNeedle);
    await expect(page.getByText(new RegExp("No content matches"))).toBeVisible({
      timeout: 20_000,
    });
    bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain("ui-outside-secret.txt");
    expect(bodyText).not.toContain("sibling-canary.txt");
  });
});
