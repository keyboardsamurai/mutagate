// Model-checks Lock.tla with TLC, then replays the model paths on the real code (repro.mjs).
// Run from the repo root: node .claude/skills/verify-cache-lock/check.mjs [--mutants]
// Exit 0: every check gave its expected outcome. Exit 1: read the table. Exit 2: no TLC.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)), REPO = path.resolve(HERE, '../../..');
const JAR = process.env.TLA2TOOLS || path.join(os.homedir(), '.cache/tla/tla2tools.jar');
const PINNED = 'd15655eeaff4b3f7b3d65c46b838bc0f35d131b2ef4b1e473689b62c98d4726f'; // TLC2 2026.10.24.013619 (rev 2ef2af8)
const SYNC = '0450d88', FILE = 'scripts/mutagate.mjs', COVERED = [[25, 38], [113, 160]]; // json, cacheJson, atomic; state to updateState
const PROCS = process.env.PROCS || '3'; // PROCS=4: only the kill rows (the other configurations then need over 10 minutes and 12 GB)
// What goes wrong in each configuration, besides every order of the steps of the processes.
const CONFIGS = {
  kill: 'MaxKills = 2 MaxSleeps = 0 MaxFreezes = 0',      // a signal ends up to 2 processes at any step
  sleep: 'MaxKills = 0 MaxSleeps = 1 MaxFreezes = 0',     // the system sleeps once for over 60 s
  sleepKill: 'MaxKills = 1 MaxSleeps = 1 MaxFreezes = 0',
  freeze: 'MaxKills = 0 MaxSleeps = 0 MaxFreezes = 1',    // one process stops once for over 60 s
};
// [config, invariant, expected]: holds, a finding id (expected broken), goal (expected broken: the model can break a lock),
// or ceiling (expected broken: ADR-0023 says that a holder that does not touch its lock loses it).
const CHECKS = [
  ['kill', 'OneHolder', 'holds'],
  ['kill', 'NoLostUpdate', 'holds'],
  ['kill', 'DepthIsEnough', 'holds'],
  ['kill', 'GoalNoTakeover', 'goal'],
  ['sleep', 'OneHolder', 'holds'],
  ['sleep', 'NoLostUpdate', 'holds'],
  ['sleepKill', 'OneHolder', 'F1'],
  ['sleepKill', 'NoLostUpdate', 'F1'],
  ['sleepKill', 'DepthIsEnough', 'holds'],
  ['freeze', 'OneHolder', 'ceiling'],
  ['freeze', 'HealthyHoldersExclude', 'F2'],
  ['freeze', 'DepthIsEnough', 'holds'],
];
// Variants of the code, written into the model (--mutants): [what, model text, its replacement, [config, invariant, expected]...].
const MUTANTS = [
  ["lock opens the file with no 'wx' (mutagate.mjs:128)",
    '  /\\ IF file[k].tok = 0\n       THEN /\\ file\' = [file EXCEPT ![k] = [pid |-> i', '  /\\ IF TRUE\n       THEN /\\ file\' = [file EXCEPT ![k] = [pid |-> i',
    [['kill', 'OneHolder', 'broken'], ['kill', 'NoLostUpdate', 'broken']]],
  ['a waiter removes an abandoned lock without the .break lock (mutagate.mjs:140)',
    '/\\ lvl\' = [lvl EXCEPT ![i] = k + 1]                        \\* await lock(p + \'.break\', 0)\n                      /\\ pc\' = [pc EXCEPT ![i][k] = "wait", ![i][k + 1] = "open"]',
    '/\\ lvl\' = lvl\n                      /\\ pc\' = [pc EXCEPT ![i][k] = "reread"]',
    [['kill', 'OneHolder', 'broken'], ['kill', 'NoLostUpdate', 'broken']]],
  ['the breaker does not check abandoned(p, n) again under .break (mutagate.mjs:141)',
    '      abandoned == f.tok # 0 /\\ (f.old \\/ Dead(n[i][k]))', '      abandoned == TRUE',
    [['kill', 'OneHolder', 'broken'], ['kill', 'NoLostUpdate', 'broken']]],
  ['a waiter breaks the old lock of a live pid with no wait (mutagate.mjs:140 drops now - seen.at >= ...)',
    'window == IF k = 0 THEN ~Runs(f.pid) ELSE TRUE', 'window == TRUE',
    [['sleep', 'OneHolder', 'broken'], ['sleep', 'NoLostUpdate', 'broken']]],
  // The two token checks guard nothing while only kills happen: a process that runs never loses its lock then.
  // They matter after a sleep or a freeze, where F1 and F2 break the checks already. When these rows turn broken, a change made them necessary.
  ['the breaker does not compare n.token with o.token (mutagate.mjs:141)',
    'same == n[i][k].tok = o[i][k].tok', 'same == TRUE',
    [['kill', 'OneHolder', 'holds'], ['sleep', 'OneHolder', 'holds']]],
  ['release removes the lock file without the token check (mutagate.mjs:132)',
    "match' = [match EXCEPT ![i][0] = (Owner(file[0]).tok = tok[i][0])]", "match' = [match EXCEPT ![i][0] = TRUE]",
    [['kill', 'OneHolder', 'holds'], ['sleep', 'OneHolder', 'holds']]],
  // F1 has two roots. With the first one closed in the model, the second still breaks the check.
  ['F1, second root alone: two empty reads of the lock file never count as the same token (closes the first root, mutagate.mjs:141)',
    'same == n[i][k].tok = o[i][k].tok', 'same == n[i][k].tok # 0 /\\ n[i][k].tok = o[i][k].tok',
    [['sleepKill', 'OneHolder', 'broken']]],
];

