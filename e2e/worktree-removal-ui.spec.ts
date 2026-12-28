import * as fs from "node:fs";
import * as path from "node:path";
import type { Locator, Page, Response, Route } from "@playwright/test";
import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import type { ApiClient, SessionRecord, WorktreeRow } from "./support/api";
import { runGitRaw, samePath, type GitRunnerOptions } from "./support/git";
import type { TestSandbox } from "./support/sandbox";
import { PRIMARY_DESTINATIONS } from "./support/constants";
import {
  ensureDesktopSidebarExpanded,
  openApp,
  openWorktreesDialogViaUi,
} from "./support/ui";

interface WorktreeRowFull extends WorktreeRow {
  owned: boolean;
  ahead: number;
  behind: number;
}

const BASE_CANARY_BYTES = "BASE_CANARY_ORIGINAL_BYTES_0123456789\n";
const IN_USE_ERROR =
  "Worktree is in use by a session — delete the session first";
const UNOWNED_ERROR = "Only Stoa-owned worktrees can be removed";
const DIRTY_ERROR = "Worktree has modified, untracked, or ignored files";
const AHEAD_ERROR =
  "Worktree branch has ahead/unmerged commits relative to the base branch";

async function listWorktreesFull(api: ApiClient): Promise<WorktreeRowFull[]> {
  return (await api.listWorktrees()) as WorktreeRowFull[];
}

function worktreesRootFor(sandbox: TestSandbox): string {
  return path.join(sandbox.serverPaths.homeDir, ".stoa", "worktrees");
}

/** Path key safe for paths that no longer exist on disk (never realpath). */
function lexicalPathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function porcelainWorktreePaths(
  repoDir: string,
  gitOptions: GitRunnerOptions
): string[] {
  return runGitRaw(repoDir, ["worktree", "list", "--porcelain"], gitOptions)
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
}

function isWorktreeRegistered(
  repoDir: string,
  wtPath: string,
  gitOptions: GitRunnerOptions
): boolean {
  const key = lexicalPathKey(wtPath);
  return porcelainWorktreePaths(repoDir, gitOptions).some(
    (p) => lexicalPathKey(p) === key
  );
}

function branchExists(
  repoDir: string,
  branch: string,
  gitOptions: GitRunnerOptions
): boolean {
  if (!branch || branch.startsWith("-")) return false;
  return (
    runGitRaw(repoDir, ["branch", "--list", branch], gitOptions).trim().length >
    0
  );
}

function branchTip(
  repoDir: string,
  branch: string,
  gitOptions: GitRunnerOptions
): string {
  return runGitRaw(repoDir, ["rev-parse", `refs/heads/${branch}`], gitOptions)
    .trim()
    .toLowerCase();
}

function gitStatusPorcelain(
  wtPath: string,
  gitOptions: GitRunnerOptions,
  includeIgnored = false
): string {
  const args = [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    ...(includeIgnored ? ["--ignored"] : []),
  ];
  return runGitRaw(wtPath, args, gitOptions);
}

/** Real Git repo on main with canary-base.txt and *.log in .gitignore committed. */
function createRepoWithCanaries(sandbox: TestSandbox) {
  const repo = sandbox.newGitRepo(`repo-${sandbox.tag}`);
  const repoDir = repo.dir;
  const baseCanaryFile = path.join(repoDir, "canary-base.txt");
  fs.writeFileSync(
    path.join(repoDir, ".gitignore"),
    "node_modules/\n.env\n*.log\n",
    "utf8"
  );
  fs.writeFileSync(baseCanaryFile, BASE_CANARY_BYTES, "utf8");
  repo.git(["add", "--", ".gitignore", "canary-base.txt"]);
  repo.git(["commit", "-m", "add canary-base.txt and *.log gitignore"]);
  const mainSha = repo.git(["rev-parse", "main"]).trim().toLowerCase();
  expect(repo.currentBranch()).toBe("main");
  return { repo, repoDir, baseCanaryFile, mainSha };
}

function expectSourceCheckoutIntact(
  fx: ReturnType<typeof createRepoWithCanaries>,
  sandbox: TestSandbox
): void {
  expect(fx.repo.currentBranch()).toBe("main");
  expect(fx.repo.git(["rev-parse", "main"]).trim().toLowerCase()).toBe(
    fx.mainSha
  );
  expect(fs.existsSync(fx.baseCanaryFile)).toBe(true);
  expect(fs.readFileSync(fx.baseCanaryFile, "utf8")).toBe(BASE_CANARY_BYTES);
  expect(
    runGitRaw(
      fx.repoDir,
      ["status", "--porcelain", "--", "canary-base.txt"],
      sandbox.gitOptions
    )
  ).toBe("");
}

async function createOwnedWorktreeSession(
  api: ApiClient,
  sandbox: TestSandbox,
  options: { projectId: string; repoDir: string; featureName: string }
): Promise<{ session: SessionRecord; wtPath: string; branch: string }> {
  const res = await api.createSessionRaw({
    name: sandbox.uniqueName(`wt-${options.featureName}`),
    agentType: "shell",
    workingDirectory: options.repoDir,
    projectId: options.projectId,
    useWorktree: true,
    featureName: options.featureName,
    baseBranch: "main",
  });
  expect(res.status, res.text).toBe(201);
  const session = (res.body as { session: SessionRecord }).session;
  sandbox.noteSessionCreated(session);
  expect(session.agent_type).toBe("shell");
  expect(session.worktree_path).toBeTruthy();
  const wtPath = session.worktree_path!;
  const branch = session.branch_name!;
  expect(branch.startsWith("feature/")).toBe(true);
  expect(samePath(session.working_directory, wtPath)).toBe(true);
  expect(fs.statSync(wtPath).isDirectory()).toBe(true);
  return { session, wtPath, branch };
}

