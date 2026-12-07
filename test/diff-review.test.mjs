// Regression witnesses from the PR #137 reviews (ADR-0033).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as m from '../scripts/mutagate.mjs';
import scope from '../scripts/scope.cjs';
import { source, testFile, text, mu, meta, fixture } from './diff-support.mjs';

test('A-B1: a changed line inside a StrykerJS, Stryker.NET or cargo mutant span is in scope', t => {
  const f = fixture(t), d = { kind: 'lines', file: source, lines: [[6, 6]] };
  const location = { start: { line: 1, column: 1 }, end: { line: 8, column: 2 } };
  const stryker = m.runners().parseMutationTestingElements({ files: { [source]: { mutants: [
    { location, mutatorName: 'BlockStatement', replacement: '{}', status: 'Survived' }
  ] } } }, f.c.repo);
  const cargo = m.runners().parseCargo({ outcomes: [] }, [{ file: source, span: location,
    name: `${source}:1:1: replace body with ()`, genre: 'FnValue', replacement: '()',
    function: { function_name: 'audit', span: location }
  }], f.c.repo, f.c.repo).map(x => ({ ...x, status: 'SURVIVED' }));
  for (const raw of [stryker, cargo]) {
    assert.equal(raw[0].end_line, 8);
    const r = m.normalize([...raw, mu('KILLED', 2)], f.c, f.target, meta, false, d);
    assert.deepEqual([r.scope_empty, r.status, r.survived], [false, 'below', 1]);
    assert.equal('end_line' in r.survivors[0], false);
    const withJunk = [...raw, { ...raw[0], rule: 'junk', mutation_key: 'junk' }];
    const c = { ...f.c, config: { ...f.c.config, scoreScope: 'target' } };
    const old = withJunk.map(({ end_line, ...entry }) => entry);
    assert.equal(JSON.stringify(m.normalize(withJunk, c, f.target, meta, false)), JSON.stringify(m.normalize(old, c, f.target, meta, false)), 'target Survivor IDs, filtered entries and text inputs stay equal');
    assert.equal('end_line' in m.normalize(withJunk, f.c, f.target, meta, false, d).filtered[0], false);
  }
});

test('A-B1: span overlap includes both endpoints and ignores invalid end lines', () => {
  const d = { kind: 'lines', file: source, lines: [[6, 6]] }, at = (line, end_line) => scope.membership(d, mu('SURVIVED', line, { file: source, end_line }));
  for (const [line, end, selected] of [[1, 6, true], [6, 8, true], [1, 8, true], [1, 5, false], [7, 8, false]]) assert.equal(at(line, end).in_scope, selected);
  for (const end of [undefined, null, 0, -1, 0.5, '8', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(at(1, end).in_scope, false); assert.equal(at(6, end).in_scope, true);
  }
  assert.equal(at(7, 6).in_scope, false);
});

for (const start of ['resume', 'compact', 'startup', 'new', undefined]) test(`A-B2: SessionStart ${start} records the correct missing-base provenance`, async t => {
  const f = fixture(t);
  f.put(source, text.replace('>= 5', '>= 6')); f.git('commit', '-qam', 'work before the missing base');
  await m.handleHook(f.c, { source: start }, 'SessionStart');
  const early = !['resume', 'compact'].includes(start), bytes = fs.readFileSync(f.baseFile, 'utf8');
  assert.equal(JSON.parse(bytes).early, early);
  if (early) assert.deepEqual(m.scoreDescriptor(f.c, f.target).lines, []);
  else assert.match(m.scoreDescriptor(f.c, f.target).reason, /recorded late/);
  await f.start(); assert.equal(fs.readFileSync(f.baseFile, 'utf8'), bytes, 'a later start cannot upgrade the base');
});

for (const mode of ['diff', 'target']) test(`B-B1: ${mode} holds its Target claim while publication waits, so a clipped competitor cannot erase the Result`, async t => {
  const f = fixture(t, { scoreScope: mode }); await f.start(); await m.register(f.c, testFile);
  f.put(source, text.replace('n + 1', 'n + 2'));
  const stateLock = f.c.stateFile + '.lock'; let waiting, published, starts = 0;
  const atPublish = new Promise(resolve => { waiting = resolve; }), didPublish = new Promise(resolve => { published = resolve; });
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => { if (to === stateLock && fs.existsSync(stateLock)) waiting(); return link(from, to); });
  const unlock = () => fs.rmSync(stateLock, { force: true }); t.after(unlock);
  const worker = m.runTarget(f.c, f.key, async () => {
    fs.writeFileSync(stateLock, JSON.stringify({ pid: process.pid, token: 'held-session' }));
    return { raw: [mu('KILLED', 4, { method: 'other' })] };
  }).then(r => { published(); return r; });
  await atPublish;
  t.mock.method(m.runners(), 'pit', async () => { starts++; unlock(); await didPublish; throw Object.assign(Error('clipped'), { kind: 'budget' }); });
  const timer = setTimeout(unlock, 100); t.after(() => clearTimeout(timer));
  const competitor = m.runTarget({ ...f.c, budgetSec: 1 }, f.key);
  const [r] = await Promise.all([worker, competitor]);
  assert.ok(r, 'worker publishes'); assert.equal(starts, 0, 'competitor must reuse the published Result');
  assert.ok(f.loaded(), 'publication must remain usable');
  assert.equal(m.verdict(f.c, f.key, f.record()).obligation, 'none');
});

for (const inside of ['KILLED', 'SURVIVED', 'PENDING', null]) test(`B-B2: incomplete diff with ${inside} inside keeps only the selected obligation`, async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile);
  f.put(source, text.replace('n >= 5', 'n > 5'));
  const raw = [...inside ? [mu(inside, 3)] : [], mu('SURVIVED', 4), mu('SURVIVED', 4, { mutator: 'X' }), mu('PENDING', 4, { mutator: 'Y' })];
  const r = await m.runTarget(f.c, f.key, async () => ({ raw })), below = inside === 'SURVIVED';
  assert.equal(r.scope, 'diff'); assert.equal(r.scope_empty, false); assert.equal('whole_target' in r, false);
  assert.equal(r.status, below ? 'below' : 'unscored');
  if (!below) assert.equal(r.error, 'mutation run is incomplete');
  assert.equal(r.outside_scope_survivors.length, 2);
  const v = m.verdict(f.c, f.key, f.record());
  assert.deepEqual([v.code, v.obligation], [1, below ? 'block' : 'warn']);
  assert.doesNotMatch(m.report(r, f.c.config), /Whole Target:/);
});

test('C-N2: failed diff Results retain scope without a whole-Target summary', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile);
  for (const kind of ['infra', 'budget', 'unscored', undefined]) {
    const r = await m.runTarget(f.c, f.key, async () => { throw Object.assign(Error('tool failed'), { kind }); });
    assert.equal(r.scope, 'diff'); assert.equal('whole_target' in r, false); assert.equal('scope_empty' in r, false);
  }
});