if (!fs.existsSync(JAR)) {
  console.error(`No TLC at ${JAR}. Set TLA2TOOLS to a tla2tools.jar (pinned: TLC2 2026.10.24, sha256 ${PINNED}), or get one from https://github.com/tlaplus/tlaplus/releases.`);
  process.exit(2);
}
const sha = crypto.createHash('sha256').update(fs.readFileSync(JAR)).digest('hex');
if (sha !== PINNED) console.log(`warning: ${JAR} is not the pinned TLC (sha256 ${sha.slice(0, 12)}…); results can differ.`);

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-cache-lock-'));
function tlc(spec, config, inv, name) {
  const dir = path.join(OUT, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Lock.tla'), spec);
  fs.writeFileSync(path.join(dir, 'Lock.cfg'), `SPECIFICATION Spec\nCONSTANTS Procs = ${PROCS} ${CONFIGS[config]}\nINVARIANT ${inv}\n`);
  return new Promise(resolve => {
    const p = spawn('java', ['-XX:+UseParallelGC', '-cp', JAR, 'tlc2.TLC', '-deadlock', '-workers', PROCS === '3' ? '1' : 'auto', '-metadir', path.join(dir, 'states'), '-config', 'Lock.cfg', 'Lock.tla'], { cwd: dir });
    let out = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('close', () => {
      fs.writeFileSync(path.join(dir, 'tlc.out'), out);
      const got = new RegExp(`Invariant ${inv} is violated`).test(out) ? 'broken' : /No error has been found/.test(out) ? 'holds' : 'error';
      resolve({ got, states: [...out.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1] || '?', version: out.match(/TLC2 Version \S+/)?.[0], dir });
    });
  });
}

const base = fs.readFileSync(path.join(HERE, 'Lock.tla'), 'utf8');
const jobs = CHECKS.filter(([config]) => PROCS === '3' || config === 'kill').map(([config, inv, expected]) => tlc(base, config, inv, `${config}-${inv}`).then(r => ({ config, inv, expected, ...r })));
if (process.argv.includes('--mutants') && PROCS === '3') MUTANTS.forEach(([what, from, to, expects], i) => {
  if (!base.includes(from)) { console.log(`variant ${i + 1} no longer applies (model text changed): ${what}`); process.exitCode = 1; return; }
  for (const [config, inv, expected] of expects)
    jobs.push(tlc(base.replace(from, to), config, inv, `variant${i + 1}-${config}-${inv}`).then(r => ({ config, inv, expected, variant: `${i + 1}. ${what}`, ...r })));
});
const results = await Promise.all(jobs);

let bad = 0;
console.log(results[0].version || 'TLC version unknown', `| Procs = ${PROCS} | outputs ${OUT}`);
for (const r of results) {
  const want = r.expected === 'holds' ? 'holds' : 'broken';
  const ok = r.variant ? `ok, ${want} on this variant` : { holds: 'ok', goal: 'ok, goal reached', ceiling: 'ok, the ceiling that ADR-0023 states' }[r.expected] || `ok, known finding ${r.expected}`;
  const verdict = r.got === 'error' ? 'MODEL ERROR: read tlc.out' : r.got === want ? ok
    : r.got === 'broken' ? 'NEW COUNTEREXAMPLE: real bug or model error, see SKILL.md' : r.variant ? 'VARIANT NOT BROKEN: the check no longer guards this code' : `NOT BROKEN: ${r.expected} looks fixed, update SKILL.md`;
  if (!verdict.startsWith('ok')) { bad++; console.log(`  spec, config and tlc.out: ${r.dir}`); }
  console.log(`${r.variant ? `[variant ${r.variant}] ` : ''}${r.config.padEnd(9)} ${r.inv.padEnd(21)} ${r.got.padEnd(6)} ${String(r.states).padStart(9)} states  ${verdict}`);
}

// Hunks of the covered lines that changed since the sync commit.
const diff = spawnSync('git', ['diff', '-U0', SYNC, '--', FILE], { cwd: REPO, encoding: 'utf8' }).stdout || '';
const hunks = diff.split('\n').filter(l => { const m = l.match(/^@@ -(\d+)(?:,(\d+))? /); if (!m) return false; const a = +m[1], b = a + Math.max(+(m[2] ?? 1), 1) - 1; return COVERED.some(([x, y]) => a <= y && b >= x); });
console.log(hunks.length ? `${FILE} changed in the covered lines since sync commit ${SYNC}; check these hunks against SKILL.md "Coverage":\n  ${hunks.join('\n  ')}` : `covered lines of ${FILE} unchanged since sync commit ${SYNC}`);

const repro = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'repro.mjs'], { cwd: HERE, encoding: 'utf8' });
const lines = (repro.stdout + repro.stderr).split('\n').filter(l => /^\s*[✔✖]/.test(l));
console.log(`real-code replays (repro.mjs):\n${[...new Set(lines)].join('\n')}`);
if (repro.status !== 0) { bad++; console.log(repro.stdout.slice(-3000)); }
console.log(bad ? `${bad} unexpected outcome(s)` : 'all outcomes as expected');
process.exit(bad ? 1 : 0);
