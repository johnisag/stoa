// doctor.mjs — diagnose an adoption: what is installed, missing, OUTDATED, or
// left over from KB-V2 or a retired kb-kit feature. Exits 1 when anything is wrong
// (CI/maintenance-usable).
// Decay guard: kit-owned scaffolding is compared byte-for-byte with the current
// templates, so a kb-kit upgrade surfaces as "run init --force" instead of silently
// leaving every adopter on stale skills and hooks.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { abs, docsFiles, resolveGitHooksDir, safeFrontmatter, shellWord } from './core.mjs';
import { runProjections } from './generators/index.mjs';
import { hookCommands, hostFacts, isFlatKbHook, isNestedKbHook, isOutsideCommand, ownedFiles, PKG_ROOT, retiredFiles, uncommittedCopy } from './scaffold.mjs';

const lf = (s) => s.replace(/\r\n/g, '\n');
const git = (root, ...args) => {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};
// Windows has no executable bit, and runs a hook without one.
const executable = (full) => process.platform === 'win32' || (fs.statSync(full).mode & 0o111) !== 0;
/**
 * The command that makes a file a program in this clone and every other, or null when it is one. Git
 * records the bit. Where git follows the file system (macOS, Linux) the next commit records the file's
 * own; where it does not (core.fileMode false, as on Windows) the bit lives only in git's index, and a
 * new file gets none.
 */
