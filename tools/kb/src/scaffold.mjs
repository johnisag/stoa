// scaffold.mjs — `kb init`: config, vocab, dir skeleton, AGENTS.md, README,
// .gitignore, hooks, CI templates, agent skills, SessionStart and Stop hooks, runbook.
// Idempotency contract: without --force NO existing file is overwritten (.gitignore,
// .gitattributes and settings.json are merged additively); --force rewrites the
// kit-owned templates (see ownedFiles), merges defaults into the JSON seeds, and
// replaces the live pre-push hook only when it is kb-kit's own, unedited — never user content.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CONFIG_NAME, configNameIn, DEFAULT_PROJECTIONS, GEN_DIR, OLD_CONFIG_NAME, resolveGitHooksDir, RETIRED_CONFIG_KEYS, RETIRED_FILES, RETIRED_PROJECTIONS, shellWord } from './core.mjs';

/** Where this kb-kit is. */
export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Read a template shipped with kb-kit, LF-normalised (CRLF breaks bash shebangs on Windows). */
function shipped(...parts) {
  const p = path.join(PKG_ROOT, ...parts);
  if (!fs.existsSync(p)) throw new Error(`kb-kit packaging broken: missing ${p} — re-clone kb-kit`);
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
}

// Lists where the project chooses: the indexes it builds and each type's required fields.
// A default removed from one of them was a decision, so a merge never brings it back.
const CHOSEN_LISTS = [/^projections$/, /^type_schemas\.[^.]+$/];

/**
 * Deep-merge `defaults` into `current` (mutates and returns `current`).
 * - current values always win (user edits survive).
 * - missing default keys are added.
 * - arrays: union by value (user order preserved, defaults appended if absent), except
 *   the CHOSEN_LISTS, which stay as the project left them.
 * - objects: recurse.
 */
function mergeJson(current, defaults, at = '') {
  for (const [k, dv] of Object.entries(defaults)) {
    const here = at ? `${at}.${k}` : k;
    if (!(k in current) || current[k] === undefined) {
      current[k] = dv;
    } else if (Array.isArray(dv) && Array.isArray(current[k])) {
      if (CHOSEN_LISTS.some((re) => re.test(here))) continue;
      for (const item of dv) {
        if (!current[k].some((x) => JSON.stringify(x) === JSON.stringify(item))) current[k].push(item);
      }
    } else if (dv && typeof dv === 'object' && current[k] && typeof current[k] === 'object') {
      mergeJson(current[k], dv, here);
    }
    // else: scalar — current wins
  }
  return current;
}

// ---------------------------------------------------------------------------
// Seeds (user content after the first write — never rewritten)
// ---------------------------------------------------------------------------

const VOCAB_SEED = {
  _comment: 'Single source of truth for the KB frontmatter vocabulary. Add a value HERE before using it in a doc.',
  types: ['spec', 'adr', 'decision', 'analysis', 'guide', 'runbook', 'reference', 'session', 'retro', 'plan', 'status-update'],
  // One value per meaning, in the word adopters use most; a project adds its own
  // (init --force never removes one).
  status_lifecycle: ['draft', 'proposed', 'accepted', 'current', 'in-progress', 'complete', 'superseded'],
  visibility: ['internal', 'public'],
  type_schemas: {
    _comment: 'Per-type REQUIRED fields beyond the universal {title, type}. visibility is optional.',
    spec: ['status', 'created', 'updated'],
    adr: ['status', 'decision'],
    decision: ['status'],
    plan: ['status', 'created'],
    session: ['created', 'source'],
    analysis: ['created'],
    runbook: ['status'],
    'status-update': ['date'],
  },
  relations: {
    _comment:
      "Typed links — the KB's enforced ontology. doc = repo-relative path of a KB doc; glob = repo-relative path/glob that must match a tracked file. Add a relation ONLY with a consumer (gate, projection, agent query) and a validator.",
    supersedes: 'doc',
    superseded_by: 'doc',
    covers: 'glob',
    depends_on: 'doc',
  },
};

function configSeed(docsRoot, kbCommand, commandKey) {
  return {
    docsRoot,
    vocab: `${docsRoot}/_meta/vocab.json`,
    baseline: `${docsRoot}/_meta/baseline.json`,
    conceptRegistry: `${docsRoot}/_meta/concepts.yaml`,
    projections: DEFAULT_PROJECTIONS.slice(),
    [commandKey]: kbCommand,
  };
}

