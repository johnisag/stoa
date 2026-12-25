# 18 · Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `git-ui`
- **Scope:** Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button.
- **Tasks:** 0 bug fixes · 4 dead-code removals · 1 simplifications · ≈ −1185 lines

## Task index

| ID          | Type      | Severity | Title                                                                                                  | Lines removed |
| ----------- | --------- | -------- | ------------------------------------------------------------------------------------------------------ | ------------: |
| `git-ui-D1` | dead-code | high     | GitPanel only renders on mobile, so its desktop layout (and CommitHistory's) can never appear          |           480 |
| `git-ui-D2` | dead-code | high     | PRCreationModal can never open: nothing sets showPRModal to true                                       |           295 |
| `git-ui-D3` | dead-code | medium   | The untracked-file diff path is unreachable, from GitPanel down to getUntrackedFileDiff                |           195 |
| `git-ui-D4` | dead-code | medium   | Delete the unused DiffModal component, its getDiffSummary helper and UnifiedDiff's onToggle option     |           145 |
| `git-ui-S1` | simplify  | medium   | GitDrawer re-implements two things GitPanel already has: the confirm dialog and the commit-target rule |            70 |

## Bug fixes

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
