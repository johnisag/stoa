# 18 · Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `git-ui`
- **Scope:** Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button.
- **Tasks:** 7 bug fixes · 4 dead-code removals · 1 simplifications · ≈ −1777 lines

## Task index

| ID          | Type      | Severity | Title                                                                                                                                | Lines removed |
| ----------- | --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------: |
| `git-ui-B1` | bug       | high     | Clicking a deleted file in the desktop Git drawer always errors; replace the Monaco dialog with the existing DiffView                |           560 |
| `git-ui-B2` | bug       | high     | Opening the Worktrees dialog can crash the workflow builder: two different shapes are cached under the react-query key ["worktrees"] |            20 |
| `git-ui-B3` | bug       | high     | Commit & Push never shows the push result: the form hides itself as soon as the commit lands                                         |             8 |
| `git-ui-B4` | bug       | medium   | The refresh button on the History tab does not reload the commits                                                                    |             4 |
| `git-ui-B5` | bug       | medium   | A failed Create PR, Stage all or Unstage all shows nothing to the user                                                               |             0 |
| `git-ui-B6` | bug       | medium   | Git drawer treats a failed stage, unstage or discard as done                                                                         |             0 |
| `git-ui-B7` | bug       | medium   | Mobile Git panel in a multi-repo workspace: History is always empty and rows do not say which repo they belong to                    |             0 |
| `git-ui-D1` | dead-code | high     | GitPanel only renders on mobile, so its desktop layout (and CommitHistory's) can never appear                                        |           480 |
| `git-ui-D2` | dead-code | high     | PRCreationModal can never open: nothing sets showPRModal to true                                                                     |           295 |
| `git-ui-D3` | dead-code | medium   | The untracked-file diff path is unreachable, from GitPanel down to getUntrackedFileDiff                                              |           195 |
| `git-ui-D4` | dead-code | medium   | Delete the unused DiffModal component, its getDiffSummary helper and UnifiedDiff's onToggle option                                   |           145 |
| `git-ui-S1` | simplify  | medium   | GitDrawer re-implements two things GitPanel already has: the confirm dialog and the commit-target rule                               |            70 |

## Bug fixes

### `git-ui-B1` · Clicking a deleted file in the desktop Git drawer always errors; replace the Monaco dialog with the existing DiffView

- **Severity:** high · **Confidence:** high
- **Files:** `components/GitDrawer/index.tsx`, `components/GitDrawer/FileEditDialog.tsx`, `app/api/git/file-content/route.ts`, `package.json`, `package-lock.json`, `test/use-escape-to-close.test.tsx`, `test/content-bearing-route-security.test.ts`
- **Find:** in `components/GitDrawer/index.tsx`, the line `import dynamic from "next/dynamic";`
- **Symbol:** `GitDrawer.handleFileClick / FileEditDialog`

**Problem.** `if (onOpenFile && file.status !== "deleted") { onOpenFile(file); return; } setSelectedFile(file);` Pane is the only renderer of GitDrawer and always passes `onOpenFile={handleGitFileOpen}` (components/Pane/index.tsx:1048-1060), so FileEditDialog opens only for DELETED files. The dialog first loads the file from disk: `fetch(`/api/files/content?path=${encodeURIComponent(filePath)}`)` (146), then `if (!mod.ok || modData.error) { setError(...); return; }`. For a missing file `resolveRealSandboxedPath` fails its realpath and returns `{ allowed: false }`, so the route answers 403 "Path is outside the allowed workspace".
The dialog (459 lines) is the only user of `@monaco-editor/react` and `monaco-editor`: `rg monaco` finds only package.json, FileEditDialog and a comment in GitDrawer. Its loader fetches the editor from cdn.jsdelivr.net at runtime (node_modules/@monaco-editor/loader config). It is also the only client of GET /api/git/file-content (rg: the route, this dialog, one test). In package-lock.json only monaco-editor depends on dompurify, so the `overrides.dompurify` entry exists only for it. The mobile GitPanel already shows deleted files correctly with GET /api/git/status?file=... plus DiffView.

**Failure scenario.** On desktop, an agent deletes src/old.ts. Open the Git drawer and click that row. A full-screen dialog shows the red error "Path is outside the allowed workspace" above an empty editor, every time. Expected: the removed content is shown.

**Change.**

In components/GitDrawer/index.tsx:

1. Delete the `next/dynamic` import, the `FileEditDialog` dynamic import (48-60), the `selectedFile` state (170-172) and the FileEditDialog JSX (509-526). Make `onOpenFile` a required prop.
2. Add `import { DiffView } from "@/components/DiffViewer/DiffModal";` and `const [deletedDiff, setDeletedDiff] = useState<{ path: string; diff: string } | null>(null);`.
3. New async handleFileClick: if `file.status !== "deleted"`, call `onOpenFile(file)` and return. Otherwise build `new URLSearchParams({ path: "repoPath" in file && file.repoPath ? file.repoPath : primaryRepoPath, file: file.path, staged: String(file.staged) })`, fetch `/api/git/status?${params}`, throw if `!res.ok`, then `setDeletedDiff({ path: file.path, diff: (await res.json()).diff })`. In the catch call `toast.error("Failed to load the diff")`.
4. Render, next to the discard dialog, `<Dialog open={!!deletedDiff} onOpenChange={(o) => !o && setDeletedDiff(null)}><DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl"><DialogHeader><DialogTitle>Deleted file</DialogTitle><DialogDescription>{deletedDiff?.path}</DialogDescription></DialogHeader>{deletedDiff && <DiffView diff={deletedDiff.diff} fileName={deletedDiff.path} />}</DialogContent></Dialog>` (Dialog parts are already imported).
   Then delete components/GitDrawer/FileEditDialog.tsx and app/api/git/file-content/route.ts. Run `npm uninstall @monaco-editor/react monaco-editor` and remove the `dompurify` line from `overrides`. In test/use-escape-to-close.test.tsx delete the FileEditDialog row (123-126). In test/content-bearing-route-security.test.ts delete the getGitFileContent import and its two assertions.

**Regression test.** Add test/git-drawer-deleted-file.test.tsx (jsdom). Mock "@/data/git/queries" so useGitStatus returns one unstaged file `{path:"gone.ts",status:"deleted",staged:false}`. Stub fetch to return `{diff}` with a `-const gone = 1;` line. Click the row, then assert the fetch URL starts with /api/git/status and contains file=gone.ts, that "const gone = 1;" is rendered, and that /api/files/content was never requested.

**Verify.** `npm run test:unit -- test/use-escape-to-close.test.tsx test/content-bearing-route-security.test.ts` · `npx tsc --noEmit`

**Risk.** One side path is lost: after opening a deleted file, the dialog's sidebar let you switch to another changed file and edit it in Monaco. Those files already open in the pane's own editor with one click from the drawer. If that must stay, the small alternative is to skip the /api/files/content request in FileEditDialog when `file.status === "deleted"` and use empty content. MarkdownRenderer and HtmlRenderer stay (FileEditor and Notes use them). Check: tsc, build, and `rg monaco` returns only font names.

**Commit.** `fix(git-ui): Clicking a deleted file in the desktop Git drawer always errors; replace the Monaco dialog`

### `git-ui-B2` · Opening the Worktrees dialog can crash the workflow builder: two different shapes are cached under the react-query key ["worktrees"]

- **Severity:** high · **Confidence:** high
- **Files:** `components/Worktrees/WorktreesButton.tsx`, `data/worktrees/queries.ts`, `test/workflow-build-home.test.tsx`
- **Find:** in `components/Worktrees/WorktreesButton.tsx`, the line `interface WorktreeRow {`
- **Symbol:** `WorktreesDialog`

**Problem.** data/worktrees/keys.ts has `all: ["worktrees"] as const`. data/worktrees/queries.ts:17-30 caches an ARRAY under it (`return data.worktrees || [];`). WorktreesButton.tsx:104-112 has its own copy of the same query that caches an OBJECT under the same key: `useQuery({ queryKey: ["worktrees"], queryFn: async (): Promise<{ worktrees: WorktreeRow[] }> => { ... return res.json(); }, enabled: open })`, then `data?.worktrees ?? []`. Consumer of the array: WorkflowBuilder.tsx:177 `const { data: worktrees = [] } = useWorktrees();`, used at 928-936 as `availableWorktrees(doc, worktrees, ...).map(...)`; builder-helpers.ts:52-54 returns `worktrees` as is, or calls `worktrees.filter(...)`. That JSX is a child of a collapsed CollapsibleSection with no condition, so it runs on every builder render. `rg 'ErrorBoundary|componentDidCatch|getDerivedStateFromError'` over app, components and lib finds nothing, and there is no app/error.tsx. LocalDialogHost (components/nav/local-dialogs.tsx) always mounts the dialog, so its observer keeps the entry alive. `WorktreeRow` (14-25) is field-identical to `StoaWorktree`.

**Failure scenario.** 1) Open Settings & tools (or Ctrl/Cmd+K) > Worktrees, then open a workflow in the builder: the cached value is `{ worktrees: [...] }`, so `.map`/`.filter is not a function` is thrown during render and, with no error boundary, the whole app goes blank. 2) With the builder already open, opening the Worktrees dialog after the 10 s stale time swaps the cached shape and crashes the open builder, losing unsaved edits. In the other order (builder first), the dialog shows "No worktrees yet" until its refetch.

