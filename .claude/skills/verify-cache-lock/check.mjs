// Model-checks Lock.tla with TLC, then replays the model paths on the real code (repro.mjs).
// Run from the repo root: node .claude/skills/verify-cache-lock/check.mjs [--mutants | --anchors]
// --anchors: only resolve the code anchors of this skill (no TLC); exit 1 when one does not resolve, a citation has a bare
// line number, or there are fewer anchors than FLOOR.
// Exit 0: every check gave its expected outcome. Exit 1: read the table. Exit 2: no TLC.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { report as anchorReport, anchorsOf, resolve as resolveAnchor } from '../verify-stop-gate/anchors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), REPO = path.resolve(HERE, '../../..');
const JAR = process.env.TLA2TOOLS || path.join(os.homedir(), '.cache/tla/tla2tools.jar');
const PINNED = 'd15655eeaff4b3f7b3d65c46b838bc0f35d131b2ef4b1e473689b62c98d4726f'; // TLC2 2026.10.24.013619 (rev 2ef2af8)
const SYNC = 'ee348db', FILE = 'scripts/mutagate.mjs';
// The symbols that SKILL.md Coverage names, as anchors: a hunk of FILE that meets the span of one needs a model review.
const COVERED = ['read', 'json', 'cacheJson', 'atomic', 'state', 'alive', 'owner', 'dead', 'abandoned', 'create', 'abandonedBreak', 'pause', 'breakLock', 'lock', 'updateState'].map(s => ['mutagate.mjs', s].join('#'));
const PROCS = process.env.PROCS || '3'; // PROCS=4: only the kill rows, or the configurations in CONFIGS (CONFIGS=sleepKill,freeze)
const ONLY = process.env.CONFIGS?.split(',');
// What goes wrong in each configuration, besides every order of the steps of the processes.
const CONFIGS = {
  kill: 'MaxKills = 2 MaxSleeps = 0 MaxFreezes = 0',      // a signal ends up to 2 processes at any step
  sleep: 'MaxKills = 0 MaxSleeps = 1 MaxFreezes = 0',     // the system sleeps once for over 60 s
  sleepKill: 'MaxKills = 1 MaxSleeps = 1 MaxFreezes = 0',
  freeze: 'MaxKills = 0 MaxSleeps = 0 MaxFreezes = 1',    // one process stops once for over 60 s
  mixed: 'MaxKills = 1 MaxSleeps = 1 MaxFreezes = 1',     // one of each; about 760,000 states
  kill4: 'Procs = 4 MaxKills = 2 MaxSleeps = 0 MaxFreezes = 0', // kill with four processes; about 1,700,000 states
  // Process 1 has a short budget (the prune, waitLock or runTarget near its deadline); the others as above.
  sleepShort: 'MaxKills = 0 MaxSleeps = 1 MaxFreezes = 0 Short = {1}',
  sleepKillShort: 'MaxKills = 1 MaxSleeps = 1 MaxFreezes = 0 Short = {1}',
  freezeShort: 'MaxKills = 0 MaxSleeps = 0 MaxFreezes = 1 Short = {1}',
  mixedShort: 'MaxKills = 1 MaxSleeps = 1 MaxFreezes = 1 Short = {1}',
};
const BIG = ['mixed', 'kill4', 'mixedShort']; // TLC gets all cores for these
// [config, invariant, expected]: holds, a finding id (expected broken), goal (expected broken: the model can break a lock),
// or ceiling (expected broken: ADR-0023 says that a holder that does not touch its lock loses it).
const CHECKS = [
  ['kill', 'OneHolder', 'holds'],
  ['kill', 'NoLostUpdate', 'holds'],
  ['kill', 'DepthIsEnough', 'holds'],
  ['kill', 'GoalNoTakeover', 'goal'],
  ['sleep', 'OneHolder', 'holds'],
  ['sleep', 'NoLostUpdate', 'holds'],
  ['sleepKill', 'OneHolder', 'holds'],
  ['sleepKill', 'NoLostUpdate', 'holds'],
  ['sleepKill', 'DepthIsEnough', 'holds'],
  ['freeze', 'OneHolder', 'ceiling'],
  ['freeze', 'HealthyHoldersExclude', 'holds'],
  ['freeze', 'DepthIsEnough', 'holds'],
  ['mixed', 'HealthyHoldersExclude', 'holds'],
  ['kill4', 'OneHolder', 'holds'],
  ['sleepShort', 'OneHolder', 'holds'],
  ['sleepShort', 'NoLostUpdate', 'holds'],
  ['sleepKillShort', 'OneHolder', 'holds'],
  ['sleepKillShort', 'NoLostUpdate', 'holds'],
  ['sleepKillShort', 'DepthIsEnough', 'holds'],
  ['freezeShort', 'HealthyHoldersExclude', 'holds'],
  ['mixedShort', 'HealthyHoldersExclude', 'holds'],
];
// Variants of the code, written into the model (--mutants): [what, [[model text, its replacement]...], [[config, invariant, expected]...]].
const NOLINKS = ['HardLinks == TRUE', 'HardLinks == FALSE'], NORECHECK = ['still == Abandoned(k, n[i][k])', 'still == TRUE'];
const MUTANTS = [
  ['create is not exclusive (mutagate.mjs#create:"fs.linkSync(mine, p)", linkSync with no EEXIST)',
    [['  /\\ IF file[k].pid = 0\n       THEN /\\ file\' = [file EXCEPT ![k] = [pid |-> i', '  /\\ IF TRUE\n       THEN /\\ file\' = [file EXCEPT ![k] = [pid |-> i']],
    [['kill', 'OneHolder', 'broken'], ['kill', 'NoLostUpdate', 'broken']]],
  ['a waiter removes an abandoned lock without the break lock (mutagate.mjs#lock:"breakLock(p, mine, body)")',
    [['/\\ lvl\' = [lvl EXCEPT ![i] = k + 1]                        \\* breakLock(p), mutagate.mjs#lock:"breakLock(p, mine, body)", mutagate.mjs#breakLock\n                      /\\ pc\' = [pc EXCEPT ![i][k] = "wait", ![i][k + 1] = "open"]',
      '/\\ lvl\' = lvl\n                      /\\ pc\' = [pc EXCEPT ![i][k] = "reread"]']],
    [['kill', 'OneHolder', 'broken'], ['kill', 'NoLostUpdate', 'broken']]],
  // With hard links a lock file holds its token from the first instant, so the same token is the same file. The second abandoned check
  // then keeps only the lock of a frozen holder that touched it again (inside the ceiling). With no hard links it is necessary: variant 11.
  ['the breaker does not check abandoned again under the break lock (mutagate.mjs#lock:"n.token === o.token && abandoned(p, n)", mutagate.mjs#breakLock:"n.token === o.token && abandonedBreak(b, n)")', [NORECHECK],
    [['kill', 'OneHolder', 'holds'], ['sleepKill', 'OneHolder', 'holds']]],
  ['a waiter breaks the old lock of a live pid with no wait (mutagate.mjs#lock:"seen.sum >= 15000" drops the wait of 15 s of watched time)',
    [['window == ~Tended(0)', 'window == TRUE']],
    [['sleep', 'OneHolder', 'broken'], ['sleep', 'NoLostUpdate', 'broken']]],
  // The two token checks. While only kills happen a process that runs never loses its lock, so they guard nothing there.
  // Since the fix of F1 and F2 they are necessary: one after a sleep, one after a freeze.
  ['the breaker does not compare n.token with o.token (mutagate.mjs#lock:"n.token === o.token && abandoned(p, n)")',
    [['same == n[i][k] # Gone /\\ n[i][k] = o[i][k]', 'same == k = 0 \\/ (n[i][k] # Gone /\\ n[i][k] = o[i][k])']],
    [['kill', 'OneHolder', 'holds'], ['sleepKill', 'OneHolder', 'broken']]],
  ['release removes the lock file without the token check (mutagate.mjs#lock:"owner(p)?.token === token")',
    [['IF Owner(file[0]) = i THEN "drop"', 'IF TRUE THEN "drop"']],
    [['kill', 'OneHolder', 'holds'], ['freeze', 'HealthyHoldersExclude', 'broken']]],
  // The code before the fix of F1 and F2, one root at a time.
  [`F1 before the fix, empty lock file: create is 'wx', then the write (mutagate.mjs#create:"fs.writeFileSync(fd, body)"; today only with no hard links)`, [NOLINKS],
    [['kill', 'OneHolder', 'holds'], ['kill', 'NoLostUpdate', 'holds'], ['sleepKill', 'OneHolder', 'broken'], ['freeze', 'HealthyHoldersExclude', 'broken']]],
  ['F1 before the fix, missing lock file: owner reads no file as {} (mutagate.mjs#owner)',
    [['Owner(f) == IF f.pid = 0 THEN Gone ELSE IF f.written THEN f.pid ELSE 0', 'Owner(f) == IF f.pid # 0 /\\ f.written THEN f.pid ELSE 0']],
    [['mixed', 'HealthyHoldersExclude', 'broken']]],
  ['F1 before the fix, break lock: a waiter breaks a break lock that is over 60 s old (mutagate.mjs#abandonedBreak)',
    [['ELSE Dead(ow) \\/ (ow = 0 /\\ file[k].pid # 0 /\\ file[k].old)', 'ELSE file[k].pid # 0 /\\ (file[k].old \\/ Dead(ow))']],
    [['sleepKill', 'OneHolder', 'broken'], ['sleepKill', 'NoLostUpdate', 'broken']]],
  ['F2 before the fix: release removes the lock file without the break lock (mutagate.mjs#lock:"breakLock(p, mine, body)")',
    [['  /\\ pc\' = [pc EXCEPT ![i][0] = "rwait", ![i][1] = "open"]\n  /\\ lvl\' = [lvl EXCEPT ![i] = 1]', '  /\\ pc\' = [pc EXCEPT ![i][0] = "mine"]\n  /\\ lvl\' = lvl']],
    [['freeze', 'HealthyHoldersExclude', 'broken']]],
  ['variant 3 with no hard links: an empty lock file has no token, and only the second abandoned check keeps a new, still empty file', [NOLINKS, NORECHECK],
    [['kill', 'OneHolder', 'broken'], ['kill', 'NoLostUpdate', 'broken']]],
  // The token compare of a break lock. Three processes cannot fault it. With four, a holder removes its break lock and is killed
  // later; a breaker that read it before then takes it for the dead holder of the break lock that is there now.
  ['a breaker removes a break lock without the token compare (mutagate.mjs#breakLock:"n.token === o.token && abandonedBreak(b, n)")',
    [['same == n[i][k] # Gone /\\ n[i][k] = o[i][k]', 'same == k > 0 \\/ (n[i][k] # Gone /\\ n[i][k] = o[i][k])']],
    [['kill', 'OneHolder', 'holds'], ['kill4', 'OneHolder', 'broken']]],
  ['F3 before the fix: the wait for a live pid is half the budget when that is under 15 s (mutagate.mjs#lock:"seen.sum >= 15000")',
    [['FixedWindow == TRUE', 'FixedWindow == FALSE']],
    [['sleep', 'OneHolder', 'holds'], ['sleepShort', 'OneHolder', 'broken'], ['sleepShort', 'NoLostUpdate', 'broken'], ['sleepKillShort', 'OneHolder', 'broken'], ['mixedShort', 'HealthyHoldersExclude', 'broken']]],
  // A clock that counts a system sleep (macOS) ends a wait that spans the sleep; with kills only it changes nothing.
  ['F4 before the fix: the wait for a live pid is now - seen.at on performance.now, with no cap per poll (mutagate.mjs#lock:"Math.min(now - seen.at, 1000)")',
    [['Capped == TRUE', 'Capped == FALSE']],
    [['kill', 'OneHolder', 'holds'], ['sleep', 'OneHolder', 'broken'], ['sleep', 'NoLostUpdate', 'broken'], ['sleepKill', 'OneHolder', 'broken'], ['mixed', 'HealthyHoldersExclude', 'broken']]],
];

