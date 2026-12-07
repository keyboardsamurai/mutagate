import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import base from '../scripts/base.cjs';
import scope from '../scripts/scope.cjs';
import * as m from '../scripts/mutagate.mjs';

const source = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n';
function fixture(t, { init = true, subdir = '', file = 'src/a.js', content = source } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-scope-'))), top = path.join(dir, 'repo'), repo = path.join(top, subdir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const put = (text, name = file) => { const p = path.join(repo, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'test'); return git('rev-parse', 'HEAD'); };
  if (init) {
    const r = spawnSync('git', ['init', '-q', top]); assert.equal(r.status, 0);
    git('config', 'core.excludesFile', os.devNull); git('config', 'core.autocrlf', 'false');
  }
  put(content);
  const recordFile = path.join(dir, 'base.json'), record = (early = true) => base.record(repo, recordFile, () => true, { early }).base;
  return { dir, top, repo, file, git, put, commit, record, recordFile, descriptor: (b, name = file) => scope.descriptor(repo, name, b) };
}
const ranges = (f, b, intervals, file) => assert.deepEqual(f.descriptor(b, file), { kind: 'lines', file: file || f.file, head: b.head, lines: intervals });
const unavailable = (d, reason) => { assert.equal(d.kind, 'unavailable'); assert.match(d.reason, reason); assert.equal('lines' in d, false); };

test('clean edits give canonical inclusive current-line intervals before and after a commit', t => {
  const f = fixture(t); f.commit(); const b = f.record(); ranges(f, b, []);
  f.put(source.replace('two\nthree', 'TWO\nTHREE').replace('seven', 'SEVEN'));
  const index = fs.readFileSync(path.join(f.top, '.git/index')), objects = f.git('count-objects', '-v');
  ranges(f, b, [[2, 3], [7, 7]]);
  assert.deepEqual(fs.readFileSync(path.join(f.top, '.git/index')), index); assert.equal(f.git('count-objects', '-v'), objects, 'no captured text in the Git object database');
  f.git('add', '-A'); ranges(f, b, [[2, 3], [7, 7]]);
  f.commit(); assert.equal(f.git('diff', 'HEAD'), ''); ranges(f, b, [[2, 3], [7, 7]]);
  assert.deepEqual(f.record(), b, 'resume never moves the base');
});

test('dirty-at-start lines remain in scope, with and without another edit', t => {
  const f = fixture(t); f.commit(); f.put(source.replace('two', 'TWO')); const b = f.record();
  ranges(f, b, [[2, 2]]); f.put(source.replace('two', 'TWO').replace('five', 'FIVE'));
  ranges(f, b, [[2, 2], [5, 5]]); f.commit(); ranges(f, b, [[2, 2], [5, 5]]);
  assert.ok(b.dirty[f.file]); assert.equal('text' in b, false);
});

for (const before of [false, true]) test(`new file ${before ? 'before' : 'after'} the base selects all lines, untracked, staged and committed`, t => {
  const f = fixture(t); f.commit(); const name = 'src/new.js'; if (before) f.put(source, name); const b = f.record(); if (!before) f.put(source, name);
  const expected = { kind: 'all', file: name, head: b.head };
  assert.deepEqual(f.descriptor(b, name), expected); f.git('add', '-A'); assert.deepEqual(f.descriptor(b, name), expected);
  f.commit(); assert.deepEqual(f.descriptor(b, name), expected);
});

test('deleted lines select no neighbor; inserted lines use the current coordinates', t => {
  const f = fixture(t); f.commit(); const b = f.record(); f.put(source.replace('two\nthree\n', '')); ranges(f, b, []);
  f.put(source.replace('two\nthree\n', '').replace('six', 'SIX')); ranges(f, b, [[4, 4]]);
  f.put('zero\n' + source); ranges(f, b, [[1, 1]]);
  f.put(''); ranges(f, b, []);
  fs.rmSync(path.join(f.repo, f.file)); unavailable(f.descriptor(b), /Target file is unavailable/);
});

test('rename uses a new path and all lines, without rename inference', t => {
  const f = fixture(t); f.commit(); const b = f.record(), name = 'src/moved.js';
  f.git('mv', f.file, name); assert.equal(f.descriptor(b, name).kind, 'all');
  unavailable(f.descriptor(b), /Target file is unavailable/); f.commit(); assert.equal(f.descriptor(b, name).kind, 'all');
});

