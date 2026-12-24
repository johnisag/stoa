# 19 · Files, search, preview, notes, snippets: UI, API routes and libs

> **Status: PROPOSAL — not shipped behavior.** One work package of the [review blueprint](../README.md).
> Read "Rules for implementers" in the README first.

- **Package key:** `files-notes`
- **Scope:** Files, search, preview, notes, snippets: UI, API routes and libs.
- **Tasks:** 1 bug fixes · 1 dead-code removals · 0 simplifications · ≈ −406 lines

## Task index

| ID               | Type      | Severity | Title                                                                                                                                                      | Lines removed |
| ---------------- | --------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------: |
| `files-notes-B1` | bug       | medium   | Folder picker mangles sibling home folders (/home/johnson becomes ~son): the live toTildePath lacks the B013 fix, which only exists in an unused component |             0 |
| `files-notes-D1` | dead-code | high     | components/DirectoryPicker.tsx is an unused second folder picker (422 lines)                                                                               |           406 |

## Bug fixes

### `files-notes-B1` · Folder picker mangles sibling home folders (/home/johnson becomes ~son): the live toTildePath lacks the B013 fix, which only exists in an unused component

- **Severity:** medium · **Confidence:** high
- **Files:** `hooks/useHomePath.ts`, `components/DirectoryPicker.tsx`, `test/bugfix-b013.test.ts`
- **Find:** in `hooks/useHomePath.ts`, the line `const toTildePath = useCallback(`
- **Symbol:** `useHomePath / toTildePath`

**Problem.** Live copy: `if (homePath && absolutePath.startsWith(homePath)) { return "~" + absolutePath.slice(homePath.length); }`, with no separator check. Fixed and tested copy: components/DirectoryPicker.tsx:392-402, whose comment says the boundary check "prevents sibling prefixes like \"/home/johnson\" from being mangled to \"~~son\"". test/bugfix-b013.test.ts imports it from "@/components/DirectoryPicker", a component nothing renders. The live copy is used by components/NewSessionDialog/index.tsx:217 `form.setWorkingDirectory(toTildePath(path))` and components/Projects/DirectoryField.tsx:30, both fed by FolderPicker, which can browse the whole host filesystem. expandHome (lib/platform.ts:80-87) only expands "~~", "~~/" and "~~\\".

**Failure scenario.** Home is /home/john and the user picks /home/johnson/app in New Session or a project directory field. The field becomes `~son/app`, which expandHome does not expand, so the session or project gets a directory that does not exist.

**Change.**

Move the pure function `export function toTildePath(path: string, homePath: string | null): string` with its comment from components/DirectoryPicker.tsx:387-402 into hooks/useHomePath.ts unchanged. In the hook use `const toTilde = useCallback((p: string) => toTildePath(p, homePath), [homePath]);` and `return { homePath, toTildePath: toTilde };`. Change the import in test/bugfix-b013.test.ts to "@/hooks/useHomePath".

**Regression test.** test/bugfix-b013.test.ts, once repointed, covers the live function. Add one hook-level case with renderHook, a fetch stub returning `{ path: "/home/john" }`, and the assertion that `toTildePath("/home/johnson/app")` returns the path unchanged. That case fails before the fix.

**Verify.** `npm run test:unit -- test/bugfix-b013.test.ts` · `npx tsc --noEmit`

**Risk.** Low. For paths really under home the output is identical. Do this before deleting DirectoryPicker.tsx (separate finding).

**Commit.** `fix(files-notes): Folder picker mangles sibling home folders (/home/johnson becomes ~son): the live toTildeP`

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
