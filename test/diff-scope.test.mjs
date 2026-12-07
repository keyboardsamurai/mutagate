// Engine wiring for Score scope (ADR-0033). Runner execution remains whole-Target.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import * as m from '../scripts/mutagate.mjs';
import scope from '../scripts/scope.cjs';
import outcome from '../scripts/outcome.cjs';

import { source, testFile, text, mu, counts, meta, fixture } from './diff-support.mjs';
import { diffStops } from './diff-stop.mjs';
diffStops();

const normalize = (f, raw, d = { kind: 'lines', file: source, head: 'a'.repeat(40), lines: [[3, 3]] }, config = {}) => m.normalize(raw, { ...f.c, config: { ...f.c.config, ...config } }, f.target, meta, false, d);

test('scoreScope has ordinary file/env/flag precedence and does not consume install scope', t => {
  const { c, put } = fixture(t), user = path.join(c.root, 'config.json'); fs.mkdirSync(c.root, { recursive: true });
  fs.writeFileSync(user, '{"scoreScope":"diff","threshold":0.65,"mode":"advise"}');
  const cfg = (args = {}, env = {}) => m.configFor(c.repo, c.root, args, env);
  assert.equal(cfg().config.scoreScope, 'diff'); put('.mutagate/config.json', '{"scoreScope":"target"}');
  assert.equal(cfg().config.scoreScope, 'target'); assert.equal(cfg({}, { MUTAGATE_SCORE_SCOPE: 'diff' }).config.scoreScope, 'diff');
  assert.equal(cfg({ 'score-scope': 'target' }, { MUTAGATE_SCORE_SCOPE: 'diff' }).config.scoreScope, 'target');
  put('config-alt.json', '{"scoreScope":"diff"}'); assert.equal(cfg({}, { MUTAGATE_CONFIG: 'config-alt.json' }).config.scoreScope, 'diff');
  for (const scope of ['project', 'user']) {
    const r = cfg({ _: ['install'], scope }); assert.deepEqual([r.errors, r.config.scoreScope, r.config.threshold, r.config.mode], [[], 'target', .65, 'advise']);
  }
  for (const value of ['whole', 'project', null, 3, true, [], {}]) { put('.mutagate/config.json', JSON.stringify({ scoreScope: value })); const r = cfg(); assert.ok(r.errors.includes('invalid configuration value')); if (typeof value !== 'string') assert.ok(r.errors.includes('invalid scoreScope')); assert.deepEqual(r.config, m.DEFAULTS); }
});

test('omitted and explicit target are canonical in persisted config, Worker config, Fingerprints and Results', async t => {
  const f = fixture(t, {}); delete f.c.config.scoreScope;
  await m.register(f.c, testFile); const oldConfig = structuredClone(m.state(f.c).config), before = m.fingerprint(f.c, f.target);
  f.c.config.scoreScope = 'target'; await m.register(f.c, testFile);
  assert.deepEqual(m.state(f.c).config, oldConfig); assert.equal('scoreScope' in oldConfig, false);
  assert.equal(m.fingerprint(f.c, f.target), before); assert.equal(m.fingerprint({ ...f.c, config: oldConfig }, f.target), before, 'Worker reads the same config');
  const a = normalize(f, [mu()], undefined, { scoreScope: undefined }), b = normalize(f, [mu()], undefined, { scoreScope: 'target' }); assert.deepEqual(a, b);
  for (const k of ['scope', 'whole_target', 'outside_scope_survivors', 'scope_fallback', 'scope_empty']) assert.equal(k in b, false, k);
  f.c.config.scoreScope = 'diff'; await m.register(f.c, testFile); assert.equal(m.state(f.c).config.scoreScope, 'diff');
});

