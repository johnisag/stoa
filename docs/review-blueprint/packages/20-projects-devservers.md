# 20 · Projects and dev servers: libs, API routes, client data, UI

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `projects-devservers`
- **Scope:** Projects and dev servers: libs, API routes, client data, UI.
- **Tasks:** 0 bug fixes · 1 dead-code removals · 1 simplifications · ≈ −290 lines

## Task index

| ID                       | Type      | Severity | Title                                                                                                                    | Lines removed |
| ------------------------ | --------- | -------- | ------------------------------------------------------------------------------------------------------------------------ | ------------: |
| `projects-devservers-D2` | dead-code | high     | Unused client code: DevServersSection, half of useDevServersManager, and props, types and mutation fields nothing passes |           180 |
| `projects-devservers-S1` | simplify  | medium   | lib/projects.ts assembles 'project with its children' in three hand-written copies                                       |            60 |

## Bug fixes

## Dead code

### `projects-devservers-D2` · Unused client code: DevServersSection, half of useDevServersManager, and props, types and mutation fields nothing passes

- **Payoff:** high (≈ −180 lines) · **Confidence:** high
- **Files:** `components/DevServers/DevServersSection.tsx`, `components/DevServers/index.ts`, `components/DevServers/DevServerCard.tsx`, `hooks/useDevServersManager.ts`, `components/Projects/ProjectCard.tsx`, `components/Projects/index.ts`, `components/Projects/NewProjectDialog.types.ts`, `components/Projects/hooks/useNewProjectForm.ts`, `data/projects/queries.ts`
- **Find:** in `components/DevServers/DevServersSection.tsx`, the line `interface DevServersSectionProps {`
- **Symbol:** `DevServersSection, useDevServersManager, ProjectCard, DevServerCard`

**What is dead.** Unused client code: DevServersSection, half of useDevServersManager, and props, types and mutation fields nothing passes.

**Proof.** Repo-wide searches:

- DevServersSection: only its definition and the re-export in components/DevServers/index.ts:2. ProjectServersRow took over the sidebar.
- DevServerCard `projectName`: passed only by DevServersSection.tsx:79. The other user (ProjectsSection.tsx:515-531) does not pass it.
- Barrels: "@/components/DevServers" is imported only for ServerLogsModal (SessionList/index.tsx:4, ProjectsView/index.tsx:22); DevServerCard and StartServerDialog are always imported from their own files. ProjectCard is never imported from "@/components/Projects".
- useDevServersManager has one consumer, app/page.tsx:295-300, which takes only startDevServerProjectId, setStartDevServerProjectId, startDevServer and createDevServer. devServers, stopDevServer, restartDevServer and removeDevServer are never read; the lists use useSessionListMutations instead.
- ProjectCard `onClick` and `onOpenInEditor`: its only render (ProjectsSection.tsx:454-483) passes neither. handleClick's `e` parameter is unused (tsc TS6133).
- NewProjectDialog.types.ts DevServerConfig: no reference (ProjectSettingsDialog has its own local interface).
- useUpdateProject: its single caller (ProjectSettingsDialog.tsx:359) never passes agentType or defaultModel, and a test asserts they are absent. The three useCreateProject callers pass only name and workingDirectory, plus a constant `devServers: []` in useNewProjectForm.ts:103.

**Change.**

1. Delete components/DevServers/DevServersSection.tsx. Reduce components/DevServers/index.ts to the ServerLogsModal export.
2. DevServerCard.tsx: remove projectName from the props type (23), the destructuring (72) and the JSX block (133-138).
3. hooks/useDevServersManager.ts: keep only

```ts
import { useState, useCallback } from "react";
import { useCreateDevServer } from "@/data/dev-servers";

interface CreateDevServerOptions {
  /* unchanged */
}

export function useDevServersManager() {
  const [startDevServerProjectId, setStartDevServerProjectId] = useState<
    string | null
  >(null);
  const createMutation = useCreateDevServer();

  const startDevServer = useCallback((projectId: string) => {
    setStartDevServerProjectId(projectId);
  }, []);

  const createDevServer = useCallback(
    async (opts: CreateDevServerOptions) => {
      await createMutation.mutateAsync(opts);
      setStartDevServerProjectId(null);
    },
    [createMutation]
  );

  return {
    startDevServerProjectId,
    setStartDevServerProjectId,
    startDevServer,
    createDevServer,
  };
}
```