test('mode-only changes are empty but whitespace changes count', t => {
  const f = fixture(t); f.commit(); const b = f.record(); f.git('update-index', '--chmod=+x', f.file);
  ranges(f, b, []); f.put(source.replace('two', '  two ')); ranges(f, b, [[2, 2]]);
});

test('a non-ancestor branch move keeps the original commit as the score base', t => {
  const f = fixture(t); const first = f.commit(); f.put(source.replace('two', 'TWO')); f.commit(); const b = f.record();
  f.git('checkout', '-q', first); assert.notEqual(base.reference(f.repo, b), b.head); ranges(f, b, [[2, 2]]);
  f.put(source.replace('five', 'FIVE')); ranges(f, b, [[2, 2], [5, 5]]);
});

test('a file absent from the current index but present in the base uses its current bytes', t => {
  const f = fixture(t); f.commit(); const b = f.record(); f.git('rm', '--cached', f.file);
  f.put(source.replace('two', 'TWO')); ranges(f, b, [[2, 2]]);
  assert.equal(f.git('ls-files', '-z'), '', 'the user index stays unchanged');
});

for (const flag of ['--assume-unchanged', '--skip-worktree']) test(`current bytes count even when the user index has ${flag}`, t => {
  const f = fixture(t); f.commit(); const b = f.record(); f.git('update-index', flag, f.file);
  f.put(source.replace('two', 'TWO')); const index = fs.readFileSync(path.join(f.top, '.git/index'));
  assert.equal(f.git('diff', 'HEAD', '--', f.file), '', 'the ordinary index conceals this edit');
  ranges(f, b, [[2, 2]]); assert.deepEqual(fs.readFileSync(path.join(f.top, '.git/index')), index);
});

for (const [label, change, reason] of [
  ['late', b => ({ ...b, early: false }), /recorded late/],
  ['legacy', ({ early, ...b }) => b, /provenance is unknown/],
  ['unknown provenance', b => ({ ...b, early: 'true' }), /provenance is unknown/],
  ['absent', () => null, /absent/],
  ['corrupt', b => ({ ...b, dirty: null }), /invalid/],
  ['wrong schema', b => ({ ...b, schema: 2 }), /invalid/],
  ['unborn', b => ({ ...b, head: null }), /no commit/],
  ['missing commit object', b => ({ ...b, head: 'a'.repeat(40) }), /commit is unavailable/],
  ['invalid commit identity', b => ({ ...b, head: '--help' }), /no commit/]
]) test(`${label} base is unavailable, never empty`, t => {
  const f = fixture(t); f.commit(); const b = f.record(); unavailable(f.descriptor(change(b)), reason);
});

test('disabled base and no Git fall back even with a valid-looking base', t => {
  const f = fixture(t); f.commit(); const b = f.record();
  unavailable(scope.descriptor(f.repo, f.file, b, { disabled: true }), /disabled/);
  fs.rmSync(path.join(f.top, '.git'), { recursive: true }); unavailable(f.descriptor(b), /Git rev-parse failed/);
});

test('a missing Git executable falls back', t => {
  const f = fixture(t); f.commit(); const b = f.record(), old = process.env.PATH;
  try { process.env.PATH = f.dir; unavailable(f.descriptor(b), /Git is unavailable/); } finally { process.env.PATH = old; }
});

test('the base dirty-file cap does not limit score scope against its commit', t => {
  const f = fixture(t); f.commit(); const b = f.record(); f.put(source.replace('two', 'TWO'));
  for (const retained of ['all', 'tests', 'none']) ranges(f, { ...b, scope: retained, dirty: {} }, [[2, 2]]);
});