test('SessionStart records early diff provenance once; discovery records late; target-mode base bytes stay legacy', async t => {
  for (const mode of ['diff', 'target']) {
    const f = fixture(t, { scoreScope: mode }); await f.start(); const bytes = fs.readFileSync(f.baseFile, 'utf8'), b = JSON.parse(bytes);
    assert.equal(b.early, mode === 'diff' ? true : undefined); f.c.config.scoreScope = 'diff'; await f.start(); assert.equal(fs.readFileSync(f.baseFile, 'utf8'), bytes);
    if (mode === 'target') assert.match(m.scoreDescriptor(f.c, f.target).reason, /provenance is unknown/);
  }
  const f = fixture(t); await m.rootGate(f.c); assert.equal(JSON.parse(fs.readFileSync(f.baseFile)).early, false); await f.start(); assert.equal(JSON.parse(fs.readFileSync(f.baseFile)).early, false);
  assert.match(m.scoreDescriptor(f.c, f.target).reason, /recorded late/);
});

test('disabled, absent, malformed and legacy bases fall back without making an empty scope', async t => {
  const f = fixture(t); await m.register(f.c, testFile);
  const variants = [null, '{', JSON.stringify({ schema: 1, head: 'a'.repeat(40), dirty: {}, scope: 'all' })];
  for (const b of variants) {
    if (b) { fs.mkdirSync(path.dirname(f.baseFile), { recursive: true }); fs.writeFileSync(f.baseFile, b); }
    const r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu()] })); assert.equal(r.score, 0); assert.equal(r.scope_empty, false); assert.ok(r.scope_fallback); assert.equal(r.whole_target.score, 0);
  }
  fs.rmSync(f.baseFile); fs.writeFileSync(f.baseFile.replace('.json', '.off'), 'disabled'); await f.start(); assert.equal(fs.existsSync(f.baseFile), false); assert.match(m.scoreDescriptor(f.c, f.target).reason, /disabled/);
});

test('diff Fingerprints retain committed changes, reject edits and base availability changes, and ignore dirty-file digests', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile); f.put(source, text.replace('>= 5', '>= 6'));
  const before = m.fingerprint(f.c, f.target), r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu('KILLED'), mu('SURVIVED', 4)] })); assert.equal(r.score, 1);
  f.git('add', '.'); f.git('commit', '-qm', 'changed'); assert.equal(m.fingerprint(f.c, f.target), before); assert.equal(f.loaded().score, 1);
  const original = fs.readFileSync(f.baseFile, 'utf8'), b = JSON.parse(original); fs.writeFileSync(f.baseFile, JSON.stringify({ ...b, dirty: { irrelevant: 'x' } })); assert.equal(m.fingerprint(f.c, f.target), before);
  for (const patch of [{ early: false }, { head: 'a'.repeat(40) }, { head: f.git('rev-parse', 'HEAD') }]) { fs.writeFileSync(f.baseFile, JSON.stringify({ ...b, ...patch })); assert.notEqual(m.fingerprint(f.c, f.target), before); assert.equal(f.loaded(), null); }
  fs.writeFileSync(f.baseFile, original); f.put(source, text.replace('>= 5', '>= 7')); assert.notEqual(m.fingerprint(f.c, f.target), before); assert.equal(f.loaded(), null);
});

