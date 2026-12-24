# 20 · Projects and dev servers: libs, API routes, client data, UI

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `projects-devservers`
- **Scope:** Projects and dev servers: libs, API routes, client data, UI.
- **Tasks:** 7 bug fixes · 2 dead-code removals · 1 simplifications · ≈ −530 lines

## Task index

| ID                       | Type      | Severity | Title                                                                                                                                                | Lines removed |
| ------------------------ | --------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `projects-devservers-B1` | bug       | high     | Dev servers are identified by port: Stop/Start/Remove can kill a browser or another project's server, while the real server can survive              |            50 |
| `projects-devservers-B2` | bug       | high     | Windows: dev servers inherit Stoa's own NODE_ENV=production and PORT=3011                                                                            |             0 |
| `projects-devservers-B3` | bug       | high     | Project Settings: saved dev servers, startup commands and repositories do not show up, because the project list is refetched before they are written |             0 |
| `projects-devservers-B4` | bug       | medium   | Project Settings silently drops rejected dev servers and repositories, and a retry after an error creates duplicates                                 |            60 |
| `projects-devservers-B5` | bug       | medium   | Failed dev-server launches are reported as success, and the 'failed' status never reaches the UI                                                     |             0 |
| `projects-devservers-B6` | bug       | medium   | Deleting a project leaves its running dev servers alive with nothing in Stoa to stop them                                                            |             0 |
| `projects-devservers-B7` | bug       | medium   | Cleared fields in Project Settings are saved wrongly: a dev-server port cannot be removed, and an empty folder is stored as the project's folder     |             0 |
| `projects-devservers-D1` | dead-code | high     | Unused server-side project and dev-server code: three route handlers, five lib functions, one no-op call, three queries                              |           180 |
| `projects-devservers-D2` | dead-code | high     | Unused client code: DevServersSection, half of useDevServersManager, and props, types and mutation fields nothing passes                             |           180 |
| `projects-devservers-S1` | simplify  | medium   | lib/projects.ts assembles 'project with its children' in three hand-written copies                                                                   |            60 |

## Bug fixes

### `projects-devservers-B1` · Dev servers are identified by port: Stop/Start/Remove can kill a browser or another project's server, while the real server can survive

- **Severity:** high · **Confidence:** high
- **Files:** `lib/dev-servers.ts`, `lib/db/queries/infra.ts`, `lib/listening-ports.ts`, `test/dev-server-lifecycle.test.ts (new)` (new)
- **Find:** in `lib/dev-servers.ts`, the line `async function isPortInUse(port: number): Promise<boolean> {`
- **Symbol:** `stopServer / checkNodeStatus / getPidOnPort`

**Problem.** 1) `getPidOnPort` (93-122) runs `execFileAsync("lsof", ["-i", `:${port}`, "-t"])` and uses the FIRST line. Without a LISTEN filter, lsof also lists every CLIENT of the port, lowest pid first. Measured on macOS with a client (pid 11083) connected to a server (pid 11085): `lsof -i :39417 -t` printed 11083, then 11085, so Stoa would signal the client. 2) `stopServer` (435-446) then runs unconditionally: `for (const port of ports) { const pid = await getPidOnPort(port); if (pid) { try { process.kill(pid, "SIGTERM");`. This also runs for a row that is already stopped, because `restartServer` (457) and `removeServer` (484) call stopServer first, and the card's Start button is `onRestartDevServer` (ProjectsSection.tsx:518-522). 3) `checkNodeStatus` (131-143) adopts whoever holds the port: `queries.updateDevServerPid(db).run(pid, "running", server.id); return "running";`. Port collisions are normal: `detectNodeServer` (547) records `let port = 3000; // default` for every script without an explicit port. 4) The real server is missed: only `server.pid` is signalled, which is npm (POSIX) or cmd.exe (Windows). Measured with the same spawn options (detached, shell:false) and the script `node -e 0 && node srv.js`: after SIGTERM to the npm pid the listener was still alive; after `process.kill(-pid, ...)` it was gone. For Windows, lib/platform.ts:123-135 already documents that killing only the wrapper orphans its descendants and exports `killTreeArgs` for that. ask, claude-oneshot, the pty session and verification use it; dev servers do not.
No test covers stopServer or getServerStatus. The dev-server tests only cover buildServerEnv and resolveDevServerSpawn.

