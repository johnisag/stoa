import * as fs from "node:fs";
import * as path from "node:path";
import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import {
  isInsideOrEqual,
  runGitRaw,
  samePath,
  type GitRunnerOptions,
} from "./support/git";
import {
  openApp,
  openGitSurface,
  openSessionInUi,
  openWorktreesDialogViaUi,
} from "./support/ui";
import { TerminalProbe } from "./support/terminal-probe";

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

/**
 * Create a clean, Stoa-rooted linked worktree directly via git for fixture
 * setup. Placed under the server's isolated ~/.stoa/worktrees (never developer
 * home), with no session row attached yet.
 */
function makeOrphanStoaWorktree(
  repoDir: string,
  branch: string,
  worktreesRoot: string,
  dirName: string,
  gitOptions: GitRunnerOptions
): string {
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const wtPath = path.join(worktreesRoot, dirName);
  runGitRaw(
    repoDir,
    ["worktree", "add", "-b", branch, wtPath, "main"],
    gitOptions
  );
  return wtPath;
}

function worktreesRootFor(homeDir: string): string {
  return path.join(homeDir, ".stoa", "worktrees");
}

test.describe("Git status/diff isolation between project root and linked worktree", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Git/worktree acceptance suite runs on desktop-chromium project"
  );

  test("API status, staged/unstaged/untracked lists, diffs and branches stay isolated per checkout with base drift surfaced as info", async ({
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const repo = sandbox.newGitRepo("git-iso");
    const project = await sandbox.createProject("gitiso", repo.dir);

    const wtSession = await sandbox.createShellSession({
      name: sandbox.uniqueName("wt-git"),
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      featureName: `feat-diff-${sandbox.tag}`,
      baseBranch: "main",
    });

    const wtPath = wtSession.worktree_path;
    expect(wtPath, "session worktree_path must be set").toBeTruthy();
    if (!wtPath) return;

    expect(samePath(wtSession.working_directory, wtPath)).toBe(true);
    expect(samePath(wtPath, repo.dir)).toBe(false);
    expect(
      isInsideOrEqual(wtPath, worktreesRootFor(sandbox.serverPaths.homeDir))
    ).toBe(true);

    const branchName = wtSession.branch_name!;
    expect(branchName).toBeTruthy();
    expect(branchName.startsWith("feature/")).toBe(true);

    fs.appendFileSync(
      path.join(repo.dir, "README.md"),
      `\nMAIN_DRIFT_${sandbox.tag}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(repo.dir, "main-only-untracked.txt"),
      `MAIN_ONLY_${sandbox.tag}\n`,
      "utf8"
    );

    fs.writeFileSync(
      path.join(wtPath, "src", "app.ts"),
      `export const value = "WT_MARKER_${sandbox.tag}";\nexport const extra = 1;\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(wtPath, "wt-staged.txt"),
      `staged in worktree ${sandbox.tag}\n`,
      "utf8"
    );
    runGitRaw(wtPath, ["add", "--", "wt-staged.txt"], sandbox.gitOptions);
    fs.writeFileSync(
      path.join(wtPath, "wt-untracked.txt"),
      `WT_UNTRACKED_${sandbox.tag}\n`,
      "utf8"
    );

    const wtStatus = await api.gitStatus(wtPath);
    expect(wtStatus.branch).toBe(branchName);
    expect(wtStatus.unstaged.map((f) => f.path)).toContain("src/app.ts");
    expect(wtStatus.unstaged.map((f) => f.path)).not.toContain("README.md");
    expect(wtStatus.staged.map((f) => f.path)).toContain("wt-staged.txt");
    expect(wtStatus.staged.map((f) => f.path)).not.toContain("README.md");
    expect(wtStatus.untracked.map((f) => f.path)).toContain("wt-untracked.txt");
    expect(wtStatus.untracked.map((f) => f.path)).not.toContain(
      "main-only-untracked.txt"
    );
    expect(wtStatus.baseWorktree).toBeTruthy();
    expect(wtStatus.baseWorktree!.count).toBeGreaterThan(0);
    expect(samePath(wtStatus.baseWorktree!.path, repo.dir)).toBe(true);

    const wtDiff = await api.gitFileDiff(wtPath, "src/app.ts", false);
    expect(wtDiff).toContain(`WT_MARKER_${sandbox.tag}`);
    expect(wtDiff).not.toContain(`MAIN_DRIFT_${sandbox.tag}`);

    const stagedDiff = await api.gitFileDiff(wtPath, "wt-staged.txt", true);
    expect(stagedDiff).toContain(`staged in worktree ${sandbox.tag}`);

    const mainStatus = await api.gitStatus(repo.dir);
    expect(mainStatus.branch).toBe("main");
    expect(mainStatus.unstaged.map((f) => f.path)).toContain("README.md");
    expect(mainStatus.unstaged.map((f) => f.path)).not.toContain("src/app.ts");
    expect(mainStatus.staged.map((f) => f.path)).not.toContain("wt-staged.txt");
    expect(mainStatus.untracked.map((f) => f.path)).toContain(
      "main-only-untracked.txt"
    );
    expect(mainStatus.untracked.map((f) => f.path)).not.toContain(
      "wt-untracked.txt"
    );

    expect((await api.gitBranch(wtPath)).branch).toBe(branchName);
    expect((await api.gitBranch(repo.dir)).branch).toBe("main");
  });

  test("Git UI for a worktree session shows its own branch and changes and renders a worktree-only diff without main-checkout files", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const repo = sandbox.newGitRepo("git-ui-iso");
    const project = await sandbox.createProject("gituiiso", repo.dir);

    const wtSession = await sandbox.createShellSession({
      name: sandbox.uniqueName("wt-git-ui"),
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      featureName: `feat-uidiff-${sandbox.tag}`,
      baseBranch: "main",
    });
    const wtPath = wtSession.worktree_path!;
    expect(wtPath).toBeTruthy();
    const branchName = wtSession.branch_name!;

    fs.appendFileSync(
      path.join(repo.dir, "README.md"),
      `\nMAIN_UI_DRIFT_${sandbox.tag}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(repo.dir, "main-only-ui-untracked.txt"),
      "main only untracked\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(wtPath, "src", "app.ts"),
      `export const value = "WT_UI_MARKER_${sandbox.tag}";\n`,
      "utf8"
    );

    await openApp(page);
    await openGitSurface(page, wtSession);

    await expect(page.locator("body")).toContainText(branchName, {
      timeout: 30_000,
    });
    await expect(page.locator("body")).toContainText("app.ts");
    await expect(page.locator("body")).not.toContainText(
      "main-only-ui-untracked.txt"
    );
    await expect(page.locator("body")).toContainText(
      /uncommitted changes? in the base checkout/
    );

    const rowBtn = page.locator('button[title="src/app.ts"]:visible').first();
    await expect(rowBtn).toBeVisible({ timeout: 20_000 });
    await rowBtn.click();

    await expect
      .poll(
        async () => {
          const text = await page.locator("body").innerText();
          return {
            hasWt: text.includes(`WT_UI_MARKER_${sandbox.tag}`),
            leaksMain: text.includes(`MAIN_UI_DRIFT_${sandbox.tag}`),
          };
        },
        { timeout: 30_000 }
      )
      .toEqual({ hasWt: true, leaksMain: false });
  });
});

test.describe("worktree create, cwd invariant, attach ownership", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Worktree create/attach suite runs on desktop-chromium project"
  );

  test("worktree-backed session spawns a real PTY with cwd equal to its worktree (never source checkout) and Worktrees UI marks it in use with explicit Remove", async ({
    page,
    api,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const repo = sandbox.newGitRepo("wt-cwd-repo");
    const project = await sandbox.createProject("wtcwd", repo.dir);

    const session = await sandbox.createShellSession({
      name: sandbox.uniqueName("wt-cwd"),
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      featureName: `feat-cwd-${sandbox.tag}`,
      baseBranch: "main",
    });
    const wtPath = session.worktree_path!;
    expect(wtPath).toBeTruthy();
    expect(fs.statSync(wtPath).isDirectory()).toBe(true);
    expect(samePath(session.working_directory, wtPath)).toBe(true);

    const porcelain = runGitRaw(
      repo.dir,
      ["worktree", "list", "--porcelain"],
      sandbox.gitOptions
    );
    expect(porcelain).toContain(`branch refs/heads/${session.branch_name}`);

    const listed = (await api.listWorktrees()).find((w) =>
      samePath(w.path, wtPath)
    );
    expect(listed).toBeTruthy();
    expect(listed!.attached).toBe(true);
    expect(listed!.sessionId).toBe(session.id);

    await openApp(page);
    await openSessionInUi(page, session);

    const probe = await TerminalProbe.launch({
      page,
      api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/wt-cwd.ndjson`,
      bracketed: false,
      token: `wt-cwd-${sandbox.tag}`,
    });
    expect(samePath(probe.cwd(), wtPath)).toBe(true);
    expect(samePath(probe.cwd(), repo.dir)).toBe(false);

    const dialog = await openWorktreesDialogViaUi(page);
    await expect(
      dialog.getByText(session.branch_name!, { exact: true }).first()
    ).toBeVisible({ timeout: 20_000 });
    const row = dialog
      .getByText(session.branch_name!, { exact: true })
      .first()
      .locator("xpath=ancestor::div[contains(@class,'rounded-md')][1]");
    await expect(row).toContainText("in use");
    await expect(
      row.getByRole("button", { name: "Remove", exact: true })
    ).toHaveCount(1);
    await page.keyboard.press("Escape");
  });

  test("API attach refuses cross-repo and non-Stoa worktrees without creating rows, binds orphan to real git branch ignoring client spoof", async ({
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const repo = sandbox.newGitRepo("wt-own-a");
    const otherRepo = sandbox.newGitRepo("wt-own-b");
    const project = await sandbox.createProject("wta", repo.dir);
    await sandbox.createProject("wtb", otherRepo.dir);

    const worktreesRoot = worktreesRootFor(sandbox.serverPaths.homeDir);

    const otherBranch = `feature/orphan-b-${sandbox.tag}`;
    const otherWtPath = makeOrphanStoaWorktree(
      otherRepo.dir,
      otherBranch,
      worktreesRoot,
      `orphan-b-${sandbox.tag}`,
      sandbox.gitOptions
    );
    const orphanRow = (await api.listWorktrees()).find((w) =>
      samePath(w.path, otherWtPath)
    );
    expect(orphanRow).toBeTruthy();
    expect(orphanRow!.attached).toBe(false);

    const sessionsBefore = (await api.listSessions()).length;

    const crossRepo = await api.createSessionRaw({
      name: sandbox.uniqueName("bad-attach-cross"),
      agentType: "shell",
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      existingWorktreePath: otherWtPath,
    });
    expect(crossRepo.ok).toBe(false);

    const mainAsWt = await api.createSessionRaw({
      name: sandbox.uniqueName("bad-attach-main"),
      agentType: "shell",
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      existingWorktreePath: repo.dir,
    });
    expect(mainAsWt.ok).toBe(false);
    expect((await api.listSessions()).length).toBe(sessionsBefore);

    // Valid orphan attach for the same repository: branch from git, not spoof.
    const goodBranch = `feature/attach-good-${sandbox.tag}`;
    const goodWtPath = makeOrphanStoaWorktree(
      repo.dir,
      goodBranch,
      worktreesRoot,
      `attach-good-${sandbox.tag}`,
      sandbox.gitOptions
    );

    const attachRes = await api.createSessionRaw({
      name: sandbox.uniqueName("good-attach"),
      agentType: "shell",
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      existingWorktreePath: goodWtPath,
      existingWorktreeBranch: "feature/client-spoofed-branch",
    });
    expect(attachRes.status).toBe(201);
    const attached = (
      attachRes.body as {
        session: import("./support/api").SessionRecord;
      }
    ).session;
    sandbox.noteSessionCreated(attached);
    expect(samePath(attached.worktree_path!, goodWtPath)).toBe(true);
    expect(samePath(attached.working_directory, goodWtPath)).toBe(true);
    expect(attached.branch_name).toBe(goodBranch);

    const attachedRow = (await api.listWorktrees()).find((w) =>
      samePath(w.path, goodWtPath)
    );
    expect(attachedRow?.attached).toBe(true);
    expect(attachedRow?.sessionId).toBe(attached.id);
  });
});