test('normalization selects counts, preserves IDs and whole raw, and takes all Waiver warnings from the whole set', t => {
  const f = fixture(t), raw = [mu('KILLED'), mu('TIMED_OUT', 3, { mutation_key: 't' }), mu(), mu('NO_COVERAGE'), mu('SURVIVED', 3, { rule: 'junk', mutation_key: 'j' }), mu('RUN_ERROR'), mu('SURVIVED', 3, { ignored: true }), mu('SURVIVED', 4), mu('NO_COVERAGE', 4)];
  const classified = outcome.classify({ raw: raw.map((m, i) => ({ ...m, mutation_key: String(i) })) }, f.target, f.c.repo).raw, copy = structuredClone(classified), whole = normalize(f, classified, undefined, { scoreScope: 'target' });
  const r = normalize(f, classified); assert.deepEqual(counts(r), [2, 2, 1, 1, 1, 0, 1]); assert.deepEqual(counts(r.whole_target), [2, 4, 1, 2, 1, 0, 1]); assert.equal(r.score, .5); assert.equal(r.whole_target.score, 1 / 3); assert.equal(r.outside_scope_survivors.length, 2); assert.deepEqual(classified, copy);
  assert.deepEqual([...r.survivors, ...r.outside_scope_survivors].map(x => x.id).sort(), whole.survivors.map(x => x.id).sort()); assert.ok(r.survivors.every(x => x.in_diff)); assert.ok(r.outside_scope_survivors.every(x => !x.in_diff));
  f.put('.mutagate/waivers.json', JSON.stringify({ waivers: [{ id: r.outside_scope_survivors[0].id, target: f.target.target, reason: 'outside waiver' }, { id: r.survivors[0].id, target: f.target.target, reason: 'inside waiver' }] }));
  const w = normalize(f, classified); assert.deepEqual([w.waived, w.whole_target.waived, w.outside_scope_survivors.length, w.warnings], [1, 2, 1, []]);
  for (const bad of ['{', '{"waivers":{}}', '{"waivers":[{"reason":2}]}']) { f.put('.mutagate/waivers.json', bad); const w = normalize(f, classified); assert.equal(w.waived, 0); assert.equal(w.warnings.filter(x => /invalid/.test(x)).length, 1); }
  assert.deepEqual(counts(normalize(f, classified, undefined, { countNoCoverage: false })), [2, 1, 1, 1, 1, 0, 1]);
});

test('empty is distinct from excluded no coverage, Waivers, errors and unknown locations; only a known empty scope has no obligation', t => {
  const f = fixture(t), empty = { kind: 'lines', file: source, head: 'a'.repeat(40), lines: [] };
  for (const raw of [[], [mu()], [mu('SURVIVED', 3, { rule: 'junk' })], [mu('SURVIVED', 3, { ignored: true })]]) {
    const r = normalize(f, raw, empty); assert.deepEqual([r.scope_empty, r.score, r.status, r.no_mutants], [true, null, 'unscored', undefined]); assert.match(r.error, /^no mutants on lines changed/); assert.deepEqual((v => [v.code, v.obligation, v.kind])(m.verdict(f.c, f.key, f.target, r)), [0, 'none', 'unscored']);
  }
  for (const [raw, cfg] of [[[mu('NO_COVERAGE')], { countNoCoverage: false }], [[mu('RUN_ERROR')], {}]]) assert.equal(normalize(f, raw, undefined, cfg).scope_empty, false);
  const id = normalize(f, [mu()]).survivors[0].id; f.put('.mutagate/waivers.json', JSON.stringify({ waivers: [{ id, target: f.target.target, reason: 'same' }] }));
  assert.deepEqual((r => [r.scope_empty, r.score])(normalize(f, [mu()])), [false, 1]);
  for (const extra of [{ line: 0 }, { line: undefined }, { file: 'unexpected.java' }]) { const r = normalize(f, [mu('SURVIVED', 3, extra)], empty); assert.deepEqual([r.scope_empty, r.score, r.survivors[0].in_diff], [false, 0, false]); assert.match(r.warnings[0], /location is unknown/); }
});