async function deleteSessionExpect200(
  api: ApiClient,
  sessionId: string
): Promise<void> {
  const res = await api.raw(
    "DELETE",
    `/api/sessions/${encodeURIComponent(sessionId)}`
  );
  expect(res.status, res.text).toBe(200);
  await expect
    .poll(async () =>
      (await api.listSessions()).some((s) => s.id === sessionId)
    )
    .toBe(false);
}

async function expectApiDeleteRefused(
  api: ApiClient,
  wtPath: string,
  expectedError: string
): Promise<void> {
  const res = await api.deleteWorktreeRaw({
    path: wtPath,
    confirm: true,
    confirmation: wtPath,
    deleteBranch: true,
  });
  expect(res.status, res.text).toBe(409);
  const error = (res.body as { error?: unknown } | null)?.error;
  expect(error).toBe(expectedError);
}

function worktreeUiRow(dialog: Locator, branch: string): Locator {
  return dialog
    .getByText(branch, { exact: true })
    .first()
    .locator("xpath=ancestor::div[contains(@class,'rounded-md')][1]");
}

/** Assert `first` precedes `second` in DOM order (independent of scroll clipping). */
async function expectDomBefore(first: Locator, second: Locator): Promise<void> {
  const secondHandle = await second.elementHandle();
  expect(secondHandle).not.toBeNull();
  try {
    const precedes = await first.evaluate(
      (el, other) =>
        Boolean(
          el.compareDocumentPosition(other!) & Node.DOCUMENT_POSITION_FOLLOWING
        ),
      secondHandle!
    );
    expect(precedes).toBe(true);
  } finally {
    await secondHandle?.dispose();
  }
}

/** Drive the explicit UI confirm flow; returns the REAL DELETE response. */
async function submitUiRemoval(
  page: Page,
  dialog: Locator,
  wtPath: string
): Promise<Response> {
  const confirmGroup = dialog.locator(
    '[role="group"][aria-label^="Confirm removal of "]'
  );
  await expect(confirmGroup).toBeVisible();
  const exactWtPath = (
    (await confirmGroup.locator("code").first().textContent()) ?? ""
  ).trim();
  expect(exactWtPath.length).toBeGreaterThan(0);
  expect(samePath(exactWtPath, wtPath)).toBe(true);

  const confirmInput = confirmGroup.getByLabel(
    "Type the exact worktree path to confirm",
    { exact: true }
  );
  const confirmSubmit = confirmGroup.getByRole("button", {
    name: "Remove worktree",
    exact: true,
  });

  await expect(confirmSubmit).toBeDisabled();
  await confirmInput.fill(`${exactWtPath}-mismatch`);
  await expect(confirmSubmit).toBeDisabled();
  await confirmInput.fill(exactWtPath);
  await expect(confirmSubmit).toBeEnabled();

  const responsePromise = page.waitForResponse(
    (res) =>
      new URL(res.url()).pathname === "/api/worktrees" &&
      res.request().method() === "DELETE",
    { timeout: 45_000 }
  );
  await confirmSubmit.click();
  return responsePromise;
}

/**
 * Intercept ONLY GET /api/worktrees to expose the Remove confirm UI for rows the
 * UI otherwise hides. DELETE is passed straight through (`route.continue()`)
 * and executed for real by the server — never mocked.
 */
async function installGetOnlyRowOverride(
  page: Page,
  targetPath: string,
  override: Record<string, unknown>
): Promise<() => Promise<void>> {
  const matcher = (url: URL) => url.pathname === "/api/worktrees";
  const handler = async (route: Route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const json = (await response.json()) as {
      worktrees?: Array<Record<string, unknown>>;
    };
    const worktrees = (json.worktrees ?? []).map((row) =>
      typeof row.path === "string" && samePath(row.path, targetPath)
        ? { ...row, ...override }
        : row
    );
    await route.fulfill({
      status: response.status(),
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
      body: JSON.stringify({ ...json, worktrees }),
    });
  };
  await page.route(matcher, handler);
  return async () => {
    await page.unroute(matcher, handler);
  };
}

