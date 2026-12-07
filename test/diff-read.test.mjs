import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
let gitCalls = 0;
const spawnSync = cp.spawnSync;
cp.spawnSync = (exe, ...args) => { if (exe === 'git') gitCalls++; return spawnSync(exe, ...args); };
syncBuiltinESMExports();
const m = await import('../scripts/mutagate.mjs');
const { default: scope } = await import('../scripts/scope.cjs');
const { fixture, source, testFile, text, mu } = await import('./diff-support.mjs');
const ready = async t => { const f = fixture(t); await f.start(); await m.register(f.c, testFile); f.put(source, text.replace('>= 5', '>= 6')); return f; };

test('diff Result reads and a cached run start no Git processes', async t => {
  const f = await ready(t), r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu('KILLED'), mu('SURVIVED', 4)] }));
  gitCalls = 0;
  const fp = m.fingerprint(f.c, f.record());
  assert.equal(f.loaded().score, 1); assert.equal(m.loadResult(f.c, f.key, f.record(), fp, false).score, 1);
  assert.equal(m.verdict(f.c, f.key, f.record()).code, 0); assert.equal(m.situation(f.c, f.key).code, 0);
  assert.equal(JSON.parse(m.status(f.c, true))[0].result.score, 1);
  assert.equal((await m.runTarget(f.c, f.key)).started_at, r.started_at);
  assert.equal(gitCalls, 0);
});

test('a fallback stays cached after Git recovers, until a Fingerprint input changes', async t => {
  const f = await ready(t), descriptor = scope.descriptor;
  const mock = t.mock.method(scope, 'descriptor', (...args) => ({ ...descriptor(...args), kind: 'unavailable', reason: 'Git diff failed' }));
  const r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu('KILLED'), mu('SURVIVED', 4)] }));
  mock.mock.restore(); gitCalls = 0;
  assert.equal(f.loaded().scope_fallback, 'Git diff failed'); assert.equal(f.loaded().score, .5);
  assert.equal((await m.runTarget(f.c, f.key)).started_at, r.started_at); assert.equal(gitCalls, 0);
  f.put(source, text.replace('>= 5', '>= 7')); assert.equal(f.loaded(), null);
  assert.equal((await m.runTarget(f.c, f.key, async () => ({ raw: [mu('KILLED'), mu('SURVIVED', 4)] }))).scope_fallback, null);
});

for (const when of ['preparation', 'run']) for (const restore of [false, true]) test(`a Target write during ${when}${restore ? ' and restore' : ''} cannot publish its descriptor`, async t => {
  const f = await ready(t), before = fs.readFileSync(path.join(f.c.repo, source), 'utf8'), descriptor = scope.descriptor;
  let preparations = 0, runs = 0;
  const write = () => { f.put(source, before.replace('n + 1', 'n + 2')); if (restore) f.put(source, before); };
  t.mock.method(scope, 'descriptor', (...args) => { const d = descriptor(...args); if (++preparations === 1 && when === 'preparation') write(); return d; });
  const r = await m.runTarget(f.c, f.key, async () => { if (++runs === 1 && when === 'run') write(); return { raw: [mu('KILLED'), mu('SURVIVED', 4)] }; });
  assert.equal(preparations, 2, 'one descriptor per attempt, no publication revalidation');
  assert.equal(r.score, restore ? 1 : .5); assert.equal(f.loaded().score, r.score);
  const stored = JSON.parse(fs.readFileSync(path.join(f.c.data, 'results', f.c.session, f.key + '.json')));
  assert.deepEqual(stored.scope_descriptor, descriptor(f.c.repo, source, JSON.parse(fs.readFileSync(f.baseFile))));
});

test('base identity, provenance, off, scope policy and source bytes stale a Result; committing unchanged bytes preserves selection', async t => {
  const f = await ready(t); await m.runTarget(f.c, f.key, async () => ({ raw: [mu('KILLED'), mu('SURVIVED', 4)] }));
  const fp = m.fingerprint(f.c, f.record()), before = m.status(f.c, true), base = JSON.parse(fs.readFileSync(f.baseFile));
  f.git('add', '.'); f.git('commit', '-qm', 'unchanged bytes');
  assert.equal(m.fingerprint(f.c, f.record()), fp); assert.equal(m.status(f.c, true), before);
  assert.equal((await m.gate(f.c)).code, 0); assert.equal(m.status(f.c, true), before);
  for (const patch of [{ head: f.git('rev-parse', 'HEAD') }, { early: false }, { early: null }]) {
    fs.writeFileSync(f.baseFile, JSON.stringify({ ...base, ...patch })); assert.equal(f.loaded(), null);
  }
  fs.writeFileSync(f.baseFile, JSON.stringify(base)); const off = f.baseFile.replace('.json', '.off');
  fs.writeFileSync(off, 'disabled'); assert.equal(f.loaded(), null); fs.rmSync(off);
  f.c.config.scoreScope = 'target'; assert.equal(f.loaded(), null); f.c.config.scoreScope = 'diff'; assert.ok(f.loaded());
  f.put(source, text.replace('>= 5', '>= 7')); assert.equal(m.loadResult(f.c, f.key, f.record(), fp), null);
});

test('Copilot drain rejects a source edit while taking the session lock, without Git', async t => {
  const f = await ready(t), r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu()] }));
  await m.updateState(f.c, s => m.copilot().queue(s, f.key, 'old report', r.started_at));
  const link = fs.linkSync; let changed = false;
  t.mock.method(fs, 'linkSync', (from, to) => { if (to === f.c.stateFile + '.lock' && !changed) { changed = true; f.put(source, text.replace('>= 5', '>= 7')); } return link(from, to); });
  gitCalls = 0; assert.deepEqual(await m.copilot().drain(f.c, { toolName: 'bash' }), []); assert.ok(changed); assert.equal(gitCalls, 0);
});
