// status.mjs — `kb status add`: the consolidation write path. Does NOT auto-run
// gen (the loop stays explicit — the kb-consolidate skill teaches the three steps).

import fs from 'node:fs';
import path from 'node:path';
import { abs, todayISO, UsageError } from './core.mjs';

// The file name is a handle, not the headline: the full text lives in the note's
// title/H1, so the SLUG keeps the first four words that tell something (skipping
// words like "the" and "with"), within 40 characters: "Ingested the LangGraph course
// with 4 patterns" → "2026-11-30-ingested-langgraph-course-4.md".
const SLUG_WORDS = 4;
const SLUG_MAX = 40;
const SKIP = new Set('a an the and or of to in on at for with from into by is are was were as'.split(' '));

function slugify(headline) {
  let slug = headline
    .normalize('NFKD') // "Café" → "cafe", as find folds accents
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !SKIP.has(w))
    .slice(0, SLUG_WORDS)
    .join('-');
  if (slug.length > SLUG_MAX) {
    const cut = slug.lastIndexOf('-', SLUG_MAX);
    slug = slug.slice(0, cut > 0 ? cut : SLUG_MAX).replace(/-+$/, '');
  }
  return slug || 'note';
}

export function statusAdd(cfg, headline, body = '') {
  if (!headline || !headline.trim()) throw new UsageError('kb status add requires a headline');
  const date = todayISO();
  const base = `${date}-${slugify(headline)}`;
  const dir = abs(cfg, path.posix.join(cfg.docsRoot, 'status'));
  fs.mkdirSync(dir, { recursive: true });
  let name = `${base}.md`;
  for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${base}-${i}.md`;

  const escaped = headline.replace(/'/g, "''");
  const content = [
    '---',
    `title: '${escaped}'`,
    'type: status-update',
    // Date and UTC time: notes written the same day still sort newest first.
    `date: ${new Date().toISOString().slice(0, 16)}`,
    '---',
    '',
    `# ${headline}`,
    '',
    body.trim() || '_(no further detail)_',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, name), content);
  const relPath = path.posix.join(cfg.docsRoot, 'status', name);
  console.log(`✎ wrote ${relPath}`);
  console.log(`  Next: '${cfg.kbCommand} gen' rebuilds the status index, '${cfg.kbCommand} check' verifies.`);
  return relPath;
}
