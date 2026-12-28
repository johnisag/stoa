import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { test, assertIsolatedConfig } from "./fixtures/test";
import { samePath, type GitRunnerOptions } from "./support/git";
import { openApp, openPaneViewTab, type SessionLike } from "./support/ui";
import type { TestSandbox } from "./support/sandbox";

/**
 * Acceptance line 111: every Git UI mutation (unstage, stage, staged/unstaged
 * diff, branch create+switch, commit, targeted discard with cancel then confirm)
 * plus commit history and honest failure (page.route 500s and a real git
 * non-zero failure) driven through GitSurface UI controls with execFileSync
 * `git -C` ground truth and main-checkout isolation.
 *
 * Only plain shell sessions (`agentType: "shell"`) are used for fixtures. This
 * spec NEVER clicks "Commit & Push" or "Push branch" and never spawns an agent
 * CLI.
 */

test.describe.configure({ timeout: 180_000 });

/** Structured execFileSync git -C with isolated hooks/config and no shell. */
function gitC(cwd: string, args: string[], gitOpts: GitRunnerOptions): string {
  return execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      `core.hooksPath=${gitOpts.hooksDir}`,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: gitOpts.globalConfigPath,
      },
    }
  );
}

function namesFromLines(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

function stagedFiles(dir: string, opts: GitRunnerOptions): string[] {
  return namesFromLines(gitC(dir, ["diff", "--cached", "--name-only"], opts));
}

function unstagedFiles(dir: string, opts: GitRunnerOptions): string[] {
  return namesFromLines(gitC(dir, ["diff", "--name-only"], opts));
}

function headSha(dir: string, opts: GitRunnerOptions): string {
  return gitC(dir, ["rev-parse", "HEAD"], opts).trim();
}

function currentBranch(dir: string, opts: GitRunnerOptions): string {
  return gitC(dir, ["branch", "--show-current"], opts).trim();
}

function samePathSafe(a: string, b: string): boolean {
  try {
    return samePath(a, b);
  } catch {
    return false;
  }
}

function stagedSection(surface: Locator): Locator {
  return surface.locator('section[aria-label="Staged Changes"]');
}

function unstagedSection(surface: Locator): Locator {
  return surface.locator('section[aria-label="Unstaged Changes"]');
}

function untrackedSection(surface: Locator): Locator {
  return surface.locator('section[aria-label="Untracked Files"]');
}

/** File row container (parent of the title=path file button, holds actions). */
function sectionRow(section: Locator, filePath: string): Locator {
  return section
    .locator(`button[title="${filePath}"]`)
    .first()
    .locator("xpath=..");
}

function sectionFileButton(section: Locator, filePath: string): Locator {
  return section.locator(`button[title="${filePath}"]`).first();
}

/** Branch label in the GitSurface header (div sibling directly above the path <p>). */
function branchHeader(surface: Locator): Locator {
  return surface
    .locator("p[title]")
    .first()
    .locator("xpath=preceding-sibling::div[1]/p[1]");
}

function toasts(page: Page, type: "success" | "error"): Locator {
  return page.locator(`li[data-sonner-toast][data-type="${type}"]`);
}

function actionAlert(surface: Locator): Locator {
  return surface.locator('div[role="alert"]');
}

function commitMessageInput(surface: Locator): Locator {
  return surface.getByPlaceholder("Describe your changes...");
}

/**
 * The one visible GitSurface on the page, derived structurally from its
 * "Refresh git status" header button (button -> header row -> header wrapper ->
 * GitSurface outer flex-col container).
 */
function visibleGitSurface(page: Page): Locator {
  return page
    .locator('button[aria-label="Refresh git status"]:visible')
    .locator("xpath=../../..");
}

/**
 * Open the Git view tab for `session` via the pane tab strip UI (seeding a
 * terminal+git tab pair in localStorage via the shared helper so the Git root
 * resolves to this session's checkout without sidebar attach timing races),
 * then wait for the surface checkout path to match and settle before clicking.
 */
async function openGitForCheckout(
  page: Page,
  session: SessionLike,
  expectedRoot: string
): Promise<Locator> {
  await openPaneViewTab(page, "git", "Git", session);
  await expect(
    page.locator('button[aria-label="Refresh git status"]:visible')
  ).toHaveCount(1, { timeout: 30_000 });
  const surface = visibleGitSurface(page);
  await expect(surface).toBeVisible({ timeout: 30_000 });

  const pathPara = surface.locator("p[title]").first();
  let lastTitle: string | null = null;
  await expect
    .poll(
      async () => {
        const t = await pathPara.getAttribute("title");
        const branchText = (await branchHeader(surface).textContent()) ?? "";
        const stable =
          t !== null &&
          t === lastTitle &&
          samePathSafe(t, expectedRoot) &&
          branchText.trim().length > 0;
        lastTitle = t;
        return stable;
      },
      { timeout: 30_000, intervals: [250, 300, 400, 500] }
    )
    .toBe(true);

  return surface;
}

async function createWorktreeFixture(
  sandbox: TestSandbox,
  label: string,
  options: { withMainSession?: boolean } = {}
) {
  const repo = sandbox.newGitRepo(`gitui-${label}`);
  const baseFiles: Record<string, string> = {
    "canary-base.txt": "BASE_CANARY_LINE_1\nBASE_CANARY_LINE_2\n",
    "discard-target.txt": "DISCARD_HEAD_ORIGINAL\n",
  };
  for (const [name, content] of Object.entries(baseFiles)) {
    fs.writeFileSync(path.join(repo.dir, name), content, "utf8");
  }
  gitC(repo.dir, ["add", "--", ...Object.keys(baseFiles)], sandbox.gitOptions);
  gitC(
    repo.dir,
    ["commit", "-m", `git-ui fixture base ${label}`],
    sandbox.gitOptions
  );

  const project = await sandbox.createProject(`gitui-${label}`, repo.dir);
  const wtSession = await sandbox.createShellSession({
    name: sandbox.uniqueName(`wt-${label}`),
    workingDirectory: repo.dir,
    projectId: project.id,
    useWorktree: true,
    featureName: `feat-${label}-${sandbox.tag}`,
    baseBranch: "main",
  });
  const wtPath = wtSession.worktree_path;
  expect(wtPath, "worktree session must report worktree_path").toBeTruthy();
  const wtBranch = wtSession.branch_name;
  expect(wtBranch, "worktree session must report branch_name").toBeTruthy();
  expect(currentBranch(repo.dir, sandbox.gitOptions)).toBe("main");

  const mainSession = options.withMainSession
    ? await sandbox.createShellSession({
        name: sandbox.uniqueName(`main-${label}`),
        workingDirectory: repo.dir,
        projectId: project.id,
        useWorktree: false,
      })
    : null;

  return {
    repoDir: repo.dir,
    wtSession,
    wtPath: wtPath!,
    wtBranch: wtBranch!,
    mainSession,
  };
}

function discardDialog(page: Page): Locator {
  return page.getByRole("dialog", { name: /Discard Changes/ });
}

async function openDiscardFromRowMenu(
  page: Page,
  surface: Locator,
  filePath: string
): Promise<Locator> {
  const fileBtn = surface
    .locator(`section button[title="${filePath}"]`)
    .first();
  const row = fileBtn.locator("xpath=..");
  await expect(fileBtn).toBeVisible();
  await row.hover();
  await row.locator('button[aria-label="File actions"]').click();
  const item = page.getByRole("menuitem", {
    name: "Discard Changes",
    exact: true,
  });
  await expect(item).toBeVisible();
  await item.click();
  const dialog = discardDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe("Focused Git UI mutations and honest failure (line 111)", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Git UI mutation suite runs on desktop-chromium project"
  );

  test("UI lists and base notice isolate worktree; stage, unstage and staged/unstaged diffs touch only worktree index", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const { gitOptions } = sandbox;
    const fx = await createWorktreeFixture(sandbox, "lists", {
      withMainSession: true,
    });
    const { repoDir, wtSession, wtPath, wtBranch } = fx;
    const mainSession = fx.mainSession!;

    // Main checkout: dirty a main-only tracked file (do not commit, do not
    // stage) and leave a main-only untracked file -> 2 base changes.
    const mainDirtyMarker = `MAIN_ONLY_DRIFT_${sandbox.tag}`;
    fs.appendFileSync(
      path.join(repoDir, "README.md"),
      `\n${mainDirtyMarker}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(repoDir, "main-only-untracked.txt"),
      `MAIN_ONLY_UNTRACKED_${sandbox.tag}\n`,
      "utf8"
    );

    // Worktree: stage src/app.ts, modify canary-base.txt unstaged, leave an
    // untracked file.
    const wtStagedMarker = `WT_STAGED_HUNK_${sandbox.tag}`;
    const wtUnstagedMarker = `WT_UNSTAGED_HUNK_${sandbox.tag}`;
    fs.writeFileSync(
      path.join(wtPath, "src", "app.ts"),
      `export const value = "${wtStagedMarker}";\n`,
      "utf8"
    );
    gitC(wtPath, ["add", "--", "src/app.ts"], gitOptions);
    fs.writeFileSync(
      path.join(wtPath, "canary-base.txt"),
      `BASE_CANARY_LINE_1\n${wtUnstagedMarker}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(wtPath, "wt-untracked.txt"),
      `WT_UNTRACKED_${sandbox.tag}\n`,
      "utf8"
    );

    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);
    expect(stagedFiles(wtPath, gitOptions)).toEqual(["src/app.ts"]);
    const mainDirtyBytesBefore = fs.readFileSync(
      path.join(repoDir, "README.md"),
      "utf8"
    );
    const mainHeadBefore = headSha(repoDir, gitOptions);
    const baseCount = namesFromLines(
      gitC(repoDir, ["status", "--porcelain=v1"], gitOptions)
    ).length;
    expect(baseCount).toBe(2);

    await openApp(page);
    const surface = await openGitForCheckout(page, wtSession, wtPath);

    await expect(branchHeader(surface)).toHaveText(wtBranch);
    await expect(surface.getByText("Worktree", { exact: true })).toBeVisible();

    const notice = surface
      .locator("p")
      .filter({ hasText: /uncommitted changes? in the base checkout/ });
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText(
      `${baseCount} uncommitted changes in the base checkout`
    );
    await expect(notice).toContainText("(branch main)");

    // Visible staged/unstaged/untracked lists contain ONLY worktree files.
    await expect(
      sectionFileButton(stagedSection(surface), "src/app.ts")
    ).toBeVisible();
    await expect(
      sectionFileButton(unstagedSection(surface), "canary-base.txt")
    ).toBeVisible();
    await expect(
      sectionFileButton(untrackedSection(surface), "wt-untracked.txt")
    ).toBeVisible();
    await expect(
      sectionFileButton(stagedSection(surface), "canary-base.txt")
    ).toHaveCount(0);
    await expect(
      sectionFileButton(stagedSection(surface), "wt-untracked.txt")
    ).toHaveCount(0);
    await expect(
      sectionFileButton(unstagedSection(surface), "src/app.ts")
    ).toHaveCount(0);
    for (const mainOnly of ["README.md", "main-only-untracked.txt"]) {
      await expect(
        surface.locator(`section button[title="${mainOnly}"]`)
      ).toHaveCount(0);
    }

    // Open the staged diff -> worktree hunk only, never base/unstaged content.
    await sectionFileButton(stagedSection(surface), "src/app.ts").click();
    await expect(
      surface.getByRole("button", { name: "Back to changes" })
    ).toBeVisible();
    await expect(surface).toContainText(wtStagedMarker);
    await expect(surface).not.toContainText(wtUnstagedMarker);
    await expect(surface).not.toContainText(mainDirtyMarker);

    // Unstage via diff view button -> worktree index loses it, main index empty.
    await surface.getByRole("button", { name: "Unstage", exact: true }).click();
    await expect(
      surface.getByRole("button", { name: "Stage", exact: true })
    ).toBeVisible();
    await expect.poll(() => stagedFiles(wtPath, gitOptions)).toEqual([]);
    expect(unstagedFiles(wtPath, gitOptions)).toEqual([
      "canary-base.txt",
      "src/app.ts",
    ]);
    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);

    await surface.getByRole("button", { name: "Back to changes" }).click();
    await expect(stagedSection(surface)).toHaveCount(0);
    await expect(
      sectionFileButton(unstagedSection(surface), "src/app.ts")
    ).toBeVisible();

    // Stage src/app.ts back via the list row Stage icon button.
    const appRow = sectionRow(unstagedSection(surface), "src/app.ts");
    await appRow.hover();
    await appRow.locator('button[title="Stage"]').click();
    await expect
      .poll(() => stagedFiles(wtPath, gitOptions))
      .toEqual(["src/app.ts"]);
    await expect(
      sectionFileButton(stagedSection(surface), "src/app.ts")
    ).toBeVisible();
    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);

    // Open unstaged canary-base.txt diff -> worktree-only hunk, then Stage it
    // from the diff toolbar.
    await sectionFileButton(
      unstagedSection(surface),
      "canary-base.txt"
    ).click();
    await expect(
      surface.getByRole("button", { name: "Back to changes" })
    ).toBeVisible();
    await expect(surface).toContainText(wtUnstagedMarker);
    await expect(surface).not.toContainText(wtStagedMarker);
    await expect(surface).not.toContainText(mainDirtyMarker);

    await surface.getByRole("button", { name: "Stage", exact: true }).click();
    await expect(
      surface.getByRole("button", { name: "Unstage", exact: true })
    ).toBeVisible();
    await expect
      .poll(() => stagedFiles(wtPath, gitOptions))
      .toEqual(["canary-base.txt", "src/app.ts"]);
    await expect(surface).toContainText(wtUnstagedMarker);
    await expect(surface).not.toContainText(mainDirtyMarker);
    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);

    await surface.getByRole("button", { name: "Back to changes" }).click();
    await expect(
      sectionFileButton(stagedSection(surface), "canary-base.txt")
    ).toBeVisible();
    await expect(
      sectionFileButton(untrackedSection(surface), "wt-untracked.txt")
    ).toBeVisible();

    // Main checkout Git UI shows main's own changes and none of worktree's.
    const mainSurface = await openGitForCheckout(page, mainSession, repoDir);
    await expect(branchHeader(mainSurface)).toHaveText("main");
    await expect(
      sectionFileButton(unstagedSection(mainSurface), "README.md")
    ).toBeVisible();
    await expect(
      sectionFileButton(
        untrackedSection(mainSurface),
        "main-only-untracked.txt"
      )
    ).toBeVisible();
    for (const wtOnly of [
      "canary-base.txt",
      "src/app.ts",
      "wt-untracked.txt",
    ]) {
      await expect(
        mainSurface.locator(`section button[title="${wtOnly}"]`)
      ).toHaveCount(0);
    }
    await expect(
      mainSurface
        .locator("p")
        .filter({ hasText: /uncommitted changes? in the base checkout/ })
    ).toHaveCount(0);

    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);
    expect(stagedFiles(wtPath, gitOptions)).toEqual([
      "canary-base.txt",
      "src/app.ts",
    ]);
    expect(unstagedFiles(repoDir, gitOptions)).toEqual(["README.md"]);
    expect(headSha(repoDir, gitOptions)).toBe(mainHeadBefore);
    expect(currentBranch(repoDir, gitOptions)).toBe("main");
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe(
      mainDirtyBytesBefore
    );
  });

  test("branch create, stage and commit via Git UI switch worktree branch and update only worktree HEAD and history", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const { gitOptions } = sandbox;
    const fx = await createWorktreeFixture(sandbox, "commit", {
      withMainSession: true,
    });
    const { repoDir, wtSession, wtPath, wtBranch } = fx;
    const mainSession = fx.mainSession!;

    const mainDirtyMarker = `MAIN_NO_COMMIT_CANARY_${sandbox.tag}`;
    fs.appendFileSync(
      path.join(repoDir, "README.md"),
      `\n${mainDirtyMarker}\n`,
      "utf8"
    );
    const commitMarker = `WT_COMMIT_CANARY_${sandbox.tag}`;
    fs.appendFileSync(
      path.join(wtPath, "canary-base.txt"),
      `${commitMarker}\n`,
      "utf8"
    );

    const wtHeadBefore = headSha(wtPath, gitOptions);
    const mainHeadBefore = headSha(repoDir, gitOptions);
    const mainTopSubject = gitC(
      repoDir,
      ["log", "-1", "--format=%s"],
      gitOptions
    ).trim();

    let pushRequests = 0;
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        new URL(req.url()).pathname === "/api/git/push"
      ) {
        pushRequests += 1;
      }
    });

    await openApp(page);
    const surface = await openGitForCheckout(page, wtSession, wtPath);
    await expect(branchHeader(surface)).toHaveText(wtBranch);

    // Branch selector / Branches disclosure -> create & switch in worktree.
    const branchesToggle = surface.getByRole("button", { name: /^Branches/ });
    await expect(branchesToggle).toHaveAttribute("aria-expanded", "false");
    await branchesToggle.click();
    await expect(branchesToggle).toHaveAttribute("aria-expanded", "true");

    const newBranch = `feature/gitui-${sandbox.tag}`;
    await surface
      .getByRole("textbox", { name: "New branch name" })
      .fill(newBranch);
    const branchRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/git/branch") &&
        res.request().method() === "POST",
      { timeout: 30_000 }
    );
    await surface.getByRole("button", { name: "Create branch" }).click();
    const branchResp = await branchRespPromise;
    expect(branchResp.status()).toBe(200);
    expect(
      ((await branchResp.json()) as { success?: boolean; branch?: string })
        .branch
    ).toBe(newBranch);

    await expect(
      toasts(page, "success").filter({
        hasText: `Switched to new branch ${newBranch}`,
      })
    ).toBeVisible();
    await expect(branchHeader(surface)).toHaveText(newBranch);
    await expect(
      surface.locator('ul[aria-label="Local branches"] li[aria-current="true"]')
    ).toContainText(newBranch);
    expect(currentBranch(wtPath, gitOptions)).toBe(newBranch);
    expect(currentBranch(repoDir, gitOptions)).toBe("main");
    expect(headSha(wtPath, gitOptions)).toBe(wtHeadBefore);
    expect(headSha(repoDir, gitOptions)).toBe(mainHeadBefore);

    // Stage canary-base.txt via the row Stage control so the commit form opens.
    const row = sectionRow(unstagedSection(surface), "canary-base.txt");
    await row.hover();
    await row.locator('button[title="Stage"]').click();
    await expect
      .poll(() => stagedFiles(wtPath, gitOptions))
      .toEqual(["canary-base.txt"]);

    const messageBox = commitMessageInput(surface);
    await expect(messageBox).toBeVisible();
    const commitSubject = `feat: worktree git-ui commit ${sandbox.tag}`;
    await messageBox.fill(commitSubject);
    // Commit & Push exists but is NEVER clicked in this suite.
    await expect(
      surface.getByRole("button", { name: "Commit & Push", exact: true })
    ).toBeVisible();

    const commitRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/git/commit") &&
        res.request().method() === "POST",
      { timeout: 30_000 }
    );
    await surface.getByRole("button", { name: "Commit", exact: true }).click();
    const commitResp = await commitRespPromise;
    expect(commitResp.status()).toBe(200);
    expect(((await commitResp.json()) as { success?: boolean }).success).toBe(
      true
    );

    await expect(
      toasts(page, "success").filter({ hasText: "Committed successfully!" })
    ).toBeVisible();
    await expect(messageBox).toHaveCount(0);
    await expect(stagedSection(surface)).toHaveCount(0);

    const wtHeadAfter = headSha(wtPath, gitOptions);
    expect(wtHeadAfter).not.toBe(wtHeadBefore);
    expect(gitC(wtPath, ["log", "-1", "--format=%s"], gitOptions).trim()).toBe(
      commitSubject
    );
    expect(headSha(repoDir, gitOptions)).toBe(mainHeadBefore);
    expect(currentBranch(repoDir, gitOptions)).toBe("main");
    expect(currentBranch(wtPath, gitOptions)).toBe(newBranch);
    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toContain(
      mainDirtyMarker
    );
    expect(pushRequests).toBe(0);

    // Worktree History tab shows the new commit on top with its file + hunk.
    const historyTab = surface.getByRole("button", {
      name: "History",
      exact: true,
    });
    await historyTab.click();
    await expect(historyTab).toHaveAttribute("aria-pressed", "true");

    const subjects = surface.locator("span.truncate.text-sm");
    await expect(subjects.first()).toHaveText(commitSubject, {
      timeout: 30_000,
    });

    const commitRowBtn = surface
      .locator("button[aria-expanded]")
      .filter({ hasText: commitSubject })
      .first();
    await commitRowBtn.click();
    await expect(commitRowBtn).toHaveAttribute("aria-expanded", "true");
    const expandedFiles = commitRowBtn.locator(
      "xpath=following-sibling::div[1]"
    );
    const committedFileBtn = expandedFiles
      .locator("button")
      .filter({ hasText: "canary-base.txt" })
      .first();
    await expect(committedFileBtn).toBeVisible({ timeout: 20_000 });
    await committedFileBtn.click();
    await expect(
      surface.getByRole("button", { name: "Back to commits" })
    ).toBeVisible();
    await expect(surface).toContainText(commitMarker);
    await expect(surface).not.toContainText(mainDirtyMarker);

    // Main checkout History shows main HEAD commit and NOT the worktree commit.
    const mainSurface = await openGitForCheckout(page, mainSession, repoDir);
    await expect(branchHeader(mainSurface)).toHaveText("main");
    const mainHistoryTab = mainSurface.getByRole("button", {
      name: "History",
      exact: true,
    });
    await mainHistoryTab.click();
    await expect(mainHistoryTab).toHaveAttribute("aria-pressed", "true");
    const mainSubjects = mainSurface.locator("span.truncate.text-sm");
    await expect(mainSubjects.first()).toHaveText(mainTopSubject, {
      timeout: 30_000,
    });
    const mainHistoryTexts = await mainSubjects.allTextContents();
    expect(mainHistoryTexts).not.toContain(commitSubject);
    expect(headSha(repoDir, gitOptions)).toBe(mainHeadBefore);
    expect(pushRequests).toBe(0);
  });

  test("discard UI cancel discards nothing, confirmed discard reverts only targeted unstaged worktree file", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const { gitOptions } = sandbox;
    const fx = await createWorktreeFixture(sandbox, "discard", {
      withMainSession: true,
    });
    const { repoDir, wtSession, wtPath } = fx;
    const mainSession = fx.mainSession!;

    const wtTargetDirty = `WT_DISCARD_ME_${sandbox.tag}\n`;
    const wtKeepDirtyMarker = `WT_KEEP_UNSTAGED_${sandbox.tag}`;
    const mainTargetDirty = `MAIN_DISCARD_TARGET_DIRTY_${sandbox.tag}\n`;
    const mainReadmeDirtyMarker = `MAIN_README_DIRTY_${sandbox.tag}`;

    fs.writeFileSync(
      path.join(wtPath, "discard-target.txt"),
      wtTargetDirty,
      "utf8"
    );
    fs.appendFileSync(
      path.join(wtPath, "canary-base.txt"),
      `${wtKeepDirtyMarker}\n`,
      "utf8"
    );
    // Main has dirty edits to BOTH the same relative filename and README.
    fs.writeFileSync(
      path.join(repoDir, "discard-target.txt"),
      mainTargetDirty,
      "utf8"
    );
    fs.appendFileSync(
      path.join(repoDir, "README.md"),
      `\n${mainReadmeDirtyMarker}\n`,
      "utf8"
    );

    const wtHeadBefore = headSha(wtPath, gitOptions);
    const mainHeadBefore = headSha(repoDir, gitOptions);
    const discardBodies: Array<Record<string, unknown>> = [];
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        new URL(req.url()).pathname === "/api/git/discard"
      ) {
        discardBodies.push(
          JSON.parse(req.postData() ?? "{}") as Record<string, unknown>
        );
      }
    });

    await openApp(page);
    const surface = await openGitForCheckout(page, wtSession, wtPath);
    await expect(
      sectionFileButton(unstagedSection(surface), "discard-target.txt")
    ).toBeVisible();
    await expect(
      sectionFileButton(unstagedSection(surface), "canary-base.txt")
    ).toBeVisible();

    // 1) Open confirmation dialog and Cancel -> zero discard requests, bytes kept.
    const cancelDialog = await openDiscardFromRowMenu(
      page,
      surface,
      "discard-target.txt"
    );
    await expect(cancelDialog).toContainText("discard-target.txt");
    expect(discardBodies).toEqual([]);

    await cancelDialog
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(cancelDialog).toBeHidden();
    expect(discardBodies).toEqual([]);
    expect(
      fs.readFileSync(path.join(wtPath, "discard-target.txt"), "utf8")
    ).toBe(wtTargetDirty);
    expect(
      gitC(
        wtPath,
        ["diff", "--name-only", "--", "discard-target.txt"],
        gitOptions
      ).trim()
    ).not.toBe("");

    await surface.getByRole("button", { name: "Refresh git status" }).click();
    await expect(
      sectionFileButton(unstagedSection(surface), "discard-target.txt")
    ).toBeVisible();
    expect(discardBodies).toEqual([]);

    // 2) Confirm discard from the diff toolbar's Discard button -> only target.
    await sectionFileButton(
      unstagedSection(surface),
      "discard-target.txt"
    ).click();
    await expect(
      surface.getByRole("button", { name: "Back to changes" })
    ).toBeVisible();
    await surface.getByRole("button", { name: "Discard", exact: true }).click();
    const confirmDlg = discardDialog(page);
    await expect(confirmDlg).toBeVisible();

    const discardRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/git/discard") &&
        res.request().method() === "POST",
      { timeout: 30_000 }
    );
    await confirmDlg
      .getByRole("button", { name: "Discard", exact: true })
      .click();
    const discardResp = await discardRespPromise;
    expect(discardResp.status()).toBe(200);
    expect(((await discardResp.json()) as { success?: boolean }).success).toBe(
      true
    );

    await expect(confirmDlg).toBeHidden();
    expect(discardBodies).toHaveLength(1);
    const sentBody = discardBodies[0];
    expect(sentBody.file).toBe("discard-target.txt");
    expect(sentBody.confirm).toBe(true);
    expect(typeof sentBody.path).toBe("string");
    expect(samePath(sentBody.path as string, wtPath)).toBe(true);
    expect(samePath(sentBody.path as string, repoDir)).toBe(false);

    // Worktree target restored byte-identically to HEAD; other edits survive.
    await expect(
      surface.locator('button[title="discard-target.txt"]:visible')
    ).toHaveCount(0);
    expect(
      fs.readFileSync(path.join(wtPath, "discard-target.txt"), "utf8")
    ).toBe(gitC(wtPath, ["show", "HEAD:discard-target.txt"], gitOptions));
    expect(
      gitC(
        wtPath,
        ["diff", "--name-only", "--", "discard-target.txt"],
        gitOptions
      ).trim()
    ).toBe("");
    expect(unstagedFiles(wtPath, gitOptions)).toEqual(["canary-base.txt"]);
    await expect(
      sectionFileButton(unstagedSection(surface), "canary-base.txt")
    ).toBeVisible();
    expect(
      fs.readFileSync(path.join(wtPath, "canary-base.txt"), "utf8")
    ).toContain(wtKeepDirtyMarker);

    // Main checkout dirty files are completely untouched on disk and in index.
    expect(
      fs.readFileSync(path.join(repoDir, "discard-target.txt"), "utf8")
    ).toBe(mainTargetDirty);
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toContain(
      mainReadmeDirtyMarker
    );
    expect(unstagedFiles(repoDir, gitOptions)).toEqual([
      "README.md",
      "discard-target.txt",
    ]);
    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);
    expect(headSha(wtPath, gitOptions)).toBe(wtHeadBefore);
    expect(headSha(repoDir, gitOptions)).toBe(mainHeadBefore);

    // Main Git UI also still shows both main dirty files.
    const mainSurface = await openGitForCheckout(page, mainSession, repoDir);
    await expect(
      sectionFileButton(unstagedSection(mainSurface), "discard-target.txt")
    ).toBeVisible();
    await expect(
      sectionFileButton(unstagedSection(mainSurface), "README.md")
    ).toBeVisible();
  });

  test("page.route 500 stage, unstage and commit plus real stale-file stage failure show errors without false success", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const { gitOptions } = sandbox;
    const fx = await createWorktreeFixture(sandbox, "failroute");
    const { repoDir, wtSession, wtPath } = fx;

    const unstagedMarker = `WT_500_STAGE_DIRTY_${sandbox.tag}`;
    fs.appendFileSync(
      path.join(wtPath, "canary-base.txt"),
      `${unstagedMarker}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(wtPath, "src", "app.ts"),
      `export const value = "WT_500_UNSTAGE_${sandbox.tag}";\n`,
      "utf8"
    );
    gitC(wtPath, ["add", "--", "src/app.ts"], gitOptions);

    const wtHeadBefore = headSha(wtPath, gitOptions);
    const mainHeadBefore = headSha(repoDir, gitOptions);
    let pushRequests = 0;
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        new URL(req.url()).pathname === "/api/git/push"
      ) {
        pushRequests += 1;
      }
    });

    await openApp(page);
    const surface = await openGitForCheckout(page, wtSession, wtPath);
    await expect(
      sectionFileButton(stagedSection(surface), "src/app.ts")
    ).toBeVisible();
    await expect(
      sectionFileButton(unstagedSection(surface), "canary-base.txt")
    ).toBeVisible();

    // --- 1) Injected 500 on POST /api/git/stage ---
    const stage500 = async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "git failed" }),
      });
    };
    await page.route("**/api/git/stage", stage500);

    const stageRow = sectionRow(unstagedSection(surface), "canary-base.txt");
    await stageRow.hover();
    await stageRow.locator('button[title="Stage"]').click();

    await expect(
      actionAlert(surface).filter({ hasText: "git failed" })
    ).toBeVisible();
    await expect(
      toasts(page, "error").filter({ hasText: "git failed" }).first()
    ).toBeVisible();
    await expect(toasts(page, "success")).toHaveCount(0);
    await expect(
      sectionFileButton(stagedSection(surface), "canary-base.txt")
    ).toHaveCount(0);
    expect(stagedFiles(wtPath, gitOptions)).toEqual(["src/app.ts"]);

    await surface
      .getByRole("button", { name: "Dismiss error", exact: true })
      .click();
    await expect(actionAlert(surface)).toHaveCount(0);
    await page.unroute("**/api/git/stage", stage500);

    // --- 2) Injected 500 on POST /api/git/unstage ---
    const unstage500 = async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "git failed" }),
      });
    };
    await page.route("**/api/git/unstage", unstage500);

    const unstageRow = sectionRow(stagedSection(surface), "src/app.ts");
    await unstageRow.hover();
    await unstageRow.locator('button[title="Unstage"]').click();

    await expect(
      actionAlert(surface).filter({ hasText: "git failed" })
    ).toBeVisible();
    await expect(
      toasts(page, "error").filter({ hasText: "git failed" }).first()
    ).toBeVisible();
    await expect(toasts(page, "success")).toHaveCount(0);
    await expect(
      sectionFileButton(stagedSection(surface), "src/app.ts")
    ).toBeVisible();
    expect(stagedFiles(wtPath, gitOptions)).toEqual(["src/app.ts"]);

    await surface
      .getByRole("button", { name: "Dismiss error", exact: true })
      .click();
    await expect(actionAlert(surface)).toHaveCount(0);
    await page.unroute("**/api/git/unstage", unstage500);

    // --- 3) Injected 500 on POST /api/git/commit ---
    const commit500 = async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "git failed" }),
      });
    };
    await page.route("**/api/git/commit", commit500);

    const msg500 = `must-not-commit-${sandbox.tag}`;
    const messageBox = commitMessageInput(surface);
    await expect(messageBox).toBeVisible();
    await messageBox.fill(msg500);
    await surface.getByRole("button", { name: "Commit", exact: true }).click();

    await expect(
      surface.locator('p[role="alert"]').filter({ hasText: "git failed" })
    ).toBeVisible();
    await expect(toasts(page, "success")).toHaveCount(0);
    await expect(page.getByText("Committed successfully!")).toHaveCount(0);
    await expect(messageBox).toHaveValue(msg500);
    expect(headSha(wtPath, gitOptions)).toBe(wtHeadBefore);
    expect(stagedFiles(wtPath, gitOptions)).toEqual(["src/app.ts"]);
    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);
    expect(headSha(repoDir, gitOptions)).toBe(mainHeadBefore);
    await page.unroute("**/api/git/commit", commit500);

    // --- 4) REAL git failure: stage an untracked file removed on disk ---
    const staleRel = `stale-vanish-${sandbox.tag}.txt`;
    fs.writeFileSync(
      path.join(wtPath, staleRel),
      `STALE_CANARY_${sandbox.tag}\n`,
      "utf8"
    );
    await surface.getByRole("button", { name: "Refresh git status" }).click();
    await expect(
      sectionFileButton(untrackedSection(surface), staleRel)
    ).toBeVisible();

    // Remove behind the UI's back without refreshing -> server `git add` fails.
    fs.unlinkSync(path.join(wtPath, staleRel));
    const staleRow = sectionRow(untrackedSection(surface), staleRel);
    await staleRow.hover();
    await staleRow.locator('button[title="Stage"]').click();

    const realAlert = actionAlert(surface).first();
    await expect(realAlert).toBeVisible();
    expect((await realAlert.innerText()).trim().length).toBeGreaterThan(0);
    await expect(toasts(page, "error").first()).toBeVisible();
    await expect(toasts(page, "success")).toHaveCount(0);
    expect(stagedFiles(wtPath, gitOptions)).toEqual(["src/app.ts"]);
    expect(headSha(wtPath, gitOptions)).toBe(wtHeadBefore);
    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);
    expect(headSha(repoDir, gitOptions)).toBe(mainHeadBefore);
    expect(pushRequests).toBe(0);
  });

  test("page.route 500 discard keeps dialog open and branch keeps checkout; invalid branch refused client-side", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const { gitOptions } = sandbox;
    const fx = await createWorktreeFixture(sandbox, "fail500", {});
    const { repoDir, wtSession, wtPath, wtBranch } = fx;

    const dirtyContent = `WT_DISCARD_500_DIRTY_${sandbox.tag}\n`;
    fs.writeFileSync(
      path.join(wtPath, "discard-target.txt"),
      dirtyContent,
      "utf8"
    );
    const branchBefore = currentBranch(wtPath, gitOptions);
    expect(branchBefore).toBe(wtBranch);
    const wtHeadBefore = headSha(wtPath, gitOptions);
    const mainHeadBefore = headSha(repoDir, gitOptions);

    let branchPosts = 0;
    let discardPosts = 0;
    page.on("request", (req) => {
      const pathname = new URL(req.url()).pathname;
      if (req.method() === "POST" && pathname === "/api/git/branch") {
        branchPosts += 1;
      }
      if (req.method() === "POST" && pathname === "/api/git/discard") {
        discardPosts += 1;
      }
    });

    await openApp(page);
    const surface = await openGitForCheckout(page, wtSession, wtPath);

    // --- Discard 500: dialog stays open with inline alert + toast, no success ---
    const discard500 = async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "git failed" }),
      });
    };
    await page.route("**/api/git/discard", discard500);

    const dialog = await openDiscardFromRowMenu(
      page,
      surface,
      "discard-target.txt"
    );
    await expect(dialog).toContainText("discard-target.txt");
    await dialog.getByRole("button", { name: "Discard", exact: true }).click();

    await expect(dialog).toBeVisible();
    await expect(
      dialog.locator('p[role="alert"]').filter({ hasText: "git failed" })
    ).toBeVisible();
    await expect(
      toasts(page, "error").filter({ hasText: "git failed" }).first()
    ).toBeVisible();
    await expect(toasts(page, "success")).toHaveCount(0);
    expect(discardPosts).toBe(1);
    expect(
      fs.readFileSync(path.join(wtPath, "discard-target.txt"), "utf8")
    ).toBe(dirtyContent);
    expect(
      gitC(
        wtPath,
        ["diff", "--name-only", "--", "discard-target.txt"],
        gitOptions
      ).trim()
    ).not.toBe("");

    await page.unroute("**/api/git/discard", discard500);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(
      sectionFileButton(unstagedSection(surface), "discard-target.txt")
    ).toBeVisible();

    // --- Branch: invalid name refused without POST; 500 create surfaces error ---
    const branchesToggle = surface.getByRole("button", { name: /^Branches/ });
    await branchesToggle.click();
    await expect(branchesToggle).toHaveAttribute("aria-expanded", "true");

    const branchInput = surface.getByRole("textbox", {
      name: "New branch name",
    });
    const createBranchBtn = surface.getByRole("button", {
      name: "Create branch",
    });
    await branchInput.fill(`bad..branch-${sandbox.tag}`);
    await createBranchBtn.click();
    await expect(
      surface
        .locator('p[role="alert"]')
        .filter({ hasText: "Invalid branch name" })
    ).toBeVisible();
    expect(branchPosts).toBe(0);

    const branch500 = async (route: Route) => {
      // GET /api/git/branch feeds the branch list query — only fail POST.
      if (route.request().method() !== "POST") return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "git failed" }),
      });
    };
    await page.route("**/api/git/branch*", branch500);

    const blockedBranch = `feature/blocked-${sandbox.tag}`;
    await branchInput.fill(blockedBranch);
    await createBranchBtn.click();

    await expect(
      surface.locator('p[role="alert"]').filter({ hasText: "git failed" })
    ).toBeVisible();
    await expect(
      toasts(page, "error").filter({ hasText: "git failed" }).first()
    ).toBeVisible();
    await expect(toasts(page, "success")).toHaveCount(0);
    await expect(page.getByText(/Switched to new branch/)).toHaveCount(0);

    expect(branchPosts).toBe(1);
    expect(currentBranch(wtPath, gitOptions)).toBe(branchBefore);
    expect(
      gitC(wtPath, ["branch", "--list", blockedBranch], gitOptions).trim()
    ).toBe("");
    expect(headSha(wtPath, gitOptions)).toBe(wtHeadBefore);
    await expect(branchHeader(surface)).toHaveText(branchBefore);

    expect(currentBranch(repoDir, gitOptions)).toBe("main");
    expect(stagedFiles(repoDir, gitOptions)).toEqual([]);
    expect(headSha(repoDir, gitOptions)).toBe(mainHeadBefore);
  });
});