**Change.**

Keep one query. In data/worktrees/queries.ts change the hook to `export function useWorktrees({ enabled = true }: { enabled?: boolean } = {})` and pass `enabled` to useQuery. In WorktreesButton.tsx: delete `interface WorktreeRow` and use `StoaWorktree` from "@/data/worktrees/queries"; replace the inline useQuery and the `const worktrees = data?.worktrees ?? []` line with `const { data: worktrees = [], isLoading, isError } = useWorktrees({ enabled: open });`; invalidate `worktreesKeys.all` (from "@/data/worktrees/keys") at line 126; drop the unused `useQuery` import. Keep the local `baseName` (it tolerates trailing separators).

**Regression test.** In test/workflow-build-home.test.tsx (its baseFetch already returns `{ worktrees: [] }` for /api/worktrees and createWrapper supplies QueryClient + ConfirmProvider): render `<WorktreesDialog open onOpenChange={() => {}} />` and `<WorkflowsView tabId="t1" sessions={[]} />` inside ONE wrapper, wait for the dialog's fetch, then open "Ship the fleet" and assert the region "Workflow builder" renders. It throws before the fix.

**Verify.** `npm run test:unit -- test/workflow-build-home.test.tsx` · `npx tsc --noEmit`

**Risk.** Low. The dialog now shares the 10 s staleTime, so reopening it within 10 s shows cached rows; the reclaim mutation still invalidates and refetches.