**Failure scenario.** (a) Project A has a stopped `npm run dev` card (port 3000). Project B's dev server runs on 3000 with a browser tab open. The user clicks Start or Remove on A's card -> stopServer(A) looks up port 3000 and SIGTERMs the browser's network process or B's server. It should touch nothing. (b) While B holds the port, A's card can flip to Running on the next poll; Stop then kills B. (c) A Vite project is recorded with the default port 3000 but really listens on 5173. On Windows, and on POSIX with a compound script, Stop kills only the wrapper: the card says Stopped while the server keeps running. The whole tree should die.

**Change.**

Track a node dev server only by the process Stoa started; delete the port-to-pid logic.

lib/dev-servers.ts:

- In the ./platform import, remove `isPortInUse as portInUse` and add `killTreeArgs`.
- Delete lines 87-122 (`isPortInUse` wrapper and `getPidOnPort`).
- Replace checkNodeStatus (124-146) with:

```ts
// Check Node.js server status. Only the process Stoa started counts: another
// process on the same port is not this server.
async function checkNodeStatus(server: DevServer): Promise<DevServerStatus> {
  // A stopped row's old pid may belong to another process by now.
  if (server.status === "stopped" || !server.pid) return "stopped";
  return (await isPidRunning(server.pid)) ? "running" : "stopped";
}
```

- Add above stopServer:

```ts
// npm, its shell and the real server are separate processes: killing only the
// recorded pid leaves the server running, so kill the whole tree.
async function killServerTree(pid: number): Promise<void> {
  const argv = killTreeArgs(pid, isWindows);
  if (argv) {
    await execFileAsync(argv[0], argv.slice(1), { windowsHide: true }).catch(
      () => {} // already gone
    );
    return;
  }
  // Spawned detached, so the pid leads its own process group.
  try {
    process.kill(-pid, "SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    process.kill(-pid, "SIGKILL");
  } catch {
    // The whole group is gone
  }
}
```

- In stopServer, replace `if (!server) return;` with `if (!server || server.status === "stopped" || server.status === "failed") return;` (such a row owns no process). Replace the whole `else { if (server.pid) {...} // Also check ports ... }` block (420-447) with `else if (server.pid) { await killServerTree(server.pid); }`. Keep the docker branch and the final updateDevServerStatus("stopped").

lib/db/queries/infra.ts: delete `updateDevServerPid` (31-35); its only caller is gone.
lib/listening-ports.ts: reword the header comment (3-4 and 9-11), which refers to getPidOnPort in lib/dev-servers.ts.

**Regression test.** New test/dev-server-lifecycle.test.ts in the unit project (no node-pty). Copy the in-memory DB swap from test/startup-commands-routes.test.ts and use a temp dir as the project folder. (1) startServer({ type: "node", command: `node "<abs path of test/fixtures/verification-descendant.cjs>" run "<pidFile>"`, workingDirectory: dir }), wait for pidFile, call stopServer(id), then poll up to 3 s until `process.kill(descendantPid, 0)` throws. It fails today because the descendant survives. (2) Spawn a separate `node -e` listener on a free port, insert a dev_servers row with status 'running', pid null, ports [port], call stopServer(id), and assert the listener is still alive. (3) A row with status 'stopped' and the same ports must stay 'stopped' in getAllServers(). Clean up with removeServer(id) (log file) and kill the listener.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Lost on purpose: a launcher that exits while its server keeps running in the background now shows Stopped instead of being adopted by port. On macOS that adoption already fails for wildcard listeners, because the 127.0.0.1 probe reports them as free. One-time effect: a row still 'running' with a pid adopted before the update may not lead a process group, so Stop marks it stopped without killing it. `process.kill(-pid)` runs only on the POSIX branch (precedent: lib/verification/runner.ts:457). Check with the new test on all three OSes; test/bugfix-b002.test.ts and test/dev-server-spawn.test.ts must stay green.

**Commit.** `fix(projects-devservers): Dev servers are identified by port: Stop/Start/Remove can kill a browser or another projec`

### `projects-devservers-B2` · Windows: dev servers inherit Stoa's own NODE_ENV=production and PORT=3011

- **Severity:** high · **Confidence:** high
- **Files:** `lib/dev-servers.ts`, `test/bugfix-b002.test.ts`
- **Find:** in `lib/dev-servers.ts`, the line `const env: Record<string, string | undefined> = windows`
- **Symbol:** `buildServerEnv`

