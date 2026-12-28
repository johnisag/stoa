#!/usr/bin/env node
// kb-kit — portable KB-V5 framework. Verbs: init, check, gen, find, status, baseline, doctor.
// Exit codes: 0 green · 1 gate/invariant failure · 2 usage/config error.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { commandKeyIn, CONFIG_NAME, configNameIn, EXIT, GateError, loadConfig, makeReporter, normalizeDocsRoot, projectAbove, readConfig, shellWord, UsageError } from '../src/core.mjs';
import { YamlError } from '../src/yaml.mjs';
import { checkFrontmatter, updateBaseline } from '../src/frontmatter.mjs';
import { checkLinks } from '../src/links.mjs';
import { checkCoverage, checkDriftDebt, checkRelationDrift, checkRelations } from '../src/relations.mjs';
import { find } from '../src/find.mjs';
import { PROJECTIONS, runProjections } from '../src/generators/index.mjs';
import { isOutsideCommand, scaffold, VENDOR_COMMAND } from '../src/scaffold.mjs';
import { statusAdd } from '../src/status.mjs';
import { doctor } from '../src/doctor.mjs';

const USAGE = `kb-kit — portable KB-V5 framework (typed sources → generated indexes → gates)

Usage:
  kb init [--docs-root <dir>] [--force]    scaffold config, vocab, dirs, hooks, skills; ends by running gen
  kb check [--since <ref>] [--drift] [--strict]
                                           run every gate read-only; report all, fail once
                                           --since: warn when a doc's 'covers' code or 'depends_on' docs changed without it
                                           --drift: warn for every doc last committed before something it covers or depends on
                                           --strict: warnings are failures (nightly maintenance)
  kb gen [<projection>]                    build the generated indexes into <docsRoot>/_gen (never committed)
  kb find <words…> [-n <count>]            list the KB docs holding these words, best first (default 10)
  kb status add "<headline>" [--body <text>]
  kb baseline update                       regenerate the frontmatter grandfathering baseline
  kb doctor                                diagnose the adoption: missing, outdated, retired or KB-V2 leftovers (exit 1)

Exit codes: 0 green · 1 gate/invariant failure · 2 usage/config error.`;

/**
 * Parse a verb's arguments against what it accepts; anything else is a usage error (exit 2),
 * so a typo never silently turns a gate off. `--flag value` and `--flag=value` both work,
 * and `--` ends the options.
 * @param {string[]} args
 * @param {Record<string, 'bool' | 'value'>} flags
 * @param {[number, number]} positionals  min and max count
 */
function parseArgs(args, flags, [min, max], usage) {
  const opts = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith('-') || a === '-') {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    const kind = flags[name];
    if (!kind) throw new UsageError(`unknown option '${name}' — usage: ${usage}`);
    if (name in opts) throw new UsageError(`${name} given twice`);
    if (kind === 'bool') {
      if (eq !== -1) throw new UsageError(`${name} takes no value`);
      opts[name] = true;
      continue;
    }
    const v = eq !== -1 ? a.slice(eq + 1) : args[++i];
    // A flag with no value is a usage error, not "flag absent" (`check --since` must not skip
    // drift), and so is a flag where its value should be (`--since --strict`).
    if (v === undefined || v === '' || (eq === -1 && (v.startsWith('--') || v in flags))) {
      throw new UsageError(`${name} needs a value${v ? ` (got '${v}')` : ''}`);
    }
    opts[name] = v;
  }
  if (pos.length < min || pos.length > max) {
    const got = pos.length ? `: ${pos.join(' ')}` : '';
    throw new UsageError(`${pos.length < min ? 'missing argument' : 'unexpected argument'}${got} — usage: ${usage}`);
  }
  return { opts, pos };
}

