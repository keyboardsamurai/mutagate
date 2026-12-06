// Shared by the deterministic suite and the Stop gate's real-code replays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import inputs, { inputFiles, stamp } from '../scripts/inputs.cjs';
import * as m from '../scripts/mutagate.mjs';

// Use a real Session base (base.cjs#record) and exclude the fixture cache from discovery.
export async function committed(f, base) {
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: f.c.repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  f.put('.gitignore', '.cache/\n');
  git('init', '-q');
  git('config', 'core.excludesFile', os.devNull);
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  if (base) {
    f.put('.cache/repos/.pruned', '');
    await m.handleHook({ ...f.c, unknown: [] }, {}, 'SessionStart');
  }
}

function captureWorkers(c) {
  const workers = [];
  c.spawn = (_, args) => {
    workers.push(args.slice(1));
    return { on() { return this; }, unref() {} };
  };
  return workers;
}

export function stopRaces(fixture, mutants) {
  async function pair(t, separate = false) {
    const f = fixture(t), bar = (separate ? 'other/' : '') + f.test.replace('Foo', 'Bar'), key = m.hash('acme.Foo');
    if (separate) f.put('other/build.gradle', "plugins { id 'java' }");
    f.put(bar.replace('/test/', '/main/').replace('BarTest', 'Bar'), 'package acme; public class Bar {}');
    f.put(bar, 'package acme; public class BarTest {}');
    f.put(f.test, 'package acme; public class FooTest { /* strong */ }');
    await m.register(f.c, f.test);
    const registered = await m.register(f.c, bar);
    assert.equal((await m.runTarget(f.c, key, async () => ({ raw: mutants('KILLED') }))).status, 'pass');
    return { ...f, bar, key, barKey: m.targetKey(registered.targets[0]) };
  }
  const score = (name, status) => ({ raw: mutants(status).map(x => ({ ...x, class: 'acme.' + name, file: name + '.java' })) });
  test('F3: the recheck reads an unchanged pass once', async t => {
    const f = await pair(t);
    let reads;
    const g = await m.gate(f.c, { hook: true, runner: async () => {
      reads = t.mock.method(inputs, 'inputFiles');
      return score('Bar', 'KILLED');
    } });
    assert.equal(g.code, 0);
    // After Bar runs, the recheck takes Foo's Fingerprint. Judging Foo again would take it again.
    assert.equal(reads.mock.calls.filter(call => call.arguments[1].target === 'acme.Foo').length, 1);
  });

  test('F3: check clears the new run from the outbox even when its report is identical', async t => {
    const f = await pair(t), noMutants = async () => ({ raw: [] });
    const old = await m.runTarget(f.c, f.key, noMutants);
    const now = Date.parse(old.started_at) + 1;
    t.mock.method(Date, 'now', () => now);
    const g = await m.gate(f.c, { runner: async () => {
      const current = await m.runTarget(f.c, f.key, noMutants);
      assert.notEqual(current.started_at, old.started_at);
      assert.equal(m.report(current), m.report(old));
      await m.harness().profiles.copilot.survivor(f.c, f.key, current, m.report(current));
      assert.equal(m.state(f.c).outbox[0].run, current.started_at);
      return score('Bar', 'KILLED');
    } });
    assert.equal(g.code, 0);
    assert.match(g.report, /acme\.Foo unscored: no mutants to test/);
    assert.deepEqual(m.state(f.c).outbox, []);
  });

  test('F3: a gate with two cached passes reads each Target in one pass', async t => {
    const f = await pair(t);
    await m.runTarget(f.c, f.barKey, async () => score('Bar', 'KILLED'));
    const reads = t.mock.method(inputs, 'inputFiles');
    const g = await m.gate(f.c, { hook: true });
    assert.equal(g.code, 0);
    // Each cached visit takes the initial Fingerprint and checks it again before the verdict.
    assert.deepEqual(reads.mock.calls.map(call => call.arguments[1].target), ['acme.Foo', 'acme.Foo', 'acme.Bar', 'acme.Bar']);
  });

  test('F3: a Copilot block ends the pass with one block claim', async t => {
    const f = await pair(t), { c } = f;
    Object.assign(c, { harness: 'copilot', profile: m.harness().profiles.copilot, args: { harness: 'copilot' } });
    const pit = t.mock.method(m.runners(), 'pit', async () => {
      await m.runTarget(c, f.key, async () => score('Foo', 'SURVIVED'));
      return score('Bar', 'SURVIVED');
    });
    const g = await m.copilot().agentStop(c, {});
    assert.equal(pit.mock.callCount(), 1);
    assert.match(g.block, /acme\.Bar score 0\.00/);
    assert.doesNotMatch(g.block, /acme\.Foo/);
    assert.equal(m.situation(c, f.key).kind, 'below');
    assert.equal(m.situation(c, f.key).blocks, 0);
    assert.equal(m.situation(c, f.barKey).blocks, 1);
    assert.equal(m.state(c).stopStreak, 1);
  });

  test('F3: a waiver edit replaces the report of the same passing run', async t => {
    const f = await pair(t);
    const raw = Array.from({ length: 5 }, (_, i) => ({ ...mutants(i ? 'KILLED' : 'SURVIVED')[0], line: i + 1 }));
    const old = await m.runTarget(f.c, f.key, async () => ({ raw }));
    assert.equal(old.status, 'pass');
    const g = await m.gate(f.c, { runner: async () => {
      f.put('.mutagate/waivers.json', JSON.stringify({ waivers: [{ id: old.survivors[0].id, target: old.target, reason: 'equivalent' }] }));
      return score('Bar', 'KILLED');
    } });
    assert.equal(g.code, 0);
    const current = m.situation(f.c, f.key).result;
    assert.equal(current.started_at, old.started_at);
    assert.equal(current.waived, 1);
    assert.match(g.report, /^mutagate: acme\.Foo score 1\.00 \(4\/4\)/);
    assert.doesNotMatch(g.report, /acme\.Foo score 0\.80/);
  });

  test('F3: a Target with no mutants to test can block on the recheck', async t => {
    const f = await pair(t);
    await m.runTarget(f.c, f.key, async () => ({ raw: [] }));
    const before = m.situation(f.c, f.key);
    assert.equal(before.obligation, 'none');
    assert.match(before.result.error, /^no mutants to test/);
    const g = await m.gate(f.c, { hook: true, runner: async () => {
      await m.runTarget(f.c, f.key, async () => score('Foo', 'SURVIVED'));
      return score('Bar', 'KILLED');
    } });
    assert.equal(g.code, 1);
    assert.equal(g.block, true);
    assert.match(g.reason, /acme\.Foo score 0\.00/);
    assert.doesNotMatch(g.report, /no mutants to test/);
  });

  for (const change of ['pending', 'below', 'unchanged']) test('F3: earlier pass is ' + change + ' when a later run reaches the deadline', async t => {
    const f = await pair(t), calls = [];
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const g = await m.gate(f.c, { hook: true, budget: 1, runner: async (c, target) => {
      calls.push(target.target);
      if (calls.length === 1 && change !== 'unchanged') f.put(f.test, 'package acme; public class FooTest {}');
      if (calls.length === 1 && change === 'below') await m.runTarget(c, f.key, async () => score('Foo', 'SURVIVED'));
      now += 1000;
      return score('Bar', 'KILLED');
    } });
    const changed = change !== 'unchanged';
    assert.deepEqual(calls, changed ? ['acme.Bar', 'acme.Bar'] : ['acme.Bar']);
    assert.equal(m.situation(f.c, f.key).kind, changed ? change : 'pass');
    assert.equal(g.code, Number(changed));
    assert.equal(g.block, changed);
    assert.deepEqual(g.warnings, []);
    if (changed) {
      assert.match(g.reason, change === 'below' ? /acme.Foo score 0\.00/ : /acme.Foo results pending/);
      assert.doesNotMatch(g.report, /acme.Foo score 1\.00/);
    } else assert.equal(g.reason, '');
  });

  test('F3: check replaces a passing report when another run publishes below on the same files', async t => {
    const f = await pair(t);
    const g = await m.rootGate(f.c, { runner: async () => {
      await m.runTarget(f.c, f.key, async () => score('Foo', 'SURVIVED'));
      return score('Bar', 'KILLED');
    } });
    assert.equal(g.code, 1);
    assert.equal(g.block, false);
    assert.deepEqual(g.warnings, []);
    assert.match(g.report, /^mutagate: acme.Foo score 0\.00[^]*acme.Bar score 1\.00/);
    assert.doesNotMatch(g.report, /acme.Foo score 1\.00/);
    assert.equal(m.situation(f.c, f.key).blocks, 0);
  });

  test('F3: a run during the recheck can change a Target that already passed the recheck', async t => {
    const f = await pair(t, true), calls = [];
    const g = await m.gate(f.c, { hook: true, runner: async (_, target) => {
      calls.push(target.target);
      if (calls.length === 1 || calls.length === 3) f.put(f.test, 'package acme; class FooTest { int version = ' + calls.length + '; }');
      if (calls.length === 2) f.put(f.bar, 'package acme; class BarTest { int changed; }');
      return score(target.target.slice(5), calls.length === 4 ? 'SURVIVED' : 'KILLED');
    } });
    assert.deepEqual(calls, ['acme.Bar', 'acme.Foo', 'acme.Bar', 'acme.Foo']);
    assert.equal(g.block, true);
    assert.equal(g.code, 1);
    assert.match(g.report, /^mutagate: acme.Foo score 0\.00[^]*acme.Bar score 1\.00/);
    assert.deepEqual(g.report.match(/acme.Foo score/g), ['acme.Foo score']);
    assert.deepEqual(g.warnings, []);
  });

  test('F3: waiting for a worker also rechecks an earlier pass', async t => {
    const f = await pair(t, true), started = Promise.withResolvers(), release = Promise.withResolvers();
    const worker = m.runTarget(f.c, f.barKey, async () => {
      started.resolve(); await release.promise;
      return score('Bar', 'KILLED');
    });
    await started.promise;
    const timer = globalThis.setTimeout;
    const wait = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (ms === 100) {
        f.put(f.test, 'package acme; class FooTest { int changed; }');
        release.resolve();
      }
      return timer(callback, ms, ...args);
    });
    try {
      const g = await m.gate(f.c, { hook: true, wait: 1, runner: async () => score('Foo', 'SURVIVED') });
      assert.ok(wait.mock.callCount() > 0);
      assert.equal(g.block, true);
      assert.match(g.reason, /acme.Foo score 0\.00/);
    } finally { release.resolve(); await worker; }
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
  test('Copilot keeps a new generation with the same run timestamp during queue, drain and check', async t => {
    const { c, put, test: file } = fixture(t), key = m.hash('acme.Foo'), cp = m.copilot(), profile = m.harness().profiles.copilot;
    put(file, 'package acme; public class FooTest {}');
    await m.register(c, file);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const error = async () => { throw Error('missing JDK'); };
    const previous = await m.runTarget(c, key, error);
    await profile.survivor(c, key, previous, 'OLD');
    const link = fs.linkSync;
    let waiter;
    const held = t.mock.method(fs, 'linkSync', (src, dest) => {
      if (dest === c.stateFile + '.lock' && src === (waiter ??= src)) throw Object.assign(Error('held'), { code:'EEXIST' });
      return link(src, dest);
    });
    const sending = cp.drain(c, { toolName:'create' });
    try {
      assert.ok(waiter);
      await m.recordWrite(c, 'next', ['src/main/java/acme/Foo.java']);
      const current = await m.runTarget(c, key, error);
      assert.equal(current.started_at, previous.started_at);
      await profile.survivor(c, key, current, 'CURRENT');
      await profile.survivor(c, key, previous, null);
      await m.reached(c, key, previous, null, true);
    } finally { held.mock.restore(); }
    assert.deepEqual(await sending, []);
    assert.deepEqual(await cp.drain(c, { toolName:'create' }), ['CURRENT']);
    assert.deepEqual(await cp.drain(c, { toolName:'create' }), []);
  });

  for (const late of [false, true]) test('Copilot delivers the current error once when the older pass queues ' + (late ? 'last' : 'first'), async t => {
    const f = fixture(t), { c } = f, key = m.hash('acme.Foo'), cp = m.copilot();
    f.put(f.test, 'package acme; public class FooTest {}');
    await m.register(c, f.test);
    const pass = await m.runTarget(c, key, async () => ({ raw: mutants('KILLED') }));
    const publishError = async () => {
      const error = await m.runTarget(c, key, async () => { throw Error('missing JDK'); });
      assert.notEqual(error.started_at, pass.started_at);
      await m.harness().profiles.copilot.survivor(c, key, error, 'ERR');
    };
    const link = fs.linkSync;
    let waiter;
    const held = t.mock.method(fs, 'linkSync', (src, dest) => {
      if (late && dest === c.stateFile + '.lock' && src === (waiter ??= src)) throw Object.assign(Error('held'), { code:'EEXIST' });
      return link(src, dest);
    });
    const first = m.harness().profiles.copilot.survivor(c, key, pass, null);
    try {
      if (late) assert.ok(waiter); else await first;
      await publishError();
    } finally { held.mock.restore(); }
    await first;
    assert.deepEqual(await cp.drain(c, { toolName:'create' }), ['ERR']);
    assert.deepEqual(await cp.drain(c, { toolName:'create' }), []);
  });

  test('a hooked README write clears both discovered Targets and neither gets another marked worker', async t => {
    const f = fixture(t, { gateBudgetSec: 0 }), { c } = f, workers = captureWorkers(c);
    f.put('src/main/java/acme/Bar.java', 'package acme; public class Bar {}');
    await committed(f, true);
    for (const name of ['Foo', 'Bar']) f.put(f.test.replace('Foo', name), `package acme; class ${name}Test { int weak; }`);
    const first = await m.rootGate(c, { hook: true });
    assert.equal(first.block, true);
    const keys = ['acme.Bar', 'acme.Foo'].map(name => m.hash(name));
    assert.deepEqual(workers.sort(), keys.map(key => ['worker', '--repo', c.repo, '--session', c.sid, '--key', key, '--found']).sort());
    const inputs = () => keys.map(key => {
      const t = m.state(c).targets[key];
      const files = inputFiles(c, t);
      return [t.generation, m.fingerprint(c, t, files), stamp(files.map(file => path.join(c.repo, file)))];
    });
    const before = inputs();
    assert.ok(keys.every(key => m.situation(c, key).discovered));
    f.put('README.md', 'changed');
    await m.handleHook(c, { tool_use_id: 'readme', tool_input: { file_path: path.join(c.repo, 'README.md') } }, 'PostToolUse');
    assert.deepEqual(inputs(), before);
    for (const key of keys) {
      const v = m.situation(c, key);
      assert.equal(v.discovered, false);
      assert.equal(v.kind, 'pending');
    }
    await m.rootGate(c, { hook: true });
    assert.equal(workers.length, 2);
  });

  test('native agentStop discovers a shell test and its ordinary worker publishes after the mark clears', async t => {
    const f = fixture(t, { gateBudgetSec: 0 }), { c } = f, key = m.hash('acme.Foo');
    const env = { CLAUDE_PLUGIN_DATA: c.root, MUTAGATE_HOOK_SESSION: c.sid, MUTAGATE_HARNESS: 'copilot' };
    for (const [k, value] of Object.entries(env)) {
      const old = process.env[k];
      t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
      process.env[k] = value;
    }
    // main(worker) opens the hashed session file, as it does for the spawned command.
    c.session = m.hash(c.sid);
    c.stateFile = path.join(c.data, 'state', c.session + '.json');
    const workers = captureWorkers(c);
    await committed(f, true);
    Object.assign(c, { harness: 'copilot', profile: m.harness().profiles.copilot, args: { harness: 'copilot' } });
    f.put(f.test, 'package acme; class FooTest { int weak; }');
    assert.match((await m.copilot().agentStop(c, {})).block, /results pending/);
    assert.deepEqual(workers, [['worker', '--repo', c.repo, '--session', c.sid, '--key', key]]);
    assert.equal(m.situation(c, key).discovered, true);
    f.put('README.md', 'changed');
    // The native handler clears the mark in mutagate.mjs#recordWrite. Replay the argv from copilot.cjs#agentStop.
    await m.recordWrite({ ...c, args: { ...c.args, mutate: true } }, 'readme', ['README.md']);
    assert.equal(m.situation(c, key).discovered, false);
    const pit = t.mock.method(m.runners(), 'pit', async () => ({ raw: mutants('SURVIVED') }));
    assert.equal(await m.main(workers[0]), 0);
    assert.equal(pit.mock.callCount(), 1);
    assert.match((await m.copilot().agentStop(c, { stop_hook_active: true })).block, /acme\.Foo score 0\.00/);
  });
}