**Commit.** `fix(git-ui): Opening the Worktrees dialog can crash the workflow builder: two different shapes are cach`

### `git-ui-B3` · Commit & Push never shows the push result: the form hides itself as soon as the commit lands

- **Severity:** high · **Confidence:** high
- **Files:** `components/GitPanel/CommitForm.tsx`, `test/commit-form-push-feedback.test.tsx` (new)
- **Find:** in `components/GitPanel/CommitForm.tsx`, the line `const [success, setSuccess] = useState<string | null>(null);`
- **Symbol:** `CommitForm`

**Problem.** Results are kept in local state and rendered inside the form: `setError(data.error || "Push failed")` (124), `setSuccess("Pushed successfully!")` (129), `{error && <p ...>}` / `{success && <p ...>}` (223, 226). The form disappears when nothing is staged: `if (stagedCount === 0) { return null; }` (151). `handleCommitAndPush` runs `handleCommit()` first, which calls `onCommit()`. In both GitDrawer (502-504) and GitPanel (487-491) that is `queryClient.invalidateQueries({ queryKey: gitKeys.all })`, so status refetches, `staged` is empty and the form returns null while the push is still running or right after it. No other surface shows a push error. The component stays mounted, so the stale message appears the next time a file is staged.

**Failure scenario.** Stage a file, type a message, click Commit & Push on a branch whose push is rejected. This is common: a worktree session's branch is created with `git worktree add -b <branch> <path> origin/<base>`, so it tracks origin/<base> and a plain `git push` is refused. The commit succeeds, the form vanishes, the push returns 500 and nothing is shown, so the user believes the work was pushed. Later, staging another file shows the old push error. Expected: the push error (or success) is visible when it happens.

**Change.**

In components/GitPanel/CommitForm.tsx:

1. Add `import { toast } from "sonner";` (already used by GitPanel and GitDrawer; the Toaster is mounted in app/layout.tsx).
2. In `handlePush` replace `setError(data.error || "Push failed")` with `toast.error(data.error || "Push failed")`, replace the `if (data.pushed) ... else ...` block with `toast.success(data.pushed ? "Pushed successfully!" : data.message || "Already up to date")`, and in its catch replace `setError("Failed to push")` with `toast.error("Failed to push")`.
3. In `handleCommit` replace `setSuccess("Committed successfully!")` with `toast.success("Committed successfully!")`.
4. Delete the `success` state (37), the three `setSuccess(null)` calls (47, 76, 111) and the success paragraph (225-226).
   Keep the `error` state for generate and commit failures: files are still staged then, so the form is visible.

**Regression test.** No test renders CommitForm today (searched test/). Add test/commit-form-push-feedback.test.tsx (jsdom, `vi.mock("sonner")` as in test/desktop-tab-bar.test.tsx:27). Stub fetch so /api/git/commit returns 200 and /api/git/push returns 500 `{error:"rejected"}`. Render with stagedCount=1 and an onCommit that rerenders with stagedCount=0, type a message, click `Commit & Push`, and assert `toast.error` was called with "rejected".

**Verify.** `npm run test:unit -- test/commit-form-push-feedback.test.tsx` · `npx tsc --noEmit`

**Risk.** Low. Two toasts appear on a successful Commit & Push (committed, then pushed). Check that no other code reads `success`; the state is local to this file.

**Commit.** `fix(git-ui): Commit & Push never shows the push result: the form hides itself as soon as the commit lan`

### `git-ui-B4` · The refresh button on the History tab does not reload the commits

- **Severity:** medium · **Confidence:** high
- **Files:** `components/GitPanel/index.tsx`
- **Find:** in `components/GitPanel/index.tsx`, the line `const refetchStatus = isMultiRepo`
- **Symbol:** `handleRefresh`