for (const file of ['src/a b ü.js', 'src/[ab]*?.js', 'src/:(glob)*.js', 'src/a\tline\n.js', '-a,b.js']) test(`literal path below the Git top: ${JSON.stringify(file)}`, t => {
  // Windows cannot create *, ?, :, tab or newline names. Still exercise a literal glob path there, and assert the unavailable path's fallback.
  const forbidden = process.platform === 'win32' && /[<>:"|?*\x00-\x1f]/.test(file);
  const f = fixture(t, { subdir: 'nested project/é', file: forbidden ? 'src/[ab] (literal).js' : file }); f.put(source, 'src/neighbor.js'); f.commit(); const b = f.record();
  f.put(source.replace('two', 'TWO')); f.put(source.replace('five', 'FIVE'), 'src/neighbor.js'); ranges(f, b, [[2, 2]]);
  if (forbidden) { assert.throws(() => f.put(source, file), { code: 'ENOENT' }); unavailable(f.descriptor(b, file), /Target file is unavailable/); }
});

test('CRLF line numbers and a final line without a newline', t => {
  const f = fixture(t, { content: source.replaceAll('\n', '\r\n') }); f.commit(); const b = f.record();
  f.put(source.replace('two', 'TWO').replaceAll('\n', '\r\n')); ranges(f, b, [[2, 2]]);
  f.put(source.replaceAll('\n', '\r\n').trimEnd()); ranges(f, b, [[8, 8]]);
});

for (const autocrlf of ['true', 'input']) test(`private index retains Git line-ending conversion with core.autocrlf=${autocrlf}`, t => {
  const f = fixture(t); f.git('config', 'core.autocrlf', autocrlf); f.commit(); const b = f.record();
  f.put(source.replaceAll('\n', '\r\n')); ranges(f, b, []);
  f.put(source.replace('two', 'TWO').replaceAll('\n', '\r\n')); ranges(f, b, [[2, 2]]);
});

test('Git color, diff driver, rename, algorithm and hunk config cannot change line selection', t => {
  const f = fixture(t); f.put('*.js diff=trap\n', '.gitattributes'); f.commit(); const b = f.record();
  f.git('config', 'color.ui', 'always'); f.git('config', 'diff.external', 'must-not-run');
  f.git('config', 'diff.trap.command', 'must-not-run'); f.git('config', 'diff.trap.textconv', 'must-not-run');
  f.git('config', 'diff.renames', 'true'); f.git('config', 'diff.algorithm', 'histogram');
  f.git('config', 'diff.interHunkContext', '100'); f.git('config', 'diff.context', '100');
  f.put(source.replace('two', 'TWO').replace('seven', 'SEVEN')); ranges(f, b, [[2, 2], [7, 7]]);
});

test('A-N: a split-index user config cannot make descriptor write a shared index in the repo', t => {
  const f = fixture(t); f.commit(); const b = f.record(); f.git('config', 'core.splitIndex', 'true');
  f.put(source.replace('five', 'FIVE'));
  const names = () => fs.readdirSync(path.join(f.top, '.git')).filter(n => n.startsWith('sharedindex.')).sort();
  const before = names(); ranges(f, b, [[5, 5]]); assert.deepEqual(names(), before);
});

test('A-N: descriptor drops diff context from the environment and disables lazy fetch for each Git call', t => {
  const f = fixture(t); f.commit(); const b = f.record(); f.put(source.replace('five', 'FIVE'));
  const trace = path.join(f.dir, 'git.jsonl'), env = { GIT_DIFF_OPTS: '--unified=3', GIT_NO_LAZY_FETCH: '0', GIT_TRACE2_EVENT: trace, GIT_TRACE2_ENV_VARS: 'GIT_DIFF_OPTS,GIT_NO_LAZY_FETCH' };
  const old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  try { Object.assign(process.env, env); ranges(f, b, [[5, 5]]); }
  finally { for (const [k, value] of Object.entries(old)) if (value === undefined) delete process.env[k]; else process.env[k] = value; }
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const calls = events.filter(e => e.event === 'start'); assert.equal(calls.length, 5);
  for (const { sid } of calls) {
    const vars = events.filter(e => e.sid === sid && e.event === 'def_param');
    assert.ok(vars.some(e => e.param === 'GIT_NO_LAZY_FETCH' && e.value === '1'));
    assert.ok(!vars.some(e => e.param === 'GIT_DIFF_OPTS'));
  }
});

test('binary, special and external linked files fall back; a non-commit base does too', t => {
  const f = fixture(t); f.commit(); const b = f.record();
  unavailable(f.descriptor({ ...b, head: f.git('rev-parse', 'HEAD^{tree}') }), /commit is unavailable/);
  f.put('one\0two\n'); unavailable(f.descriptor(b), /binary/);
  fs.rmSync(path.join(f.repo, f.file)); fs.mkdirSync(path.join(f.repo, f.file)); unavailable(f.descriptor(b), /regular file/);
  fs.rmdirSync(path.join(f.repo, f.file)); const external = path.join(f.dir, 'external'); fs.writeFileSync(external, source);
  fs.symlinkSync(external, path.join(f.repo, f.file)); unavailable(f.descriptor(b), /regular file/);
  unavailable(f.descriptor(b, '../external'), /path is invalid/);
});

test('provenance is optional, private, written once and never upgraded on resume', t => {
  const f = fixture(t); const head = f.commit();
  const legacy = base.record(f.repo, f.recordFile).base;
  assert.equal(fs.readFileSync(f.recordFile, 'utf8'), JSON.stringify({ schema: 1, head, scope: 'all', dirty: {} }));
  assert.deepEqual(f.record(), legacy); unavailable(f.descriptor(legacy), /provenance is unknown/);
  fs.rmSync(f.recordFile); const late = f.record(false); assert.equal(late.early, false); assert.deepEqual(f.record(), late);
  fs.rmSync(f.recordFile); const early = f.record(); assert.equal(early.early, true); assert.deepEqual(f.record(false), early);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.recordFile).mode & 0o777, 0o600);
});