**Problem.** The Windows branch copies the full parent env: `? { // Full env so cmd.exe can start and resolve .cmd shims. ...parentEnv, HOME: home }`, and PORT is only overridden `if (port !== undefined)`. The parent is the Stoa server itself. On Windows `stoa start` launches it with `env: serverEnv({ NODE_ENV: "production" })` (scripts/stoa.js:415), and serverEnv returns `{ ...env, PORT: resolvedPort, ...extra }` with a default of "3011" (82-89). `npm start` also sets NODE_ENV=production (package.json:32). The POSIX branch passes only PATH/HOME/USER/SHELL/TERM/LANG, so the child runs "without interference from the parent process env" (comment 214-216). The Windows tests in test/bugfix-b002.test.ts use a parentEnv without NODE_ENV or PORT, so nothing pins the leak.

**Failure scenario.** Installed Stoa on Windows, any dev server started from the UI: `npm run dev` runs with NODE_ENV=production. The next CLI explicitly checks for and warns about that combination (NON_STANDARD_NODE_ENV in node_modules/next/dist/bin/next), and Vite or Express run in production mode. If the server has no port configured (the Port field is optional), it also receives PORT=3011, Stoa's own port, so it fails with EADDRINUSE or moves to an unexpected port. The same project works on macOS and Linux. The child should get neither variable.

**Change.**

In buildServerEnv, directly before `if (port !== undefined) {` (line 247), add:

```ts
if (windows) {
  // These two configure Stoa's own server (scripts/stoa.js starts it with
  // NODE_ENV=production and its PORT); a dev server must not inherit them.
  delete env.NODE_ENV;
  delete env.PORT;
}
```

Use `delete`; do not assign undefined, because the existing test asserts `"PORT" in env` is false when no port is requested. Leave the POSIX branch unchanged.

**Regression test.** Extend the Windows describe in test/bugfix-b002.test.ts: with parentEnv containing NODE_ENV: "production" and PORT: "3011", buildServerEnv({ windows: true, ... }) without a port returns an env where `"NODE_ENV" in env` and `"PORT" in env` are both false; with port 5173, env.PORT is "5173". SystemRoot, ComSpec and PATHEXT must still survive.

**Verify.** `npm run test:unit -- test/bugfix-b002.test.ts` · `npx tsc --noEmit`

**Risk.** Very low: only two keys are dropped, only on Windows. A user who sets NODE_ENV globally on Windows would no longer see it in dev servers, which matches POSIX today.

**Commit.** `fix(projects-devservers): Windows: dev servers inherit Stoa's own NODE_ENV=production and PORT=3011`

### `projects-devservers-B3` · Project Settings: saved dev servers, startup commands and repositories do not show up, because the project list is refetched before they are written

- **Severity:** high · **Confidence:** high
- **Files:** `components/Projects/ProjectSettingsDialog.tsx`, `test/project-settings-removed-agent.test.tsx`
- **Find:** in `components/Projects/ProjectSettingsDialog.tsx`, the line `await updateProject.mutateAsync({`
- **Symbol:** `handleSubmit`

**Problem.** handleSubmit first awaits `updateProject.mutateAsync(...)`. Its onSuccess invalidates `projectKeys.list()` (data/projects/queries.ts:143-145), which refetches GET /api/projects immediately. Only afterwards are dev servers, startup commands and repositories saved with plain fetch calls. At the end the dialog invalidates a different key: `queryClient.invalidateQueries({ queryKey: devServerKeys.list() });` (running instances, which this dialog does not change). The comment above it is wrong: "they ride the project payload, which useUpdateProject already invalidates".
Simulated with the repo's @tanstack/query-core and the same query options: `PATCH project -> GET handled, rows=0 -> POST dev server`, final state `server rows: 1 | cached rows after save: 0`.
Nothing heals it: refetchOnWindowFocus is false (lib/query-client.ts:7), the projects query has no refetchInterval, and both hosts (SessionList/index.tsx:338-343, ProjectsView/index.tsx:286-291) only close the dialog in onSave. The cached list feeds the dialog when it is reopened and `projectDevServers={startDevServerProject.devServers}` in StartServerDialog.