**Problem.** On the History tab the header gets `onRefresh={onRefresh}`, which is `const handleRefresh = async () => { await refetchStatus(); };`. `refetchStatus` is only the git status query. The list comes from `useCommitHistory` (data/git/queries.ts:340-347), which has `staleTime: 30000` and no refetchInterval, and lib/query-client.ts sets `refetchOnWindowFocus: false`. Nothing on that tab refetches it.

**Failure scenario.** On a phone, open Git, then History. The agent commits. Tap refresh: the icon spins but the new commit does not appear, however often you tap. It shows only after leaving the tab and returning once the 30 s stale time has passed. Expected: refresh reloads the commit list.

**Change.**

In components/GitPanel/index.tsx replace handleRefresh with `const handleRefresh = () => queryClient.invalidateQueries({ queryKey: gitKeys.all });` (the call this file already makes after commit, stage and discard) and delete the now unused `refetchStatus` constant (174-176). Leave `refreshing={isRefetching}` as is.

**Regression test.** In the GitPanel jsdom test, render with a real QueryClient and a fetch stub, open History, click the refresh button and assert that /api/git/history was requested a second time.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. Refresh now also refetches the PR status (one gh call), which the header pill benefits from.

**Commit.** `fix(git-ui): The refresh button on the History tab does not reload the commits`

### `git-ui-B5` · A failed Create PR, Stage all or Unstage all shows nothing to the user

- **Severity:** medium · **Confidence:** high
- **Files:** `components/GitDrawer/index.tsx`, `components/GitPanel/index.tsx`, `data/git/queries.ts`, `test/git-queries-res-ok.test.tsx`
- **Find:** in `components/GitDrawer/index.tsx`, the line `const createPRMutation = useCreatePR(primaryRepoPath);`
- **Symbol:** `createPRMutation / stageMutation / unstageMutation`

**Problem.** Both surfaces call `createPRMutation.mutate()`, `stageMutation.mutate(undefined)` and `unstageMutation.mutate(undefined)` and read only `.isPending`; `rg` finds no use of `.error`, `.isError` or `onError` in either component. The hooks useCreatePR, useStageFiles and useUnstageFiles in data/git/queries.ts throw good messages but define only `onSuccess`. lib/query-client.ts has no MutationCache handler, and `mutate()` swallows the rejection. The Create PR button is shown exactly when gh is unavailable: usePRStatus fails, `existingPR` is null, and the button renders on `!isOnMainBranch && !existingPR`.

**Failure scenario.** The GitHub CLI is not installed or not logged in, on a feature branch with no changes. The drawer shows Create PR. Click it: the spinner runs, then the button is back and nothing else happens. The route had answered 400 "GitHub CLI not installed or not authenticated. Run 'gh auth login' first." The same silence follows Stage all when another git process holds .git/index.lock. Expected: the error text is shown.

**Change.**

In data/git/queries.ts add `import { toast } from "sonner";` and add one option to each of the three hooks useCreatePR, useStageFiles and useUnstageFiles, next to `onSuccess`: `onError: (error) => { toast.error(error.message); },`. No component change is needed. Put it on the hook, not on `mutate()`: callbacks passed to `mutate()` are skipped if the drawer unmounts during the slow PR generation.

**Regression test.** Extend test/git-queries-res-ok.test.tsx: add `vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))`, render useCreatePR with fetch stubbed to 400 `{error:"gh missing"}`, expect `mutateAsync()` to reject and `toast.error` to be called with "gh missing". Do the same for useStageFiles with a 500 `{}` body ("Failed to stage files").

**Verify.** `npm run test:unit -- test/git-queries-res-ok.test.tsx` · `npx tsc --noEmit`

**Risk.** Low. These three hooks are used only by GitPanel and GitDrawer (rg), so no other screen gains a toast. If the multi-repo hooks tested in that file are deleted as dead code, keep the file and move its cases to useStageFiles and useUnstageFiles.

**Commit.** `fix(git-ui): A failed Create PR, Stage all or Unstage all shows nothing to the user`

### `git-ui-B6` · Git drawer treats a failed stage, unstage or discard as done

- **Severity:** medium · **Confidence:** high
- **Files:** `components/GitDrawer/index.tsx`, `components/GitPanel/index.tsx`
- **Find:** in `components/GitDrawer/index.tsx`, the line `const handleStage = async (file: GitFile | MultiRepoGitFile) => {`
- **Symbol:** `handleStage / handleUnstage / handleDiscardConfirm`

**Problem.** The three handlers do `await fetch("/api/git/stage", ...)`, `await fetch("/api/git/unstage", ...)` and `await fetch("/api/git/discard", ...)` without reading the response, and end in `catch { // Ignore errors }`. fetch resolves on a 4xx/5xx, so after a failed discard `setDiscardFile(null)` still closes the confirm dialog. GitPanel's versions were fixed in 7fd63c5 (`if (!res.ok) throw ...`, with the comment "A failed discard must not present as done"); that commit's diff does not touch these handlers. GitPanel still reports only with `console.error` (273, 299, 337), which a phone user cannot see.