const conceptsSeed = (docsRoot) => `# Concept-ownership registry — ONE canonical home per concept.
#
# Rules enforced by the impact-map invariants (gen and check alike):
#   - home must be a tracked doc; an anchor (#...) must resolve to a heading
#   - no two entries may share a concept, an alias, or a home
#   - a concept name must not appear as an H1/H2 heading outside its home
#
# Seed the unambiguous core; record contested concepts here as comments until
# one home is made canonical (registering them early just blocks the gate).
#
# An entry (home is a repo-relative path, like every path kb-kit reads):
#   concepts:
#     - concept: Retry policy
#       home: ${docsRoot}/specs/retries.md#retry-policy
#       aliases: [backoff]

concepts: []
`;

function agentsSeed(docsRoot, kbCommand) {
  return `# Project agents & context

## Knowledge base (KB-V5)

Typed sources under \`${docsRoot}/\` → generated indexes in \`${docsRoot}/${GEN_DIR}/\` (built by
\`${kbCommand} gen\`, ignored by git) → gates (\`${kbCommand} check\`).

- **Start here:** \`${docsRoot}/README.md\`.
- **Current status:** newest notes first in \`${docsRoot}/${GEN_DIR}/status-index.md\`. Record a change
  with \`${kbCommand} status add "<headline>"\`; notes are append-only. When a summary is
  needed, add a note titled as the state of the project.
- **How to work in the KB:** \`${docsRoot}/runbooks/consolidation.md\` — edit a source,
  \`${kbCommand} gen\`, \`${kbCommand} check\`.
- **When a task ends:** record what it decided or changed
  (\`.claude/skills/kb-consolidate/SKILL.md\`). The Stop hook names failed gates and docs whose
  covered code changed; the nightshift (\`.claude/skills/kb-nightshift/SKILL.md\`) repairs what
  slipped through, once its workflow is installed.
- **Working style:** follow \`.claude/skills/karpathy-guidelines/SKILL.md\` — think before
  coding, the simplest change that works, surgical edits, verifiable success criteria.
`;
}

function readmeSeed(docsRoot) {
  return `---
title: 'Knowledge base — front door'
type: guide
---

# Knowledge base

Typed sources → generated indexes → gates. Edit sources; never edit \`${GEN_DIR}/\`.

Every doc starts with YAML frontmatter holding \`title\` and \`type\`; some types need more (below).
Dated records are named \`YYYY-MM-DD-<slug>.md\` with a slug of three or four words, and dates are written \`YYYY-MM-DD\`. The
\`kb-authoring\` skill has the full rules.

| Directory | Holds | \`type\`, and fields it needs | Generated index |
| --- | --- | --- | --- |
| \`status/\` | dated, append-only status notes (\`kb status add\` writes them); the newest notes are the status | \`status-update\`: \`date\` | \`${GEN_DIR}/status-index.md\` |
| \`decisions/\` | one decision per file; \`supersedes:\` / \`superseded_by:\` link replacements | \`decision\`: \`status\` | \`${GEN_DIR}/id-registry.md\` (docs with an \`id:\`) |
| \`specs/\` | design specs; \`covers:\` binds a spec to the code it governs | \`spec\`: \`status\`, \`created\`, \`updated\` | \`${GEN_DIR}/xref-map.md\`, \`${GEN_DIR}/impact-map.md\` |
| \`sessions/\` | session and handoff notes; \`agent_handoff: true\` marks a handoff | \`session\`: \`created\`, \`source\` (what the session worked from) | \`${GEN_DIR}/sessions-index.md\` |
| \`runbooks/\` | how-to procedures, including the consolidation loop | \`runbook\`: \`status\` | |
| \`sources/\` | one doc per piece of outside material taken in (\`kb-ingest\`): what each part gave the KB | \`reference\`, with \`covers:\` the material | |
| \`_meta/\` | vocabulary (types, statuses, relations), concept registry, frontmatter baseline | | |

\`${GEN_DIR}/\` is built by \`kb gen\` and ignored by git — run it after cloning (the SessionStart
hook does). See \`runbooks/consolidation.md\` for the edit → gen → check loop.
`;
}