test.describe("Worktrees via Settings & tools with Git canaries and explicit removal", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Worktree removal acceptance flows run on desktop-chromium project"
  );

  test("entry point via Settings & tools menu (Main nav stays five items), owned=1/0 rows, attachment labels, orphan-first order, native no-Remove and real DELETE 409 for attached/unowned", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-list", fx.repoDir);
    const { gitOptions } = sandbox;
    const worktreesRoot = worktreesRootFor(sandbox);
    fs.mkdirSync(worktreesRoot, { recursive: true });

    // 1. Stoa-owned worktree session (owned=1, attached).
    const ownedAttached = await createOwnedWorktreeSession(api, sandbox, {
      projectId: project.id,
      repoDir: fx.repoDir,
      featureName: "browser-wt",
    });

    // 2. External worktree created under Stoa's worktrees dir via git worktree
    // add (runGitRaw -> execFileSync argv, no shell) and attached via existingWorktreePath (owned=0).
    const extBranch = `feature/external-${sandbox.tag}`;
    const extWtPath = path.join(worktreesRoot, `external-${sandbox.tag}`);
    runGitRaw(
      fx.repoDir,
      ["worktree", "add", "-b", extBranch, extWtPath, "main"],
      gitOptions
    );
    const extAttachRes = await api.createSessionRaw({
      name: sandbox.uniqueName("ext-attached-shell"),
      agentType: "shell",
      workingDirectory: fx.repoDir,
      projectId: project.id,
      useWorktree: true,
      existingWorktreePath: extWtPath,
    });
    expect(extAttachRes.status, extAttachRes.text).toBe(201);
    const extSession = (extAttachRes.body as { session: SessionRecord })
      .session;
    sandbox.noteSessionCreated(extSession);
    expect(samePath(extSession.worktree_path!, extWtPath)).toBe(true);

    // 3. Stoa-owned orphan (session deleted; worktree kept).
    const ownedOrphan = await createOwnedWorktreeSession(api, sandbox, {
      projectId: project.id,
      repoDir: fx.repoDir,
      featureName: "owned-orphan",
    });
    await deleteSessionExpect200(api, ownedOrphan.session.id);

    // 4. Unowned orphan (created externally via git, never attached; no owned=1 row).
    const unownedBranch = `feature/unowned-orphan-${sandbox.tag}`;
    const unownedWtPath = path.join(
      worktreesRoot,
      `unowned-orphan-${sandbox.tag}`
    );
    runGitRaw(
      fx.repoDir,
      ["worktree", "add", "-b", unownedBranch, unownedWtPath, "main"],
      gitOptions
    );

    // API worktrees rows ground truth (owned boolean reflects DB owned=1).
    const rows = await listWorktreesFull(api);
    const byPath = (p: string) => rows.find((r) => samePath(r.path, p));
    const ownedAttachedRow = byPath(ownedAttached.wtPath)!;
    const extRow = byPath(extWtPath)!;
    const ownedOrphanRow = byPath(ownedOrphan.wtPath)!;
    const unownedRow = byPath(unownedWtPath)!;

    for (const r of [ownedAttachedRow, extRow, ownedOrphanRow, unownedRow]) {
      expect(r).toBeTruthy();
    }
    expect(ownedAttachedRow.owned).toBe(true); // owned = 1
    expect(ownedAttachedRow.attached).toBe(true);
    expect(ownedAttachedRow.sessionId).toBe(ownedAttached.session.id);
    expect(ownedAttachedRow.sessionName).toBe(ownedAttached.session.name);
    expect(ownedAttachedRow.branch).toBe(ownedAttached.branch);

    expect(extRow.owned).toBe(false); // owned = 0
    expect(extRow.attached).toBe(true);
    expect(extRow.sessionId).toBe(extSession.id);
    expect(extRow.branch).toBe(extBranch);

    expect(ownedOrphanRow.owned).toBe(true);
    expect(ownedOrphanRow.attached).toBe(false);
    expect(ownedOrphanRow.sessionId).toBeNull();

    expect(unownedRow.owned).toBe(false);
    expect(unownedRow.attached).toBe(false);

    // Global orphan-first API ordering invariant.
    const attachedFlags = rows.map((r) => r.attached);
    const firstAttachedIndex = attachedFlags.indexOf(true);
    if (firstAttachedIndex !== -1) {
      expect(attachedFlags.slice(firstAttachedIndex)).not.toContain(false);
    }

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);

    const mainNav = page
      .locator('nav[aria-label="Main navigation"]:visible')
      .first();
    const mainNavLabels = async () =>
      (
        await mainNav
          // The modal correctly aria-hides background chrome; inspect the same
          // persistent nav DOM without treating that hidden state as removal.
          .getByRole("button", { includeHidden: true })
          .allInnerTexts()
      ).map((t) => t.replace(/\s+/g, " ").trim());
    expect(await mainNavLabels()).toEqual([...PRIMARY_DESTINATIONS]);
    await expect(
      mainNav.getByRole("button", { name: "Worktrees", exact: true })
    ).toHaveCount(0);

    // Entry point MUST be Settings & tools -> Worktrees menu item (not nav).
    await page.locator("[data-settings-trigger]:visible").first().click();
    const wtMenuItem = page.getByRole("menuitem", {
      name: "Worktrees",
      exact: true,
    });
    await expect(wtMenuItem).toBeVisible();
    await wtMenuItem.click();

    const dialog = page.getByRole("dialog", {
      name: "Worktrees",
      exact: true,
    });
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    expect(await mainNavLabels()).toEqual([...PRIMARY_DESTINATIONS]);

    // Both owned & external attached paths/branches displayed, marked in use.
    const ownedUiRow = worktreeUiRow(dialog, ownedAttached.branch);
    const extUiRow = worktreeUiRow(dialog, extBranch);
    const ownedOrphanUiRow = worktreeUiRow(dialog, ownedOrphan.branch);
    const unownedOrphanUiRow = worktreeUiRow(dialog, unownedBranch);

    await expect(ownedUiRow).toBeVisible({ timeout: 20_000 });
    await expect(ownedUiRow).toContainText(path.basename(ownedAttached.wtPath));
    await expect(ownedUiRow).toContainText(
      `in use: ${ownedAttached.session.name}`
    );
    await expect(
      ownedUiRow.getByRole("button", { name: "Remove", exact: true })
    ).toHaveCount(0);

    await expect(extUiRow).toBeVisible();
    await expect(extUiRow).toContainText(extBranch);
    await expect(extUiRow).toContainText(`in use: ${extSession.name}`);
    await expect(
      extUiRow.getByRole("button", { name: "Remove", exact: true })
    ).toHaveCount(0);

    // Orphan labels and native Remove availability.
    await expect(ownedOrphanUiRow).toContainText("unused by any session");
    await expect(
      ownedOrphanUiRow.getByRole("button", {
        name: "Remove",
        exact: true,
      })
    ).toHaveCount(1);

    await expect(unownedOrphanUiRow).toContainText(
      "not a Stoa-owned worktree (removal unavailable)"
    );
    await expect(
      unownedOrphanUiRow.getByRole("button", {
        name: "Remove",
        exact: true,
      })
    ).toHaveCount(0);

    // Unattached orphans ordered before attached rows in the rendered list.
    for (const orphanRow of [ownedOrphanUiRow, unownedOrphanUiRow]) {
      await expectDomBefore(orphanRow, ownedUiRow);
      await expectDomBefore(orphanRow, extUiRow);
    }

    // Real API DELETE 409 refusals for attached owned, attached unowned, unowned orphan.
    await expectApiDeleteRefused(api, ownedAttached.wtPath, IN_USE_ERROR);
    await expectApiDeleteRefused(api, extWtPath, UNOWNED_ERROR);
    await expectApiDeleteRefused(api, unownedWtPath, UNOWNED_ERROR);

    expect(fs.existsSync(ownedAttached.wtPath)).toBe(true);
    expect(fs.existsSync(extWtPath)).toBe(true);
    expect(fs.existsSync(unownedWtPath)).toBe(true);
    expect(isWorktreeRegistered(fx.repoDir, extWtPath, gitOptions)).toBe(true);
    expect(branchExists(fx.repoDir, extBranch, gitOptions)).toBe(true);
    expect(branchExists(fx.repoDir, unownedBranch, gitOptions)).toBe(true);
    expectSourceCheckoutIntact(fx, sandbox);
  });

  test("attached owned worktree: native no-Remove plus UI confirm refusal (GET-only intercept, real DELETE 409) and API 409 preserve binding until session delete", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-in-use", fx.repoDir);
    const { gitOptions } = sandbox;

    const { session, wtPath, branch } = await createOwnedWorktreeSession(
      api,
      sandbox,
      {
        projectId: project.id,
        repoDir: fx.repoDir,
        featureName: `in-use-${sandbox.tag}`,
      }
    );
    const headBefore = branchTip(fx.repoDir, branch, gitOptions);
    const statusBefore = gitStatusPorcelain(wtPath, gitOptions);

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    let dialog = await openWorktreesDialogViaUi(page);

    const row = worktreeUiRow(dialog, branch);
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText(`in use: ${session.name}`);
    await expect(
      row.getByRole("button", { name: "Remove", exact: true })
    ).toHaveCount(0);

    // Native API refusal while referenced.
    await expectApiDeleteRefused(api, wtPath, IN_USE_ERROR);

    // Expose the confirm UI via GET-only override; DELETE stays real.
    const unroute = await installGetOnlyRowOverride(page, wtPath, {
      attached: false,
      sessionId: null,
      sessionName: null,
    });
    try {
      const overriddenGet = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/worktrees" &&
          res.request().method() === "GET"
      );
      // Fresh navigation resets the worktrees React Query cache so GET refetches.
      await openApp(page);
      await ensureDesktopSidebarExpanded(page);
      dialog = await openWorktreesDialogViaUi(page);
      const overriddenJson = (await (await overriddenGet).json()) as {
        worktrees?: Array<Record<string, unknown>>;
      };
      const overriddenRow = overriddenJson.worktrees?.find(
        (candidate) =>
          typeof candidate.path === "string" && samePath(candidate.path, wtPath)
      );
      expect(overriddenRow).toMatchObject({
        attached: false,
        sessionId: null,
        sessionName: null,
      });

      const exposedRow = worktreeUiRow(dialog, branch);
      await expect(exposedRow).toBeVisible({ timeout: 20_000 });
      await exposedRow
        .getByRole("button", { name: "Remove", exact: true })
        .click();

      const deleteResponse = await submitUiRemoval(page, dialog, wtPath);
      expect(deleteResponse.status()).toBe(409);
      const body = (await deleteResponse.json()) as { error?: string };
      expect(body.error).toBe(IN_USE_ERROR);
      await expect(dialog.getByRole("alert")).toHaveText(IN_USE_ERROR);
    } finally {
      await unroute();
    }

    // FS, Git and session binding all intact after both refused attempts.
    expect(fs.existsSync(wtPath)).toBe(true);
    expect(fs.readFileSync(path.join(wtPath, "canary-base.txt"), "utf8")).toBe(
      BASE_CANARY_BYTES
    );
    expect(gitStatusPorcelain(wtPath, gitOptions)).toBe(statusBefore);
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(true);
    expect(branchTip(fx.repoDir, branch, gitOptions)).toBe(headBefore);
    expect(isWorktreeRegistered(fx.repoDir, wtPath, gitOptions)).toBe(true);
    expect((await api.listSessions()).some((s) => s.id === session.id)).toBe(
      true
    );
    const rowAfter = (await listWorktreesFull(api)).find((r) =>
      samePath(r.path, wtPath)
    );
    expect(rowAfter?.attached).toBe(true);
    expect(rowAfter?.sessionId).toBe(session.id);
    expectSourceCheckoutIntact(fx, sandbox);

    // Once session binding is removed, worktree still survives session delete
    // and is now reported attached: false.
    await deleteSessionExpect200(api, session.id);
    await expect
      .poll(async () => {
        const r = (await listWorktreesFull(api)).find((w) =>
          samePath(w.path, wtPath)
        );
        return r ? { attached: r.attached } : null;
      })
      .toEqual({ attached: false });
    expect(fs.existsSync(wtPath)).toBe(true);
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(true);
  });

  test("owned=0 attached row: native no-Remove plus UI confirm refusal (GET-only intercept, real DELETE 409 unowned) preserves worktree and session", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-unowned-ui", fx.repoDir);
    const { gitOptions } = sandbox;
    const worktreesRoot = worktreesRootFor(sandbox);
    fs.mkdirSync(worktreesRoot, { recursive: true });

    const extBranch = `feature/ext-ui-${sandbox.tag}`;
    const extWtPath = path.join(worktreesRoot, `ext-ui-${sandbox.tag}`);
    runGitRaw(
      fx.repoDir,
      ["worktree", "add", "-b", extBranch, extWtPath, "main"],
      gitOptions
    );
    const attachRes = await api.createSessionRaw({
      name: sandbox.uniqueName("ext-ui-owner"),
      agentType: "shell",
      workingDirectory: fx.repoDir,
      projectId: project.id,
      useWorktree: true,
      existingWorktreePath: extWtPath,
    });
    expect(attachRes.status, attachRes.text).toBe(201);
    const session = (attachRes.body as { session: SessionRecord }).session;
    sandbox.noteSessionCreated(session);

    const initialRow = (await listWorktreesFull(api)).find((r) =>
      samePath(r.path, extWtPath)
    );
    expect(initialRow?.owned).toBe(false);
    expect(initialRow?.attached).toBe(true);
    expect(samePath(session.worktree_path!, extWtPath)).toBe(true);
    expect(samePath(session.working_directory, extWtPath)).toBe(true);

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    let dialog = await openWorktreesDialogViaUi(page);

    const nativeRow = worktreeUiRow(dialog, extBranch);
    await expect(nativeRow).toBeVisible({ timeout: 20_000 });
    await expect(nativeRow).toContainText(`in use: ${session.name}`);
    await expect(
      nativeRow.getByRole("button", { name: "Remove", exact: true })
    ).toHaveCount(0);

    await expectApiDeleteRefused(api, extWtPath, UNOWNED_ERROR);

    // GET-only override exposes confirm for an owned=0 attached row; DELETE real.
    const unroute = await installGetOnlyRowOverride(page, extWtPath, {
      owned: true,
      attached: false,
      sessionId: null,
      sessionName: null,
    });
    try {
      const overriddenGet = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/worktrees" &&
          res.request().method() === "GET"
      );
      await openApp(page);
      await ensureDesktopSidebarExpanded(page);
      dialog = await openWorktreesDialogViaUi(page);
      const overriddenJson = (await (await overriddenGet).json()) as {
        worktrees?: Array<Record<string, unknown>>;
      };
      const overriddenRow = overriddenJson.worktrees?.find(
        (candidate) =>
          typeof candidate.path === "string" &&
          samePath(candidate.path, extWtPath)
      );
      expect(overriddenRow).toMatchObject({
        owned: true,
        attached: false,
        sessionId: null,
        sessionName: null,
      });

      const exposedRow = worktreeUiRow(dialog, extBranch);
      await expect(exposedRow).toBeVisible({ timeout: 20_000 });
      await exposedRow
        .getByRole("button", { name: "Remove", exact: true })
        .click();

      const deleteResponse = await submitUiRemoval(page, dialog, extWtPath);
      expect(deleteResponse.status()).toBe(409);
      const body = (await deleteResponse.json()) as { error?: string };
      expect(body.error).toBe(UNOWNED_ERROR);
      await expect(dialog.getByRole("alert")).toHaveText(UNOWNED_ERROR);
    } finally {
      await unroute();
    }

    expect(fs.existsSync(extWtPath)).toBe(true);
    expect(
      fs.readFileSync(path.join(extWtPath, "canary-base.txt"), "utf8")
    ).toBe(BASE_CANARY_BYTES);
    expect(branchExists(fx.repoDir, extBranch, gitOptions)).toBe(true);
    expect(isWorktreeRegistered(fx.repoDir, extWtPath, gitOptions)).toBe(true);
    expect((await api.listSessions()).some((s) => s.id === session.id)).toBe(
      true
    );
    const rowAfter = (await listWorktreesFull(api)).find((r) =>
      samePath(r.path, extWtPath)
    );
    expect(rowAfter?.owned).toBe(false);
    expect(rowAfter?.attached).toBe(true);
    expectSourceCheckoutIntact(fx, sandbox);
  });

  test("dirty owned orphan (uncommitted canary-base.txt edit): UI confirm and API DELETE refuse 409 with exact status and dirty bytes/Git preserved", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-dirty", fx.repoDir);
    const { gitOptions } = sandbox;

    const { session, wtPath, branch } = await createOwnedWorktreeSession(
      api,
      sandbox,
      {
        projectId: project.id,
        repoDir: fx.repoDir,
        featureName: `dirty-${sandbox.tag}`,
      }
    );
    await deleteSessionExpect200(api, session.id);

    const dirtyBytes = `DIRTY_UNCOMMITTED_CANARY_${sandbox.tag}\n`;
    const wtCanary = path.join(wtPath, "canary-base.txt");
    fs.writeFileSync(wtCanary, dirtyBytes, "utf8");
    const statusBefore = gitStatusPorcelain(wtPath, gitOptions);
    expect(statusBefore.length).toBeGreaterThan(0);

    const apiRowBefore = (await listWorktreesFull(api)).find((r) =>
      samePath(r.path, wtPath)
    );
    expect(apiRowBefore?.attached).toBe(false);
    expect(apiRowBefore?.owned).toBe(true);
    expect(apiRowBefore?.dirty).toBe(true);

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    const dialog = await openWorktreesDialogViaUi(page);

    const row = worktreeUiRow(dialog, branch);
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText("dirty");
    await expect(row).toContainText("unused by any session");
    await row.getByRole("button", { name: "Remove", exact: true }).click();

    const deleteResponse = await submitUiRemoval(page, dialog, wtPath);
    expect(deleteResponse.status()).toBe(409);
    expect(((await deleteResponse.json()) as { error?: string }).error).toBe(
      DIRTY_ERROR
    );
    await expect(dialog.getByRole("alert")).toHaveText(DIRTY_ERROR);

    await expectApiDeleteRefused(api, wtPath, DIRTY_ERROR);

    expect(fs.existsSync(wtPath)).toBe(true);
    expect(fs.readFileSync(wtCanary, "utf8")).toBe(dirtyBytes);
    expect(gitStatusPorcelain(wtPath, gitOptions)).toBe(statusBefore);
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(true);
    expect(isWorktreeRegistered(fx.repoDir, wtPath, gitOptions)).toBe(true);
    expect(
      (await listWorktreesFull(api)).some((r) => samePath(r.path, wtPath))
    ).toBe(true);
    expectSourceCheckoutIntact(fx, sandbox);
  });

  test("untracked canary-untracked.txt: UI confirm and API DELETE refuse 409 and untracked bytes/FS/Git survive byte-identical", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-untracked", fx.repoDir);
    const { gitOptions } = sandbox;

    const { session, wtPath, branch } = await createOwnedWorktreeSession(
      api,
      sandbox,
      {
        projectId: project.id,
        repoDir: fx.repoDir,
        featureName: `untracked-${sandbox.tag}`,
      }
    );
    await deleteSessionExpect200(api, session.id);

    const untrackedFile = path.join(wtPath, "canary-untracked.txt");
    const untrackedBytes = `CANARY_UNTRACKED_BYTES_${sandbox.tag}\nsecond line\n`;
    fs.writeFileSync(untrackedFile, untrackedBytes, "utf8");
    const statusBefore = gitStatusPorcelain(wtPath, gitOptions);
    expect(statusBefore).toContain("canary-untracked.txt");

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    const dialog = await openWorktreesDialogViaUi(page);

    const row = worktreeUiRow(dialog, branch);
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText("dirty");
    await row.getByRole("button", { name: "Remove", exact: true }).click();

    const deleteResponse = await submitUiRemoval(page, dialog, wtPath);
    expect(deleteResponse.status()).toBe(409);
    expect(((await deleteResponse.json()) as { error?: string }).error).toBe(
      DIRTY_ERROR
    );
    await expect(dialog.getByRole("alert")).toHaveText(DIRTY_ERROR);

    await expectApiDeleteRefused(api, wtPath, DIRTY_ERROR);

    expect(fs.existsSync(wtPath)).toBe(true);
    expect(fs.existsSync(untrackedFile)).toBe(true);
    expect(
      fs.readFileSync(untrackedFile).equals(Buffer.from(untrackedBytes, "utf8"))
    ).toBe(true);
    expect(fs.readFileSync(wtPath + path.sep + "canary-base.txt", "utf8")).toBe(
      BASE_CANARY_BYTES
    );
    expect(gitStatusPorcelain(wtPath, gitOptions)).toBe(statusBefore);
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(true);
    expect(isWorktreeRegistered(fx.repoDir, wtPath, gitOptions)).toBe(true);
    expectSourceCheckoutIntact(fx, sandbox);
  });

  test("ignored canary-ignored.log (clean porcelain, no dirty badge): UI confirm and API DELETE refuse 409 and ignored file survives", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-ignored", fx.repoDir);
    const { gitOptions } = sandbox;

    const { session, wtPath, branch } = await createOwnedWorktreeSession(
      api,
      sandbox,
      {
        projectId: project.id,
        repoDir: fx.repoDir,
        featureName: `ignored-${sandbox.tag}`,
      }
    );
    await deleteSessionExpect200(api, session.id);

    const ignoredFile = path.join(wtPath, "canary-ignored.log");
    const ignoredBytes = `CANARY_IGNORED_LOG_BYTES_${sandbox.tag}\n`;
    fs.writeFileSync(ignoredFile, ignoredBytes, "utf8");

    // Ignored file does not dirty ordinary porcelain status.
    expect(gitStatusPorcelain(wtPath, gitOptions)).toBe("");
    const statusWithIgnoredBefore = gitStatusPorcelain(
      wtPath,
      gitOptions,
      true
    );
    expect(statusWithIgnoredBefore.length).toBeGreaterThan(0);

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    const dialog = await openWorktreesDialogViaUi(page);

    const row = worktreeUiRow(dialog, branch);
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText("unused by any session");
    await expect(row).not.toContainText("dirty");
    await row.getByRole("button", { name: "Remove", exact: true }).click();

    const deleteResponse = await submitUiRemoval(page, dialog, wtPath);
    expect(deleteResponse.status()).toBe(409);
    expect(((await deleteResponse.json()) as { error?: string }).error).toBe(
      DIRTY_ERROR
    );
    await expect(dialog.getByRole("alert")).toHaveText(DIRTY_ERROR);

    await expectApiDeleteRefused(api, wtPath, DIRTY_ERROR);

    expect(fs.existsSync(wtPath)).toBe(true);
    expect(fs.existsSync(ignoredFile)).toBe(true);
    expect(fs.readFileSync(ignoredFile, "utf8")).toBe(ignoredBytes);
    expect(gitStatusPorcelain(wtPath, gitOptions)).toBe("");
    expect(gitStatusPorcelain(wtPath, gitOptions, true)).toBe(
      statusWithIgnoredBefore
    );
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(true);
    expect(isWorktreeRegistered(fx.repoDir, wtPath, gitOptions)).toBe(true);
    expectSourceCheckoutIntact(fx, sandbox);
  });

  test("ahead/unmerged commit on worktree branch: UI confirm and API DELETE refuse 409 with ahead/unmerged message and commit SHA stays on branch", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-ahead", fx.repoDir);
    const { gitOptions } = sandbox;

    const { session, wtPath, branch } = await createOwnedWorktreeSession(
      api,
      sandbox,
      {
        projectId: project.id,
        repoDir: fx.repoDir,
        featureName: `ahead-${sandbox.tag}`,
      }
    );
    await deleteSessionExpect200(api, session.id);

    const aheadBytes = `AHEAD_COMMITTED_CANARY_${sandbox.tag}\n`;
    const wtCanary = path.join(wtPath, "canary-base.txt");
    fs.writeFileSync(wtCanary, aheadBytes, "utf8");
    runGitRaw(wtPath, ["add", "--", "canary-base.txt"], gitOptions);
    runGitRaw(
      wtPath,
      ["commit", "-m", `ahead canary ${sandbox.tag}`],
      gitOptions
    );
    const aheadSha = runGitRaw(
      wtPath,
      ["rev-parse", "HEAD"],
      gitOptions
    ).trim();
    expect(aheadSha.toLowerCase()).not.toBe(fx.mainSha);
    expect(
      runGitRaw(
        wtPath,
        ["rev-list", "--count", "main..HEAD"],
        gitOptions
      ).trim()
    ).toBe("1");
    // Not an ancestor of main (unmerged).
    expect(() =>
      runGitRaw(
        wtPath,
        ["merge-base", "--is-ancestor", aheadSha, "main"],
        gitOptions
      )
    ).toThrow();
    const statusBefore = gitStatusPorcelain(wtPath, gitOptions);
    expect(statusBefore).toBe("");

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    const dialog = await openWorktreesDialogViaUi(page);

    const row = worktreeUiRow(dialog, branch);
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText("unused by any session");
    await expect(row).not.toContainText("dirty");
    await row.getByRole("button", { name: "Remove", exact: true }).click();

    const deleteResponse = await submitUiRemoval(page, dialog, wtPath);
    expect(deleteResponse.status()).toBe(409);
    expect(((await deleteResponse.json()) as { error?: string }).error).toBe(
      AHEAD_ERROR
    );
    await expect(dialog.getByRole("alert")).toHaveText(
      /ahead\/unmerged commits/
    );

    await expectApiDeleteRefused(api, wtPath, AHEAD_ERROR);

    // Directory, worktree registration, branch ref and commit SHA all survive.
    expect(fs.existsSync(wtPath)).toBe(true);
    expect(fs.readFileSync(wtCanary, "utf8")).toBe(aheadBytes);
    expect(gitStatusPorcelain(wtPath, gitOptions)).toBe(statusBefore);
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(true);
    expect(branchTip(fx.repoDir, branch, gitOptions)).toBe(
      aheadSha.toLowerCase()
    );
    expect(runGitRaw(wtPath, ["rev-parse", "HEAD"], gitOptions).trim()).toBe(
      aheadSha
    );
    expect(isWorktreeRegistered(fx.repoDir, wtPath, gitOptions)).toBe(true);
    expectSourceCheckoutIntact(fx, sandbox);
  });

  test("clean owned worktree UI removal after session delete: directory + row survive session delete (attached=false), then UI confirm -> 200 removes dir/row/git worktree and merged branch (default deleteBranch), source main canary unchanged", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-clean-remove", fx.repoDir);
    const { gitOptions } = sandbox;

    const { session, wtPath, branch } = await createOwnedWorktreeSession(
      api,
      sandbox,
      {
        projectId: project.id,
        repoDir: fx.repoDir,
        featureName: "clean-remove",
      }
    );
    expect(branch).toBe("feature/clean-remove");

    // Zero edits/commits: HEAD equals main (merged into base).
    expect(
      runGitRaw(wtPath, ["rev-parse", "HEAD"], gitOptions).trim().toLowerCase()
    ).toBe(fx.mainSha);
    expect(gitStatusPorcelain(wtPath, gitOptions)).toBe("");

    // Session delete via DELETE /api/sessions/[id] -> 200, worktree NOT deleted.
    await deleteSessionExpect200(api, session.id);
    expect(fs.existsSync(wtPath)).toBe(true);
    expect(isWorktreeRegistered(fx.repoDir, wtPath, gitOptions)).toBe(true);
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(true);

    const orphanRow = (await listWorktreesFull(api)).find((r) =>
      samePath(r.path, wtPath)
    );
    expect(orphanRow).toBeTruthy();
    expect(orphanRow!.attached).toBe(false);
    expect(orphanRow!.owned).toBe(true);
    expect(orphanRow!.branch).toBe(branch);
    expectSourceCheckoutIntact(fx, sandbox);

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    const dialog = await openWorktreesDialogViaUi(page);

    const row = worktreeUiRow(dialog, branch);
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText("unused by any session");
    await row.getByRole("button", { name: "Remove", exact: true }).click();

    // Default deleteBranch checkbox is checked (default true).
    const confirmGroup = dialog.locator(
      '[role="group"][aria-label^="Confirm removal of "]'
    );
    await expect(confirmGroup).toBeVisible();
    const deleteBranchCheckbox = confirmGroup.getByRole("checkbox", {
      name: /Also delete its branch/,
    });
    await expect(deleteBranchCheckbox).toBeChecked();

    const deleteResponse = await submitUiRemoval(page, dialog, wtPath);
    expect(deleteResponse.status()).toBe(200);
    const wireBody = deleteResponse.request().postDataJSON() as {
      path?: string;
      confirm?: boolean;
      confirmation?: string;
      deleteBranch?: boolean;
    };
    expect(wireBody.confirm).toBe(true);
    expect(wireBody.confirmation).toBe(wireBody.path);
    expect(wireBody.deleteBranch).toBe(true);

    const resultBody = (await deleteResponse.json()) as {
      success?: boolean;
      branchDeleted?: boolean;
    };
    expect(resultBody.success).toBe(true);
    expect(resultBody.branchDeleted).toBe(true);

    // UI list no longer shows the row.
    await expect(dialog.getByText(branch, { exact: true })).toHaveCount(0);

    // FS, git worktree list, worktrees row and branch are all gone.
    expect(fs.existsSync(wtPath)).toBe(false);
    expect(isWorktreeRegistered(fx.repoDir, wtPath, gitOptions)).toBe(false);
    expect(
      (await listWorktreesFull(api)).some(
        (r) => lexicalPathKey(r.path) === lexicalPathKey(wtPath)
      )
    ).toBe(false);
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(false);

    expectSourceCheckoutIntact(fx, sandbox);
  });

  test("clean owned worktree UI removal with deleteBranch unchecked -> 200 branchDeleted=false, directory/row/worktree removed but branch kept, source main unchanged", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const fx = createRepoWithCanaries(sandbox);
    const project = await sandbox.createProject("wt-keep-branch", fx.repoDir);
    const { gitOptions } = sandbox;

    const { session, wtPath, branch } = await createOwnedWorktreeSession(
      api,
      sandbox,
      {
        projectId: project.id,
        repoDir: fx.repoDir,
        featureName: `clean-keep-${sandbox.tag}`,
      }
    );

    await deleteSessionExpect200(api, session.id);
    expect(fs.existsSync(wtPath)).toBe(true);

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    const dialog = await openWorktreesDialogViaUi(page);

    const row = worktreeUiRow(dialog, branch);
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row).toContainText("unused by any session");
    await row.getByRole("button", { name: "Remove", exact: true }).click();

    const confirmGroup = dialog.locator(
      '[role="group"][aria-label^="Confirm removal of "]'
    );
    await expect(confirmGroup).toBeVisible();
    const deleteBranchCheckbox = confirmGroup.getByRole("checkbox", {
      name: /Also delete its branch/,
    });
    await expect(deleteBranchCheckbox).toBeChecked();
    await deleteBranchCheckbox.uncheck();
    await expect(deleteBranchCheckbox).not.toBeChecked();

    const deleteResponse = await submitUiRemoval(page, dialog, wtPath);
    expect(deleteResponse.status()).toBe(200);
    expect(
      (deleteResponse.request().postDataJSON() as { deleteBranch?: boolean })
        .deleteBranch
    ).toBe(false);

    const resultBody = (await deleteResponse.json()) as {
      success?: boolean;
      branchDeleted?: boolean;
    };
    expect(resultBody.success).toBe(true);
    expect(resultBody.branchDeleted).toBe(false);

    await expect(dialog.getByText(branch, { exact: true })).toHaveCount(0);

    expect(fs.existsSync(wtPath)).toBe(false);
    expect(isWorktreeRegistered(fx.repoDir, wtPath, gitOptions)).toBe(false);
    expect(
      (await listWorktreesFull(api)).some(
        (r) => lexicalPathKey(r.path) === lexicalPathKey(wtPath)
      )
    ).toBe(false);
    // Branch survives deleteBranch: false with same commit tip.
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(true);
    expect(branchTip(fx.repoDir, branch, gitOptions)).toBe(fx.mainSha);

    // Clean up our merged fixture branch non-force once worktree is gone.
    runGitRaw(fx.repoDir, ["branch", "-d", "--", branch], gitOptions);
    expect(branchExists(fx.repoDir, branch, gitOptions)).toBe(false);

    expectSourceCheckoutIntact(fx, sandbox);
  });
});
