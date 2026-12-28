#!/usr/bin/env bash
# kb SessionStart hook — rebuild the local KB indexes, then orient the agent with
# POINTERS ONLY (never inlined docs: pasting a doc into context promotes it to accidental truth).
set -uo pipefail

# Git and Claude Code run hooks in a non-interactive shell, where a version manager (nvm, fnm,
# Volta) may not have put node on PATH: look where they keep it. The last found wins.
if ! command -v node >/dev/null 2>&1; then
  for d in /usr/local/bin /opt/homebrew/bin "${HOME:-}/.volta/bin" "${HOME:-}"/.local/share/fnm/node-versions/*/installation/bin \
    "${HOME:-}"/Library/Application\ Support/fnm/node-versions/*/installation/bin "${HOME:-}"/.nvm/versions/node/*/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH"
  done
  export PATH
fi

INPUT=""
[ -t 0 ] || INPUT="$(cat 2>/dev/null || true)"

ROOT="${CLAUDE_PROJECT_DIR:-}"
[ -z "$ROOT" ] && ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" 2>/dev/null || true

# Setup the project needs before kb-kit can run (e.g. `npm ci`) goes in .claude/hooks/kb-setup.sh.
# That file is yours: kb-kit never writes or checks it. mkb-setup.sh, its name until 0.4, runs too.
for f in .claude/hooks/kb-setup.sh .claude/hooks/mkb-setup.sh; do
  [ -f "$f" ] && bash "$f" >/dev/null 2>&1
done

# Indexes under KB_DOCS_ROOT/_gen are built, not committed — rebuild them for this session.
KB_COMMAND gen >/dev/null 2>&1 || echo "kb: 'gen' failed — run 'KB_COMMAND check' to see why"

# For the Stop hook: where this session starts — HEAD and the working tree as they are — and
# nothing told yet. A resumed or compacted session is the same session and keeps its start.
STATE="KB_DOCS_ROOT/_gen"
mkdir -p "$STATE" 2>/dev/null
SOURCE="$(printf '%s' "$INPUT" | sed -n 's/.*"source"[[:space:]]*:[[:space:]]*"\([a-z]*\)".*/\1/p' | head -1)"
case "$SOURCE" in resume | compact) [ -f "$STATE/.session-base" ] && KEEP=1 ;; esac
if [ -z "${KEEP:-}" ]; then
  git rev-parse -q --verify HEAD > "$STATE/.session-base" 2>/dev/null || rm -f "$STATE/.session-base"
  { git rev-parse -q --verify HEAD; git status --porcelain=v1 -uall; git diff HEAD --binary
    git ls-files -z --others --exclude-standard | xargs -0 git hash-object --; } 2>/dev/null | cksum > "$STATE/.session-tree"
  rm -f "$STATE/.stop-told"
fi

CTX="# Session start — KB pointers (kb)\n"
CTX="${CTX}\n- \`KB_DOCS_ROOT/README.md\` — KB front door"
CTX="${CTX}\n- \`KB_DOCS_ROOT/runbooks/consolidation.md\` — edit a source → gen → check"
CTX="${CTX}\n- \`KB_COMMAND find <words>\` — the KB docs holding those words, best first; read a doc before relying on it"
CTX="${CTX}\n- \`KB_DOCS_ROOT/_gen/status-index.md\` — status, newest first (built, not committed). Newest notes:"
# The newest three, in the index's order (date and time), not by file name.
for p in $(grep -oE '\]\(\.\./status/[^)]+\)' "KB_DOCS_ROOT/_gen/status-index.md" 2>/dev/null | head -3 | sed -E 's#^\]\(\.\./##; s#\)$##'); do
  CTX="${CTX}\n  - \`KB_DOCS_ROOT/${p}\`"
done

# Freshest deliberate handoff (agent_handoff: true), by FILENAME DATE (never mtime).
HANDOFF="$(grep -rlE '^agent_handoff:[[:space:]]*true' "KB_DOCS_ROOT/sessions" 2>/dev/null \
  | while IFS= read -r p; do
      d="$(printf '%s' "${p##*/}" | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}' | head -1)"
      printf '%s\t%s\n' "${d:-0000-00-00}" "$p"
    done | sort -r | head -1 | cut -f2-)"
[ -n "${HANDOFF:-}" ] && CTX="${CTX}\n- \`${HANDOFF}\` — freshest typed handoff"

# Unproven claims: docs that still carry *(TBC)* markers, the three with the most marker
# lines first. Skipped: status notes (append-only) and a marker right after a backtick,
# as in `*(TBC)*`, which mentions the convention rather than making a claim.
TBC="$(grep -rcE --include='*.md' --include='*.mdx' --exclude-dir=_gen --exclude-dir=status \
  '(^|[^`])\*\(TBC\)\*' "KB_DOCS_ROOT" 2>/dev/null | grep -v ':0$' | LC_ALL=C sort -t: -k2,2nr -k1,1)"
if [ -n "$TBC" ]; then
  CTX="${CTX}\n- Open \`*(TBC)*\` claims in $(printf '%s\n' "$TBC" | wc -l | tr -d ' ') doc(s), most first — verify before relying on them:"
  while IFS= read -r line; do CTX="${CTX}\n  - \`${line%:*}\` (${line##*:})"; done <<< "$(printf '%s\n' "$TBC" | head -3)"
fi

# KB sources written but never committed: no other clone and no teammate sees them.
UNCOMMITTED="$(git status --porcelain --untracked-files=all -- "KB_DOCS_ROOT" 2>/dev/null | wc -l | tr -d ' ')"
[ "${UNCOMMITTED:-0}" -gt 0 ] && CTX="${CTX}\n- ${UNCOMMITTED} KB file(s) under \`KB_DOCS_ROOT/\` changed and not committed — the team does not see them until they are"

CTX="${CTX}\n- \`.claude/skills/karpathy-guidelines/SKILL.md\` — working style: think first, simplest change, surgical edits, verifiable goals"
CTX="${CTX}\n\n**Guardrails:** edit sources, never \`KB_DOCS_ROOT/_gen/\`; run \`KB_COMMAND check\` after KB edits; status notes are append-only."
CTX="${CTX}\n**Before you finish a task** that made a decision, changed the project's status or changed what a doc describes: record it (\`.claude/skills/kb-consolidate/SKILL.md\`). The Stop hook names failed gates and drifted docs once; it cannot see a decision nobody wrote down."

printf '%b\n' "$CTX"
exit 0