**Failure scenario.** An agent creates a new folder. The drawer lists it as one untracked row `newdir/`. Choose Discard Changes, then Discard: the server calls unlinkSync on a directory and answers 500. The dialog closes as if it worked, the row stays and no message appears. Stage and Unstage are equally silent while the agent's own git command holds .git/index.lock. Expected: an error message, and the discard dialog stays open.

**Change.**

components/GitDrawer/index.tsx: in each of the three handlers assign `const res = await fetch(...)`, add on the next line `if (!res.ok) throw new Error(`Failed to stage ${baseName(file.path)}`);` (use "unstage" / "discard" and `discardFile.path` in the others), and replace the empty catch with `catch (e) { toast.error(e instanceof Error ? e.message : "Git action failed"); }`. In handleDiscardConfirm the throw must come before `setDiscardFile(null)`. `toast` and `baseName` are already imported.
components/GitPanel/index.tsx: replace the three `console.error("Failed to ...", err)` calls (273, 299, 337) with `toast.error(err instanceof Error ? err.message : "Git action failed")`.

**Regression test.** Add test/git-drawer-action-errors.test.tsx (jsdom, sonner mocked, "@/data/git/queries" mocked to return one untracked file). Stub fetch to return `{ok:false,status:500}`, choose Discard Changes then Discard, and assert `toast.error` was called and the dialog is still open. Repeat for the Stage button.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** Low. Only the failure path changes. If the drawer's discard modal is replaced by useConfirm (separate finding), carry the res.ok check and the toast into the new handler.

**Commit.** `fix(git-ui): Git drawer treats a failed stage, unstage or discard as done`

### `git-ui-B7` · Mobile Git panel in a multi-repo workspace: History is always empty and rows do not say which repo they belong to

- **Severity:** medium · **Confidence:** high
- **Files:** `components/GitPanel/index.tsx`, `test/git-panel-multi-repo.test.tsx` (new)
- **Find:** in `components/GitPanel/index.tsx`, the line `const primaryRepoPath = isMultiRepo`
- **Symbol:** `GitPanel / MobileGitPanel`

**Problem.** The History tab renders `<CommitHistory workingDirectory={workingDirectory} />` (780) in every mode, while the comment at 192 states "In multi-repo mode the workspace root isn't a git repo". For such a session Pane passes the stored working directory, which is the folder that contains the worktrees. `getCommitHistory` (lib/git-history.ts) catches the git failure and returns `[]`, so the route answers 200 with no commits and the tab prints "No commits yet".
Separately, GitDrawer passes `groupByRepo={isMultiRepo}` to FileChanges (475, 488), but none of GitPanel's FileChanges calls do (869-904). `groupByRepo` defaults to false, so no repo name is rendered, and the discard prompt names only `baseName(file.path)`.

**Failure scenario.** On a phone, open a multi-repo workspace session with two repos that each have a changed package.json. The Changes tab shows two identical package.json rows, so you cannot tell which repo you are staging or discarding. The History tab says "No commits yet" although both repos have commits. Expected: rows grouped under their repo name, and a real repo's history.

**Change.**

In components/GitPanel/index.tsx:

1. After `primaryRepoPath` (183) add: `const historyPath = repositories.some((r) => r.path === workingDirectory) ? workingDirectory : primaryRepoPath;`. In single-repo mode `repositories` is empty and primaryRepoPath equals workingDirectory, so nothing changes. If the session has cd'd into one of the repos, that repo's history is still shown.
2. Pass it to CommitHistory: `<CommitHistory workingDirectory={historyPath} />`.
3. Add `groupByRepo={isMultiRepo}` to the three `<FileChanges>` elements of the mobile layout.
   If MobileGitPanel has not been folded into GitPanel yet, pass both values down as props.

**Regression test.** Add test/git-panel-multi-repo.test.tsx (jsdom, window.innerWidth = 400). Mock "@/data/git/queries" with two repos that each have package.json unstaged, and mock ./CommitHistory to print its `workingDirectory`. Assert both repo names are rendered on Changes, and that after clicking History the printed path is the primary repo's path, not the workspace root.

**Verify.** `npm run test:unit -- test/git-panel-multi-repo.test.tsx` · `npx tsc --noEmit`

**Risk.** Low. History shows one repo (the primary) in a workspace, the same repo the PR pill in the header refers to.

**Commit.** `fix(git-ui): Mobile Git panel in a multi-repo workspace: History is always empty and rows do not say wh`

## Dead code

### `git-ui-D1` · GitPanel only renders on mobile, so its desktop layout (and CommitHistory's) can never appear

