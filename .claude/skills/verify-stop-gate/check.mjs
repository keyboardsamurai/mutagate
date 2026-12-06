// Model-checks Target.tla with TLC, then replays the findings on the real code (repro.mjs).
// Run from the repo root: node .claude/skills/verify-stop-gate/check.mjs [--mutants] [--combined] [--anchors]
// --anchors: only resolve the code anchors of this skill (no TLC); exit 1 when one does not resolve, a citation has a bare
// line number, or there are fewer anchors than FLOOR.
// Exit 0: every check gave its expected outcome. Exit 1: read the table. Exit 2: no TLC.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { report as anchorReport } from './anchors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), REPO = path.resolve(HERE, '../../..');
const JAR = process.env.TLA2TOOLS || path.join(os.homedir(), '.cache/tla/tla2tools.jar');
const PINNED = 'd15655eeaff4b3f7b3d65c46b838bc0f35d131b2ef4b1e473689b62c98d4726f'; // TLC2 2026.10.24.013619 (rev 2ef2af8)
const SYNC = '1753716', COVERED = ['scripts/mutagate.mjs', 'scripts/harness.cjs', 'scripts/inputs.cjs', 'scripts/copilot.cjs', 'scripts/base.cjs'];
const BOUNDS = process.env.BOUNDS || 'MaxEdits = 5 MaxStops = 5 MaxRounds = 2'; // MaxRounds 2 is DEFAULTS.maxRounds; BOUNDS='...' for another run
const pairBounds = process.env.TWO_BOUNDS || 'MaxEdits = 3 MaxStops = 2 MaxRounds = 2';
const config = (targets, bounds, { revert = false, discovery = false, lateBase = false, copilot = false, adapted = false } = {}) =>
  (`NumTargets = ${targets} ${bounds} Revert = ${revert} Discovery = ${discovery} LateBase = ${lateBase} Copilot = ${copilot} Adapted = ${adapted} ` +
   `StreakCap = ${copilot ? 2 : 8} MaxCli = ${copilot ? 1 : 0}`).replace(/true|false/g, s => s.toUpperCase());
