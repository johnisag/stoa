// relations.mjs — the typed-relations gate: the KB's small, enforced ontology.
// vocab.json `relations` maps a frontmatter field to a target kind:
//   doc  — repo-relative path of a KB doc (must be in the corpus)
//   glob — repo-relative path or glob into the repo (must match ≥1 tracked file; stale = fail)
// A relation enters the vocab only with a consumer and a validator (vocabulary ratchet).
// `superseded_by` (when declared) also forces `status: superseded`.
// `check --since <ref>` adds drift: a doc whose glob relations (`covers`) or
// `depends_on` docs match files that changed, while the doc itself did not, gets one
// WARNING naming them (--strict promotes it). One hop at a time: once the dependent
// changes, its own dependents are flagged in turn.
// `check --drift` gives the same warning from history instead of a ref: a doc whose last
// commit is older than that of something it covers or depends on (drift already merged).
// `requireCoverage` (config, opt-in) adds coverage: a file matching it that no doc
// names by its exact path in a glob relation fails.

import { changedFiles, docsFiles, lastCommitTimes, matchesGlob, normalizeStatus, safeFrontmatter, trackedFiles, UsageError } from './core.mjs';
import { loadVocab } from './frontmatter.mjs';

function declaredRelations(cfg, vocab) {
  const rels = Object.entries(vocab.relations ?? {}).filter(([k]) => !k.startsWith('_'));
  for (const [k, kind] of rels) {
    if (kind !== 'doc' && kind !== 'glob') throw new UsageError(`${cfg.vocab}: relation '${k}' has unknown kind '${kind}' (doc | glob)`);
  }
  return rels;
}

function valuesOf(fm, key) {
  const v = fm[key];
  if (v === undefined || v === null) return [];
  return (Array.isArray(v) ? v : [v]).map(String);
}

export function checkRelations(cfg, report) {
  const rels = declaredRelations(cfg, loadVocab(cfg));
  if (!rels.length) {
    report.ok('relations: none declared in vocab');
    return true;
  }
  const docs = docsFiles(cfg);
  const docSet = new Set(docs);
  const tracked = trackedFiles(cfg, '.');
  const enforceSuperseded = rels.some(([k]) => k === 'superseded_by');
  let bad = 0;
  for (const file of docs) {
    const fm = safeFrontmatter(cfg, file);
    if (!fm) continue;
    for (const [key, kind] of rels) {
      for (const v of valuesOf(fm, key)) {
        if (kind === 'doc' && !docSet.has(v)) {
          bad++;
          report.fail(`${file}: ${key} → '${v}' is not a KB doc (use a repo-relative path such as ${cfg.docsRoot}/decisions/x.md)`);
        } else if (kind === 'glob' && !tracked.some((f) => matchesGlob(v, f))) {
          bad++;
          const why = /^\.\.?\//.test(v)
            ? `${key} paths are repo-relative, not relative to the doc`
            : /,\s/.test(v)
              ? `several paths need a list: ${key}: [${v}]`
              : 'stale path?';
          report.fail(`${file}: ${key} → '${v}' matches no tracked file — ${why}`);
        }
      }
    }
    if (enforceSuperseded && valuesOf(fm, 'superseded_by').length && normalizeStatus(fm.status) !== 'superseded') {
      bad++;
      report.fail(`${file}: has superseded_by but status is '${fm.status ?? ''}' — set status: superseded`);
    }
  }
  if (bad === 0) report.ok(`relations: ${docs.length} file(s) checked (${rels.map(([k]) => k).join(', ')})`);
  return bad === 0;
}

/**
 * Opt-in (`requireCoverage` in kb.config.json): every file matching one of those
 * globs must be named, by its exact path, in some doc's glob relation (`covers`) —
 * e.g. no ingested notebook without a KB doc that took it in. A glob or directory in
 * `covers` does not count here: it would also cover material added later that nobody
 * took in.
 */
