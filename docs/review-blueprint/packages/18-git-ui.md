# 18 · Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `git-ui`
- **Scope:** Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button.
- **Tasks:** 0 bug fixes · 2 dead-code removals · 1 simplifications · ≈ −410 lines

## Task index

| ID          | Type      | Severity | Title                                                                                                  | Lines removed |
| ----------- | --------- | -------- | ------------------------------------------------------------------------------------------------------ | ------------: |
| `git-ui-D3` | dead-code | medium   | The untracked-file diff path is unreachable, from GitPanel down to getUntrackedFileDiff                |           195 |
| `git-ui-D4` | dead-code | medium   | Delete the unused DiffModal component, its getDiffSummary helper and UnifiedDiff's onToggle option     |           145 |
| `git-ui-S1` | simplify  | medium   | GitDrawer re-implements two things GitPanel already has: the confirm dialog and the commit-target rule |            70 |

## Bug fixes

## Dead code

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