**Failure scenario.** Open Project settings, add a dev server (or startup command, or repository), Save. Then open 'Start dev server' for that project, or reopen Project settings: the new entry is missing, and a deleted entry is still listed. The user adds it again and gets duplicates. The entries should be visible right after Save.

**Change.**

1. Delete lines 497-500 (the comment and the devServerKeys invalidation).
2. Replace the import `import { devServerKeys } from "@/data/dev-servers";` with `import { projectKeys } from "@/data/projects/keys";`. Import from the /keys file, not the "@/data/projects" barrel: test/project-settings-removed-agent.test.tsx mocks the barrel with only useUpdateProject.
3. Change the finally block to:

```ts
    } finally {
      // useUpdateProject refetched the project before the dev servers, startup
      // commands and repositories above were saved.
      queryClient.invalidateQueries({ queryKey: projectKeys.list() });
      setIsLoading(false);
    }
```

Using finally also refreshes the list after a partly failed save.

**Regression test.** Extend test/project-settings-removed-agent.test.tsx: return the QueryClient from mount(), spy on client.invalidateQueries, add a dev server through the dialog (Add, name, command), click Save Changes. Assert that invalidateQueries was called with { queryKey: ["projects", "list"] } and that this call happened after the POST to /api/projects/<id>/dev-servers (compare mock.invocationCallOrder). Today only ["dev-servers", "list"] is invalidated.

**Verify.** `npm run test:unit -- test/project-settings-removed-agent.test.tsx` · `npx tsc --noEmit`

**Risk.** One extra GET /api/projects per save. editingProject in both hosts is a state snapshot, so the refetch cannot reset the open form.

**Commit.** `fix(projects-devservers): Project Settings: saved dev servers, startup commands and repositories do not show up, bec`

### `projects-devservers-B4` · Project Settings silently drops rejected dev servers and repositories, and a retry after an error creates duplicates

- **Severity:** medium · **Confidence:** high
- **Files:** `components/Projects/ProjectSettingsDialog.tsx`, `test/project-settings-removed-agent.test.tsx`
- **Find:** in `components/Projects/ProjectSettingsDialog.tsx`, the line `for (const ds of devServers) {`
- **Symbol:** `handleSubmit`

**Problem.** The dev-server and repository loops ignore the response: `await fetch(`/api/projects/${project.id}/dev-servers`, { method: "POST", ... });` with no res.ok check (371-404 and 464-493). The API does reject input: POST and PATCH dev-servers return 400 when tokenizeCommand throws, e.g. `Shell metacharacter not allowed in command: &`. Only the startup-command loop checks res.ok, with the comment "instead of silently dropping the command".
Retry: the loops run in order and a created row keeps `isNew: true` in state. When a later item throws, the dialog stays open with the error; the next Save POSTs every already-created row again.

**Failure scenario.** (a) Add a dev server with the command `cd web && npm run dev` and Save: the server answers 400, the dialog closes as if saved, and the entry is gone. The reason should be shown. (b) Add a valid dev server and a startup command containing `&&`, Save: the dev server is created, the startup command is rejected and the error is shown. Fix the command and Save again: the dev server is created a second time.

**Change.**

Replace lines 367-495 (the three loops) with the block below. It is about 60 lines shorter. Rows with isNew and isDeleted at the same time cannot exist, because the remove handlers drop new rows entirely.

```ts
// Save one child row. A refusal stops here and shows the server's reason;
// a DELETE of a row that is already gone counts as done.
const base = `/api/projects/${project.id}`;
const save = async (method: string, path: string, body?: object) => {
  const res = await fetch(`${base}/${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok && !(method === "DELETE" && res.status === 404)) {
    throw new Error(data?.error || "Failed to save project settings");
  }
  return data;
};

// A created row takes its real id at once, so a retry after a later error
// updates it instead of creating it again.
for (const ds of devServers) {
  const body = {
    name: ds.name.trim(),
    type: ds.type,
    command: ds.command.trim(),
    port: ds.port || null,
    portEnvVar: ds.portEnvVar || undefined,
  };
  if (ds.isDeleted) {
    await save("DELETE", `dev-servers/${ds.id}`);
  } else if (!ds.isNew) {
    await save("PATCH", `dev-servers/${ds.id}`, body);
  } else if (body.name && body.command) {
    const { devServer } = await save("POST", "dev-servers", body);
    updateDevServer(ds.id, { id: devServer.id, isNew: false });
  }
}