const target = { target: 'a', file: 'src/a.js', language: 'javascript', testNames: ['a.test.js'] };
const config = { ...m.DEFAULTS, threshold: .8, countNoCoverage: true, maxSurvivors: 5 };
const d = lines => ({ kind: 'lines', file: target.file, head: 'a'.repeat(40), lines });
const mutant = (line, status = 'SURVIVED', extra = {}) => ({ file: target.file, line, status, mutator: 'return', method: 'a', description: 'returns 0', plain: 'returns 0', short: 'return', severity: 3, public: true, ...extra });
const summarize = (raw, desc = d([[2, 2]]), opts = {}) => scope.summaries(raw, target, { ...config, ...opts.config }, desc, opts.waivers);

test('membership includes only interval boundaries and interiors; all and unavailable keep every line', () => {
  for (const [line, selected] of [[1, false], [2, true], [3, true], [4, false], [7, true], [8, false]]) {
    assert.deepEqual(scope.membership(d([[2, 3], [7, 7]]), mutant(line)), { in_scope: selected, in_diff: selected });
  }
  assert.deepEqual(scope.membership({ kind: 'all', file: target.file }, mutant(100)), { in_scope: true, in_diff: true });
  assert.deepEqual(scope.membership({ kind: 'unavailable', file: target.file }, mutant(100)), { in_scope: true, in_diff: false });
});

test('line zero, missing, invalid and unexpected file locations stay in scope with a warning', () => {
  for (const line of [0, -1, undefined, null, NaN, Infinity, 1.5, '2']) {
    const at = scope.membership(d([]), mutant(line)); assert.equal(at.in_scope, true); assert.equal(at.in_diff, false); assert.match(at.warning, /unknown/);
  }
  for (const file of ['', undefined, 'other/a.js', '/absolute/src/a.js']) assert.ok(scope.membership(d([]), mutant(2, 'SURVIVED', { file })).warning);
  for (const file of ['a.js', 'src/a.js', './src/a.js', 'src\\a.js']) assert.deepEqual(scope.membership(d([[2, 2]]), mutant(2, 'SURVIVED', { file })), { in_scope: true, in_diff: true });
});

test('two summaries keep the whole counts and separate selected from informational Survivors', () => {
  const raw = [mutant(2, 'KILLED'), ...[1, 3, 4, 5].map(n => mutant(n))], original = structuredClone(raw), r = summarize(raw);
  assert.equal(r.selected.score, 1); assert.equal(r.selected.status, 'pass'); assert.equal(r.whole.score, .2);
  assert.equal(r.whole.survived, 4); assert.equal(r.outside.length, 4); assert.equal(r.scope_empty, false); assert.deepEqual(raw, original);
});