const CONFIGS = {
  revert: config(1, BOUNDS, { discovery: true, revert: true }),
  noRevert: config(1, BOUNDS, { discovery: true }),
  lateBase: config(1, BOUNDS, { discovery: true, revert: true, lateBase: true }),
  two: config(2, pairBounds),
  copilot: config(1, process.env.COPILOT_BOUNDS || 'MaxEdits = 2 MaxStops = 3 MaxRounds = 2', { copilot: true }),
  adapted: config(1, 'MaxEdits = 3 MaxStops = 3 MaxRounds = 2', { adapted: true }),
  combined: config(2, pairBounds, { discovery: true }),
};
const configs = process.env.ONLY?.split(',') ?? Object.keys(CONFIGS).filter(k => k !== 'combined' || process.argv.includes('--combined'));
if (configs.some(k => !Object.hasOwn(CONFIGS, k))) throw Error(`ONLY takes ${Object.keys(CONFIGS)}`);
const safety = ['SilentStopMeansPassOnTheseFiles', 'UsableResultIsOfTheseFiles', 'BelowBlocksBeforeStop', 'BlocksAreBounded', 'NoDroppedWakeClaim'];
const goals = ['GoalNeverStopsClean'];
// Broken variants of the code, written into the model: each must break the properties it names (--mutants).
const MUTANTS = [
  ['runTarget publishes without the second fingerprint and stat keys (mutagate.mjs#publish:"now === fp && unwritten" drops both)',
    'Fresh(i) == target[i].generation = run[i].generation /\\ content[i] = run[i].fp /\\ edits[i] = run[i].stamp', 'Fresh(i) == target[i].generation = run[i].generation',
    [['noRevert', 'SilentStopMeansPassOnTheseFiles', 'broken']]], // P2 still holds: the stored fingerprint is the old one, and loadResult rejects it
  ['loadResult ignores the fingerprint (mutagate.mjs#loadResult:"t.fingerprint !==")',
    '          /\\ target[i].fingerprint = content[i]\n', '',
    [['noRevert', 'SilentStopMeansPassOnTheseFiles', 'broken'], ['noRevert', 'UsableResultIsOfTheseFiles', 'broken']]],
  ['claimBlock ignores maxRounds (mutagate.mjs#claimBlock:"t.blocks >= c.config.maxRounds")',
    '/\\ o = "below" => t.blocks < MaxRounds', '/\\ TRUE', [['noRevert', 'BlocksAreBounded', 'broken']]],
  ['claimBlock ignores the pending flag (mutagate.mjs#claimBlock:"once ? t[once]")',
    '/\\ o = "pending" => ~t.pendingBlocked', '/\\ TRUE', [['noRevert', 'BlocksAreBounded', 'broken']]],
  ['F2 back: claimBlock counts the one-time blocks in t.blocks (mutagate.mjs#claimBlock:"t.blocks++")',
    'THEN [t EXCEPT !.blocks = @ + (IF o = "below" /\\ ~takeover THEN 1 ELSE 0)', 'THEN [t EXCEPT !.blocks = @ + 1', [['noRevert', 'BelowBlocksBeforeStop', 'broken']]],
  ['F1 back: runTarget ignores the stat keys and compares only the bytes (mutagate.mjs#publish:"now === fp && unwritten" drops unwritten)',
    'content[i] = run[i].fp /\\ edits[i] = run[i].stamp', 'content[i] = run[i].fp',
    [['revert', 'SilentStopMeansPassOnTheseFiles', 'broken'], ['revert', 'UsableResultIsOfTheseFiles', 'broken']]],
  ['F3: remove the entire final pass', 'revisit == i = 2', 'revisit == FALSE /\\ i = 2',
    [['two', 'SilentStopMeansPassOnTheseFiles', 'broken']]],
  ['F4: trust the pre-lock Result', 'same /\\ cp.eligible /\\ current /\\', 'same /\\ cp.eligible /\\',
    [['copilot', 'DrainSendsNoReplacedReport', 'broken']]],
  ['ignore the Copilot block limit', '(takeover \\/ Claims(t, o)) /\\ ~limited', '(takeover \\/ Claims(t, o))',
    [['copilot', 'StreakBounded', 'broken']]],
  ['omit the durable streak increment', '!.streak = IF claim THEN @ + 1 ELSE @', '!.streak = @',
    [['copilot', 'StreakBounded', 'broken']]],
  ['watchdog allows silently', 'stop\' = "warned"', 'stop\' = "allowed"',
    [['copilot', 'SilentStopMeansPassOnTheseFiles', 'broken']]],
  ['omit schedulePending', '!.worker = @ \\/ pending', '!.worker = @',
    [['copilot', 'GoalNeverRunsWorker', 'holds']]],
  ['warn on the first newly low score at the final check', 'claim == (takeover \\/ Claims(t, o)) /\\ ~limited', 'claim == ~(acc = "recheck" /\\ o = "below") /\\ (takeover \\/ Claims(t, o)) /\\ ~limited',
    [['two', 'BelowBlocksBeforeStop', 'broken']]],
  ['drain ignores the current generation', 'target[1].fingerprint = cp.fp /\\ target[1].resultGeneration = target[1].generation',
    'target[1].fingerprint = cp.fp', [['copilot', 'DrainSendsNoReplacedReport', 'broken']]],
  ['root Stop skips discovery (harness.cjs#stop, mutagate.mjs#rootGate)',
    'found(i) == Discovery /\\ ChangedInSession(i) /\\ ~target[i].registered', 'found(i) == FALSE',
    [['revert', 'SilentStopMeansPassOnTheseFiles', 'broken'], ['noRevert', 'SilentStopMeansPassOnTheseFiles', 'broken']]],
  ['discover leaves the missing base unrecorded (mutagate.mjs#discover:"sessionBase(c)")',
    'base\' = IF rec THEN [at |-> "stop", test |-> test] ELSE base', "base' = base",
    [['lateBase', 'SilentStopMeansPassOrBaseLimit', 'broken']]],
  ['a hooked Target edit retains its found mark (mutagate.mjs#recordWrite:"delete t.found")',
    '[ClearMarks EXCEPT ![i].generation = @ + 1]', '[target EXCEPT ![i].generation = @ + 1]',
    [['noRevert', 'WorkerOnlyWithMark', 'broken']]],
  ['the marked worker starts after its mark clears (mutagate.mjs#main:"args.found")',
    '  /\\ target[i].found\n', '', [['noRevert', 'WorkerOnlyWithMark', 'broken']]],
  ['the second worker attempt starts after its mark clears (mutagate.mjs#hasFoundMark)',
    '/\\ run[i].by = "foundWorker" => target[i].found', '/\\ TRUE', [['noRevert', 'WorkerOnlyWithMark', 'broken']]],
  ['the marked worker publishes after its mark clears (mutagate.mjs#publish:"latest.found")',
    'Publishable(i) == Fresh(i) /\\ (run[i].by = "foundWorker" => target[i].found)', 'Publishable(i) == Fresh(i)',
    [['noRevert', 'WorkerOnlyWithMark', 'broken']]],
  ['an unrelated hooked write retains the mark (mutagate.mjs#recordWrite:"delete t.found")',
    "target' = ClearMarks\n", "target' = target\n", [['noRevert', 'WorkerOnlyWithMark', 'broken']]],
  ['adapted wake ignores the shared cap', 'claim == Claims(t, o)\n     IN target', 'claim == TRUE\n     IN target',
    [['adapted', 'BlocksAreBounded', 'broken']]],
  ['adapted wake spends no round', '!.wake = "none", !.blocks = @ + (IF o = "below" THEN 1 ELSE 0)', '!.wake = "none", !.blocks = @',
    [['adapted', 'BlocksAreBounded', 'broken']]],
  ['omit the gate take-over of a held wake (mutagate.mjs#claimBlock:"t.woke >= wake")',
    'takeover == t.woke /\\ o \\in {"below", "error"}', 'takeover == FALSE',
    [['adapted', 'NoDroppedWakeClaim', 'broken']]],
];

