// frontmatter.mjs — Part A gate: typed vocab + per-type required fields + baseline ratchet.

import fs from 'node:fs';
import { codePointCompare, abs, docsFiles, normalizeStatus, parseFrontmatter, UsageError } from './core.mjs';

export function loadVocab(cfg) {
  const p = abs(cfg, cfg.vocab);
  if (!fs.existsSync(p)) throw new UsageError(`vocab file not found: ${cfg.vocab} — run '${cfg.kbCommand} init'`);
  let v;
  try {
    v = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    throw new UsageError(`${cfg.vocab}: invalid JSON — ${e.message}`);
  }
  for (const key of ['types', 'status_lifecycle', 'visibility']) {
    if (!Array.isArray(v[key])) throw new UsageError(`${cfg.vocab}: missing/invalid '${key}' array`);
  }
  v.type_schemas = v.type_schemas ?? {};
  return v;
}

/** Baseline shape: { "path": ["field", ...] }. Missing file = empty (day-one adoption). */
export function loadBaseline(cfg) {
  const p = abs(cfg, cfg.baseline);
  if (!fs.existsSync(p)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return raw.grandfathered ?? {};
  } catch (e) {
    throw new UsageError(`${cfg.baseline}: invalid JSON — ${e.message}`);
  }
}

// visibility is optional: required nowhere, validated against the vocab when present.
const UNIVERSAL_REQUIRED = ['title', 'type'];

/**
 * Validate the corpus. Returns { violations: [{file, field, message}] } where
 * `field` is set for ratchetable (file,field) gaps and null for hard errors
 * (bad type / bad status) which are never baselined.
 */
export function scanFrontmatter(cfg, vocab) {
  const violations = [];
  for (const file of docsFiles(cfg)) {
    const src = fs.readFileSync(abs(cfg, file), 'utf8');
    let parsed;
    try {
      parsed = parseFrontmatter(src, file);
    } catch (e) {
      violations.push({ file, field: null, message: e.message });
      continue;
    }
    const { fm } = parsed;
    if (!fm) {
      violations.push({ file, field: null, message: 'missing YAML frontmatter' });
      continue;
    }
    for (const req of UNIVERSAL_REQUIRED) {
      if (fm[req] === undefined || fm[req] === null || fm[req] === '') {
        violations.push({ file, field: req, message: `missing universal field '${req}'` });
      }
    }
    if (fm.type !== undefined && fm.type !== null && !vocab.types.includes(String(fm.type))) {
      violations.push({ file, field: null, message: `type '${fm.type}' not in vocab — use one of: ${vocab.types.join(', ')}, or add it to ${cfg.vocab}` });
    }
    if (fm.visibility !== undefined && fm.visibility !== null && !vocab.visibility.includes(String(fm.visibility))) {
      violations.push({ file, field: null, message: `visibility '${fm.visibility}' not in vocab — use one of: ${vocab.visibility.join(', ')}` });
    }
    if (fm.status !== undefined && fm.status !== null) {
      const norm = normalizeStatus(fm.status);
      if (!vocab.status_lifecycle.includes(norm)) {
        violations.push({ file, field: null, message: `status '${fm.status}' (normalised '${norm}') not in lifecycle — use one of: ${vocab.status_lifecycle.join(', ')}` });
      }
    }
    const schema = vocab.type_schemas[String(fm.type)] ?? [];
    for (const field of schema) {
      if (fm[field] === undefined || fm[field] === null || fm[field] === '') {
        violations.push({ file, field, message: `type '${fm.type}' requires '${field}'` });
      }
    }
  }
  return violations;
}

/** The gate: violations minus baselined (file,field) pairs. */
export function checkFrontmatter(cfg, report) {
  const vocab = loadVocab(cfg);
  const baseline = loadBaseline(cfg);
  const violations = scanFrontmatter(cfg, vocab);
  let live = 0;
  for (const v of violations) {
    const grandfathered = v.field !== null && Array.isArray(baseline[v.file]) && baseline[v.file].includes(v.field);
    if (grandfathered) continue;
    live++;
    report.fail(`${v.file}: ${v.message}`);
  }
  const total = docsFiles(cfg).length;
  if (live === 0) report.ok(`frontmatter: ${total} file(s) checked`);
  return live === 0;
}

/** `kb baseline update` — the ONLY writer of the baseline file. */
export function updateBaseline(cfg) {
  const vocab = loadVocab(cfg);
  const violations = scanFrontmatter(cfg, vocab);
  const grandfathered = {};
  let hard = 0;
  for (const v of violations) {
    if (v.field === null) {
      hard++;
      console.error(`✗ NOT baselineable (fix it): ${v.file}: ${v.message}`);
      continue;
    }
    (grandfathered[v.file] ??= []).push(v.field);
  }
  for (const k of Object.keys(grandfathered)) grandfathered[k].sort();
  const sorted = Object.fromEntries(Object.entries(grandfathered).sort(([a], [b]) => codePointCompare(a, b)));
  fs.writeFileSync(
    abs(cfg, cfg.baseline),
    JSON.stringify({ $comment: 'Grandfathered frontmatter gaps — regenerate ONLY via `kb baseline update`.', grandfathered: sorted }, null, 2) + '\n',
  );
  console.log(`✎ wrote ${cfg.baseline} (${Object.keys(sorted).length} file(s) grandfathered)`);
  return hard === 0;
}
