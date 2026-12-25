# 20 · Projects and dev servers: libs, API routes, client data, UI

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `projects-devservers`
- **Scope:** Projects and dev servers: libs, API routes, client data, UI.
- **Tasks:** 0 bug fixes · 0 dead-code removals · 1 simplifications · ≈ −110 lines

## Task index

| ID                       | Type     | Severity | Title                                                                              | Lines removed |
| ------------------------ | -------- | -------- | ---------------------------------------------------------------------------------- | ------------: |
| `projects-devservers-S1` | simplify | medium   | lib/projects.ts assembles 'project with its children' in three hand-written copies |            60 |

## Bug fixes

## Dead code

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
