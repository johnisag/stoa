// generators/impact-map.mjs — concept-ownership registry → impact map.
// INVARIANTS (gen and check alike): home exists; anchor resolves to a heading;
// no duplicate concept/alias/home; no competing H1/H2 definition outside the home.

import fs from 'node:fs';
import path from 'node:path';
import { codePointCompare, abs, docsFiles, GateError, sourceFingerprint } from '../core.mjs';
import { blankFences } from '../markdown.mjs';
import { parseYaml } from '../yaml.mjs';

function slugify(heading) {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function headingsOf(src) {
  const h = { all: [], h12: [] };
  for (const line of blankFences(src)) {
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      const text = m[2].trim();
      h.all.push(text);
      if (m[1].length <= 2) h.h12.push(text);
    }
  }
  return h;
}

const isText = (v) => typeof v === 'string' && v.trim() !== '';

/** The registry's entries, or the reasons it is malformed (each one a finding). */
function readRegistry(cfg) {
  const regPath = abs(cfg, cfg.conceptRegistry);
  if (!fs.existsSync(regPath)) return { problems: [`concept registry not found: ${cfg.conceptRegistry}`], concepts: [] };
  const reg = parseYaml(fs.readFileSync(regPath, 'utf8'), cfg.conceptRegistry);
  const where = cfg.conceptRegistry;
  if (reg === null || typeof reg !== 'object' || Array.isArray(reg)) {
    return { problems: [`${where}: must be a mapping holding one key, 'concepts:' (a list)`], concepts: [] };
  }
  const problems = Object.keys(reg)
    .filter((k) => k !== 'concepts')
    .map((k) => `${where}: unknown top-level key '${k}' — the registry holds one key, 'concepts:' (a list)`);
  const list = reg.concepts ?? [];
  if (!Array.isArray(list)) return { problems: [...problems, `${where}: 'concepts:' must be a list of entries ('- concept: …')`], concepts: [] };
  const concepts = [];
  list.forEach((c, i) => {
    const at = `${where}: entry ${i + 1}`;
    if (c === null || typeof c !== 'object' || Array.isArray(c)) return problems.push(`${at} must be a mapping with 'concept' and 'home'`);
    const bad = [];
    if (!isText(c.concept)) bad.push(`'concept' must be text`);
    if (!isText(c.home)) bad.push(`'home' must be a repo-relative path`);
    const aliases = c.aliases ?? [];
    if (!Array.isArray(aliases) || !aliases.every(isText)) bad.push(`'aliases' must be a list of text, e.g. aliases: [backoff]`);
    if (bad.length) return problems.push(`${at}${isText(c.concept) ? ` ('${c.concept}')` : ''}: ${bad.join('; ')}`);
    concepts.push({ concept: c.concept, home: c.home, aliases });
  });
  return { problems, concepts };
}

export function genImpactMap(cfg) {
  const outPath = path.posix.join(cfg.genDir, 'impact-map.md');
  return {
    outPath,
    render() {
      const { problems, concepts } = readRegistry(cfg);

      // --- invariants: duplicates ------------------------------------------
      const seenNames = new Map();
      const seenHomes = new Map();
      for (const c of concepts) {
        for (const n of [c.concept, ...c.aliases].map((x) => x.toLowerCase())) {
          if (seenNames.has(n)) problems.push(`${cfg.conceptRegistry}: duplicate concept/alias '${n}' (also in '${seenNames.get(n)}')`);
          else seenNames.set(n, c.concept);
        }
        if (seenHomes.has(c.home)) problems.push(`${cfg.conceptRegistry}: duplicate home '${c.home}' ('${c.concept}' and '${seenHomes.get(c.home)}')`);
        else seenHomes.set(c.home, c.concept);
      }

      // --- invariants: homes resolve; competing H1/H2 scan -------------------
      const corpus = docsFiles(cfg);
      const contents = new Map(corpus.map((f) => [f, fs.readFileSync(abs(cfg, f), 'utf8')]));
      const h12 = new Map([...contents].map(([f, src]) => [f, headingsOf(src).h12.map((h) => h.toLowerCase())]));

      for (const c of concepts) {
        const [homeFile, anchor] = c.home.split('#');
        if (!contents.has(homeFile)) {
          problems.push(`${cfg.conceptRegistry}: home '${homeFile}' for '${c.concept}' is not a tracked doc (homes are repo-relative, e.g. ${cfg.docsRoot}/specs/x.md#heading)`);
          continue;
        }
        if (anchor && !headingsOf(contents.get(homeFile)).all.some((h) => slugify(h) === anchor)) {
          problems.push(`${cfg.conceptRegistry}: anchor '#${anchor}' for '${c.concept}' resolves to no heading in ${homeFile}`);
        }
        const nameLower = c.concept.toLowerCase();
        for (const [f, heads] of h12) {
          if (f !== homeFile && heads.includes(nameLower)) {
            problems.push(`single-home violation: '${c.concept}' is an H1/H2 heading in ${f} but its home is ${homeFile}`);
          }
        }
      }
      if (problems.length) throw new GateError(problems[0], problems);

      // --- blast radius ------------------------------------------------------
      const rows = concepts.map((c) => {
        const needles = [c.concept, ...c.aliases].map((n) => n.toLowerCase());
        let count = 0;
        for (const [, src] of contents) {
          const lower = src.toLowerCase();
          if (needles.some((n) => lower.includes(n))) count++;
        }
        return { concept: c.concept, home: c.home, count };
      });
      rows.sort((a, b) => b.count - a.count || codePointCompare(a.concept, b.concept));

      const fp = sourceFingerprint(cfg, [cfg.conceptRegistry]);
      const lines = [
        '# Concept impact map',
        '',
        `<!-- Generated by kb (impact-map). Built, not committed. source-sha256: ${fp} (${cfg.conceptRegistry}) -->`,
        '',
        '> One canonical home per concept, ranked by blast radius (docs referencing the concept or an alias).',
        '',
        '| Concept | Home | Blast radius |',
        '| --- | --- | --- |',
      ];
      for (const r of rows) lines.push(`| ${r.concept} | ${r.home} | ${r.count} doc(s) |`);
      if (rows.length === 0) lines.push('| — | _no concepts registered yet_ | |');
      return lines.join('\n');
    },
  };
}