test.describe("unsafe worktree deletion and canary preservation", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Worktree safety suite runs on desktop-chromium project"
  );

  test("API refuses non-Stoa, traversal, sibling-prefix, unconfirmed, dirty, untracked, ignored-file and in-use removal while preserving every canary", async ({
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const repo = sandbox.newGitRepo("wt-safety");
    const project = await sandbox.createProject("wtsafety", repo.dir);
    const worktreesRoot = worktreesRootFor(sandbox.serverPaths.homeDir);
    const { gitOptions } = sandbox;

    const externalCanaryDir = sandbox.makeDir("external-canary");
    const externalCanaryFile = path.join(externalCanaryDir, "precious.txt");
    fs.writeFileSync(
      externalCanaryFile,
      "EXTERNAL_CANARY_UNTOUCHABLE\n",
      "utf8"
    );

    const repoCanaryFile = path.join(repo.dir, "repo-source-canary.txt");
    fs.writeFileSync(repoCanaryFile, "SOURCE_CHECKOUT_CANARY\n", "utf8");

    const siblingTrapDir = `${worktreesRoot}-evil`;
    fs.mkdirSync(siblingTrapDir, { recursive: true });
    const siblingCanaryFile = path.join(siblingTrapDir, "trap-canary.txt");
    fs.writeFileSync(
      siblingCanaryFile,
      "WORKTREES_EVIL_SIBLING_CANARY\n",
      "utf8"
    );

    for (const target of [
      externalCanaryDir,
      repo.dir,
      siblingTrapDir,
      path.join(worktreesRoot, "..", `${path.basename(worktreesRoot)}-evil`),
    ]) {
      const res = await api.deleteWorktreeRaw({
        path: target,
        confirm: true,
        confirmation: target,
      });
      expect(res.ok, `unsafe DELETE must fail for ${target}`).toBe(false);
    }
    expect(fs.readFileSync(externalCanaryFile, "utf8")).toBe(
      "EXTERNAL_CANARY_UNTOUCHABLE\n"
    );
    expect(fs.readFileSync(repoCanaryFile, "utf8")).toBe(
      "SOURCE_CHECKOUT_CANARY\n"
    );
    expect(fs.readFileSync(siblingCanaryFile, "utf8")).toBe(
      "WORKTREES_EVIL_SIBLING_CANARY\n"
    );
    expect(repo.currentBranch()).toBe("main");

    // Clean Stoa worktree requires exact confirmation fields.
    const cleanBranch = `feature/clean-confirm-${sandbox.tag}`;
    const cleanWt = makeOrphanStoaWorktree(
      repo.dir,
      cleanBranch,
      worktreesRoot,
      `clean-confirm-${sandbox.tag}`,
      gitOptions
    );

    expect((await api.deleteWorktreeRaw({ path: cleanWt })).ok).toBe(false);
    expect(
      (
        await api.deleteWorktreeRaw({
          path: cleanWt,
          confirm: false,
          confirmation: cleanWt,
        })
      ).ok
    ).toBe(false);
    expect(
      (
        await api.deleteWorktreeRaw({
          path: cleanWt,
          confirm: true,
          confirmation: `${cleanWt}-mismatch`,
        })
      ).ok
    ).toBe(false);
    expect(fs.existsSync(cleanWt)).toBe(true);
    expect(branchExists(repo.dir, cleanBranch, gitOptions)).toBe(true);

    // Untracked + dirty tracked content survive even with full confirmation.
    const untrackedCanary = path.join(cleanWt, "canary-untracked.txt");
    fs.writeFileSync(
      untrackedCanary,
      `UNTRACKED_CANARY_${sandbox.tag}\n`,
      "utf8"
    );
    expect(
      (
        await api.deleteWorktreeRaw({
          path: cleanWt,
          confirm: true,
          confirmation: cleanWt,
        })
      ).ok
    ).toBe(false);
    expect(fs.readFileSync(untrackedCanary, "utf8")).toBe(
      `UNTRACKED_CANARY_${sandbox.tag}\n`
    );

    fs.appendFileSync(
      path.join(cleanWt, "README.md"),
      "\nUNCOMMITTED_CANARY_EDIT\n",
      "utf8"
    );
    expect(
      (
        await api.deleteWorktreeRaw({
          path: cleanWt,
          confirm: true,
          confirmation: cleanWt,
        })
      ).ok
    ).toBe(false);
    expect(fs.readFileSync(path.join(cleanWt, "README.md"), "utf8")).toContain(
      "UNCOMMITTED_CANARY_EDIT"
    );
    expect(branchExists(repo.dir, cleanBranch, gitOptions)).toBe(true);

    // Ignored-only `.env` blocks removal despite clean porcelain status.
    const ignoredBranch = `feature/ignored-canary-${sandbox.tag}`;
    const ignoredWt = makeOrphanStoaWorktree(
      repo.dir,
      ignoredBranch,
      worktreesRoot,
      `ignored-canary-${sandbox.tag}`,
      gitOptions
    );
    fs.writeFileSync(
      path.join(ignoredWt, ".env"),
      `SECRET_KEY=IGNORED_ENV_CANARY_${sandbox.tag}\n`,
      "utf8"
    );
    expect(
      runGitRaw(ignoredWt, ["status", "--porcelain"], gitOptions).trim()
    ).toBe("");
    expect(
      (
        await api.deleteWorktreeRaw({
          path: ignoredWt,
          confirm: true,
          confirmation: ignoredWt,
        })
      ).ok
    ).toBe(false);
    expect(fs.readFileSync(path.join(ignoredWt, ".env"), "utf8")).toContain(
      `IGNORED_ENV_CANARY_${sandbox.tag}`
    );

    // In-use attached worktree refused while live session owns it.
    const attachedSession = await sandbox.createShellSession({
      name: sandbox.uniqueName("wt-live-owner"),
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      existingWorktreePath: cleanWt,
    });
    expect(attachedSession.worktree_path).toBeTruthy();
    const liveReclaim = await api.deleteWorktreeRaw({
      path: cleanWt,
      confirm: true,
      confirmation: cleanWt,
    });
    expect(liveReclaim.ok).toBe(false);
    expect(fs.existsSync(untrackedCanary)).toBe(true);
    const liveRow = (await api.listWorktrees()).find((w) =>
      samePath(w.path, cleanWt)
    );
    expect(liveRow?.attached).toBe(true);
  });

  test("Worktrees dialog UI removal of a dirty owned orphan worktree with exact typed confirmation is refused by server and canary survives on disk", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const repo = sandbox.newGitRepo("wt-ui-reclaim");
    const project = await sandbox.createProject("wtuireclaim", repo.dir);

    // Create a genuinely Stoa-owned worktree (worktrees.owned = 1 record) via
    // the session API, leave an untracked canary inside it so it is dirty, then
    // delete the session row so the worktree becomes an unused orphan.
    const session = await sandbox.createShellSession({
      name: sandbox.uniqueName("wt-ui-dirty-owner"),
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      featureName: `ui-dirty-${sandbox.tag}`,
      baseBranch: "main",
    });
    const uiDirtyWt = session.worktree_path!;
    const uiDirtyBranch = session.branch_name!;
    expect(uiDirtyWt).toBeTruthy();
    expect(uiDirtyBranch).toBeTruthy();

    const uiCanaryFile = path.join(uiDirtyWt, "ui-canary-draft.txt");
    const canaryContent = `UI_DIRTY_CANARY_${sandbox.tag}\n`;
    fs.writeFileSync(uiCanaryFile, canaryContent, "utf8");

    await api.deleteSession(session.id);
    await expect
      .poll(async () => (await api.listSessions()).map((s) => s.id))
      .not.toContain(session.id);

    await openApp(page);
    const dialog = await openWorktreesDialogViaUi(page);
    const branchText = dialog.getByText(uiDirtyBranch, { exact: true }).first();
    await expect(branchText).toBeVisible({ timeout: 20_000 });
    const uiRow = branchText.locator(
      "xpath=ancestor::div[contains(@class,'rounded-md')][1]"
    );
    await expect(uiRow).toContainText("dirty");
    await expect(uiRow).toContainText("unused by any session");

    const removeBtn = uiRow.getByRole("button", {
      name: "Remove",
      exact: true,
    });
    await expect(removeBtn).toBeVisible();
    await removeBtn.click();

    const confirmGroup = dialog.locator(
      '[role="group"][aria-label^="Confirm removal of "]'
    );
    await expect(confirmGroup).toBeVisible();
    // Read the exact server-rendered path so case/separator casing matches.
    const exactWtPath = (
      await confirmGroup.locator("code").first().innerText()
    ).trim();
    const confirmInput = confirmGroup.getByLabel(
      "Type the exact worktree path to confirm"
    );
    const confirmSubmit = confirmGroup.getByRole("button", {
      name: "Remove worktree",
      exact: true,
    });

    await expect(confirmSubmit).toBeDisabled();
    await confirmInput.fill(`${exactWtPath}-wrong`);
    await expect(confirmSubmit).toBeDisabled();
    await confirmInput.fill(exactWtPath);
    await expect(confirmSubmit).toBeEnabled();

    const deleteResponsePromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/worktrees") &&
        res.request().method() === "DELETE",
      { timeout: 30_000 }
    );
    await confirmSubmit.click();

    const deleteResponse = await deleteResponsePromise;
    expect(deleteResponse.ok()).toBe(false);
    await expect(dialog.getByRole("alert")).toBeVisible();

    await expect
      .poll(() =>
        fs.existsSync(uiCanaryFile)
          ? fs.readFileSync(uiCanaryFile, "utf8")
          : "<missing>"
      )
      .toBe(canaryContent);
    expect(fs.existsSync(uiDirtyWt)).toBe(true);
    expect(branchExists(repo.dir, uiDirtyBranch, sandbox.gitOptions)).toBe(
      true
    );

    // Also verify API still refuses with explicit confirmation afterwards.
    expect(
      (
        await api.deleteWorktreeRaw({
          path: exactWtPath,
          confirm: true,
          confirmation: exactWtPath,
        })
      ).ok
    ).toBe(false);
    expect(fs.existsSync(uiCanaryFile)).toBe(true);
  });
});
