#!/usr/bin/env bash
# kb Stop hook — the automatic consolidation trigger. Before the agent stops, run the KB
# gates over this session's work. When a gate is red, or code a doc covers (or a doc it
# depends on) changed without the doc, tell the agent ONCE, while it still holds the context.
# Silent when nothing is owed, when the session changed nothing, and when kb-kit cannot run.
set -uo pipefail

INPUT="$(cat 2>/dev/null || true)"
# Claude is already continuing because of a Stop hook: never block twice in a row.
printf '%s' "$INPUT" | grep -qE '"stop_hook_active"[[:space:]]*:[[:space:]]*true' && exit 0

# Git and Claude Code run hooks in a non-interactive shell, where a version manager (nvm, fnm,
# Volta) may not have put node on PATH: look where they keep it. The last found wins.
if ! command -v node >/dev/null 2>&1; then
  for d in /usr/local/bin /opt/homebrew/bin "${HOME:-}/.volta/bin" "${HOME:-}"/.local/share/fnm/node-versions/*/installation/bin \
    "${HOME:-}"/Library/Application\ Support/fnm/node-versions/*/installation/bin "${HOME:-}"/.nvm/versions/node/*/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH"
  done
  export PATH
fi

ROOT="${CLAUDE_PROJECT_DIR:-}"
[ -z "$ROOT" ] && ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" 2>/dev/null || exit 0

STATE="kb/_gen"
HEAD_NOW="$(git rev-parse -q --verify HEAD 2>/dev/null || true)"
if [ -n "$HEAD_NOW" ]; then
  # Where the session started (written by the SessionStart hook); without it, HEAD now.
  BASE="$(cat "$STATE/.session-base" 2>/dev/null || true)"
  git cat-file -e "${BASE:-none}^{commit}" 2>/dev/null || BASE="$HEAD_NOW"
  if [ "$BASE" = "$HEAD_NOW" ]; then
    # No commit, and the working tree is clean or as the session found it: nothing owed.
    [ -z "$(git status --porcelain 2>/dev/null)" ] && exit 0
    NOW="$({ git rev-parse -q --verify HEAD; git status --porcelain=v1 -uall; git diff HEAD --binary
      git ls-files -z --others --exclude-standard | xargs -0 git hash-object --; } 2>/dev/null | cksum)"
    [ "$NOW" = "$(cat "$STATE/.session-tree" 2>/dev/null || true)" ] && exit 0
  fi
  set -- --since "$BASE"
else
  set --
fi

# kb-kit must run at all before an exit 1 can mean "a gate failed": a clone without its
# dependencies or submodule is not something the KB owes (the SessionStart hook says it).
node tools/kb/bin/kb.mjs help >/dev/null 2>&1 || exit 0
OUT="$(node tools/kb/bin/kb.mjs check --strict "$@" 2>&1)"
# 0 is green. Only 1 (a gate or a warning) is this hook's to report: a usage or config
# error (2) is shown by the SessionStart hook and the pre-push gate.
[ $? -eq 1 ] || exit 0

OWED="$(printf '%s\n' "$OUT" | grep -E '^(✗|⚠)' | grep -vF -- '--strict:' || true)"
[ -z "$OWED" ] && exit 0
# Said once per session for the same findings: a doc left as it is on purpose must not nag.
SIG="$(printf '%s' "$OWED" | cksum)"
[ "$SIG" = "$(cat "$STATE/.stop-told" 2>/dev/null || true)" ] && exit 0
mkdir -p "$STATE" 2>/dev/null && printf '%s' "$SIG" > "$STATE/.stop-told"

{
  echo "kb: the KB owes consolidation for this session's work (said once for these findings):"
  printf '%s\n' "$OWED"
  echo "Fix each failed gate. For each 'drift' doc: read it against the files named, correct what is"
  echo "no longer true; if all of it is still true, set its 'updated:' to today's date. Then run"
  echo "the same check as this hook (plain 'check' cannot see drift):"
  echo "  node tools/kb/bin/kb.mjs check --strict $*"
  echo "If the user asked you to leave the KB alone, tell them what is owed instead."
} >&2
exit 2
