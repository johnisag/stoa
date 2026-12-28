// find.mjs — `kb find <words…>`: which KB docs hold these words, best first.
// A deterministic lookup over the typed sources (never _gen/). Words are case- and
// accent-folded, common and short words dropped, and an -ing, -ed, -es or -s ending cut,
// so "routing" also finds "routes". A word matches at the start of a word in a doc's
// title or body; frontmatter is not searched, and a `# line` inside a code block is body,
// not a heading.
// Rank: the summed rarity of the words a doc holds (a word few docs hold counts more),
// then current before superseded, then hits in the title, the headings and the body;
// ties by path. Prints pointers, never content.

import fs from 'node:fs';
import { abs, codePointCompare, docsFiles, normalizeStatus, parseFrontmatter, UsageError } from './core.mjs';
import { blankFences } from './markdown.mjs';

const COMMON = new Set('the and for with what which who how are was were has have that this these those from about into does can not you your'.split(' '));
const ENDINGS = ['ing', 'ed', 'es', 's'];

const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Cut the first ending that leaves at least four letters ("files" → "file", "routing" → "rout"). */
function stem(w) {
  for (const e of ENDINGS) if (w.endsWith(e) && w.length - e.length >= 4) return w.slice(0, -e.length);
  return w;
}

/** The telling words of a query: folded, 3+ letters, not common, endings cut. */
export function queryTerms(query) {
  const words = fold(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3 && !COMMON.has(w));
  return [...new Set(words.map(stem))];
}

const count = (re, text) => (text.match(re) ?? []).length;

function readDoc(cfg, file) {
  const src = fs.readFileSync(abs(cfg, file), 'utf8').replace(/\r\n/g, '\n');
  let fm = null;
  let body = src;
  try {
    ({ fm, body } = parseFrontmatter(src, file));
  } catch {
    /* unparseable frontmatter (the frontmatter gate reports it) — search the raw text */
  }
  const all = src.split('\n');
  const lines = body.split('\n');
  const heads = blankFences(body).filter((l) => /^#{1,6}\s/.test(l));
  const h1 = heads.find((l) => l.startsWith('# '));
  const title = String(fm?.title ?? (h1 ? h1.slice(2) : file));
  const sup = fm?.superseded_by;
  return {
    file,
    title,
    // A hit in the title alone points at the frontmatter title line.
    titleLine: (fm && all.findIndex((l) => l.startsWith('title:')) + 1) || 1,
    offset: all.length - lines.length,
    lines: lines.map(fold),
    titleF: fold(title),
    headingsF: fold(heads.join('\n')),
    textF: fold(`${title}\n${body}`),
    type: fm?.type ?? '?',
    status: fm?.status === undefined || fm?.status === null ? '' : normalizeStatus(fm.status),
    supersededBy: sup === undefined || sup === null ? [] : [sup].flat().map(String),
  };
}

export function find(cfg, query, limit) {
  const terms = queryTerms(query);
  if (!terms.length) throw new UsageError(`nothing to search for in '${query}' — give words of 3+ letters that are not common ones`);
  // Terms are letters and digits only (queryTerms splits on everything else): no escaping needed.
  const res = terms.map((t) => new RegExp(`(?<![\\p{L}\\p{N}])${t}`, 'gu'));
  const docs = docsFiles(cfg).map((f) => readDoc(cfg, f));
  const counts = docs.map((d) => res.map((re) => count(re, d.textF)));
  // A word's rarity: log(1 + N / (1 + number of docs holding it)).
  const weight = res.map((_, i) => Math.log(1 + docs.length / (1 + counts.filter((c) => c[i] > 0).length)));
  const hits = [];
  docs.forEach((d, k) => {
    const held = res.map((_, i) => counts[k][i] > 0);
    if (!held.some(Boolean)) return;
    const sum = (f) => res.reduce((n, re, i) => n + (held[i] ? f(re, i) : 0), 0);
    const first = d.lines.findIndex((l) => res.some((re) => count(re, l)));
    hits.push({
      ...d,
      matched: held.filter(Boolean).length,
      missing: terms.filter((_, i) => !held[i]),
      score: sum((_, i) => weight[i]),
      inTitle: sum((re) => count(re, d.titleF)),
      inHeadings: sum((re) => count(re, d.headingsF)),
      inBody: sum((_, i) => counts[k][i]),
      line: first === -1 ? d.titleLine : d.offset + first + 1,
    });
  });
  const old = (h) => (h.status === 'superseded' ? 1 : 0);
  hits.sort(
    (a, b) =>
      b.score - a.score ||
      old(a) - old(b) ||
      b.inTitle - a.inTitle ||
      b.inHeadings - a.inHeadings ||
      b.inBody - a.inBody ||
      codePointCompare(a.file, b.file),
  );
  if (!hits.length) {
    console.log(`no KB doc holds: ${terms.join(', ')}`);
    return;
  }
  for (const h of hits.slice(0, limit)) {
    const life = h.status === 'superseded' && h.supersededBy.length ? `superseded → ${h.supersededBy.join(', ')}` : h.status;
    const lacks = h.missing.length ? `  (lacks: ${h.missing.join(', ')})` : '';
    console.log(`${h.matched}/${terms.length}  ${h.file}:${h.line}  ${h.title}  [${[h.type, life].filter(Boolean).join(', ')}]${lacks}`);
  }
  if (hits.length > limit) console.log(`… ${hits.length - limit} more (raise -n)`);
}