- **Payoff:** high (≈ −480 lines) · **Confidence:** high
- **Files:** `components/GitPanel/index.tsx`, `components/GitPanel/CommitHistory.tsx`, `components/GitPanel/CommitItem.tsx`, `components/GitPanel/FileChanges.tsx`, `test/bugfix-b020.test.ts`
- **Find:** in `components/GitPanel/index.tsx`, the line `export function GitPanel({`
- **Symbol:** `GitPanel / MobileGitPanel`

**What is dead.** GitPanel only renders on mobile, so its desktop layout (and CommitHistory's) can never appear.

**Proof.** `rg GitPanel` outside its folder finds one renderer: components/Pane/index.tsx:899, inside `{isMobile ? (` (818) and under the comment `{/* Git - mobile only */}`. The desktop branch renders `<GitDrawer` instead (1048). Pane and GitPanel both get `isMobile` from the same `useViewport()` hook (innerWidth < 768, updated on the same resize event), so when it turns false Pane unmounts GitPanel. Everything after `if (isMobile) { return (<MobileGitPanel` (459) is therefore unreachable: the desktop returns (499-695), `listWidth`/`containerRef`/`isDragging` (212-214) and `handleMouseDown` (386-409).
CommitHistory is rendered only by GitPanel, so its side-by-side layout (124-173) is unreachable too. On the mobile list its `selectedFile` is always null, because `if (isMobile && selectedFile) return` comes first, so CommitItem's `selectedFile` prop and FileRow's `isSelected` never apply.
`selectedPath`/`selectedRepoPath` of FileChanges are passed only from the dead desktop JSX (566-567, 581-582, 597-598), so `isFileSelected` is reachable only from test/bugfix-b020.test.ts (B024).
`loadingDiff` cannot show either: on mobile the diff view needs `selectedFile`, which is set in the same tick that clears `loadingDiff`. `onFileSelect` (101) is declared but never destructured or passed.

**Change.**

Do the PRCreationModal removal first, then:
A. components/GitPanel/index.tsx

1. Delete the desktop returns (499-695), the resize state (211-214) and `handleMouseDown` (385-409).
2. Fold MobileGitPanel in: replace the `if (isMobile) { return <MobileGitPanel ... /> }` block (458-497) with the body of MobileGitPanel (767-937) and delete MobileGitPanelProps and MobileGitPanel (698-938). It has no hooks, so this is a pure move. Rename its props to the locals: refreshing -> isRefetching; onTabChange -> setActiveTab; onRefresh -> handleRefresh; onFileClick -> handleFileClick; onStage/onUnstage/onStageAll/onUnstageAll/onDiscard -> handleStage/handleUnstage/handleStageAll/handleUnstageAll/handleDiscard; onBack -> () => setSelectedFile(null); creatingPR -> createPRMutation.isPending; onCreatePR -> () => createPRMutation.mutate(); commitDirectory/commitBranch/commitRepoName/multipleReposStaged -> the expressions passed today at 469-474; onCommit -> the arrow at 487-491.
3. Delete `loadingDiff` (state, both setters, the spinner branch 814-818), `onFileSelect`, `SelectedFile.repoPath`, `isMobile` and the imports that become unused (useCallback, useRef, useViewport, Plus, Minus, FileCode).
   B. CommitHistory.tsx: delete 124-173 and useViewport, change `if (isMobile && selectedFile)` to `if (selectedFile)`, return the plain list unconditionally, and stop passing `selectedFile` to CommitItem.
   C. CommitItem.tsx: delete the `selectedFile` prop and FileRow's `isSelected`.
   D. FileChanges.tsx: delete `isFileSelected`, `selectedPath`, `selectedRepoPath` and FileItem's `isSelected` (keep the `bg-background hover:bg-accent/50` classes).
   E. test/bugfix-b020.test.ts: delete the B024 describe, its import and its header comment. Keep B020.

**Verify.** `npm run test:unit -- test/bugfix-b020.test.ts` · `npx tsc --noEmit`

**Risk.** The fold (A2) is the only step that moves code. Let tsc catch missed renames, then check on a phone-width window: Changes list, deleted-file diff with Back and Stage, History tab, commit form. Keep the `loading`, `isError` and `!status` early returns above the folded body.

**Commit.** `chore(git-ui): GitPanel only renders on mobile, so its desktop layout (and CommitHistory's) can never app`

### `git-ui-D2` · PRCreationModal can never open: nothing sets showPRModal to true

- **Payoff:** high (≈ −295 lines) · **Confidence:** high
- **Files:** `components/PRCreationModal.tsx`, `components/GitPanel/index.tsx`
- **Find:** in `components/PRCreationModal.tsx`, the line `interface PRCreationModalProps {`
- **Symbol:** `PRCreationModal`

**What is dead.** PRCreationModal can never open: nothing sets showPRModal to true.

**Proof.** `rg PRCreationModal` finds only its own file and components/GitPanel/index.tsx. `rg setShowPRModal`: line 122 (`useState(false)`), 493 and 691 (set to false), and 492 `onShowPRModal={() => setShowPRModal(true)}`. MobileGitPanel destructures `onShowPRModal` (763) but never calls it (tsc TS6133: 'onShowPRModal' is declared but its value is never read). Commit 2f3589e replaced the trigger `onCreatePR={() => setShowPRModal(true)}` with `createPRMutation.mutate()`. The modal would also crash today: it calls GET /api/git/pr without `generate=true`, which returns no suggestedTitle, and then renders `title.trim()`. No test references it.

**Change.**

1. Delete components/PRCreationModal.tsx.
2. In components/GitPanel/index.tsx delete the import (22), the `showPRModal` state (122), the desktop modal JSX (687-693), the props `showPRModal`, `onShowPRModal` and `onClosePRModal` where they are passed (467, 492, 493), typed (705, 733, 734) and destructured (744, 763, 764), and the mobile modal JSX (929-935).
   Keep useCreatePR and the Create PR buttons: they are the live flow.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** None expected. After the edit `rg "PRCreationModal|PRModal"` must return nothing and tsc must pass.

**Commit.** `chore(git-ui): PRCreationModal can never open: nothing sets showPRModal to true`

### `git-ui-D3` · The untracked-file diff path is unreachable, from GitPanel down to getUntrackedFileDiff

- **Payoff:** medium (≈ −195 lines) · **Confidence:** high
- **Files:** `components/GitPanel/index.tsx`, `app/api/git/status/route.ts`, `lib/git-status.ts`, `test/git-status-untracked-path.test.ts`, `test/content-bearing-route-security.test.ts`
- **Find:** in `components/GitPanel/index.tsx`, the line `const handleFileClick = async (file: GitFile | MultiRepoGitFile) => {`
- **Symbol:** `handleFileClick (isUntracked)`

**What is dead.** The untracked-file diff path is unreachable, from GitPanel down to getUntrackedFileDiff.

**Proof.** handleFileClick returns early for every file that is not deleted: `if (onOpenFile && file.status !== "deleted") { onOpenFile(file); return; }`. The only GitPanel render (components/Pane/index.tsx:899-910) always passes `onOpenFile`, so `const isUntracked = file.status === "untracked"` (228) is always false below it and `untracked: "true"` (236) is never sent. `rg` for `untracked: "true"`, `untracked=true` and `get("untracked")` finds only that line and app/api/git/status/route.ts:51. `getUntrackedFileDiff` is imported only by that route and by tests. `resolveRepositoryRelativePath` is used only by getUntrackedFileDiff and test/git-status-untracked-path.test.ts. `readStdout` in lib/git-status.ts is used only by getUntrackedFileDiff. The session diff does its own untracked handling in lib/session-diff.ts.

**Change.**

1. GitPanel: make `onOpenFile` required, change the check to `if (file.status !== "deleted")`, and delete `isUntracked` and the `...(isUntracked && ...)` spread.
2. app/api/git/status/route.ts: delete the `isUntracked` line and the ternary, leaving `const diff = getFileDiff(expandedPath, filePath, staged);`, and drop the getUntrackedFileDiff import.
3. lib/git-status.ts: delete readStdout (36-46), resolveRepositoryRelativePath (303-338) and getUntrackedFileDiff (340-372), then the imports that become unused: realpathSync, statSync, isAbsolute, posix, relative, win32, devNull. Keep join, resolve, sep and unlinkSync: discardChanges uses them.
4. Delete test/git-status-untracked-path.test.ts (all three cases test only these functions) and the two getUntrackedFileDiff mock lines in test/content-bearing-route-security.test.ts (8, 54).

**Verify.** `npm run test:unit -- test/git-status-untracked-path.test.ts test/content-bearing-route-security.test.ts` · `npx tsc --noEmit`

**Risk.** Low. About 85 of these lines are production code, the rest is the test file. The query parameter is internal: no docs, scripts or MCP code mention it. Tracked and deleted-file diffs still go through getFileDiff.

**Commit.** `chore(git-ui): The untracked-file diff path is unreachable, from GitPanel down to getUntrackedFileDiff`

### `git-ui-D4` · Delete the unused DiffModal component, its getDiffSummary helper and UnifiedDiff's onToggle option

- **Payoff:** medium (≈ −145 lines) · **Confidence:** high
- **Files:** `components/DiffViewer/DiffModal.tsx`, `components/DiffViewer/UnifiedDiff.tsx`, `lib/diff-parser.ts`
- **Find:** in `components/DiffViewer/DiffModal.tsx`, the line `interface DiffModalProps {`
- **Symbol:** `DiffModal`

**What is dead.** Delete the unused DiffModal component, its getDiffSummary helper and UnifiedDiff's onToggle option.

**Proof.** `rg "DiffModal"` finds no use of the component. The imports of "@/components/DiffViewer/DiffModal" (GitPanel/index.tsx:25, CommitHistory.tsx:7) take only `DiffView`; the other hits are SessionDiffModal, a different component. knip lists DiffModal as referenced nowhere, tests included. `rg getDiffSummary` finds only lib/diff-parser.ts:225 and DiffModal.tsx. UnifiedDiff's `onToggle` is passed by none of its callers (DiffModal, DiffView, DiffFileList); the only other `onToggle` hits are DirectoryPicker's own prop. No test imports getDiffSummary: test/diff-parser.test.ts imports splitUnifiedDiff, parseDiff and diffStats.

**Change.**

1. components/DiffViewer/DiffModal.tsx: delete DiffModalProps and DiffModal (9-125) and the imports of the lucide icons, Button, cn and getDiffSummary. Keep DiffView, UnifiedDiff, parseDiff and getDiffFileName. Do not rename the file.
2. lib/diff-parser.ts: delete getDiffSummary with its comment (222-239).
3. components/DiffViewer/UnifiedDiff.tsx: remove `onToggle` from the props type and the destructuring, change line 48 to `const isExpanded = localExpanded && !viewed;`, and in handleToggle replace the `if (onToggle) ... else ...` with `setLocalExpanded(!localExpanded);`. Keep the `viewed && onToggleViewed` early return.

**Verify.** the full gate · `npx tsc --noEmit`

**Risk.** None expected. tsc proves there are no users left.

**Commit.** `chore(git-ui): Delete the unused DiffModal component, its getDiffSummary helper and UnifiedDiff's onToggl`

## Simplifications

### `git-ui-S1` · GitDrawer re-implements two things GitPanel already has: the confirm dialog and the commit-target rule

- **Payoff:** medium (≈ −70 lines) · **Confidence:** high
- **Files:** `components/GitDrawer/index.tsx`, `components/GitPanel/index.tsx`, `lib/multi-repo-stage.ts`, `test/bugfix-b020.test.ts`
- **Find:** in `components/GitDrawer/index.tsx`, the line `const [discardFile, setDiscardFile] = useState<`
- **Symbol:** `handleDiscardConfirm / reposWithStagedChanges`

**Today.** Discard: the drawer keeps `discardFile` and `discarding` state, a 26-line handler and a 37-line hand-written Dialog. GitPanel does the same job with the app-wide `useConfirm()` in one call (309-317: `await confirm({ title: "Discard changes?", ..., confirmLabel: "Discard", destructive: true })`).
Commit target: drawer lines 298-322 compute reposWithStagedChanges, commitRepoPath, commitRepoName, commitRepoBranch and multipleReposHaveStagedChanges. `multiRepoCommitTarget` in GitPanel/index.tsx (60-92) computes the same four values; its comment says "mirroring GitDrawer" and test/bugfix-b020.test.ts covers it.

**Simpler.** See the change below; it removes code and adds no new concept.

**Why behavior is unchanged.** Covered by the evidence above; the existing tests must pass unchanged unless the change names them.

**Change.**

1. Move `multiRepoCommitTarget` unchanged from components/GitPanel/index.tsx to lib/multi-repo-stage.ts, the client-safe module both components already import (it needs only `import type { MultiRepoGitStatus }`). Update the import in GitPanel and in test/bugfix-b020.test.ts. Do not import it from GitPanel in the drawer: Pane lazy-loads GitPanel.
2. GitDrawer: replace 298-322 with `const commitTarget = multiRepoCommitTarget(isMultiRepo ? multiRepoQuery.data : null, primaryRepoPath, status?.branch || "");` and pass commitTarget.path, .branch, .name and .multipleReposStaged to CommitForm. With null data it returns primaryRepoPath, no name and the given branch, which is today's single-repo result.
3. GitPanel: use the same call and drop the single-repo literal (200-205) and the `isMultiRepo ? commitTarget.x : ...` ternaries.
4. GitDrawer: add `const confirm = useConfirm();` and a `handleDiscard(file)` copied from GitPanel (308-339) without the selectedFile lines, with the res.ok check and an error toast. Pass `onDiscard={handleDiscard}`. Delete `discardFile`, `discarding`, handleDiscardConfirm, the discard Dialog JSX (528-564) and the DialogFooter import. Keep AlertTriangle (the base-worktree warning uses it).

**Verify.** `npm run test:unit -- test/bugfix-b020.test.ts` · `npx tsc --noEmit`

**Risk.** The drawer's prompt wording changes to GitPanel's and the "Discarding..." button label goes away; the flow, the route and the default focus on Cancel are the same. ConfirmProvider already wraps both (GitPanel uses it in the same Pane). Do this after the drawer error-handling fix, or include that fix in the new handler.

**Commit.** `refactor(git-ui): GitDrawer re-implements two things GitPanel already has: the confirm dialog and the commit`