for (const sc of startupCommands) {
  const body = { name: sc.name.trim(), command: sc.command.trim() };
  if (sc.isDeleted) {
    await save("DELETE", `startup-commands/${sc.id}`);
  } else if (!sc.isNew) {
    await save("PATCH", `startup-commands/${sc.id}`, body);
  } else if (body.name && body.command) {
    const { startupCommand } = await save("POST", "startup-commands", body);
    updateStartupCommand(sc.id, { id: startupCommand.id, isNew: false });
  }
}

for (const repo of repositories) {
  const body = {
    name: repo.name.trim(),
    path: repo.path.trim(),
    isPrimary: repo.isPrimary,
  };
  if (repo.isDeleted) {
    await save("DELETE", `repositories/${repo.id}`);
  } else if (!repo.isNew) {
    await save("PATCH", `repositories/${repo.id}`, body);
  } else if (body.name && body.path) {
    const { repository } = await save("POST", "repositories", body);
    updateRepository(repo.id, { id: repository.id, isNew: false });
  }
}
```

The existing catch block already shows err.message in the dialog.

**Regression test.** Extend test/project-settings-removed-agent.test.tsx with a fetch mock. (1) POST /dev-servers returns 400 { error: "Shell metacharacter not allowed in command: &" }: the message is rendered and onSave is not called. (2) POST /dev-servers returns { devServer: { id: "pds_1" } } and POST /startup-commands returns 400 the first time and 201 the second: after clicking Save twice there is exactly one POST to /dev-servers, followed by a PATCH to /dev-servers/pds_1.

**Verify.** `npm run test:unit -- test/project-settings-removed-agent.test.tsx` · `npx tsc --noEmit`

**Risk.** Errors that used to be swallowed now keep the dialog open; that is the point. If the portEnvVar finding lands first, drop the portEnvVar line. `port: null` is ignored by today's API (`updates.port ?? existing.port`) and starts clearing the port once the cleared-fields finding is applied.

**Commit.** `fix(projects-devservers): Project Settings silently drops rejected dev servers and repositories, and a retry after a`

### `projects-devservers-B5` · Failed dev-server launches are reported as success, and the 'failed' status never reaches the UI

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/dev-servers.ts`, `data/dev-servers/queries.ts`, `test/dev-server-lifecycle.test.ts (new)` (new)
- **Find:** in `lib/dev-servers.ts`, the line `export async function getServerStatus(`
- **Symbol:** `spawnDockerService / spawnNodeServer / restartServer / getServerStatus`

**Problem.** Docker: spawnDockerService wraps everything in try/catch and returns `{ containerId: null }` on any error (333-336). startServer then writes `.run("running", null, containerId, ...)` and POST /api/dev-servers answers 200.
Node: spawn() has no 'error' listener. With a missing folder, `child.pid` is undefined and an async ENOENT 'error' event follows (measured). The function still returns `{ pid: child.pid || 0 }`, so the row becomes 'running' with pid 0. The event surfaces as an uncaughtException, which Next's router-server only logs (node_modules/next/dist/server/lib/router-server.js:719-722), so Stoa does not crash but the reason is lost. restartServer does not re-check the folder and has no failure handling.
Status: startServer's catch writes "failed", but GET /api/dev-servers always recomputes and overwrites it (getAllServers, 183-186), and neither checkNodeStatus nor checkDockerStatus can return "failed". So the isFailed branch of DevServerCard (Logs button) and the red dot in ProjectServersRow can never appear.
Client: useCreateDevServer throws a fixed `new Error("Failed to create dev server")` (data/dev-servers/queries.ts:97) although the API returns the reason and StartServerDialog renders err.message.

**Failure scenario.** Docker is not running, or the service name is misspelled: Start closes the dialog as if it worked, the card shows Running and turns to Stopped on the next poll, with no message anywhere. The same happens when Start is clicked for a node server whose folder was moved or deleted. Expected: the dialog shows the error and the card shows Failed.

**Change.**

lib/dev-servers.ts:

1. spawnDockerService: remove the try/catch so a compose error rejects. Also use `const cwd = expandHome(workingDirectory);` for both execFileAsync calls, as spawnNodeServer already does (legacy project rows can still store `~/...`).
2. spawnNodeServer: right after `const child = spawn(...)` add