// ---------------------------------------------------------------------------
// kit-owned templates (rewritten by --force; compared by doctor)
// ---------------------------------------------------------------------------

const IN_REPO = 'echo "kb-kit is part of this repository: nothing to install"';

/** Where `init` copies kb-kit when it is run from outside a project, and the command that runs the copy. */
export const VENDOR_DIR = 'tools/kb';
export const VENDOR_COMMAND = `node ${VENDOR_DIR}/bin/kb.mjs`;
/** The copy a project may run: where it is, by the command that runs it. A project from before the rename keeps its own. */
const COPIES = { [VENDOR_COMMAND]: VENDOR_DIR, 'node tools/mkb/bin/mkb.mjs': 'tools/mkb', 'node tools/mkb/bin/kb.mjs': 'tools/mkb' };
/** What an upgrade leaves behind in such a copy: files kb-kit had under another name (its hook templates, until 0.4). */
const RETIRED_IN_COPY = ['src/templates/hooks/mkb-session-start.sh', 'src/templates/hooks/mkb-stop.sh'];
/** The files an upgrade removes, given where the project keeps its copy (false: it has none kb-kit owns). */
export const retiredFiles = (copy) => [...RETIRED_FILES, ...(copy ? RETIRED_IN_COPY.map((f) => `${copy}/${f}`) : [])];

/** The Claude Code hooks kb-kit registers: event → its script under .claude/hooks/. */
export const KB_HOOKS = { SessionStart: 'kb-session-start.sh', Stop: 'kb-stop.sh' };
/** The same scripts under their names until 0.4. */
const OLD_HOOKS = { SessionStart: 'mkb-session-start.sh', Stop: 'mkb-stop.sh' };
/**
 * The names this project's two hooks have, each by the file that is there. A project with a hook under an
 * old name keeps it: its settings name that file, and so does an mkb that another clone or machine still
 * runs. Where no file tells (the hook is missing, or there under both names) the config's name does.
 */
export function hooksIn(root) {
  const has = (f) => fs.existsSync(path.join(root, '.claude', 'hooks', f));
  const old = configNameIn(root) === OLD_CONFIG_NAME;
  const isOld = (ev) => (has(OLD_HOOKS[ev]) === has(KB_HOOKS[ev]) ? old : has(OLD_HOOKS[ev]));
  return Object.fromEntries(Object.keys(KB_HOOKS).map((ev) => [ev, (isOld(ev) ? OLD_HOOKS : KB_HOOKS)[ev]]));
}

/** A command that runs kb-kit by an absolute path: it works on the machine that wrote it and on no other. */
export const isOutsideCommand = (kbCommand) => /^node\s+"?(\/|[A-Za-z]:[\\/])/.test(kbCommand ?? '');

/** Everything kb-kit needs to run (bin, src with its templates, scripts), keyed by its path in the copy. */
function vendorFiles(dir) {
  const files = {};
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(PKG_ROOT, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const child = `${rel}/${e.name}`;
      if (e.name.startsWith('.')) continue; // none is kb-kit's: .DS_Store and the like, which the clone it runs from may hold
      if (e.isDirectory()) walk(child);
      else files[`${dir}/${child}`] = { content: shipped(...child.split('/')) }; // run as `node <file>`: no executable bit, which Windows would not record
    }
  };
  for (const top of ['bin', 'src', 'scripts']) walk(top);
  return files;
}

const realPath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** How a CI runner gets the dependencies of a JavaScript project, by its lockfile. */
function installDeps(root) {
  if (fs.existsSync(path.join(root, 'package-lock.json'))) return 'npm ci';
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'corepack enable && pnpm install --frozen-lockfile';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'corepack enable && yarn install';
  return 'npm install';
}

