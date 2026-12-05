// Shared by the deterministic suite and the Stop gate's real-code replays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as m from '../scripts/mutagate.mjs';

export function stopRaces(fixture, mutants) {
  for (const measured of [false, true]) test('F3: earlier pass becomes ' + (measured ? 'below' : 'pending') + ' during a later inline run', async t => {
    const f = fixture(t), bar = f.test.replace('Foo', 'Bar');
    f.put(bar.replace('/test/', '/main/').replace('BarTest', 'Bar'), 'package acme; public class Bar {}');
    f.put(bar, 'package acme; public class BarTest {}');
    f.put(f.test, 'package acme; public class FooTest { /* strong */ }');
    await m.register(f.c, f.test);
    await m.register(f.c, bar);
    const key = m.hash('acme.Foo');
    assert.equal((await m.runTarget(f.c, key, async () => ({ raw: mutants('KILLED') }))).status, 'pass');
    let calls = 0;
    const g = await m.gate(f.c, { hook: true, runner: async (c, target) => {
      assert.equal(target.target, 'acme.Bar');
      calls++;
      if (calls === 1) {
        f.put(f.test, 'package acme; public class FooTest {}');
        if (measured) assert.equal((await m.runTarget(c, key, async () => ({ raw: mutants('SURVIVED') }))).status, 'below');
      }
      return { raw: mutants('KILLED').map(x => ({ ...x, class: 'acme.Bar', file: 'Bar.java' })) };
    } });
    assert.ok(calls);
    assert.equal(m.situation(f.c, key).kind, measured ? 'below' : 'pending');
    assert.match(g.reason, measured ? /score 0\.00/ : /acme\.Foo results pending/);
    assert.equal(g.block, measured);
  });

  test('F4: a retry passes while drain waits for the state lock', async t => {
    const f = fixture(t), { c } = f, cp = m.copilot(), key = m.hash('acme.Foo');
    f.put(f.test, 'package acme; public class FooTest {}');
    await m.register(c, f.test);
    const error = await m.runTarget(c, key, async () => { throw Error('missing JDK'); });
    assert.equal(m.situation(c, key).kind, 'retry');
    await m.updateState(c, s => cp.queue(s, key, 'ERR', error.started_at));
    const link = fs.linkSync;
    let waiter;
    const held = t.mock.method(fs, 'linkSync', (src, dest) => {
      if (dest === c.stateFile + '.lock' && src === (waiter ??= src)) throw Object.assign(Error('busy'), { code: 'EEXIST' });
      return link(src, dest);
    });
    const sending = cp.drain(c, { toolName: 'create', sessionId: 'test' });
    try {
      assert.ok(waiter);
      const pass = await m.runTarget(c, key, async () => ({ raw: mutants('KILLED') }));
      assert.equal(pass.status, 'pass');
    } finally { held.mock.restore(); }
    assert.deepEqual(await sending, []);
    assert.equal(m.state(c).targets[key].reported ?? null, null);
  });
}