```ts
// A launch failure (folder gone, not executable) arrives as an async 'error'
// event: reject so the caller marks the row failed.
const launchFailed = new Promise<never>((_, reject) =>
  child.once("error", reject)
);
```

and replace the 500 ms wait with

```ts
await Promise.race([
  launchFailed,
  new Promise((resolve) => setTimeout(resolve, 500)),
]);
```

3. restartServer: wrap the "Re-start with same config" if/else in the same handler startServer uses: `try { ... } catch (error) { queries.updateDevServerStatus(db).run("failed", id); throw error; }`.
4. getServerStatus: add as first line `if (server.status === "failed") return "failed"; // until the next Start`.

data/dev-servers/queries.ts, useCreateDevServer:

```ts
if (!res.ok) {
  const data = await res.json().catch(() => null);
  throw new Error(data?.error || "Failed to create dev server");
}
```

and change onSuccess to onSettled in useCreateDevServer and useRestartDevServer, so the failed card appears at once (an empty server list is not polled).

**Regression test.** In test/dev-server-lifecycle.test.ts (in-memory DB as in test/startup-commands-routes.test.ts): (1) startServer({ type: "docker", command: "no-such-service", workingDirectory: <empty temp dir that is the project folder> }) rejects, and getAllServers() then reports "failed". This works with or without the docker CLI, because both cases fail. (2) A stopped node row whose working_directory does not exist, command `node -v`: restartServer(id) rejects and the row is "failed". Today (1) resolves as running, and (2) resolves and raises an unhandled 'error' event.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** A failed row stays Failed until Start or Remove, which matches the existing card design. A later 'error' event cannot become an unhandled rejection, because Promise.race already subscribed to launchFailed. The test in test/project-servers-row.test.tsx for the red dot stays valid and becomes reachable in production.

**Commit.** `fix(projects-devservers): Failed dev-server launches are reported as success, and the 'failed' status never reaches`

### `projects-devservers-B6` · Deleting a project leaves its running dev servers alive with nothing in Stoa to stop them

- **Severity:** medium · **Confidence:** high
- **Files:** `app/api/projects/[id]/route.ts`, `docs/api.md`, `test/project-delete-route.test.ts (new)` (new)
- **Find:** in `app/api/projects/[id]/route.ts`, the line `export async function DELETE(request: NextRequest, { params }: RouteParams) {`
- **Symbol:** `DELETE`

**Problem.** The handler only calls `const deleted = deleteProject(id);`. deleteProject (lib/projects.ts:562-563) removes the instance rows without stopping anything: `// Delete dev server instances` / `queries.deleteDevServersByProject(db).run(id);`. The processes are spawned detached (lib/dev-servers.ts:296), and the pid or container id exists only in the deleted row. The regular remove path does it right: removeServer (483-492) stops the process, deletes the row and deletes the log file. deleteProject has one caller, this route. The confirm dialog only says "Sessions in this project will become unfiled."

**Failure scenario.** Start a dev server in a project, then delete the project. The card disappears, but the dev server (or container) keeps running and holds its port, and Stoa has no record left to stop it. The file ~/.stoa/logs/ds_*.log also stays forever. The servers should be stopped and removed with the project.

**Change.**

In app/api/projects/[id]/route.ts add the imports `import { db, queries, type DevServer } from "@/lib/db";` and `import { removeServer } from "@/lib/dev-servers";`. In DELETE, between `const { id } = await params;` and `const deleted = deleteProject(id);`, insert:

```ts
// deleteProject only deletes the dev-server rows. Stop the processes first,
// or they keep running with nothing left in Stoa to stop them.
const servers = queries.getDevServersByProject(db).all(id) as DevServer[];
await Promise.allSettled(servers.map((s) => removeServer(s.id)));
```

Update the DELETE entry in docs/api.md (120-122): running dev servers are stopped, then instances and configs are deleted.

**Regression test.** New test/project-delete-route.test.ts using the in-memory DB swap from test/startup-commands-routes.test.ts and `vi.mock("@/lib/dev-servers", () => ({ removeServer: vi.fn(async () => {}) }))`: insert a project and two dev_servers rows, call DELETE, and assert removeServer was called with both ids and the project row is gone. For an unknown id: 404 and removeServer not called.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Deleting a project with running node servers takes about a second longer on POSIX (SIGTERM grace, in parallel). allSettled keeps the deletion working if one stop fails. This route now imports lib/dev-servers, which creates ~/.stoa/logs at import time; run test/provider-availability.test.ts, which imports the same route. Keep the query getDevServersByProject when removing the unused getServersByProject function.