test('empty scope is distinct from no mutants, errors, no coverage, waivers and incomplete runs', () => {
  const empty = summarize([mutant(5)]); assert.equal(empty.scope_empty, true); assert.equal(empty.selected.score, null);
  assert.equal(empty.selected.status, 'unscored'); assert.match(empty.selected.error, /^no mutants on lines changed since the Session base/);
  const junk = summarize([mutant(2, 'SURVIVED', { rule: 'junk' })]); assert.equal(junk.scope_empty, true); assert.equal(junk.selected.filtered_junk, 1);
  for (const status of ['RUN_ERROR', 'NON_VIABLE', 'NO_COVERAGE']) {
    const r = summarize([mutant(2, status)], d([[2, 2]]), { config: { countNoCoverage: false } });
    assert.equal(r.scope_empty, false); assert.equal(r.selected.status, 'unscored');
  }
  for (const line of [2, 5]) {
    const r = summarize([mutant(2, 'KILLED'), mutant(line, 'PENDING')]);
    assert.equal(r.scope_empty, false); assert.equal(r.selected.status, 'unscored'); assert.match(r.selected.error, /incomplete/);
  }
  assert.equal(summarize([mutant(5, 'PENDING')], d([])).scope_empty, false);
  const fallback = summarize([], { kind: 'unavailable', file: target.file, reason: 'missing' });
  assert.equal(fallback.scope_empty, false); assert.match(fallback.selected.error, /^no mutants to test/);
});

test('unknown locations cannot manufacture empty scope and emit one warning', () => {
  const r = summarize([mutant(0), mutant(undefined)], d([]));
  assert.equal(r.selected.survived, 2); assert.equal(r.scope_empty, false); assert.equal(r.warnings.length, 1);
  assert.ok(r.selected.survivors.every(s => !s.in_diff));
});

test('countNoCoverage applies independently to both summaries', () => {
  const raw = [mutant(2, 'KILLED'), mutant(3, 'NO_COVERAGE'), mutant(6, 'NO_COVERAGE')];
  for (const count of [false, true]) {
    const r = summarize(raw, d([[2, 3]]), { config: { countNoCoverage: count } });
    assert.equal(r.selected.score, count ? .5 : 1); assert.equal(r.whole.score, count ? 1 / 3 : 1);
    assert.equal(r.selected.no_coverage, 1); assert.equal(r.whole.no_coverage, 2);
  }
});

test('stable IDs and waiver validity use the whole raw set, including outside and junk', () => {
  const raw = [mutant(2), mutant(5), mutant(6, 'SURVIVED', { rule: 'junk' })], original = summarize(raw);
  const waivers = [...original.whole.survivors, ...original.whole.filtered].map(s => ({ target: target.target, id: s.id, reason: 'accepted' }));
  const r = summarize(raw, d([[2, 2]]), { waivers });
  assert.equal(r.selected.score, 1); assert.equal(r.selected.waived, 1); assert.equal(r.whole.waived, 2);
  assert.equal(r.scope_empty, false); assert.deepEqual(r.warnings, []); assert.deepEqual(r.outside, []);
  const stale = summarize(raw, d([]), { waivers: [...waivers, { target: 'a', id: 'missing', reason: 'accepted' }] });
  assert.deepEqual(stale.warnings, ['waiver missing no longer matches']);
  const invalid = summarize(raw, d([[2, 2]]), { waivers: null }); assert.equal(invalid.selected.waived, 0); assert.match(invalid.warnings[0], /invalid/);
  assert.equal(summarize([mutant(2, 'SURVIVED', { file: 'a.js' })]).selected.survivors[0].id, original.selected.survivors[0].id);
});

test('whole counters and IDs equal current normalization for a mixed classified outcome', t => {
  const f = fixture(t, { init: false });
  const raw = [mutant(1, 'KILLED'), mutant(2, 'TIMED_OUT'), mutant(3), mutant(4, 'NO_COVERAGE'), mutant(5, 'RUN_ERROR'), mutant(6, 'SURVIVED', { rule: 'junk' }), mutant(7, 'NON_VIABLE', { ignored: true })];
  const whole = summarize(raw).whole, old = m.normalize(raw, { repo: f.repo, config }, target, {}, false);
  for (const key of ['killed', 'survived', 'timed_out', 'no_coverage', 'error_mutants', 'filtered_junk', 'waived', 'score', 'status', 'error']) assert.deepEqual(whole[key], old[key], key);
  assert.deepEqual(whole.survivors.map(s => s.id), old.survivors.map(s => s.id));
});

const result = (raw, desc, opts) => {
  const r = summarize(raw, desc, opts);
  return { ...r.selected, target: 'a', scope: 'diff', whole_target: r.whole, outside_scope_survivors: r.outside, warnings: r.warnings, scope_empty: r.scope_empty, scope_fallback: desc?.kind === 'unavailable' ? desc.reason : null };
};

