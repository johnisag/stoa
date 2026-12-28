// markdown.mjs — the Markdown reading every gate and index shares: which lines are code,
// and which link targets a doc holds. One reading, so the links gate, xref-map, impact-map
// and find never disagree about what is a link or a heading.

/**
 * The lines of `src` with every fenced code block blanked (kept as empty lines, so line
 * numbers hold). A fence closes only on the same character, at least as long, with no info
 * string; a fence that never closes is kept, so a mismatch errs toward checking (fail closed).
 * Splits on \r?\n: in a CRLF checkout a trailing \r would hide every fence.
 */
export function blankFences(src) {
  const out = [];
  let fence = null; // the opening run while inside a fenced block
  let held = []; // its lines: blanked once it closes, kept if it never does
  for (const line of src.split(/\r?\n/)) {
    const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      held.push(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) {
        out.push(...held.map(() => ''));
        fence = null;
        held = [];
      }
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      fence = m[1];
      held = [line];
    } else out.push(line);
  }
  return [...out, ...held];
}

/** `src` without code: fenced blocks blanked, and inline code spans (a run of N backticks up to the next run of exactly N) removed. */
export function withoutCode(src) {
  return blankFences(src)
    .join('\n')
    .replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, '');
}

// [text](target), and a reference definition `[label]: target` at the start of a line
// (not a footnote `[^1]: text`).
const INLINE_RE = /\[[^\]]*\]\(([^)]+)\)/g;
const REFERENCE_RE = /^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*(<[^>]*>|\S+)/gm;

/** Every link target a doc holds outside code, as written (title stripped, `<…>` unwrapped). */
export function linkTargets(src) {
  const text = withoutCode(src);
  const targets = [];
  for (const m of text.matchAll(INLINE_RE)) targets.push(m[1].replace(/\s+"[^"]*"$/, ''));
  for (const m of text.matchAll(REFERENCE_RE)) targets.push(m[1].replace(/^<|>$/g, ''));
  return targets;
}

/** A target that leaves the repository: a URL scheme (http:, mailto:), protocol-relative, or a pure anchor. */
export function isExternal(target) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target);
}