**Commit.** `fix(projects-devservers): Deleting a project leaves its running dev servers alive with nothing in Stoa to stop them`

### `projects-devservers-B7` · Cleared fields in Project Settings are saved wrongly: a dev-server port cannot be removed, and an empty folder is stored as the project's folder

- **Severity:** medium · **Confidence:** high
- **Files:** `lib/projects.ts`, `components/Projects/ProjectSettingsDialog.tsx`, `app/api/projects/[id]/dev-servers/[dsId]/route.ts`, `test/project-register.test.ts`
- **Find:** in `lib/projects.ts`, the line `export interface CreateDevServerOptions {`
- **Symbol:** `updateProjectDevServer / updateProject`

**Problem.** Port: the dialog sends `port: ds.port || undefined` (ProjectSettingsDialog.tsx:401). JSON.stringify drops undefined, and the lib falls back to the stored value: `updates.port ?? existing.port` (624). There is no way to clear a port, not even with null through the API.
Folder: the dialog validates only the name (349-352) and sends workingDirectory as typed. PATCH /api/projects/[id] enters the update branch because `name` is set and passes "" on. updateProject does `updates.working_directory !== undefined ? canonicalFolderPath(updates.working_directory) : project.working_directory` (522-524), and canonicalFolderPath("") returns "" (`if (!expanded.trim()) return expanded;`, 243). The row is saved with an empty working_directory. POST /api/projects rejects the same input.

**Failure scenario.** (a) A dev server was saved with port 3000; the user clears the Port field and saves: the old port is still there after a reload, and the server keeps being started with PORT=3000. (b) The user empties Working Directory and saves: the project is stored with folder "". Dev-server detection then does path.join("", "package.json") and reads the Stoa server's own current directory, and the project no longer matches any folder. A cleared port should be stored as null; a blank folder should not replace the stored one.

**Change.**

lib/projects.ts:

- CreateDevServerOptions: `port?: number | null;`
- updateProjectDevServer: replace `updates.port ?? existing.port,` with `updates.port !== undefined ? updates.port : existing.port,`
- updateProject: replace the condition `updates.working_directory !== undefined` with `updates.working_directory?.trim()`, so a blank value keeps the stored folder.
  app/api/projects/[id]/dev-servers/[dsId]/route.ts: change the body type to `port?: number | null;`.
  components/Projects/ProjectSettingsDialog.tsx: in the PATCH body (401) send `port: ds.port || null`. This is already part of the replacement block in the settings-save finding.

**Regression test.** Extend test/project-register.test.ts (it already has the in-memory DB and real temp folders): createProject with one dev server on port 3000. updateProjectDevServer(dsId, { port: null }) returns port null; updateProjectDevServer(dsId, { name: "x" }) on a server with a port keeps the port; updateProject(id, { name: "n", working_directory: "" }) keeps the original working_directory.

**Verify.** `npm run test:unit -- test/project-register.test.ts` · `npx tsc --noEmit`

**Risk.** API clients that omit port still keep the stored value; only an explicit null clears it. addProjectDevServer and createProject already use `opts.port || null`, so null is safe there. tsc will flag any other consumer of CreateDevServerOptions.port.

**Commit.** `fix(projects-devservers): Cleared fields in Project Settings are saved wrongly: a dev-server port cannot be removed,`

## Dead code

### `projects-devservers-D1` · Unused server-side project and dev-server code: three route handlers, five lib functions, one no-op call, three queries

- **Payoff:** high (≈ −180 lines) · **Confidence:** high
- **Files:** `lib/ports.ts`, `lib/dev-servers.ts`, `lib/projects.ts`, `lib/db/queries/projects.ts`, `lib/db/queries/workflows-kb.ts`, `lib/notes.ts`, `app/api/projects/[id]/detect/route.ts`, `app/api/projects/[id]/notes/route.ts`, `app/api/dev-servers/[id]/route.ts`, `app/api/sessions/[id]/route.ts`, `test/session-delete-route.test.ts`, `test/backend-key-boundary.test.ts`
- **Find:** in `lib/ports.ts`, the line `export async function isPortInUse(port: number): Promise<boolean> {`
- **Symbol:** `assignPort, releasePort, getSessionPort, getServersByProject, cleanupOrphanedServers, GET /api/projects/[id]/detect, GET /api/projects/[id]/notes, GET /api/dev-servers/[id]`

