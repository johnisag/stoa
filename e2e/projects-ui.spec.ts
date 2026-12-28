import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import { samePath } from "./support/git";
import { ensureDesktopSidebarExpanded, openApp } from "./support/ui";
import type { ProjectRecord, SessionRecord } from "./support/api";

/**
 * Scope to the visible main-pane ProjectsView surface (never the sidebar's
 * ProjectsSection, which mounts the same ProjectCard rows at the same time).
 */
function projectsViewSurface(page: Page) {
  const closeBtn = page
    .locator('button[aria-label="Close Projects"]:visible')
    .first();
  return closeBtn.locator(
    'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " bg-background ")][1]'
  );
}

function projectCardActions(
  projectsView: ReturnType<typeof projectsViewSurface>,
  projectName: string
) {
  const disclosure = projectsView.getByRole("button", {
    name: projectName,
    exact: true,
  });
  return {
    disclosure,
    actions: disclosure
      .locator("..")
      .getByRole("button", { name: "Project actions", exact: true }),
  };
}

test.describe("Projects and cwd in browser (acceptance lines 106, 115 focus)", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Projects/cwd acceptance scenario runs on desktop-chromium project"
  );

  test("nested cwd invariant, unfiled shells, UI delete confirm preserves sessions/files/cwd, and focus returns/recovers", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    // Real folders under the isolated runtime HOME (never developer home).
    const homeRoot = sandbox.serverPaths.homeDir;
    const projADir = path.join(homeRoot, `${sandbox.tag}-proj-a`);
    const nestedDir = path.join(projADir, "nested");
    fs.mkdirSync(nestedDir, { recursive: true });

    const canaryAFile = path.join(projADir, "canary-a.txt");
    const canaryNestedFile = path.join(nestedDir, "canary-nested.txt");
    const canaryABytes = `CANARY_PROJ_A_${sandbox.tag}\n`;
    const canaryNestedBytes = `CANARY_NESTED_${sandbox.tag}\n`;
    fs.writeFileSync(canaryAFile, canaryABytes, "utf8");
    fs.writeFileSync(canaryNestedFile, canaryNestedBytes, "utf8");

    const createdSessionIds: string[] = [];
    try {
      // Register both proj-a and proj-a/nested via POST /api/projects.
      const projAName = `${sandbox.tag}-a-proj-a`;
      const projNestedName = `${sandbox.tag}-z-proj-nested`;
      const projARes = await api.raw("POST", "/api/projects", {
        name: projAName,
        directory: projADir,
      });
      expect(projARes.status, projARes.text).toBe(201);
      const projA = (projARes.body as { project: ProjectRecord }).project;
      sandbox.trackedProjectIds.add(projA.id);

      const projNestedRes = await api.raw("POST", "/api/projects", {
        name: projNestedName,
        directory: nestedDir,
      });
      expect(projNestedRes.status, projNestedRes.text).toBe(201);
      const projNested = (projNestedRes.body as { project: ProjectRecord })
        .project;
      sandbox.trackedProjectIds.add(projNested.id);

      // Project-bound shell with explicit cwd inside nested project.
      const nestedSessRes = await api.raw("POST", "/api/sessions", {
        name: `${sandbox.tag}-nested-shell`,
        agentType: "shell",
        projectId: projA.id,
        workingDirectory: nestedDir,
      });
      expect(nestedSessRes.status, nestedSessRes.text).toBe(201);
      const nestedSession = (nestedSessRes.body as { session: SessionRecord })
        .session;
      sandbox.noteSessionCreated(nestedSession);
      createdSessionIds.push(nestedSession.id);

      // Unscoped shell in proj-a must stay honestly Unfiled (project_id null).
      const unfiledSessRes = await api.raw("POST", "/api/sessions", {
        name: `${sandbox.tag}-unfiled-shell`,
        agentType: "shell",
        workingDirectory: projADir,
      });
      expect(unfiledSessRes.status, unfiledSessRes.text).toBe(201);
      const unfiledSession = (unfiledSessRes.body as { session: SessionRecord })
        .session;
      sandbox.noteSessionCreated(unfiledSession);
      createdSessionIds.push(unfiledSession.id);

      const sessionsInitial = await api.listSessions();
      const nestedInitial = sessionsInitial.find(
        (s) => s.id === nestedSession.id
      )!;
      const unfiledInitial = sessionsInitial.find(
        (s) => s.id === unfiledSession.id
      )!;

      // Nested cwd invariant: realpath-equals proj-a/nested, never proj-a root.
      expect(nestedInitial.project_id).toBe(projA.id);
      expect(samePath(nestedInitial.working_directory, nestedDir)).toBe(true);
      expect(samePath(nestedInitial.working_directory, projADir)).toBe(false);
      expect(path.resolve(nestedInitial.working_directory)).toBe(
        path.resolve(nestedDir)
      );

      // Unfiled shell invariant.
      expect(unfiledInitial.project_id).toBeNull();
      expect(samePath(unfiledInitial.working_directory, projADir)).toBe(true);

      const wdNestedBefore = nestedInitial.working_directory;
      const wdUnfiledBefore = unfiledInitial.working_directory;

      await openApp(page);
      await ensureDesktopSidebarExpanded(page);

      // Open Projects view from the primary nav destination.
      const mainNav = page
        .locator('nav[aria-label="Main navigation"]:visible')
        .first();
      await mainNav
        .getByRole("button", { name: "Projects", exact: true })
        .click();

      const projectsView = projectsViewSurface(page);
      await expect(
        page.locator('button[aria-label="Close Projects"]:visible').first()
      ).toBeVisible({ timeout: 30_000 });
      await expect(projectsView).toBeVisible();

      // Both folder cards visible with wired disclosure aria-controls.
      const cardA = projectCardActions(projectsView, projAName);
      const cardNested = projectCardActions(projectsView, projNestedName);
      await expect(cardA.disclosure).toBeVisible({ timeout: 20_000 });
      await expect(cardNested.disclosure).toBeVisible();

      await expect(cardA.disclosure).toHaveAttribute("aria-expanded", "true");
      const panelAId = await cardA.disclosure.getAttribute("aria-controls");
      expect(panelAId).toBeTruthy();
      const panelA = projectsView.locator(`[id="${panelAId}"]`);
      await expect(panelA).toHaveCount(1);
      await expect(
        panelA.locator("[data-session-row]").filter({
          hasText: nestedSession.name,
        })
      ).toBeVisible();

      const unfiledHeading = projectsView.getByText("Unfiled sessions", {
        exact: true,
      });
      await expect(unfiledHeading).toBeVisible();
      const unfiledSection = unfiledHeading.locator("xpath=../..");
      const showMoreBefore = unfiledSection.getByRole("button", {
        name: /^Show \d+ more$/,
      });
      if (await showMoreBefore.isVisible().catch(() => false)) {
        await showMoreBefore.click();
      }
      await expect(
        unfiledSection
          .locator("[data-session-row]")
          .filter({ hasText: unfiledSession.name })
      ).toBeVisible();

      const countBeforeDelete = (await api.listSessions()).length;

      // 1. Escape cancel returns focus to the exact Project actions opener.
      await cardA.actions.click();
      await page
        .getByRole("menuitem", { name: "Delete project", exact: true })
        .click();
      const confirmDialog = page.getByRole("dialog", {
        name: "Delete project?",
        exact: true,
      });
      await expect(confirmDialog).toBeVisible();
      await expect(confirmDialog).toContainText(
        "Only the project grouping is removed"
      );
      await page.keyboard.press("Escape");
      await expect(confirmDialog).toBeHidden();
      await expect(cardA.actions).toBeFocused({ timeout: 10_000 });
      expect((await api.listProjects()).some((p) => p.id === projA.id)).toBe(
        true
      );

      // 2. Cancel button returns focus to the exact Project actions opener.
      await cardA.actions.click();
      await page
        .getByRole("menuitem", { name: "Delete project", exact: true })
        .click();
      await expect(confirmDialog).toBeVisible();
      await confirmDialog
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      await expect(confirmDialog).toBeHidden();
      await expect(cardA.actions).toBeFocused({ timeout: 10_000 });
      expect((await api.listProjects()).some((p) => p.id === projA.id)).toBe(
        true
      );

      // 3. Confirmed delete via UI removes only grouping.
      await cardA.actions.click();
      await page
        .getByRole("menuitem", { name: "Delete project", exact: true })
        .click();
      await expect(confirmDialog).toBeVisible();

      const deleteResponsePromise = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname ===
            `/api/projects/${encodeURIComponent(projA.id)}` &&
          res.request().method() === "DELETE",
        { timeout: 30_000 }
      );
      await confirmDialog
        .getByRole("button", { name: "Delete", exact: true })
        .click();

      const deleteResponse = await deleteResponsePromise;
      expect(deleteResponse.status()).toBe(200);
      await expect(confirmDialog).toBeHidden();
      await expect(
        projectsView.getByRole("button", {
          name: projAName,
          exact: true,
        })
      ).toHaveCount(0);

      // Focus fix contract (ProjectsSection + ConfirmProvider): once the
      // removed row and dialog have unmounted, focus is never stranded on
      // <body> or inside the closed dialog — it lands on a remaining project's
      // Project actions button or on the ProjectsSection list container.
      await expect
        .poll(
          () =>
            projectsView.evaluate((root) => {
              const active = document.activeElement as HTMLElement | null;
              if (
                !active ||
                active === document.body ||
                active === document.documentElement
              ) {
                return "body";
              }
              if (active.closest('[data-slot="dialog-content"]')) {
                return "in-dialog";
              }
              if (!root.contains(active)) return "outside-projects-view";
              if (active.getAttribute("data-project-actions") !== null) {
                return "neighbor-actions";
              }
              if (active.getAttribute("tabindex") === "-1") {
                return "section-container";
              }
              return "other";
            }),
          { timeout: 15_000 }
        )
        .toMatch(/^(neighbor-actions|section-container)$/);

      // API ground truth: grouping gone, sessions preserved + Unfiled + cwd unchanged.
      const projectsAfter = await api.listProjects();
      expect(projectsAfter.some((p) => p.id === projA.id)).toBe(false);
      expect(projectsAfter.some((p) => p.id === projNested.id)).toBe(true);

      const sessionsAfter = await api.listSessions();
      expect(sessionsAfter.length).toBe(countBeforeDelete);
      const nestedAfter = sessionsAfter.find((s) => s.id === nestedSession.id);
      const unfiledAfter = sessionsAfter.find(
        (s) => s.id === unfiledSession.id
      );
      expect(nestedAfter).toBeTruthy();
      expect(unfiledAfter).toBeTruthy();
      expect(nestedAfter!.project_id).toBeNull();
      expect(unfiledAfter!.project_id).toBeNull();
      expect(nestedAfter!.working_directory).toBe(wdNestedBefore);
      expect(unfiledAfter!.working_directory).toBe(wdUnfiledBefore);
      expect(samePath(nestedAfter!.working_directory, nestedDir)).toBe(true);
      expect(samePath(nestedAfter!.working_directory, projADir)).toBe(false);

      // FS ground truth: folders and canary files survive byte-identical.
      expect(fs.existsSync(projADir)).toBe(true);
      expect(fs.existsSync(nestedDir)).toBe(true);
      expect(fs.existsSync(canaryAFile)).toBe(true);
      expect(fs.existsSync(canaryNestedFile)).toBe(true);
      expect(fs.readFileSync(canaryAFile, "utf8")).toBe(canaryABytes);
      expect(fs.readFileSync(canaryNestedFile, "utf8")).toBe(canaryNestedBytes);

      // UI ground truth: both sessions now listed under Unfiled sessions.
      const showMore = unfiledSection.getByRole("button", {
        name: /^Show \d+ more$/,
      });
      if (await showMore.isVisible().catch(() => false)) {
        await showMore.click();
      }
      await expect(
        unfiledSection
          .locator("[data-session-row]")
          .filter({ hasText: nestedSession.name })
      ).toBeVisible();
      await expect(
        unfiledSection
          .locator("[data-session-row]")
          .filter({ hasText: unfiledSession.name })
      ).toBeVisible();
      await expect(cardNested.actions).toBeVisible();
    } finally {
      // Stop shells before removing their cwd directories on Windows.
      for (const id of createdSessionIds) {
        await api.raw("DELETE", `/api/sessions/${encodeURIComponent(id)}`);
      }
      try {
        fs.rmSync(projADir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 200,
        });
      } catch {
        // globalTeardown removes the isolated runtime home as backstop.
      }
    }
  });
});
