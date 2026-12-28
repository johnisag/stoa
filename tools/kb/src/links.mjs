// links.mjs — link-integrity gate: every relative markdown link under docsRoot resolves
// to a file that a fresh clone has (tracked, or new and not ignored).

import fs from 'node:fs';
import path from 'node:path';
import { abs, docsFiles, trackedFiles } from './core.mjs';
import { isExternal, linkTargets } from './markdown.mjs';

/** Resolve a doc's link target to a path from the project root; null for an external link or a pure anchor. */
export function resolveLink(file, target) {
  if (isExternal(target)) return null;
  const hashIdx = target.indexOf('#');
  const bare = hashIdx === -1 ? target : target.slice(0, hashIdx);
  if (bare === '') return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), decodeURIComponent(bare)));
}

export function checkLinks(cfg, report) {
  const files = docsFiles(cfg);
  // What a fresh clone has: files git tracks or would add, and the directories holding them.
  // A file that exists only here (ignored, such as the built _gen/) is a broken link elsewhere.
  const present = new Set(['.', ...trackedFiles(cfg, '.')]);
  for (const f of [...present]) for (let d = path.posix.dirname(f); d !== '.'; d = path.posix.dirname(d)) present.add(d);
  const gen = cfg.genDir + '/';
  let broken = 0;
  for (const file of files) {
    for (const target of linkTargets(fs.readFileSync(abs(cfg, file), 'utf8'))) {
      let resolved;
      try {
        resolved = resolveLink(file, target);
      } catch {
        broken++;
        report.fail(`${file}: broken link — malformed percent-encoding → ${target}`);
        continue;
      }
      if (resolved === null) continue;
      // Outside the project root (a project below the git root): only the file system can tell.
      const found = resolved.startsWith('../') ? fs.existsSync(abs(cfg, resolved)) : present.has(resolved.replace(/\/$/, ''));
      if (found) continue;
      broken++;
      if (resolved === cfg.genDir || resolved.startsWith(gen)) {
        report.fail(`${file}: link into ${gen} → ${target} — it is built, not committed, so a fresh clone lacks it; name the path in backticks instead`);
      } else report.fail(`${file}: broken link → ${target}`);
    }
  }
  if (broken === 0) report.ok(`links: ${files.length} file(s) scanned, no broken relative links`);
  return broken === 0;
}