test('a prepared descriptor is pure input to normalize; target-only presentation diff=false cannot change scoring', t => {
  const f = fixture(t), d = { kind: 'lines', file: source, head: 'a'.repeat(40), lines: [[3, 3]] }, raw = [mu('KILLED'), mu('SURVIVED', 4)];
  const original = cp.spawnSync, mock = t.mock.method(cp, 'spawnSync', () => { throw Error('normalize must start no Git'); }); syncBuiltinESMExports();
  try { const a = m.normalize(raw, f.c, f.target, meta, false, d), b = m.normalize(raw, f.c, f.target, meta, true, d); assert.deepEqual(a, b); assert.equal(a.score, 1); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('Runner errors, budgets, deleted tests and PENDING use the existing path without scope summaries', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile);
  const mock = t.mock.method(scope, 'summaries', () => { throw Error('scope path must not run'); });
  for (const e of [outcome.fail('budget', 'cut'), outcome.fail('unscored', 'no tests'), outcome.fail('infra', 'missing tool'), outcome.fail(undefined, 'red baseline', { located: [{ file: testFile, line: 'red baseline' }] })]) {
    const r = await m.runTarget(f.c, f.key, async () => { throw e; }); assert.ok(['error', 'unscored'].includes(r.status)); assert.equal('scope' in r, false); assert.equal('scope_empty' in r, false);
  }
  for (const raw of [[mu('PENDING')], [mu('KILLED'), mu('PENDING', 4)], [mu(), mu('PENDING', 4, { ignored: true })]]) {
    assert.deepEqual(normalize(f, raw), normalize(f, raw, undefined, { scoreScope: 'target' }));
    const r = await m.runTarget(f.c, f.key, async () => ({ raw })); assert.equal('scope' in r, false); assert.equal('scope_empty' in r, false);
  }
  fs.rmSync(path.join(f.c.repo, testFile)); const r = await m.runTarget(f.c, f.key, async () => { throw Error('deleted tests must not run'); }); assert.equal(r.tests_deleted, true); assert.equal('whole_target' in r, false); assert.equal(mock.mock.calls.length, 0);
});

test('descriptor preparation and revalidation occur outside Target and session locks, rejecting a changed or write-restored base', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile); f.put(source, text.replace('>= 5', '>= 6'));
  const descriptor = scope.descriptor; let prepared = 0;
  t.mock.method(scope, 'descriptor', (...args) => { prepared++; assert.equal(fs.existsSync(f.c.stateFile + '.lock'), false); assert.equal(fs.existsSync(path.join(f.c.data, 'locks', f.key + '.lock')), false); return descriptor(...args); });
  for (const restore of [false, true]) {
    const original = fs.readFileSync(f.baseFile, 'utf8'); let calls = 0;
    const r = await m.runTarget(f.c, f.key, async (runContext, target) => { m.fingerprint(runContext, { ...target, tests: [], testNames: [] }); if (!calls++) { fs.writeFileSync(f.baseFile, original.replace('"early":true', '"early":false')); if (restore) fs.writeFileSync(f.baseFile, original); return { raw: [mu('KILLED')] }; } return { raw: [mu()] }; });
    assert.equal(calls, 2, 'reject the first publication'); assert.equal(r.score, 0); fs.writeFileSync(f.baseFile, original);
  }
  assert.ok(prepared >= 8);
});

test('Copilot drain keeps diff scoring and validates the prepared descriptor under lock without Git, including a replaced Result', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile); f.put(source, text.replace('>= 5', '>= 6'));
  const r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu(), mu('KILLED', 4)] })), d = m.scoreDescriptor(f.c, f.record()), fp = m.fingerprint(f.c, f.record(), undefined, d);
  const run = m.loadResult(f.c, f.key, f.record(), fp, false, d); assert.equal(run.score, 0); assert.equal(run.whole_target.score, .5); assert.equal(m.loadResult(f.c, f.key, f.record(), fp, false, d), run);
  await m.updateState(f.c, s => m.copilot().queue(s, f.key, 'diff report', r.started_at));
  const descriptor = scope.descriptor; t.mock.method(scope, 'descriptor', (...args) => { assert.equal(fs.existsSync(f.c.stateFile + '.lock'), false, 'scope Git under drain lock'); return descriptor(...args); });
  const spawn = cp.spawnSync, mock = t.mock.method(cp, 'spawnSync', (exe, ...args) => { if (exe === 'git') assert.equal(fs.existsSync(f.c.stateFile + '.lock'), false, 'Git under drain lock'); return spawn(exe, ...args); }); syncBuiltinESMExports();
  const link = fs.linkSync; let replaced = false;
  t.mock.method(fs, 'linkSync', (from, to) => { if (to === f.c.stateFile + '.lock' && !replaced) { replaced = true; const p = path.join(f.c.data, 'results', f.c.session, f.key + '.json'), next = JSON.parse(fs.readFileSync(p)); next.raw = outcome.classify({ raw: [mu('KILLED'), mu('SURVIVED', 4)] }, f.target, f.c.repo).raw; fs.writeFileSync(p, JSON.stringify(next)); } return link(from, to); });
  try { assert.deepEqual(await m.copilot().drain(f.c, { toolName: 'bash' }), [], 'replacement is a scoped pass: do not deliver the old below report'); assert.ok(replaced); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  f.put(source, text.replace('>= 5', '>= 7')); assert.equal(m.loadResult(f.c, f.key, f.record(), fp, false, d), null, 'a stale prepared descriptor is not reusable');
});