test('report heading gives selected and whole scores and outside mutant counts', () => {
  const r = result([mutant(2, 'KILLED'), ...[1, 3, 4, 5].map(n => mutant(n))]);
  const text = scope.report(r, config);
  assert.ok(text.startsWith('mutagate: a diff score 1.00 (1/1), threshold 0.80. 0 in-scope survivors shown of 0; 4 outside scope. Whole Target: 0.20 (1/5).'));
  assert.match(text, /Outside scope \(information only\):/); assert.doesNotMatch(text, /Kill survivors/);
});

test('report puts in-scope groups first, caps groups across both sections and counts mutants', () => {
  const raw = [mutant(2), mutant(2, 'SURVIVED', { mutation_key: 'another' }), mutant(5), mutant(7)], r = result(raw);
  const text = scope.report(r, { ...config, maxSurvivors: 2 });
  assert.match(text, /2 in-scope survivors shown of 2; 2 outside scope/); assert.match(text, /×2/);
  assert.ok(text.indexOf('src/a.js:2') < text.indexOf('Outside scope')); assert.match(text, /src\/a.js:5/); assert.doesNotMatch(text, /src\/a.js:7/);
  assert.ok(text.endsWith('Playbook: references/survivor-playbook.md.')); assert.equal((text.match(/Kill survivors/g) || []).length, 1);
  const one = scope.report(r, { ...config, maxSurvivors: 1 }); assert.doesNotMatch(one, /Outside scope \(/);
});

test('empty and fallback reports state their reason and whole summary without policy advice', () => {
  const empty = scope.report(result([mutant(5)], d([])), config);
  assert.match(empty, /no mutants on lines changed since the Session base commit/); assert.match(empty, /Outside scope \(information only; no action needed\)/); assert.match(empty, /Whole Target: 0.00 \(0\/1\)/); assert.doesNotMatch(empty, /Kill survivors/);
  const fallback = scope.report(result([mutant(5)], { kind: 'unavailable', file: target.file, reason: 'Session base was recorded late' }), config);
  assert.match(fallback.split('\n')[0], /whole-Target score \(diff unavailable\) 0.00/); assert.doesNotMatch(fallback.split('\n')[0], /diff score|in-scope/);
  assert.match(fallback, /diff unavailable: Session base was recorded late; scoring the whole Target/); assert.doesNotMatch(fallback, /changed in this diff/);
  assert.doesNotMatch(empty + fallback, /For future sessions|set scope|set scoreScope/);
});

test('C-M8: an omitted long in-scope group leaves no room for an outside example', () => {
  const r = result([mutant(2, 'SURVIVED', { plain: 'x'.repeat(2000) }), mutant(5)]);
  const text = scope.report(r, config);
  assert.match(text, /0 in-scope survivors shown of 1/);
  assert.doesNotMatch(text, /Outside scope \(|src\/a.js:5/);
});

test('C-M11: the outside heading counts mutants even when they share one group', () => {
  const r = result([mutant(2, 'KILLED'), mutant(5), mutant(5, 'SURVIVED', { mutation_key: 'another' })]);
  const text = scope.report(r, config);
  assert.match(text, /; 2 outside scope/); assert.match(text, /×2/);
});

test('report bounds long groups and warnings, preserves its footer and strips control characters', () => {
  const r = result([mutant(2, 'SURVIVED', { plain: '\u001b[0m\n' + 'x'.repeat(2000) }), mutant(5)]);
  r.warnings.push('w'.repeat(3000)); const text = scope.report(r, config);
  assert.ok(text.length <= 1800); assert.ok(text.endsWith('Playbook: references/survivor-playbook.md.'));
  assert.doesNotMatch(text, /\u001b/); assert.doesNotMatch(text, /Outside scope \(/);
});

test('Runner failure reporting has no invented whole summary and keeps the repair meaning', () => {
  const text = scope.report({ target: 'a', status: 'error', error: 'red baseline', agent_caused: true, survived: 0 }, config);
  assert.match(text, /could not be scored: red baseline/); assert.match(text, /Fix the failing or non-compiling tests/);
  assert.doesNotMatch(text, /Whole Target|no mutants on lines/);
});