async function main() {
  const args = process.argv.slice(2);
  const verb = args.shift();
  const report = makeReporter();

  switch (verb) {
    case 'init': {
      const { opts } = parseArgs(args, { '--docs-root': 'value', '--force': 'bool' }, [0, 0], 'kb init [--docs-root <dir>] [--force]');
      const force = !!opts['--force'];
      const cwd = process.cwd();
      // An existing project already states its docsRoot and kbCommand; re-running init
      // (upgrades, --force) must keep them, or templates and doctor disagree.
      const found = configNameIn(cwd);
      // A folder of a project is not a second project: its pre-push hook would replace the repository's.
      const above = found ? null : projectAbove(cwd);
      if (above) throw new UsageError(`this folder is inside the project at ${above} — run init there`);
      const configName = found ?? CONFIG_NAME;
      const existing = found ? readConfig(path.join(cwd, found)) : {};
      const commandKey = commandKeyIn(existing, configName); // mkbCommand, where the project has that: it keeps the key it has
      const command = existing[commandKey];
      const docsRoot = normalizeDocsRoot(opts['--docs-root'] ?? existing.docsRoot ?? 'kb', opts['--docs-root'] ? '--docs-root' : configName);
      // Fresh project: bake the invocation the templates will use, always relative, so no
      // template holds a path that exists on one machine only. kb-kit inside the project tree
      // (a dependency, a submodule, a copy) is called where it is. kb-kit run from outside the
      // project copies itself into tools/kb (scaffold: vendorFiles) and is called there.
      // Forward slashes keep the command portable (backslashes break Linux CI and shell hooks).
      const relBin = path.relative(cwd, fileURLToPath(import.meta.url)).split(path.sep).join('/');
      const fresh = relBin.startsWith('..') || path.isAbsolute(relBin) ? VENDOR_COMMAND : `node ${shellWord(relBin)}`;
      // --force also replaces an absolute path that mkb 0.4 or older baked in: the one case where init changes the command.
      const replaced = force && isOutsideCommand(command) ? command : null;
      const kbCommand = replaced ? fresh : command ?? fresh;
      if (replaced) fs.writeFileSync(path.join(cwd, configName), JSON.stringify({ ...existing, [commandKey]: kbCommand }, null, 2) + '\n');
      const { written, skipped, notes } = scaffold(cwd, { docsRoot, force, kbCommand, commandKey });
      if (replaced) notes.push(`${commandKey} was ${replaced}, a path on one machine; it is now ${kbCommand}. AGENTS.md and your own docs are yours: replace the old command there by hand`);
      // The copy of kb-kit is one line, not one per file.
      const show = (mark, list) => {
        const copy = list.filter((p) => /^tools\/m?kb\/\S+$/.test(p)); // a file of the copy; a line with a note (removed, merged) is shown by itself
        for (const p of list.filter((p) => !copy.includes(p))) console.log(`${mark} ${p}`);
        if (copy.length) console.log(`${mark} ${copy[0].split('/', 2).join('/')}/ (${copy.length} files: kb-kit itself)`);
      };
      show('✎', written);
      show('· skipped (exists):', skipped);
      for (const n of notes) console.log(`⚠ ${n}`);
      const cfg = loadConfig(cwd);
      if (!runProjections(cfg, report, { write: true })) return EXIT.GATE;
      console.log(`\nkb initialised. Try: ${kbCommand} check`);
      return EXIT.OK;
    }

    case 'check': {
      const { opts } = parseArgs(args, { '--since': 'value', '--strict': 'bool', '--drift': 'bool' }, [0, 0], 'kb check [--since <ref>] [--drift] [--strict]');
      const cfg = loadConfig(process.cwd());
      // Report ALL gates, fail once.
      checkFrontmatter(cfg, report);
      checkLinks(cfg, report);
      checkRelations(cfg, report);
      checkCoverage(cfg, report);
      if (opts['--since']) checkRelationDrift(cfg, report, opts['--since']);
      if (opts['--drift']) checkDriftDebt(cfg, report);
      runProjections(cfg, report, { write: false });
      if (opts['--strict'] && report.warnings.length) report.fail(`--strict: ${report.warnings.length} warning(s) promoted to failures`);
      return report.failed ? EXIT.GATE : EXIT.OK;
    }

    case 'gen': {
      const { pos } = parseArgs(args, {}, [0, 1], 'kb gen [<index>]');
      const only = pos[0];
      if (only && !PROJECTIONS[only]) throw new UsageError(`unknown projection '${only}' (known: ${Object.keys(PROJECTIONS).join(', ')})`);
      const cfg = loadConfig(process.cwd());
      return runProjections(cfg, report, { write: true, only }) ? EXIT.OK : EXIT.GATE;
    }

    case 'find': {
      const { opts, pos } = parseArgs(args, { '-n': 'value' }, [0, Infinity], 'kb find <words…> [-n <count>]');
      const n = opts['-n'];
      const limit = n === undefined ? 10 : Number(n);
      if (!Number.isInteger(limit) || limit < 1) throw new UsageError(`-n needs a whole number of 1 or more (got '${n}')`);
      if (!pos.length) throw new UsageError('find needs words — usage: kb find <words…> [-n <count>]');
      find(loadConfig(process.cwd()), pos.join(' '), limit);
      return EXIT.OK;
    }

    case 'status': {
      const usage = 'kb status add "<headline>" [--body <text>]';
      const { opts, pos } = parseArgs(args, { '--body': 'value' }, [0, Infinity], usage);
      if (pos[0] !== 'add') throw new UsageError(`unknown status subcommand '${pos[0]}' — did you mean 'kb status add'?`);
      if (pos.length === 1) throw new UsageError(`status add needs a headline — usage: ${usage}`);
      if (pos.length > 2) throw new UsageError(`unexpected argument(s) after the headline: ${pos.slice(2).join(' ')} — quote the headline`);
      const cfg = loadConfig(process.cwd());
      statusAdd(cfg, pos[1], opts['--body'] ?? '');
      return EXIT.OK;
    }

    case 'baseline': {
      const { pos } = parseArgs(args, {}, [0, 1], 'kb baseline update');
      if (pos[0] !== 'update') throw new UsageError(`unknown baseline subcommand '${pos[0]}' — did you mean 'kb baseline update'?`);
      const cfg = loadConfig(process.cwd());
      return updateBaseline(cfg) ? EXIT.OK : EXIT.GATE;
    }

    case 'doctor': {
      parseArgs(args, {}, [0, 0], 'kb doctor');
      const cfg = loadConfig(process.cwd());
      return doctor(cfg, report) ? EXIT.OK : EXIT.GATE;
    }

    case '-h':
    case '--help':
    case 'help':
      console.log(USAGE);
      return EXIT.OK;

    case undefined:
      // No verb is a usage error, not success — a typo'd `kb` in a hook or CI
      // line must not silently pass for a fail-closed gate runner.
      console.error(USAGE);
      return EXIT.USAGE;

    default:
      throw new UsageError(`unknown verb '${verb}'\n\n${USAGE}`);
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  if (e instanceof UsageError || e instanceof YamlError) {
    console.error(`kb: ${e.message}`);
    process.exitCode = EXIT.USAGE;
  } else if (e instanceof GateError) {
    console.error(`kb: ${e.message}`);
    process.exitCode = EXIT.GATE;
  } else {
    console.error(`kb: unexpected error — ${e.stack ?? e.message}`);
    process.exitCode = EXIT.USAGE;
  }
}