for (const [family, language, file, mutator] of [
  ['PIT', 'java', source, 'ConditionalsBoundaryMutator'], ['Stryker', 'typescript', 'src/foo.ts', 'EqualityOperator'],
  ['mutmut', 'python', 'foo.py', 'mutmut:-return 1|+return 2'], ['gomutants', 'go', 'foo.go', 'CONDITIONALS_BOUNDARY'],
  ['Stryker.NET', 'csharp', 'Foo.cs', 'Equality mutation'], ['cargo-mutants', 'rust', 'src/lib.rs', 'cargo-mutants:BinaryOperator(>=)']
]) test(`${family} classified Runner shape uses the same normalization in target and diff mode`, t => {
  const f = fixture(t), target = { ...f.target, language, file }, runner = m.runners(); f.put(file, text);
  let raw;
  if (family === 'PIT') raw = runner.parsePitXML('<mutations>' + [3, 4].map((line, i) => `<mutation status="${i ? 'SURVIVED' : 'KILLED'}"><sourceFile>Foo.java</sourceFile><mutatedClass>acme.Foo</mutatedClass><mutatedMethod>price</mutatedMethod><lineNumber>${line}</lineNumber><mutator>${mutator}</mutator><description>changed conditional boundary</description></mutation>`).join('') + '</mutations>');
  else if (['Stryker', 'gomutants', 'Stryker.NET'].includes(family)) raw = runner.parseMutationTestingElements({ files: { [file]: { mutants: [3, 4].map((line, i) => ({ mutatorName: mutator, status: i ? 'Survived' : 'Killed', replacement: '>', location: { start: { line, column: 1 }, end: { line, column: 2 } } })) } } }, f.c.repo);
  else if (family === 'cargo-mutants') raw = runner.parseCargo({ outcomes: [3, 4].map((line, i) => ({ summary: i ? 'MissedMutant' : 'CaughtMutant', scenario: { Mutant: { file, span: { start: { line, column: 1 } }, genre: 'BinaryOperator', replacement: '>', name: `${file}:${line}:1: replace >= with >` } } })) }, [], f.c.repo, f.c.repo);
  else raw = [3, 4].map((line, i) => ({ file, line, method: 'price', mutator, description: '-return 1; +return 2', status: i ? 'SURVIVED' : 'KILLED' }));
  raw = outcome.classify({ raw }, target, f.c.repo).raw;
  const whole = m.normalize(raw, { ...f.c, config: { ...f.c.config, scoreScope: 'target' } }, target, meta, false);
  const result = m.normalize(raw, f.c, target, meta, false, { kind: 'lines', file, head: 'a'.repeat(40), lines: [[3, 3]] });
  assert.deepEqual([whole.score, result.score, result.whole_target.score, result.outside_scope_survivors.length], [.5, 1, .5, 1]);
  assert.deepEqual(counts(result.whole_target), counts(whole)); assert.equal(result.outside_scope_survivors[0].id, whole.survivors[0].id); assert.equal(result.scope_empty, false);
  const all = m.normalize(raw, f.c, target, meta, false, { kind: 'all', file, head: 'a'.repeat(40) }); assert.deepEqual(counts(all), counts(whole)); assert.deepEqual(all.survivors.map(({ in_diff, ...m }) => m), whole.survivors.map(({ in_diff, ...m }) => m));
});

