// generators/index.mjs — the projection registry and the shared runner. Every
// generator: read typed sources → validate invariants (always) → deterministic
// render → write under <docsRoot>/_gen. Generated files are BUILT, never
// committed (init ignores _gen/), so there is no drift to check: `check` runs
// the invariants in memory, `gen` writes.

import fs from 'node:fs';
import path from 'node:path';
import { abs, GateError, normalizeOutput, RETIRED_PROJECTIONS, UsageError } from '../core.mjs';
import { YamlError } from '../yaml.mjs';
import { genStatusIndex } from './status-index.mjs';
import { genIdRegistry } from './id-registry.mjs';
import { genXrefMap } from './xref-map.mjs';
import { genImpactMap } from './impact-map.mjs';
import { genSessionsIndex } from './sessions-index.mjs';

// name -> (cfg) => { outPath, render() }
export const PROJECTIONS = {
  'status-index': genStatusIndex,
  'id-registry': genIdRegistry,
  'xref-map': genXrefMap,
  'impact-map': genImpactMap,
  'sessions-index': genSessionsIndex,
};

export function enabledProjections(cfg) {
  const known = Object.keys(PROJECTIONS);
  const unknown = cfg.projections.filter((p) => !PROJECTIONS[p]);
  if (unknown.length) {
    const hint = unknown
      .filter((p) => RETIRED_PROJECTIONS.has(p))
      .map((p) => ` — ${RETIRED_PROJECTIONS.get(p)}; remove it, or run '${cfg.kbCommand} init --force'`)
      .join('');
    throw new UsageError(`${cfg.configName}: unknown projection(s): ${unknown.join(', ')} (known: ${known.join(', ')})${hint}`);
  }
  return cfg.projections.slice();
}

/** Render one projection (invariant violations throw GateError) and write it when `write` is set. */
export function runGenerator(cfg, name, { write = true, report }) {
  const def = PROJECTIONS[name](cfg);
  const next = normalizeOutput(def.render());
  if (!write) {
    report.ok(`${name}: invariants hold`);
    return;
  }
  const outAbs = abs(cfg, def.outPath);
  const current = fs.existsSync(outAbs) ? fs.readFileSync(outAbs, 'utf8') : '';
  if (next === current) {
    report.ok(`${name}: up to date (${def.outPath})`);
    return;
  }
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, next);
  report.info(`✎ ${name}: wrote ${def.outPath}`);
}

/**
 * Run the enabled projections (or just `only`). Report all, fail once: an
 * invariant violation (GateError) or a malformed typed SOURCE (YamlError in
 * concepts.yaml — corpus state, hence a gate failure) is
 * reported and the remaining projections still run. Returns false on any failure.
 */
export function runProjections(cfg, report, { write, only } = {}) {
  const names = only ? [only] : enabledProjections(cfg);
  let ok = true;
  for (const name of names) {
    try {
      runGenerator(cfg, name, { write, report });
    } catch (e) {
      if (e instanceof GateError || e instanceof YamlError) {
        for (const f of e.findings ?? [e.message]) report.fail(f);
        ok = false;
      } else throw e;
    }
  }
  return ok;
}