**What is dead.** Unused server-side project and dev-server code: three route handlers, five lib functions, one no-op call, three queries.

**Proof.** Repo-wide `rg -n -w <name> .` (app, lib, components, mcp, scripts, test, docs):

- assignPort, getSessionPort: only their definitions in lib/ports.ts.
- getServersByProject, cleanupOrphanedServers: only their definitions in lib/dev-servers.ts. getAllServers already refreshes stale statuses.
- updateProjectOrder, deleteProjectRepositories: only their definitions in lib/db/queries/projects.ts. Repositories are removed by ON DELETE CASCADE.
- releasePort: one caller, app/api/sessions/[id]/route.ts:650-653, which runs AFTER commitConductorSessionDeletion. That function deletes the session row or throws (lib/session-deletion.ts:541-552: deletionIds starts with the session's own id). So `UPDATE sessions SET dev_server_port = NULL WHERE id = ?` always matches zero rows, and getAssignedPorts reads only existing rows.
- ports.ts isPortInUse: a try/catch around platform.isPortInUse, which resolves on 'error' and 'listening' and never rejects for the constant 3100-3900 range. It is imported nowhere else.
- Routes: `rg "api/projects|api/dev-servers"` outside app/api shows no request to /api/projects/<id>/detect (the UI uses POST /api/projects/detect and GET /api/dev-servers/detect), none to /api/projects/<id>/notes, and no GET of /api/dev-servers/<id> (only DELETE, /stop, /restart and /logs). The MCP notes tools call only /api/notes. None of the three is in docs/api.md, and no test imports them. listNotesForProject is used only by the notes route.
- lib/projects.ts: `randomUUID` is imported and never used (tsc TS6133). CreateProjectOptions.initialPrompt is never passed by either createProject caller (POST /api/projects and ensureProjectForDirectory).

**Change.**

1. lib/ports.ts: delete the isPortInUse wrapper (15-24) and import directly with `import { isPortInUse } from "./platform";`. Delete assignPort (61-72), releasePort (74-82) and getSessionPort (84-93). Drop `export` from getAssignedPorts.
2. app/api/sessions/[id]/route.ts: delete the import on line 18 and the block 650-653. Delete the `vi.mock("@/lib/ports", ...)` line in test/session-delete-route.test.ts:36 and test/backend-key-boundary.test.ts:68.
3. lib/dev-servers.ts: delete getServersByProject (193-210) and cleanupOrphanedServers (622-633). Keep the query getDevServersByProject; the project-deletion fix uses it.
4. Delete the files app/api/projects/[id]/detect/route.ts and app/api/projects/[id]/notes/route.ts. Delete listNotesForProject in lib/notes.ts (107-114) and in lib/db/queries/workflows-kb.ts (149-153).
5. app/api/dev-servers/[id]/route.ts: delete the GET handler (5-33) and the imports only it uses (`db, queries, DevServer` and `getServerStatus`). Keep DELETE. Then drop `export` from getServerStatus in lib/dev-servers.ts.
6. lib/db/queries/projects.ts: delete updateProjectOrder (59-60) and deleteProjectRepositories (149-150).
7. lib/projects.ts: delete the randomUUID import (8) and `initialPrompt?: string;` in CreateProjectOptions (55), and pass `null` instead of `opts.initialPrompt || null` (153).

**Verify.** `npm run test:unit -- test/session-delete-route.test.ts test/backend-key-boundary.test.ts` · `npx tsc --noEmit`

**Risk.** A private script that calls one of the three undocumented GET routes would get 404 or 405. Keep detectDevServers in lib/projects.ts, which POST /api/projects/detect still uses. Do not touch the sessions.dev_server_port column: findAvailablePort, the worktree setup and the monitor use it. Verify with tsc plus test/session-delete-route.test.ts, test/backend-key-boundary.test.ts and test/session-create-worktree-route.test.ts.

**Commit.** `chore(projects-devservers): Unused server-side project and dev-server code: three route handlers, five lib functions,`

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