test('publication rechecks Result identity after releasing the Target lock, even with a reused timestamp', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile); f.put(source, text.replace('>= 5', '>= 6'));
  await m.runTarget(f.c, f.key, async () => ({ raw: [mu()] }));
  const descriptor = scope.descriptor; let finished = false, replaced = false, runs = 0;
  t.mock.method(scope, 'descriptor', (...args) => {
    if (finished && !replaced) { replaced = true; const p = path.join(f.c.data, 'results', f.c.session, f.key + '.json'), r = JSON.parse(fs.readFileSync(p)); r.duration_ms++; fs.writeFileSync(p, JSON.stringify(r)); }
    return descriptor(...args);
  });
  const r = await m.runTarget(f.c, f.key, async () => { finished = true; return { raw: [mu(runs++ ? 'SURVIVED' : 'KILLED')] }; });
  assert.ok(replaced); assert.equal(runs, 2, 'the first run cannot replace a different publication'); assert.equal(r.score, 0);
});

test('loadResult never projects old raw onto a new descriptor when a caller retained an earlier Fingerprint', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile); f.put(source, text.replace('n + 1', 'n + 2'));
  const r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu('KILLED'), mu('SURVIVED', 4)] })), record = f.record(), fp = m.fingerprint(f.c, record); assert.equal(r.score, 0);
  f.put(source, text.replace('>= 5', '>= 6'));
  assert.equal(m.loadResult(f.c, f.key, record, fp, false), null, 'the new selected set needs a new run, even while a caller holds an earlier Fingerprint');
});

test('shrinking selection with an equal whole raw count has no drop, and growing it restores the obligation', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile);
  const raw = [mu('KILLED'), mu('SURVIVED', 4)], run = () => m.runTarget(f.c, f.key, async () => ({ raw }));
  f.put(source, text.replace('n + 1', 'n + 2')); assert.equal((await run()).status, 'below');
  f.put(source, text.replace('>= 5', '>= 6')); assert.equal((await run()).status, 'pass');
  assert.equal(f.record().mutantsDropped, undefined); assert.equal((await m.gate(f.c, { hook: true })).block, false);
  f.put(source, text.replace('n + 1', 'n + 2')); await run(); assert.equal((await m.gate(f.c, { hook: true })).block, true);
  f.put(source, text); assert.equal((await run()).scope_empty, true);
  assert.equal(f.record().mutantsDropped, undefined); assert.equal((await m.gate(f.c, { hook: true })).code, 0);
});

test('advise retains a raw-drop warning before empty scope without consuming its Stop block', async t => {
  const f = fixture(t, { scoreScope: 'diff', mode: 'advise' }); await f.start(); await m.register(f.c, testFile);
  f.put(source, text.replace('>= 5', '>= 6')); await m.runTarget(f.c, f.key, async () => ({ raw: [mu(), mu('SURVIVED', 4)] }));
  f.put(source, text); await m.runTarget(f.c, f.key, async () => ({ raw: [mu()] }));
  const g = await m.gate(f.c, { hook: true }); assert.equal(g.block, false); assert.equal(g.code, 1); assert.match(g.reason, /went from 2 to 1/);
  assert.equal(f.record().mutantsDropped, 2);
});

test('deleted tests precede the empty-scope fact; errors, fallback and incomplete Results cannot use it', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile);
  const r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu()] })); assert.equal(r.scope_empty, true);
  for (const [extra, expected] of [[{ tests_deleted: true }, [1, 'block']], [{ status: 'error' }, [3, 'warn']], [{ scope_fallback: 'unknown base' }, [1, 'warn']]]) {
    const v = m.verdict(f.c, f.key, f.target, { ...r, ...extra }); assert.deepEqual([v.code, v.obligation], expected);
  }
  assert.equal(m.verdict(f.c, f.key, f.target, null).code, 1, 'pending means no usable Result');
  fs.rmSync(path.join(f.c.repo, testFile));
  const g = await m.gate(f.c, { hook: true }); assert.equal(g.block, true); assert.equal(g.code, 1); assert.match(g.reason, /test.*deleted|no registered tests/);
});

