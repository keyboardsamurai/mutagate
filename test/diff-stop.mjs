// Real-code schedules shared with verify-stop-gate; no mutation tool is replaced inside the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as m from '../scripts/mutagate.mjs';
import outcome from '../scripts/outcome.cjs';
import { fixture, source, testFile, text, mu } from './diff-support.mjs';

export function diffStops() {
  test('diff: a complete empty selection allows with its own reason, but a late base cannot make one', async t => {
    for (const early of [true, false]) {
      const f = fixture(t); if (early) await f.start(); else await m.rootGate(f.c);
      await m.register(f.c, testFile);
      const r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu()] }));
      assert.equal(r.scope_empty, early); assert.equal(r.no_mutants, undefined);
      const g = await m.gate(f.c, { hook: true }); assert.equal(g.block, !early); assert.equal(g.code, early ? 0 : 1);
      assert.match(g.report, early ? /no mutants on lines changed since the Session base/ : /diff unavailable: Session base was recorded late; scoring the whole Target/);
    }
  });

  test('diff: a real raw drop after below survives errors and blocks once before an empty selection allows', async t => {
    const f = fixture(t); await f.start(); await m.register(f.c, testFile);
    f.put(source, text.replace('>= 5', '>= 6'));
    await m.runTarget(f.c, f.key, async () => ({ raw: [mu(), mu('SURVIVED', 4)] }));
    for (let i = 0; i < 2; i++) await m.runTarget(f.c, f.key, async () => { throw outcome.fail('infra', 'tool missing'); });
    assert.equal(f.record().belowMutants, 2);
    f.put(source, text);
    const r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu()] }));
    assert.equal(r.scope_empty, true); assert.equal(f.record().mutantsDropped, 2);
    assert.match(r.error, /went from 2 to 1/);
    assert.equal((await m.gate(f.c)).code, 1, 'CLI does not consume the block');
    const a = await m.gate(f.c, { hook: true }); assert.equal(a.block, true); assert.match(a.reason, /went from 2 to 1/);
    assert.equal(f.record().blocks, 0, 'no below round'); assert.equal(f.record().mutantsDropped, 0);
    const b = await m.gate(f.c, { hook: true }); assert.equal(b.block, false); assert.equal(b.code, 0);
    assert.match(b.report, /no mutants on lines changed/);
    f.put(source, text.replace('>= 5', '>= 7'));
    await m.runTarget(f.c, f.key, async () => ({ raw: [mu(), mu('SURVIVED', 4)] }));
    f.put(source, text); await m.runTarget(f.c, f.key, async () => ({ raw: [] }));
    assert.equal((await m.gate(f.c, { hook: true })).block, false, 'a second raw drop uses no second block');
  });

  for (const phase of ['run', 'wait']) for (const initial of ['empty', 'pass']) test(`diff F3: a ${initial} selection that grows during another Target's ${phase} is judged again`, async t => {
    const f = fixture(t), barFile = 'other/src/main/java/acme/Bar.java', barTest = 'other/src/test/java/acme/BarTest.java';
    f.put('other/build.gradle', "plugins { id 'java' }"); f.put(barFile, text.replaceAll('Foo', 'Bar')); f.put(barTest, 'package acme; public class BarTest {}');
    f.git('add', '.'); f.git('commit', '-qm', 'second target'); await f.start(); await m.register(f.c, testFile);
    const bar = (await m.register(f.c, barTest)).targets[0], barKey = m.targetKey(bar);
    const raw = [mu('KILLED'), mu('SURVIVED', 4)];
    if (initial === 'pass') f.put(source, text.replace('>= 5', '>= 6'));
    await m.runTarget(f.c, f.key, async () => ({ raw })); assert.equal(m.situation(f.c, f.key).code, 0);
    let release, entered, worker, runs = 0;
    const grow = () => f.put(source, text.replace('>= 5', '>= 6').replace('n + 1', 'n + 2'));
    const runner = async (_, target) => {
      if (target.target === 'acme.Foo') { runs++; return { raw }; }
      grow(); return { raw: [mu('KILLED', 3, { file: 'Bar.java', class: 'acme.Bar' })] };
    };
    if (phase === 'wait') {
      const ready = new Promise(r => { entered = r; }), held = new Promise(r => { release = r; });
      worker = m.runTarget(f.c, barKey, async (...a) => { entered(); await held; return runner(...a); }); await ready;
      // The first wait poll yields; release the real Target lock only after Foo was read.
      const original = globalThis.setTimeout;
      t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => { if (ms === 100) release(); return original(fn, ms, ...args); });
    }
    const g = await m.gate(f.c, { hook: true, runner, wait: 2 }); if (worker) await worker;
    assert.equal(runs, 1, 'the earlier Target needs a new run'); assert.equal(g.block, true); assert.equal(g.code, 1);
    assert.match(g.reason, /acme\.Foo diff score 0\.50/); assert.equal(f.record().mutantsDropped, undefined, 'same raw count');
  });
}