// The code anchors of the model, its map, the replays and this skill (anchors.mjs); fewer than FLOOR, the count at the last sync, fail.
const FLOOR = 160, broken = anchorReport(REPO, ['Lock.tla', 'Lock.map.mjs', 'SKILL.md', 'check.mjs', 'repro.mjs'].map(f => path.relative(REPO, path.join(HERE, f))), FLOOR);
if (process.argv.includes('--anchors')) process.exit(broken ? 1 : 0);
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
  fs.writeFileSync(path.join(dir, 'Lock.cfg'), `SPECIFICATION Spec\nCONSTANTS ${CONFIGS[config].includes('Procs') ? '' : `Procs = ${PROCS} `}${CONFIGS[config]}${CONFIGS[config].includes('Short') ? '' : ' Short = {}'}\nINVARIANT ${inv}\n`);
  return new Promise(resolve => {
    const p = spawn('java', ['-XX:+UseParallelGC', '-cp', JAR, 'tlc2.TLC', '-deadlock', '-workers', PROCS === '3' && !BIG.includes(config) ? '1' : 'auto', '-metadir', path.join(dir, 'states'), '-config', 'Lock.cfg', 'Lock.tla'], { cwd: dir });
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
const jobs = CHECKS.filter(([config]) => ONLY ? ONLY.includes(config) : PROCS === '3' || config === 'kill').map(([config, inv, expected]) => tlc(base, config, inv, `${config}-${inv}`).then(r => ({ config, inv, expected, ...r })));
let gone = 0; // variants whose model text is gone
if (process.argv.includes('--mutants') && PROCS === '3') MUTANTS.forEach(([what, edits, expects], i) => {
  if (edits.some(([from]) => !base.includes(from))) { console.log(`variant ${i + 1} no longer applies (model text changed): ${what}`); gone++; return; }
  const spec = edits.reduce((text, [from, to]) => text.replace(from, to), base);
  for (const [config, inv, expected] of expects)
    jobs.push(tlc(spec, config, inv, `variant${i + 1}-${config}-${inv}`).then(r => ({ config, inv, expected, variant: `${i + 1}. ${what}`, ...r })));
});
const results = await Promise.all(jobs);

let bad = gone + broken;
console.log(results[0].version || 'TLC version unknown', `| Procs = ${PROCS} | outputs ${OUT}`);
for (const r of results) {
  const want = r.expected === 'holds' ? 'holds' : 'broken';
  const ok = r.variant ? `ok, ${want} on this variant` : { holds: 'ok', goal: 'ok, goal reached', ceiling: 'ok, the ceiling that ADR-0023 states' }[r.expected] || `ok, known finding ${r.expected}`;
  const verdict = r.got === 'error' ? 'MODEL ERROR: read tlc.out' : r.got === want ? ok
    : r.got === 'broken' ? 'NEW COUNTEREXAMPLE: real bug or model error, see SKILL.md' : r.variant ? 'VARIANT NOT BROKEN: the check no longer guards this code' : `NOT BROKEN: ${r.expected} looks fixed, update SKILL.md`;
  if (!verdict.startsWith('ok')) { bad++; console.log(`  spec, config and tlc.out: ${r.dir}`); }
  console.log(`${r.variant ? `[variant ${r.variant}] ` : ''}${r.config.padEnd(14)} ${r.inv.padEnd(21)} ${r.got.padEnd(6)} ${String(r.states).padStart(9)} states  ${verdict}`);
}

// Hunks that changed since the sync commit and meet the span of a covered anchor: the new side +c,d of a hunk (a 0-line hunk counts as line c), the spans in the working tree.
const diff = spawnSync('git', ['diff', '-U0', SYNC, '--', FILE], { cwd: REPO, encoding: 'utf8' }).stdout || '';
const spans = COVERED.flatMap(a => { const [x] = anchorsOf(a), r = x && resolveAnchor(REPO, x); return r?.why || !r ? [] : [r]; }); // 0-based lines
const hunks = diff.split('\n').filter(l => { const m = l.match(/^@@ -\S+ \+(\d+)(?:,(\d+))? /); if (!m) return false; const a = +m[1], b = a + Math.max(+(m[2] ?? 1), 1) - 1; return spans.some(s => a <= s.to + 1 && b >= s.from + 1); });
console.log(hunks.length ? `${FILE} changed in the covered symbols since sync commit ${SYNC}; check these hunks against SKILL.md "Coverage":\n  ${hunks.join('\n  ')}` : `covered symbols of ${FILE} unchanged since sync commit ${SYNC}`);

const repro = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'repro.mjs'], { cwd: HERE, encoding: 'utf8' });
const lines = (repro.stdout + repro.stderr).split('\n').filter(l => /^\s*[✔✖]/.test(l));
console.log(`real-code replays (repro.mjs):\n${[...new Set(lines)].join('\n')}`);
if (repro.status !== 0) { bad++; console.log(repro.stdout.slice(-3000)); }
console.log(bad ? `${bad} unexpected outcome(s)` : 'all outcomes as expected');
process.exit(bad ? 1 : 0);