test('a diff-empty Rust own Target keeps its self Registration even when another Target was chosen', async t => {
  const f = fixture(t, { scoreScope: 'diff', languages: ['rust'] }), own = 'src/lib.rs';
  f.put('Cargo.toml', '[package]\nname="a"\nversion="0.1.0"\nedition="2021"\n');
  f.put(own, 'pub mod calc;\npub fn one() -> u32 { 1 }\n#[cfg(test)]\nmod tests { #[test] fn weak() { let _ = super::one(); } }\n');
  f.put('src/calc.rs', 'pub fn f() -> u32 { 2 }\n'); f.put('tests/lib.rs', '#[test]\nfn t() {}\n');
  f.git('add', '.'); f.git('commit', '-qm', 'rust'); await f.start();
  await m.register(f.c, own); await m.register(f.c, 'tests/lib.rs');
  const key = Object.keys(m.state(f.c).targets).find(k => m.state(f.c).targets[k].file === own);
  const r = await m.runTarget(f.c, key, async () => ({ raw: [{ file: own, line: 2, method: 'one', mutator: 'cargo-mutants:FnValue', description: 'replace one with 0', status: 'SURVIVED' }] }));
  assert.equal(r.scope_empty, true); assert.equal(r.no_mutants, undefined);
  await m.register(f.c, own, 'src/calc.rs');
  assert.deepEqual(m.state(f.c).targets[key].tests, [own, 'tests/lib.rs']);
});

for (const harness of ['claude', 'codex', 'opencode', 'pi', 'copilot']) test(`${harness}: diff survivor text, raw-drop block and empty allow use the harness envelope`, async t => {
  const f = fixture(t), { c } = f; await f.start(); c.harness = harness; c.profile = m.harness().profiles[harness]; c.args.mutate = true;
  await m.register(c, testFile); f.put(source, text.replace('>= 5', '>= 6'));
  const raw = [mu(), mu('SURVIVED', 4)], r = await m.runTarget(c, f.key, async () => ({ raw })), report = m.report(r, c.config);
  assert.match(report, /1 in-scope survivors shown of 1; 1 outside scope/);
  assert.match(report, /Outside scope \(information only\)/);
  const intent = await c.profile.survivor(c, f.key, r, report);
  if (harness === 'copilot') { c.args.mutate = false; assert.deepEqual(await m.copilot().drain(c, { toolName: 'bash' }), [report]); }
  else { assert.equal(intent, report); const envelope = c.profile.write({ survivors: intent, wake: true }, 'PostToolUse'); assert.match(envelope.stdout + envelope.stderr, /diff score 0\.00/); }
  f.put(source, text); await m.runTarget(c, f.key, async () => ({ raw: [mu()] }));
  const stop = () => harness === 'copilot' ? m.copilot().agentStop(c, {}) : m.handleHook(c, {}, 'Stop');
  assert.match((await stop()).block, /went from 2 to 1/); assert.equal((await stop()).block, undefined); assert.equal(m.situation(c, f.key).code, 0);
});

test('Copilot replaces a diff outbox report when the diff changes and delivers only the newest report', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile); f.put(source, text.replace('>= 5', '>= 6'));
  const run = () => m.runTarget(f.c, f.key, async () => ({ raw: [mu(), mu('SURVIVED', 4, { method: 'other' })] }));
  const a = await run(), old = m.report(a, f.c.config); await m.harness().profiles.copilot.survivor(f.c, f.key, a, old);
  f.put(source, text.replace('n + 1', 'n + 2')); await m.recordWrite(f.c, 'move-diff', [source]);
  const b = await run(), current = m.report(b, f.c.config); assert.notEqual(current, old);
  await m.harness().profiles.copilot.survivor(f.c, f.key, b, current);
  assert.equal(m.state(f.c).outbox.length, 1); assert.equal(m.state(f.c).outbox[0].run, b.started_at);
  assert.deepEqual(await m.copilot().drain(f.c, { toolName: 'bash' }), [current]); assert.deepEqual(await m.copilot().drain(f.c, { toolName: 'bash' }), []);
});