// The code anchors of the model, its map, the replays and this skill (anchors.mjs); fewer than FLOOR, the count at the last sync, fail.
const FLOOR = 241;
const citations = ['Target.tla', 'Target.map.mjs', 'SKILL.md', 'check.mjs', 'repro.mjs'].map(f => path.relative(REPO, path.join(HERE, f)));
const broken = anchorReport(REPO, [...citations, 'test/stop-races.mjs'], FLOOR);
if (process.argv.includes('--anchors')) process.exit(broken ? 1 : 0);
const java = spawnSync('java', ['-version'], { encoding: 'utf8' });
if (!fs.existsSync(JAR) || java.status !== 0) {
  const reason = !fs.existsSync(JAR) ? 'missing TLC jar' : 'Java unavailable';
  for (const config of configs) console.log(`SKIPPED ${config}: ${reason}`);
  console.log(`${configs.length} configurations SKIPPED`);
  if (!fs.existsSync(JAR)) console.error(`No TLC at ${JAR}. Set TLA2TOOLS to a tla2tools.jar (pinned: TLC2 2026.10.24, sha256 ${PINNED}), or get one from https://github.com/tlaplus/tlaplus/releases.`);
  process.exit(2);
}
const sha = crypto.createHash('sha256').update(fs.readFileSync(JAR)).digest('hex');
if (sha !== PINNED) console.log(`warning: ${JAR} is not the pinned TLC (sha256 ${sha.slice(0, 12)}…); results can differ.`);

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-stop-gate-'));
function tlc(spec, config, invariants, name) {
  const dir = path.join(OUT, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Target.tla'), spec);
  fs.writeFileSync(path.join(dir, 'Target.cfg'), `SPECIFICATION Spec\nCONSTANTS ${CONFIGS[config]}\nINVARIANTS ${invariants.join(' ')}\n`);
  return new Promise(resolve => {
    const p = spawn('java', ['-Xmx768m', '-XX:+UseParallelGC', '-cp', JAR, 'tlc2.TLC', '-deadlock', '-workers', '1', '-metadir', path.join(dir, 'states'), '-config', 'Target.cfg', 'Target.tla'], { cwd: dir });
    let out = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('close', () => {
      fs.writeFileSync(path.join(dir, 'tlc.out'), out);
      const violated = out.match(/Invariant (\w+) is violated/)?.[1];
      resolve({ violated, holds: /No error has been found/.test(out), states: [...out.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1] || '?', file: path.join(dir, 'tlc.out') });
    });
  });
}

const base = fs.readFileSync(path.join(HERE, 'Target.tla'), 'utf8');
let bad = broken;
const started = performance.now();
console.log(`TLC | outputs ${OUT}`);
for (const config of configs) {
  const start = performance.now(), native = config === 'copilot', late = config === 'lateBase';
  async function check(spec, invariants, expected, label = '') {
    const r = await tlc(spec, config, invariants, `${config}-${label}${invariants[0]}`);
    return invariants.map(inv => {
      const got = r.holds ? 'holds' : r.violated === inv ? 'broken' : 'unchecked';
      const ok = got === expected;
      if (!ok) bad++;
      return `${label}${config.padEnd(8)} ${inv.padEnd(32)} ${got.padEnd(8)} ${r.states.padStart(7)} states  ${ok ? (label === 'L1 ' ? 'stated limit L1' : label ? 'ok, mutant caught' : expected === 'broken' ? 'ok, goal reached' : 'ok') : 'UNEXPECTED: ' + r.file}`;
    });
  }
  const rows = await Promise.all([
    ...(late ? [check(base, [safety[0]], 'broken', 'L1 ')] : []),
    check(base, [...(late ? safety.slice(1) : safety), ...(late ? ['SilentStopMeansPassOrBaseLimit'] : []),
      ...(!native && config !== 'two' ? ['WorkerOnlyWithMark'] : []), ...(native ? ['StreakBounded', 'DrainSendsNoReplacedReport'] : [])], 'holds'),
    ...[...goals, ...(config === 'adapted' ? ['GoalNeverClaimsWake'] : []), ...(native ? ['GoalNeverLimited', 'GoalNeverDrains', 'GoalNeverRunsWorker'] : [])].map(inv => check(base, [inv], 'broken')),
  ]);
  console.log(rows.flat().join('\n'));
  if (process.argv.includes('--mutants')) for (const [i, [what, from, to, expects]] of MUTANTS.entries()) {
    for (const [which, inv, expected] of expects) if (config === which) {
      if (!base.includes(from)) { console.log(`mutant ${i+1} no longer applies: ${what}`); bad++; break; }
      console.log(...await check(base.replace(from, to), [inv], expected, `M${i+1} `));
    }
  }
  console.log(`${config} ${((performance.now()-start)/1000).toFixed(1)} s | ${CONFIGS[config]}`);
}

const diff = spawnSync('git', ['diff', '-U0', SYNC, '--', ...COVERED], { cwd: REPO, encoding: 'utf8' }).stdout || '';
const hunks = diff.split('\n').filter(l => l.startsWith('+++ ') || l.startsWith('@@'));
console.log(hunks.length ? `covered files changed since sync commit ${SYNC}; check these hunks against SKILL.md "Coverage":\n  ${hunks.join('\n  ')}` : `covered files unchanged since sync commit ${SYNC}`);

const repro = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'repro.mjs'], { cwd: HERE, encoding: 'utf8' });
const lines = (repro.stdout + repro.stderr).split('\n').filter(l => /^\s*[✔✖]/.test(l));
console.log(`real-code replays (repro.mjs):\n${lines.join('\n')}`);
if (repro.status !== 0) { bad++; console.log(repro.stdout.slice(-3000)); }
console.log('KNOWN GAP kill-after-claimBlock: a kill can use one round before the harness gets the block (verify-hook-atomicity).');
console.log(`total ${((performance.now()-started)/1000).toFixed(1)} s`);
console.log(bad ? `${bad} unexpected outcome(s)` : 'all outcomes as expected');
process.exit(bad ? 1 : 0);