4. ProjectCard.tsx: remove onClick and onOpenInEditor (props type, destructuring, `onClick?.();`, the 'Open in editor' item 152-157, the FolderOpen import). Change handleClick to take no parameter.
5. components/Projects/index.ts: remove the ProjectCard export.
6. NewProjectDialog.types.ts: delete DevServerConfig (10-17).
7. data/projects/queries.ts: remove agentType and defaultModel from useUpdateProject (destructuring, type, body). Reduce the useCreateProject argument type to { name, workingDirectory }. Remove `devServers: [],` in useNewProjectForm.ts:103.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** The page no longer keeps its own dev-server query observer. SessionList and ProjectsView, the only places that show the data, each run useDevServersQuery themselves and refetch on mount (staleTime 3 s). The REST API keeps accepting agentType, defaultModel and devServers as documented in docs/api.md; only the unused client types go. Verify with tsc, test/projects-view.test.tsx, test/projects-section-cap.test.tsx, test/bugfix-b017.test.ts and test/project-settings-removed-agent.test.tsx.

**Commit.** `chore(projects-devservers): Unused client code: DevServersSection, half of useDevServersManager, and props, types and`

## Simplifications

### `projects-devservers-S1` · lib/projects.ts assembles 'project with its children' in three hand-written copies

- **Payoff:** medium (≈ −60 lines) · **Confidence:** high
- **Files:** `lib/projects.ts`
- **Find:** in `lib/projects.ts`, the line `const devServers: ProjectDevServer[] = [];`
- **Symbol:** `createProject / getProjectWithDevServers / getAllProjectsWithDevServers`

**Today.** getProjectWithDevServers (421-447) and getAllProjectsWithDevServers (463-489) contain the same three child queries and the same mapping `const repositories = rawRepos.map((r) => ({ ...r, is_primary: Boolean(r.is_primary) }));`. getProjectRepositories (832-843) already is exactly that query plus mapping. createProject (157-195) builds a third copy by hand: it pushes objects that mirror the rows it just inserted and adds `startupCommands: [], repositories: []`. getProject (204-207) and getAllProjects (454-457) also repeat withBooleans (283-288) inline.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

Add one private function next to withBooleans and use it in all three places:

```ts
/** A project with its dev servers, startup commands and repositories. */
function withChildren(project: Project): ProjectWithRepositories {
  return {
    ...project,
    devServers: queries
      .getProjectDevServers(db)
      .all(project.id) as ProjectDevServer[],
    startupCommands: queries
      .getProjectStartupCommands(db)
      .all(project.id) as ProjectStartupCommand[],
    repositories: getProjectRepositories(project.id),
  };
}
```

- getProject: `const project = queries.getProject(db).get(id) as Project | undefined; return project && withBooleans(project);`
- getProjectWithDevServers: `const project = getProject(id); return project && withChildren(project);`
- getAllProjects: `return (queries.getAllProjects(db).all() as Project[]).map(withBooleans);`
- getAllProjectsWithDevServers: `return getAllProjects().map(withChildren);`
- createProject: keep the insert loop, but delete the `devServers` array, the `devServers.push({...})` block (175-184) and the hand-built return (188-195); end with `return withChildren(getProject(id) as Project);`.
  Keep every exported name and return type.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Same result: the rows read back have the same columns as the pushed objects (id, project_id, name, type, command, port, port_env_var, sort_order), ORDER BY sort_order equals the insertion order, and a new project has no startup commands or repositories. better-sqlite3 is synchronous, so there is no new race. If the portEnvVar finding is applied too, its createProject edit then touches only the insert loop. Verify with test/project-register.test.ts and test/provider-availability.test.ts.

**Commit.** `refactor(projects-devservers): lib/projects.ts assembles 'project with its children' in three hand-written copies`