test('CLI text and JSON preserve diff reasons, counts and IDs, with a raw-drop exit 1 until Stop consumes it', async t => {
  const f = fixture(t), original = process.env, output = [], log = t.mock.method(console, 'log', s => output.push(s));
  // Use main's real context and the normal Runner seam; the same session serves all commands.
  const { scrubEnv } = await import('./scratch.mjs');
  process.env = { ...scrubEnv(), CLAUDE_PLUGIN_DATA: f.c.root, MUTAGATE_SESSION: 'cli-diff', MUTAGATE_SCORE_SCOPE: 'diff' };
  try {
    const c = m.context({ repo: f.c.repo }), key = f.key; await m.handleHook(c, {}, 'SessionStart');
    let raw = [mu(), mu('SURVIVED', 4)]; t.mock.method(m.runners(), 'pit', async () => ({ raw }));
    const cli = async args => { output.length = 0; const code = await m.main([...args, '--repo', f.c.repo]); return { code, text: output.join('\n') }; };
    for (const format of [[], ['--json']]) {
      const r = await cli(['run', testFile, '--sync', ...format]); assert.equal(r.code, 0);
      if (format.length) { const result = JSON.parse(r.text); assert.equal(result.scope_empty, true); assert.equal(result.status, 'unscored'); assert.equal(result.whole_target.survived, 2); }
      else assert.match(r.text, /no mutants on lines changed.*\nOutside scope/s);
      const check = await cli(['check', ...format]); assert.equal(check.code, 0); assert.match(format.length ? JSON.parse(check.text).report : check.text, /Whole Target: 0\.00 \(0\/2\)/);
    }
    f.put(source, text.replace('>= 5', '>= 6')); const below = await cli(['run', testFile, '--sync', '--json']); assert.equal(below.code, 1);
    const r = JSON.parse(below.text), status = await cli(['status']); assert.match(status.text, /diff score/);
    assert.ok(status.text.indexOf(r.survivors[0].id) < status.text.indexOf('Outside scope'));
    assert.ok(status.text.indexOf(r.outside_scope_survivors[0].id) > status.text.indexOf('Outside scope'));
    const json = JSON.parse((await cli(['status', '--json'])).text)[0].result; assert.equal(json.whole_target.survived, 2); assert.equal(json.survived, 1);
    assert.equal((await cli(['waive', r.outside_scope_survivors[0].id, '--reason', 'information only'])).code, 0, 'an outside ID remains a valid Waiver proposal');
    f.put(source, text); raw = [mu()];
    const dropped = await cli(['run', testFile, '--sync', '--json']); assert.equal(dropped.code, 1); assert.match(JSON.parse(dropped.text).error, /went from 2 to 1/);
    assert.equal((await cli(['check', '--json'])).code, 1); assert.equal((await m.gate(c, { hook: true })).block, true);
    assert.equal((await cli(['run', testFile, '--sync'])).code, 0); assert.equal((await cli(['check'])).code, 0);
    assert.equal(m.situation(c, key).kind, 'unscored');
  } finally { process.env = original; log.mock.restore(); }
});

test('engine reports keep the shared group and 1800-character budgets and put a footer only on an obligation', t => {
  const f = fixture(t), raw = [mu(), mu('SURVIVED', 3, { mutation_key: 'same-group' }), mu('SURVIVED', 4), mu('SURVIVED', 5)], r = normalize(f, raw);
  const two = m.report(r, { ...f.c.config, maxSurvivors: 2 }); assert.match(two, /2 in-scope survivors shown of 2; 2 outside scope/); assert.match(two, /×2/);
  assert.match(two, /Outside scope \(information only\)/); assert.doesNotMatch(two, /Foo.java:5/);
  assert.doesNotMatch(m.report(r, { ...f.c.config, maxSurvivors: 1 }), /Outside scope \(/);
  r.warnings = ['w'.repeat(3000)]; const long = m.report(r, f.c.config); assert.ok(long.length <= 1800); assert.ok(long.endsWith('Playbook: references/survivor-playbook.md.'));
  const pass = normalize(f, [mu(), ...Array.from({ length: 4 }, (_, i) => mu('KILLED', 3, { mutation_key: String(i) }))]); assert.equal(pass.status, 'pass'); assert.doesNotMatch(m.report(pass), /Kill survivors/);
});