/** The submodule paths .gitmodules declares (repo-relative). */
function submodulePaths(root) {
  try {
    return [...fs.readFileSync(path.join(root, '.gitmodules'), 'utf8').matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((m) => m[1]);
  } catch {
    return [];
  }
}

/**
 * The CI step that puts kb-kit where `kbCommand` expects it, read from files every clone has.
 * A command kb-kit cannot see into (kb-kit outside the repository, a wrapper script, a global
 * install) gets a step that fails and says what to do, instead of a gate that fails later
 * with "module not found" and reads as a KB finding.
 */
function ciInstall(root, kbCommand) {
  const m = /^node\s+(?:"([^"]+)"|(\S+))\s*$/.exec(kbCommand);
  const bin = m && (m[1] ?? m[2]);
  if (bin && !bin.startsWith('/') && !/^[A-Za-z]:/.test(bin) && !bin.startsWith('..')) {
    if (/(^|\/)node_modules\//.test(bin)) return installDeps(root);
    const sub = submodulePaths(root).find((p) => bin.startsWith(p.replace(/\/$/, '') + '/'));
    if (sub) return `git submodule update --init -- ${shellWord(sub)}`;
    return IN_REPO;
  }
  return [
    'echo "::error::the KB config runs kb-kit from outside this repository, which a CI runner does not have."',
    'echo "Replace this step, in your copy of the workflow, with the commands that install kb-kit there."',
    'exit 1',
  ].join('\n          ');
}

/** Where the project root sits below the top of its git repository ('' at the top, or 'sub/dir/'). */
function gitPrefix(root) {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--show-prefix'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/**
 * What the templates need to know about this project: see ciInstall and gitPrefix.
 * `vendor`: where the project's copy is (tools/kb) when it runs one and another kb-kit is at work, else false.
 * The copy is then kit-owned like the templates: init writes it, doctor compares it, init --force brings it up to
 * date. The copy cannot check itself.
 * `hooks` and `config`: the names this project's hooks and config file have (see hooksIn, configNameIn).
 */
export function hostFacts(root, kbCommand) {
  const copy = copyIn(root, kbCommand);
  return {
    install: ciInstall(root, kbCommand),
    prefix: gitPrefix(root),
    vendor: copy && realPath(path.join(root, copy)) !== realPath(PKG_ROOT) ? copy : false,
    hooks: hooksIn(root),
    config: configNameIn(root) ?? CONFIG_NAME,
  };
}

/** Where the project's command runs a copy of kb-kit, or false. A submodule there belongs to git, and a link to whatever it leads to. */
function copyIn(root, kbCommand) {
  const at = COPIES[kbCommand];
  const isLink = (p) => fs.lstatSync(path.join(root, p), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  return at && !submodulePaths(root).includes(at) && !isLink('tools') && !isLink(at) ? at : false;
}

/**
 * What to say when git ignores part of the project's copy, or null: a bin/ rule, as .NET, Go and Java
 * projects have, keeps the copy's bin/ out of every other clone. Names the topmost ignored path, the one
 * a .gitignore line has to let back in. A file git already tracks is not ignored. Ask once the copy is
 * written: git applies a rule for folders only to a folder it finds.
 */
export function uncommittedCopy(root, kbCommand) {
  const copy = copyIn(root, kbCommand);
  if (!copy) return null;
  const ignored = (paths, ...opts) => {
    try {
      return execFileSync('git', ['-C', root, 'check-ignore', ...opts, '--stdin'], { encoding: 'utf8', input: paths.join('\n'), stdio: ['pipe', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
    } catch {
      return []; // exit 1: none of them; 128: not a repository
    }
  };
  const files = ignored(Object.keys(vendorFiles(copy)));
  if (!files.length) return null;
  const above = new Set(files.flatMap((f) => f.split('/').map((_, i, parts) => parts.slice(0, i).join('/')).filter(Boolean)));
  // --no-index: a folder is named even when git tracks a file in it, since no line can let in a file below an ignored folder.
  const all = [...ignored([...above], '--no-index').map((d) => `${d}/`), ...files];
  const top = all.filter((p) => !all.some((q) => q !== p && q.endsWith('/') && p.startsWith(q)));
  return `git ignores ${top.join(', ')}: every other clone, and CI, would lack part of kb-kit, which '${kbCommand}' runs. Add at the end of .gitignore: ${top.map((p) => `!${p}`).join(' and ')}`;
}

/**
 * A template shipped under src/templates/, with its install-time sentinels resolved:
 * KB_COMMAND → how this project invokes kb-kit, KB_DOCS_ROOT → its docs root,
 * KB_DIR → the project root below the git top level, KB_INSTALL → the CI install step,
 * KB_CONFIG → the name of its config file.
 * One pass with a replacer function, so a `$` or a sentinel name inside a value is
 * inserted literally.
 */
function template(relPath, values) {
  return shipped('src', 'templates', ...relPath.split('/')).replace(/KB_COMMAND|KB_DOCS_ROOT|KB_DIR|KB_INSTALL|KB_CONFIG/g, (m) => values[m]);
}

/**
 * Every kit-owned file init writes, keyed by project-relative path, rendered from
 * its template. `init --force` rewrites exactly these; `doctor` reports any that is
 * missing or differs (OUTDATED).
 */
export function ownedFiles(docsRoot, kbCommand, host = { install: IN_REPO, prefix: '' }) {
  const values = { KB_COMMAND: kbCommand, KB_DOCS_ROOT: docsRoot, KB_DIR: host.prefix, KB_INSTALL: host.install, KB_CONFIG: host.config ?? CONFIG_NAME };
  const t = (relPath) => template(relPath, values);
  const hooks = host.hooks ?? KB_HOOKS;
  return {
    [`${docsRoot}/runbooks/consolidation.md`]: { content: t('runbooks/consolidation.md') },
    'templates/hooks/pre-push': { content: t('hooks/pre-push'), executable: true },
    'templates/ci/github-kb-gate.yml': { content: t('ci/github-kb-gate.yml') },
    'templates/ci/github-kb-maintenance.yml': { content: t('ci/github-kb-maintenance.yml') },
    'templates/ci/github-kb-nightshift.yml': { content: t('ci/github-kb-nightshift.yml') },
    '.claude/skills/kb-consolidate/SKILL.md': { content: t('skills/kb-consolidate/SKILL.md') },
    '.claude/skills/kb-nightshift/SKILL.md': { content: t('skills/kb-nightshift/SKILL.md') },
    '.claude/skills/kb-status/SKILL.md': { content: t('skills/kb-status/SKILL.md') },
    '.claude/skills/kb-authoring/SKILL.md': { content: t('skills/kb-authoring/SKILL.md') },
    '.claude/skills/kb-bootstrap/SKILL.md': { content: t('skills/kb-bootstrap/SKILL.md') },
    '.claude/skills/kb-bootstrap/kb-survey.sh': { content: shipped('scripts', 'kb-survey.sh'), executable: true },
    '.claude/skills/kb-ingest/SKILL.md': { content: t('skills/kb-ingest/SKILL.md') },
    '.claude/skills/karpathy-guidelines/SKILL.md': { content: t('skills/karpathy-guidelines/SKILL.md') },
    [`.claude/hooks/${hooks.SessionStart}`]: { content: t('hooks/kb-session-start.sh'), executable: true },
    [`.claude/hooks/${hooks.Stop}`]: { content: t('hooks/kb-stop.sh'), executable: true },
    ...(host.vendor ? vendorFiles(host.vendor) : {}),
  };
}

/**
 * The kit-owned part of an upgrade: retired config keys and projections go, and so
 * do files kb-kit no longer uses (the KB-V2 generated-artifact manifest, reference
 * copies it no longer ships). Committed KB-V2 projections and the AGENTS.md
 * snapshot are user-visible content — doctor names them, the owner removes them.
 */
function migrateRetired(cfgRoot, docsRoot, configName, copy, written) {
  const cfgPath = path.join(cfgRoot, configName);
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const removed = RETIRED_CONFIG_KEYS.filter((k) => k in raw);
    for (const k of removed) delete raw[k];
    if (Array.isArray(raw.projections)) {
      removed.push(...raw.projections.filter((p) => RETIRED_PROJECTIONS.has(p)).map((p) => `projections: '${p}'`));
      raw.projections = raw.projections.filter((p) => !RETIRED_PROJECTIONS.has(p));
    }
    if (removed.length) {
      fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n');
      written.push(`${configName} (removed retired ${removed.join(', ')})`);
    }
  } catch {
    /* unparseable config — loadConfig reports it */
  }
  for (const rel of [`${docsRoot}/_meta/generated.json`, ...retiredFiles(copy)]) {
    const full = path.join(cfgRoot, rel);
    if (fs.existsSync(full)) {
      fs.rmSync(full);
      written.push(`${rel} (removed — no longer used by kb-kit)`);
    }
  }
}

// The whole path, to its end: `kb-stop.sh` is also the end of `mkb-stop.sh`, and a project may have a script of its own by either name.
const runs = (h, script) => new RegExp(`\\.claude[\\\\/]+hooks[\\\\/]+${script.replaceAll('.', '\\.')}(?![\\w.-])`).test(String(h?.command ?? ''));
/** A hook item in the shape Claude Code accepts, running that kb-kit script. */
export const isNestedKbHook = (e, script) => Array.isArray(e?.hooks) && e.hooks.some((h) => runs(h, script));
/** The flat {type, command} item mkb ≤ 0.3 wrote; Claude Code's schema rejects it. */
export const isFlatKbHook = (e, script) => !!e && !('hooks' in e) && runs(e, script);
/** The commands of an event's entries that run that kb-kit script. */
export const hookCommands = (entries, script) => entries.flatMap((e) => (Array.isArray(e?.hooks) ? e.hooks : [])).filter((h) => runs(h, script)).map((h) => String(h.command));

// ---------------------------------------------------------------------------
// Writer with the idempotency contract
// ---------------------------------------------------------------------------

export function scaffold(cfgRoot, { docsRoot = 'kb', force = false, kbCommand = 'node bin/kb.mjs', commandKey = 'kbCommand' } = {}) {
  const written = [];
  const skipped = [];
  const notes = [];
  const readIf = (full) => (fs.existsSync(full) ? fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n') : null);
  // The reference copy as the previous init wrote it: a live hook equal to it is kb-kit's, unedited.
  const prePushBefore = readIf(path.join(cfgRoot, 'templates/hooks/pre-push'));

  const put = (relPath, content, { kitOwned = true, executable = false } = {}) => {
    const full = path.join(cfgRoot, relPath);
    if (fs.existsSync(full) && !(force && kitOwned)) {
      skipped.push(relPath);
      return;
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    if (executable) fs.chmodSync(full, 0o755);
    written.push(relPath);
  };

  // JSON seeds users edit (config, vocab): fresh install writes the seed; --force
  // MERGES defaults in (missing keys added, user values kept, arrays unioned) so
  // `init --force` is a safe upgrade path, never a factory reset.
  const putJsonMerge = (relPath, seedObj) => {
    const full = path.join(cfgRoot, relPath);
    if (!fs.existsSync(full)) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, JSON.stringify(seedObj, null, 2) + '\n');
      written.push(relPath);
      return;
    }
    if (!force) {
      skipped.push(relPath);
      return;
    }
    let current;
    try {
      current = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch {
      skipped.push(`${relPath} (unparseable — not merged)`);
      return;
    }
    fs.writeFileSync(full, JSON.stringify(mergeJson(current, seedObj), null, 2) + '\n');
    written.push(`${relPath} (merged defaults)`);
  };

  const configName = configNameIn(cfgRoot) ?? CONFIG_NAME;
  const host = hostFacts(cfgRoot, kbCommand);
  putJsonMerge(configName, configSeed(docsRoot, kbCommand, commandKey));
  if (force) migrateRetired(cfgRoot, docsRoot, configName, host.vendor, written);
  putJsonMerge(`${docsRoot}/_meta/vocab.json`, VOCAB_SEED);
  put(`${docsRoot}/_meta/concepts.yaml`, conceptsSeed(docsRoot), { kitOwned: false });

  // Docs skeleton + the agent context file — user content after the seed.
  put(`${docsRoot}/README.md`, readmeSeed(docsRoot), { kitOwned: false });
  put('AGENTS.md', agentsSeed(docsRoot, kbCommand), { kitOwned: false });
  fs.mkdirSync(path.join(cfgRoot, docsRoot, 'status'), { recursive: true });

  // Where the agent instructions reach Claude Code: it reads CLAUDE.md, and AGENTS.md only
  // when there is no CLAUDE.md. Both are user content, so init says what to add, never edits.
  const agents = readIf(path.join(cfgRoot, 'AGENTS.md')) ?? '';
  const claudePath = path.join(cfgRoot, 'CLAUDE.md');
  const claude = readIf(claudePath);
  const claudeIsAgents = claude !== null && fs.lstatSync(claudePath).isSymbolicLink() && path.basename(fs.readlinkSync(claudePath)) === 'AGENTS.md';
  if (!agents.includes(`${docsRoot}/README.md`)) {
    notes.push(`AGENTS.md was left as it is and does not point agents at the KB — add a "Knowledge base" section naming ${docsRoot}/README.md, \`${kbCommand} check\` and the kb-* skills in .claude/skills/`);
  }
  if (claude !== null && !claudeIsAgents && !claude.includes('AGENTS.md') && !claude.includes(`${docsRoot}/README.md`)) {
    notes.push('CLAUDE.md exists, so Claude Code reads it and not AGENTS.md — add the line @AGENTS.md to CLAUDE.md so the KB section reaches the agent');
  }
  // setuptools, when a project does not list its packages, takes every folder at the top for one and refuses
  // to build with more than one. It knows tools/ and docs/ by name, not kb/ or templates/.
  const py = readIf(path.join(cfgRoot, 'pyproject.toml')) ?? '';
  if (/\bsetuptools\b/.test(py) && !/^\s*(packages|py-modules)\s*=|^\[tool\.setuptools\.packages/m.test(py) && !fs.existsSync(path.join(cfgRoot, 'src'))) {
    notes.push(`pyproject.toml lets setuptools find the packages by itself, so it takes ${docsRoot.split('/')[0]}/ and templates/ for packages and stops building — list yours there: [tool.setuptools] packages = ["<your package>"]`);
  }
  if (isOutsideCommand(kbCommand)) {
    notes.push(`${commandKey} runs kb-kit from outside this project (${kbCommand}): the hooks, AGENTS.md and the CI templates call a path that exists only on this machine. Run init --force with this kb-kit: it copies itself into ${VENDOR_DIR}/ and the project calls that copy`);
  }

  // Additive line merges, never clobber: .gitignore (built indexes are never
  // committed) and .gitattributes (shell hooks stay LF — a CRLF checkout on
  // Windows breaks bash, and the SessionStart hook now does real work).
  const ensureLines = (relPath, header, lines) => {
    const full = path.join(cfgRoot, relPath);
    if (!fs.existsSync(full)) {
      fs.writeFileSync(full, `${header}\n${lines.join('\n')}\n`);
      written.push(relPath);
      return;
    }
    const current = fs.readFileSync(full, 'utf8');
    const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
    const missing = lines.filter((l) => !have.has(l));
    if (!missing.length) {
      skipped.push(relPath);
      return;
    }
    fs.writeFileSync(full, current + (current === '' || current.endsWith('\n') ? '' : '\n') + missing.join('\n') + '\n');
    written.push(`${relPath} (added ${missing.join(', ')})`);
  };
  ensureLines('.gitignore', '# kb: generated KB indexes are built by `kb gen`, never committed', [`${docsRoot}/${GEN_DIR}/`]);
  ensureLines('.gitattributes', '# kb: shell hooks must stay LF — a CRLF checkout breaks bash on Windows', ['*.sh text eol=lf', 'templates/hooks/pre-push text eol=lf']);

  // kit-owned templates: runbook, hook + CI reference copies, skills, SessionStart and Stop hooks.
  // The copy of kb-kit is one thing: a plain init writes it whole or leaves it whole. The files a newer
  // kb-kit has more, added to an older copy, would make a copy that is neither version.
  const owned = ownedFiles(docsRoot, kbCommand, host);
  const inCopy = (relPath) => !!host.vendor && relPath.startsWith(`${host.vendor}/`);
  const copyStays = !force && Object.keys(owned).some((p) => inCopy(p) && fs.existsSync(path.join(cfgRoot, p)));
  const entry = kbCommand.replace(/^node /, '');
  if (copyStays && !fs.existsSync(path.join(cfgRoot, entry))) notes.push(`${host.vendor}/ is only part of a copy of kb-kit: it lacks ${entry}, which the project's command runs. Run init --force with this kb-kit to write the whole copy`);
  for (const [relPath, { content, executable }] of Object.entries(owned)) {
    if (copyStays && inCopy(relPath)) skipped.push(relPath);
    else put(relPath, content, { executable: !!executable });
  }
  const uncommitted = uncommittedCopy(cfgRoot, kbCommand);
  if (uncommitted) notes.push(uncommitted);

  // The live pre-push hook. Git does not version it, so an edit made there exists nowhere
  // else: it is replaced only when it is missing or is kb-kit's own, unedited (equal to the
  // reference copy the previous init wrote). The hooks dir is resolved via git semantics
  // (worktrees keep hooks in the shared .git).
  const gitHooksDir = resolveGitHooksDir(cfgRoot);
  if (gitHooksDir) {
    const hookPath = path.join(gitHooksDir, 'pre-push');
    const hookLabel = hookPath.startsWith(cfgRoot + path.sep) ? path.relative(cfgRoot, hookPath) : hookPath;
    const want = owned['templates/hooks/pre-push'].content;
    const live = readIf(hookPath);
    const install = (label) => {
      fs.mkdirSync(gitHooksDir, { recursive: true });
      fs.writeFileSync(hookPath, want);
      fs.chmodSync(hookPath, 0o755);
      written.push(label);
    };
    if (live === null) install(hookLabel);
    else if (live === want) skipped.push(`${hookLabel} (current)`);
    else if (force && live === prePushBefore) install(`${hookLabel} (kb-kit's earlier hook, replaced)`);
    else if (force) skipped.push(`${hookLabel} (differs from kb-kit's hook — left as it is, so checks you added there survive; merge templates/hooks/pre-push into it by hand, or copy it over when you added none)`);
    else skipped.push(`${hookLabel} (exists — append the kb gate manually; see templates/hooks/pre-push)`);
  }

  // settings.json MERGE (never clobber): add the kb hook entries alongside existing ones.
  // Claude Code's schema requires each item of an event to hold a `hooks` array.
  const settingsPath = path.join(cfgRoot, '.claude', 'settings.json');
  let settings = {};
  let settingsExisted = false;
  if (fs.existsSync(settingsPath)) {
    settingsExisted = true;
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch {
      skipped.push('.claude/settings.json (unparseable — register the kb hooks manually)');
      settings = null;
    }
  }
  if (settings !== null) {
    // Merge only into shapes we understand: hooks a plain object, each event an array.
    const hooksShapeOk = settings.hooks === undefined || (typeof settings.hooks === 'object' && settings.hooks !== null && !Array.isArray(settings.hooks));
    const eventsShapeOk = hooksShapeOk && Object.keys(KB_HOOKS).every((ev) => settings.hooks?.[ev] === undefined || Array.isArray(settings.hooks[ev]));
    if (!eventsShapeOk) {
      skipped.push('.claude/settings.json (unrecognised hooks shape — register the kb hooks manually)');
      settings = null;
    }
  }
  if (settings !== null) {
    settings.hooks = settings.hooks ?? {};
    const changes = [];
    for (const [event, script] of Object.entries(host.hooks)) {
      const entries = settings.hooks[event] ?? [];
      // Repair what mkb ≤ 0.3 wrote: a flat {type, command} item, which the schema rejects
      // (and with it the whole settings file). It is kb-kit's own entry, so this runs without --force.
      const flat = entries.filter((e) => isFlatKbHook(e, script));
      const kept = entries.filter((e) => !isFlatKbHook(e, script));
      const registered = kept.some((e) => isNestedKbHook(e, script));
      if (!flat.length && registered) continue;
      // Through bash, not by running the file: git records the executable bit, and a hook committed
      // from Windows has none, so run as a program it fails on macOS and Linux.
      const hookEntry = { hooks: [{ type: 'command', command: `bash "$CLAUDE_PROJECT_DIR"/.claude/hooks/${script}` }] };
      settings.hooks[event] = registered ? kept : [...kept, hookEntry];
      changes.push(flat.length ? `repaired the kb ${event} hook entry` : `merged ${event} hook`);
    }
    if (changes.length) {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
      written.push(settingsExisted ? `.claude/settings.json (${changes.join(', ')})` : '.claude/settings.json');
    } else {
      skipped.push('.claude/settings.json (kb hooks already registered)');
    }
  }

  // A default index the project's config does not build: new in this kb-kit, or turned off on purpose.
  try {
    const projections = JSON.parse(fs.readFileSync(path.join(cfgRoot, configName), 'utf8')).projections;
    const off = Array.isArray(projections) ? DEFAULT_PROJECTIONS.filter((p) => !projections.includes(p)) : [];
    if (off.length) notes.push(`not built: ${off.join(', ')} (default index${off.length > 1 ? 'es' : ''}) — add to "projections" in ${configName} to build ${off.length > 1 ? 'them' : 'it'}`);
  } catch {
    /* unparseable config — loadConfig reports it */
  }

  return { written, skipped, notes };
}
