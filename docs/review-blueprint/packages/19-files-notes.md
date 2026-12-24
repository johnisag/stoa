# 19 · Files, search, preview, notes, snippets: UI, API routes and libs

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `files-notes`
- **Scope:** Files, search, preview, notes, snippets: UI, API routes and libs.
- **Tasks:** 0 bug fixes · 1 dead-code removals · 0 simplifications · ≈ −406 lines

## Task index

| ID               | Type      | Severity | Title                                                                        | Lines removed |
| ---------------- | --------- | -------- | ---------------------------------------------------------------------------- | ------------: |
| `files-notes-D1` | dead-code | high     | components/DirectoryPicker.tsx is an unused second folder picker (422 lines) |           406 |

## Dead code

### `files-notes-D1` · components/DirectoryPicker.tsx is an unused second folder picker (422 lines)

- **Payoff:** high (≈ −406 lines) · **Confidence:** high
- **Files:** `components/DirectoryPicker.tsx`, `test/bugfix-b013.test.ts`
- **Find:** in `components/DirectoryPicker.tsx`, the line `interface DirectoryPickerProps {`
- **Symbol:** `DirectoryPicker`

**What is dead.** components/DirectoryPicker.tsx is an unused second folder picker (422 lines).

**Proof.** Repo-wide `rg DirectoryPicker` over app, components, hooks, lib, test, docs, README and scripts finds only the file itself and test/bugfix-b013.test.ts, which imports the pure helper `toTildePath`. There is no dynamic import of it. The live picker is components/FolderPicker.tsx (NewSessionDialog, DirectoryField, SessionList, ProjectsView). DirectoryPicker's own imports (ui/dialog, ui/button, lucide-react, lib/utils, the FileNode type) are shared, so nothing else becomes orphaned.

**Change.**

First land the useHomePath finding, which moves `toTildePath` to hooks/useHomePath.ts and repoints test/bugfix-b013.test.ts. Then delete components/DirectoryPicker.tsx.

**Verify.** `npm run test:unit -- test/bugfix-b013.test.ts` · `npx tsc --noEmit`

**Risk.** None once toTildePath has moved; typecheck catches a missed import.

**Commit.** `chore(files-notes): components/DirectoryPicker.tsx is an unused second folder picker (422 lines)`