export function checkCoverage(cfg, report) {
  if (!cfg.requireCoverage.length) return;
  const keys = declaredRelations(cfg, loadVocab(cfg))
    .filter(([, kind]) => kind === 'glob')
    .map(([k]) => k);
  if (!keys.length) {
    throw new UsageError(`${cfg.configPath}: 'requireCoverage' is set, but ${cfg.vocab} declares no glob relation (such as covers) for a doc to name files in`);
  }
  const named = new Set(
    docsFiles(cfg).flatMap((f) => {
      const fm = safeFrontmatter(cfg, f);
      return fm ? keys.flatMap((k) => valuesOf(fm, k)) : [];
    }),
  );
  const files = trackedFiles(cfg, '.');
  for (const g of cfg.requireCoverage) {
    if (!files.some((f) => matchesGlob(g, f))) report.warn(`coverage: requireCoverage glob '${g}' matches no file — a typo here turns the gate off`);
  }
  const required = files.filter((f) => cfg.requireCoverage.some((g) => matchesGlob(g, f)));
  const uncovered = required.filter((f) => !named.has(f));
  for (const f of uncovered) {
    report.fail(`coverage: ${f} is named in no KB doc's covers: — take it in (kb-ingest skill), then list it by its exact path in the covers: of the doc that took it in`);
  }
  if (!uncovered.length) report.ok(`coverage: ${required.length} file(s) matching requireCoverage, each named in a doc's covers`);
}

/** The relations drift follows: what a doc covers (glob relations) and the docs it depends on. */
function driftKeys(cfg) {
  return declaredRelations(cfg, loadVocab(cfg))
    .filter(([k, kind]) => kind === 'glob' || k === 'depends_on')
    .map(([k]) => k);
}

/** Warn once per doc whose covered code or depends_on docs changed while the doc itself did not. */
export function checkRelationDrift(cfg, report, since) {
  const keys = driftKeys(cfg);
  if (!keys.length) return;
  const changed = changedFiles(cfg, since);
  if (changed === null) {
    report.warn(`drift: cannot diff against '${since}' — drift check skipped`);
    return;
  }
  const changedSet = new Set(changed);
  let drift = 0;
  for (const file of docsFiles(cfg)) {
    const fm = safeFrontmatter(cfg, file);
    if (!fm || changedSet.has(file)) continue;
    const targets = keys.flatMap((k) => valuesOf(fm, k));
    const hits = changed.filter((c) => targets.some((g) => matchesGlob(g, c)));
    if (hits.length) {
      drift++;
      const shown = hits.slice(0, 3).join(', ') + (hits.length > 3 ? ', …' : '');
      report.warn(
        `drift: ${file} — ${hits.length} file(s) it covers or depends on changed since ${since} (${shown}) but the doc did not; review it, then update it (for a spec, bump 'updated:')`,
      );
    }
  }
  if (drift === 0) report.ok(`drift: none since ${since} (${changed.length} changed file(s); ${keys.join(', ')})`);
}

/**
 * `check --drift`: drift that was already merged. Warn once per doc when a file it covers,
 * or a doc it depends on, has a newer last commit than the doc's own. Committed history
 * only: work in progress is what `--since` sees.
 */
export function checkDriftDebt(cfg, report) {
  const keys = driftKeys(cfg);
  if (!keys.length) return;
  const times = lastCommitTimes(cfg);
  if (times === null) {
    report.warn('drift: no git history to compare (not a git repo, no commits, or a shallow clone: in CI set fetch-depth: 0) — --drift skipped');
    return;
  }
  const committed = [...times.keys()].sort();
  let drift = 0;
  for (const file of docsFiles(cfg)) {
    const fm = safeFrontmatter(cfg, file);
    const own = times.get(file);
    if (!fm || own === undefined) continue; // a doc not committed yet is newer than everything
    const targets = keys.flatMap((k) => valuesOf(fm, k));
    const hits = committed.filter((c) => c !== file && times.get(c) > own && targets.some((g) => matchesGlob(g, c)));
    if (hits.length) {
      drift++;
      const shown = hits.slice(0, 3).join(', ') + (hits.length > 3 ? ', …' : '');
      report.warn(
        `drift: ${file} — ${hits.length} file(s) it covers or depends on were committed after it (${shown}); review it, then update it (for a spec, bump 'updated:')`,
      );
    }
  }
  if (drift === 0) report.ok(`drift: no doc is older than what it covers or depends on (${keys.join(', ')})`);
}
