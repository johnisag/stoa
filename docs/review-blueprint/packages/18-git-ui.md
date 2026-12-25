# 18 · Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `git-ui`
- **Scope:** Git UI: GitPanel, GitDrawer, DiffViewer, PR and diff modals, worktrees button.
- **Tasks:** 0 bug fixes · 1 dead-code removals · 1 simplifications · ≈ −215 lines

## Task index

| ID          | Type      | Severity | Title                                                                                                  | Lines removed |
| ----------- | --------- | -------- | ------------------------------------------------------------------------------------------------------ | ------------: |
| `git-ui-D4` | dead-code | medium   | Delete the unused DiffModal component, its getDiffSummary helper and UnifiedDiff's onToggle option     |           145 |
| `git-ui-S1` | simplify  | medium   | GitDrawer re-implements two things GitPanel already has: the confirm dialog and the commit-target rule |            70 |

## Bug fixes

## Dead code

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