function makeProgram(root, relPath) {
  const fix = executable(path.join(root, relPath)) ? [] : [`chmod +x ${relPath}`];
  if (git(root, 'config', '--get', 'core.fileMode') === 'false' && git(root, 'ls-files', '-s', '--', relPath).startsWith('100644')) fix.push(`git update-index --chmod=+x ${relPath}`);
  return fix.join(' && ') || null;
}
/** Does this shell script run that command? It must stand as words of its own, on a line that is no comment. */
function namesCommand(script, command) {
  const words = new RegExp(`(?<![\\w./-])${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w./-])`);
  return script.split('\n').some((l) => !/^\s*#/.test(l) && words.test(l));
}
// The kb-kit hooks a command of .claude/settings.json runs from the project's own .claude/hooks/ (not from the user's).
const PROJECT_HOOK = /(?:^|[\s"'])(?:\$\{?CLAUDE_PROJECT_DIR\}?["']?[\\/]+|\.[\\/]+)?(\.claude[\\/]+hooks[\\/]+m?kb-(?:session-start|stop)\.sh)(?![\w.-])/g;
const V2_MARKER_RE = /<!--\s*BEGIN-AUTO-[A-Z]+\s*-->/;

export function doctor(cfg, report) {
  let healthy = true;
  const host = hostFacts(cfg.root, cfg.kbCommand);
  // The command that repairs what doctor finds: the project's. Two cases where that cannot do it, so this
  // kb-kit's own: the project runs a copy and another kb-kit is looking at it (an upgrade; the copy cannot
  // bring itself up to date), and the project's command is a path on one machine, maybe not this one.
  const self = host.vendor || isOutsideCommand(cfg.kbCommand) ? `node ${shellWord(path.join(PKG_ROOT, 'bin', 'kb.mjs').split(path.sep).join('/'))}` : cfg.kbCommand;
  const fail = (msg) => {
    healthy = false;
    report.fail(msg);
  };
  const expect = (relPath, what) => {
    if (fs.existsSync(abs(cfg, relPath))) report.ok(`${what}: ${relPath}`);
    else fail(`${what} MISSING: ${relPath} — re-run '${self} init'`);
  };

  expect(cfg.vocab, 'vocab');
  expect(cfg.conceptRegistry, 'concept registry');
  if (fs.existsSync(abs(cfg, cfg.baseline))) report.ok(`baseline: ${cfg.baseline}`);
  else report.info(`baseline: none (${cfg.baseline} missing = no grandfathered gaps — fine)`);

  // Generated indexes must be ignored, or they become gated corpus and merge-conflict fodder.
  const ignoreLine = `${cfg.genDir}/`;
  const gi = abs(cfg, '.gitignore');
  if (fs.existsSync(gi) && fs.readFileSync(gi, 'utf8').split(/\r?\n/).some((l) => l.trim() === ignoreLine)) {
    report.ok(`.gitignore ignores ${ignoreLine}`);
  } else fail(`.gitignore lacks '${ignoreLine}' — generated indexes must never be committed; re-run '${self} init'`);

  // The project's copy of kb-kit is one item, refreshed whole: one line for it, not one per file.
  const inCopy = (relPath) => !!host.vendor && relPath.startsWith(`${host.vendor}/`);
  const copyOff = [];

  // Leftovers: retired config keys and files, KB-V2 committed projections, the manifest, the snapshot.
  for (const k of cfg.retiredKeys) fail(`${cfg.configName}: '${k}' is a retired config key with no effect — remove it, or run '${self} init --force'`);
  for (const f of retiredFiles(host.vendor)) {
    if (!fs.existsSync(abs(cfg, f))) continue;
    if (inCopy(f)) copyOff.push(f);
    else fail(`${f}: no longer shipped by kb-kit — delete it, or run '${self} init --force'`);
  }
  const manifest = path.posix.join(cfg.docsRoot, '_meta', 'generated.json');
  if (fs.existsSync(abs(cfg, manifest))) fail(`${manifest}: KB-V2 generated-artifact manifest — delete it (kb-kit builds indexes into ${cfg.genDir}/)`);
  for (const f of docsFiles(cfg)) {
    const fm = safeFrontmatter(cfg, f);
    if (fm?.generated === true || V2_MARKER_RE.test(fs.readFileSync(abs(cfg, f), 'utf8'))) {
      // The front door is a page of the project's with a generated block in it; the rest are generated whole.
      fail(f === `${cfg.docsRoot}/README.md`
        ? `${f}: holds a KB-V2 generated block — keep the page, take out the block (BEGIN-AUTO to END-AUTO) and any 'generated: true'`
        : `${f}: KB-V2 committed projection — 'git rm' it; kb-kit builds indexes into ${cfg.genDir}/`);
    }
  }
  const agentsMd = abs(cfg, 'AGENTS.md');
  if (fs.existsSync(agentsMd) && /Compiled as of \d{4}-\d{2}-\d{2}/.test(fs.readFileSync(agentsMd, 'utf8'))) {
    fail(`AGENTS.md: KB-V2 status snapshot ('Compiled as of') — remove the block; status is the newest notes in ${cfg.docsRoot}/status/`);
  }

  // kit-owned scaffolding: present AND current.
  const owned = ownedFiles(cfg.docsRoot, cfg.kbCommand, host);
  let current = 0;
  for (const [relPath, { content }] of Object.entries(owned)) {
    const full = abs(cfg, relPath);
    const state = !fs.existsSync(full) ? 'MISSING' : lf(fs.readFileSync(full, 'utf8')) !== lf(content) ? 'OUTDATED' : null;
    if (!state) current++;
    else if (inCopy(relPath)) copyOff.push(relPath);
    else if (state === 'MISSING') fail(`${relPath} MISSING — re-run '${self} init'`);
    else fail(`${relPath} OUTDATED — re-run '${self} init --force' to refresh kit-owned scaffolding`);
  }
  if (copyOff.length) {
    const names = copyOff.slice(0, 3).map((p) => p.slice(host.vendor.length + 1)).join(', ');
    fail(`${host.vendor}/: ${copyOff.length} file(s) of the copy differ from this kb-kit (${names}${copyOff.length > 3 ? ', …' : ''}) — run '${self} init --force' to bring the whole copy up to date`);
  }
  const uncommitted = uncommittedCopy(cfg.root, cfg.kbCommand);
  if (uncommitted) fail(uncommitted);
  if (current) report.ok(`scaffolding: ${current} kit-owned file(s) present and current`);
  // A commit of changed files only (git commit -a) leaves out the new ones, and breaks every clone that pulls it.
  const untracked = git(cfg.root, 'ls-files', '--others', '--exclude-standard', '--', ...Object.keys(owned)).split('\n').filter(Boolean);
  if (untracked.length) report.warn(`${untracked.length} kit-owned file(s) not in git yet (${untracked.slice(0, 3).join(', ')}${untracked.length > 3 ? ', …' : ''}) — commit them with the rest: 'git add' them, 'git commit -a' leaves them out`);

  // The live pre-push hook (hooks dir resolved via git semantics; worktrees share the main .git).
  const hooksDir = resolveGitHooksDir(cfg.root);
  if (process.env.CI) {
    // A CI checkout never has git hooks installed; the gates run as their own step there.
    report.info('CI: the live pre-push hook is a local safeguard — not checked here');
  } else if (hooksDir) {
    const hook = path.join(hooksDir, 'pre-push');
    const live = fs.existsSync(hook) ? fs.readFileSync(hook, 'utf8') : null;
    // Git does not version this hook, so each clone has its own, and a pull never updates it. One that
    // does not name the project's command either runs no gate or runs a command that is gone.
    const ref = 'templates/hooks/pre-push';
    const at = shellWord((hook.startsWith(cfg.root + path.sep) ? path.relative(cfg.root, hook) : hook).split(path.sep).join('/'));
    const replace = `run 'cp ${ref} ${at} && chmod +x ${at}', which replaces the whole file`;
    // A hook kb-kit did not write (Git LFS, husky, the project's own) exists nowhere else: never advise replacing it.
    const ours = live !== null && /kb pre-push gate/.test(live);
    const skips = live !== null && !executable(hook);
    if (skips) fail(`pre-push hook is not executable, so git skips it — run 'chmod +x ${at}'`);
    if (live === null) fail(`pre-push hook missing — re-run '${self} init'`);
    else if (lf(live) === lf(owned[ref].content)) skips || report.ok('pre-push hook installed and current');
    else if (!namesCommand(live, cfg.kbCommand)) fail(`pre-push hook does not run '${cfg.kbCommand} check' — ${ours ? `${replace}, or put that command into it` : `it is not kb-kit's: add the gate of ${ref} to it, and keep what it does`}`);
    else if (fs.existsSync(abs(cfg, ref)) && lf(live) === lf(fs.readFileSync(abs(cfg, ref), 'utf8'))) report.info(`pre-push hook is as old as ${ref}: '${self} init --force' brings both up to date`);
    else report.warn(`pre-push hook differs from ${ref} — fine if customised on purpose${ours ? `, else ${replace}` : ''}`);
  } else report.info('not a git repo — pre-push hook not applicable');

  // The kb hooks' registration in .claude/settings.json.
  const settingsPath = abs(cfg, '.claude/settings.json');
  if (!fs.existsSync(settingsPath)) fail(`.claude/settings.json MISSING, so neither kb hook runs — re-run '${self} init'`);
  else {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      for (const [event, script] of Object.entries(host.hooks)) {
        const entries = Array.isArray(settings?.hooks?.[event]) ? settings.hooks[event] : [];
        if (entries.some((e) => isFlatKbHook(e, script))) {
          fail(`.claude/settings.json: the kb ${event} entry is flat {type, command}; Claude Code needs {hooks: [...]} and rejects the file — re-run '${self} init' to repair it`);
        } else if (entries.some((e) => isNestedKbHook(e, script))) {
          report.ok(`${event} hook registered in .claude/settings.json`);
          // An entry that runs the file itself, not through a shell, needs the file to be executable.
          const file = `.claude/hooks/${script}`;
          const direct = hookCommands(entries, script).some((c) => /^\s*\S*\.claude[\\/]+hooks[\\/]/.test(c)); // the hook is the command's first word
          const fix = direct && fs.existsSync(abs(cfg, file)) ? makeProgram(cfg.root, file) : null;
          if (fix) fail(`${file} is not executable, and its ${event} entry runs it as a program, so the hook fails on macOS and Linux (a file committed from Windows has no executable bit) — run '${fix}' and commit`);
        } else fail(`.claude/settings.json: kb ${event} hook not registered (.claude/hooks/${script}) — re-run '${self} init'`);
      }
      // An entry that runs a kb-kit hook under the name this project does not use, where no such file is:
      // a rename of the hooks done by half. Claude Code reports a failed hook each time.
      const entries = Object.values(settings?.hooks ?? {}).flat();
      const commands = entries.flatMap((e) => [e, ...(Array.isArray(e?.hooks) ? e.hooks : [])]).map((h) => String(h?.command ?? ''));
      const named = commands.flatMap((c) => [...c.matchAll(PROJECT_HOOK)].map((m) => m[1].replace(/[\\/]+/g, '/')));
      for (const p of new Set(named)) {
        if (p in owned) continue;
        if (fs.existsSync(abs(cfg, p))) {
          if (/^# m?kb (SessionStart|Stop) hook/m.test(fs.readFileSync(abs(cfg, p), 'utf8'))) fail(`.claude/settings.json: an entry runs ${p}, kb-kit's hook under its other name, so it runs twice — remove that entry and the file`);
        } else fail(`.claude/settings.json: an entry runs ${p}, which this project does not have — point it at the hook that is there, or remove the entry`);
      }
    } catch {
      fail('.claude/settings.json: unparseable — register the kb hooks manually');
    }
  }

  // Projection invariants (concepts single-home, duplicate ids, dated status notes) in memory.
  if (!runProjections(cfg, report, { write: false })) healthy = false;

  if (healthy) report.ok('doctor: adoption healthy');
  return healthy;
}
