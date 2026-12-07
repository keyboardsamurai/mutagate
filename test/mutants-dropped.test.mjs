import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import * as m from '../scripts/mutagate.mjs';
import outcome from '../scripts/outcome.cjs';

const shapes = [
  ['pit', 'java', 'Foo.java', 'FooTest.java', 'ConditionalsBoundaryMutator'],
  ['stryker', 'typescript', 'foo.ts', 'foo.test.ts', 'EqualityOperator'],
  ['mutmut', 'python', 'foo.py', 'test_foo.py', 'mutmut'],
  ['go', 'go', 'foo.go', 'foo_test.go', 'CONDITIONALS_BOUNDARY'],
  ['dotnet', 'csharp', 'Foo.cs', 'FooTests.cs', 'Equality'],
  ['cargo', 'rust', 'src/foo.rs', 'tests/foo.rs', 'cargo-mutants:BinaryOperator(==)']
];
async function fixture(t, shape = shapes[0], config = {}) {
  const [, language, file, test, mutator] = shape, repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-drop-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const put = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  put(file, 'public int f(int n) { return n == 1 ? 2 : 3; }\n'); put(test, 'test\n');
  const root = path.join(repo, '.cache'), data = path.join(root, 'repos', m.hash(repo)), c = { repo, root, data, session: 'drop', sid: 'drop', errors: [], unknown: [], harness: 'claude', profile: m.harness().profiles.claude, args: {}, config: { ...structuredClone(m.DEFAULTS), languages: [...m.DEFAULTS.languages, 'rust'], ...config }, stateFile: path.join(data, 'state/drop.json') };
  const target = { target: file, file, language, module: '.', tests: [test], testNames: [test], secondary: false }, key = m.targetKey(target);
  await m.updateState(c, s => { s.targets[key] = m.newTarget(target); });
  const raw = (total, killed = 0) => Array.from({ length: total }, (_, i) => ({ file, line: i + 1, method: 'f', mutator, description: 'replace == with != in f', mutation_key: String(i), status: i < killed ? 'KILLED' : 'SURVIVED' }));
  const run = (total, killed = 0) => m.runTarget(c, key, async () => ({ raw: raw(total, killed) }));
  return { c, key, put, raw, run, file, test };
}
for (const shape of shapes) for (const total of [0, 3]) test(`${shape[0]}: below then ${total} mutants blocks once without a round`, async t => {
  const { c, key, run } = await fixture(t, shape);
  assert.equal((await run(10, 2)).status, 'below');
  assert.equal((await m.gate(c, { hook: true })).block, true);
  await run(total, total);
  const v = m.situation(c, key);
  assert.deepEqual([v.code, v.obligation, v.open, v.result.score], [1, 'block', false, null]);
  assert.match(m.status(c), /mutants.*10 to (0|3)/);
  assert.match((await m.gate(c)).report, /mutants.*10 to (0|3)/);
  assert.equal((await m.gate(c)).code, 1, 'check does not consume the Stop block');
  const first = await m.gate(c, { hook: true });
  assert.equal(first.block, true); assert.match(first.reason, /stop again.*mutagate waive/);
  assert.equal(m.situation(c, key).blocks, 1, 'drop uses no below-score round');
  assert.deepEqual([m.situation(c, key).code, (await m.gate(c, { hook: true })).block], [0, false]);
  await run(total, total);
  assert.equal((await m.gate(c, { hook: true })).block, false, 'unchanged rerun stays acknowledged');
});
test('no drop: pre-session opt-out, more kills with equal or higher total, unchanged below and a Waiver', async t => {
  for (const kind of ['preexisting', 'equal', 'higher', 'unchanged', 'waiver']) {
    const { c, key, put, run } = await fixture(t);
    if (kind !== 'preexisting') await run(10, 2);
    if (kind === 'waiver') {
      const r = m.situation(c, key).result;
      put('.mutagate/waivers.json', JSON.stringify({ waivers: r.survivors.map(({ id }) => ({ id, target: r.target, reason: 'approved' })) }));
    } else await run(kind === 'preexisting' ? 0 : kind === 'higher' ? 12 : 10, kind === 'unchanged' ? 2 : 10);
    assert.equal(m.situation(c, key).code, kind === 'unchanged' ? 1 : 0, kind);
    assert.equal(m.state(c).targets[key].mutantsDropped, undefined, kind + ': no new state fact');
  }
});
test('cargo no-mutants exception and advise mode keep the warning without a gate block', async t => {
  const { c, key, run } = await fixture(t, shapes[5], { mode: 'advise' });
  await run(10, 0);
  await m.runTarget(c, key, async () => { throw outcome.fail('unscored', 'no mutants to test', { noMutants: true }); });
  const g = await m.gate(c, { hook: true });
  assert.equal(g.block, false); assert.equal(g.code, 1); assert.match(g.reason, /10 to 0/);
});
test('earlier pending and error blocks do not consume the drop block; restored code passes', async t => {
  const { c, key, run, put, file } = await fixture(t);
  await m.gate(c, { hook: true, budget: 0 });
  await m.runTarget(c, key, async () => { throw outcome.fail(undefined, 'test failed', { located: [file] }); });
  await m.claimBlock(c, key, 'errorBlocked');
  await run(10); put(file, '// deleted production code\n'); await run(0);
  assert.equal((await m.gate(c, { hook: true })).block, true);
  await run(10, 10); assert.equal(m.situation(c, key).code, 0);
});
test('ignored entries are not mutants, and uncovered, errored, junk and waived mutants remain in the total', async t => {
  const { c, key, raw } = await fixture(t, shapes[0], { countNoCoverage: false });
  const run = a => m.runTarget(c, key, async () => ({ raw: a }));
  const a = raw(10), extra = { ...a[0], ignored: true };
  await run([...a, extra]);
  await run(raw(10, 10)); assert.equal(m.situation(c, key).code, 0, 'removing an ignored entry is no drop');
  await run(a);
  const next = raw(10, 10); next[8].status = 'NO_COVERAGE'; next[9].status = 'UNVIABLE';
  await run(next); assert.equal(m.situation(c, key).code, 0, 'all ten mutants still exist');
});
for (const harness of ['claude', 'codex', 'opencode', 'pi', 'copilot']) test(`${harness}: async report and Stop agree on a drop`, async t => {
  const { c, key, run, raw, file, put } = await fixture(t, shapes[0], { gateWaitSec: 0 });
  c.harness = harness; c.profile = m.harness().profiles[harness]; c.args.mutate = true;
  await run(10);
  put(file, '// code removed\n');
  const p = { tool_name: 'Write', tool_input: { file_path: file }, tool_use_id: 'drop-edit', session_id: c.sid };
  await m.recordWrite(c, p.tool_use_id, [file]);
  await m.updateState(c, s => { s.editedAt = Date.now() - 7000; });
  c.runner = async () => ({ raw: raw(0) });
  const intent = await m.handleHook(c, p, 'PostToolUse');
  if (harness === 'copilot') {
    c.args.mutate = false;
    assert.match((await m.copilot().drain(c, { toolName: 'bash' })).join('\n'), /10 to 0/);
    assert.match((await m.copilot().agentStop(c, {})).block, /10 to 0/);
    assert.equal((await m.copilot().agentStop(c, {})).block, undefined);
  } else {
    assert.match(intent.survivors, /10 to 0/); assert.equal(intent.wake, true);
    assert.match((await m.handleHook(c, {}, 'Stop')).block, /10 to 0/);
    assert.equal((await m.handleHook(c, {}, 'Stop')).block, undefined);
  }
  assert.equal(m.situation(c, key).code, 0);
});
test('a normal repair before Stop restores the total, including excluded no-coverage counts', async t => {
  const { c, key, run, raw } = await fixture(t, shapes[0], { countNoCoverage: false });
  await run(10); await run(3, 3);
  const repaired = raw(10, 10); repaired[9].status = 'NO_COVERAGE';
  await m.runTarget(c, key, async () => ({ raw: repaired }));
  assert.equal(m.situation(c, key).code, 0); assert.equal((await m.gate(c, { hook: true })).block, false);
});
test('Copilot delivers the mutant-drop reason with either Result diff mode, then Stop consumes it', async t => {
  for (const total of [0, 3]) await t.test(`${total} mutants`, async t => {
    const { c, key, run, put, file } = await fixture(t);
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']])
      assert.equal(cp.spawnSync('git', args, { cwd: c.repo }).status, 0);
    await run(10); put(file, '// production code removed\n'); await run(total, total);
    const original = cp.spawnSync; let diffs = 0;
    const mock = t.mock.method(cp, 'spawnSync', (exe, args, ...rest) => {
      if (exe === 'git' && args.includes('diff')) diffs++;
      return original(exe, args, ...rest);
    });
    syncBuiltinESMExports();
    try {
      for (const diff of [true, false, true]) {
        const r = m.loadResult(c, key, m.state(c).targets[key], undefined, diff);
        assert.equal(r.status, 'unscored'); assert.match(r.error, new RegExp(`10 to ${total}`));
        const text = m.report(r, c.config);
        await m.updateState(c, s => { s.targets[key].reported = null; m.copilot().queue(s, key, text, r.started_at); });
        const before = diffs;
        assert.deepEqual(await m.copilot().drain(c, { toolName: 'bash' }), [text]);
        assert.equal(diffs, before, 'drain takes no Git diff, even after a full read');
        assert.deepEqual(await m.copilot().drain(c, { toolName: 'bash' }), []);
      }
      assert.ok(diffs > 0, 'full reads still take the diff');
      assert.match((await m.copilot().agentStop(c, {})).block, new RegExp(`10 to ${total}`));
      for (const diff of [false, true]) assert.equal(m.loadResult(c, key, m.state(c).targets[key], undefined, diff).status, total ? 'pass' : 'unscored');
      assert.equal((await m.copilot().agentStop(c, {})).block, undefined);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  });
});
test('a pass is compared with the last below Result of the session; error and other unscored Results between them do not end that pair', async t => {
  const { c, key, run } = await fixture(t);
  await run(10); await run(5); await run(3, 3);
  assert.match(m.situation(c, key).result.error, /5 to 3/);
  await m.gate(c, { hook: true }); await run(10); await run(0);
  assert.equal(m.situation(c, key).code, 0, 'only one drop block per Target and session');
  for (const between of [outcome.fail(undefined, 'compilation failed', { located: ['Foo.java'] }), outcome.fail('infra', 'tool unavailable'), outcome.fail('unscored', 'tests deleted', { deleted: true })]) {
    const other = await fixture(t);
    await other.run(10, 2);
    await m.runTarget(other.c, other.key, async () => { throw between; });
    await m.runTarget(other.c, other.key, async () => { throw between; });
    assert.equal(m.state(other.c).targets[other.key].belowMutants, 10, between.message);
    await other.run(3, 3);
    assert.equal((await m.gate(other.c, { hook: true })).block, true, between.message + ': an error between the below Result and the pass keeps the drop');
    assert.deepEqual([m.situation(other.c, other.key).code, m.state(other.c).targets[other.key].belowMutants], [0, undefined]);
  }
  const repaired = await fixture(t);
  await repaired.run(10, 2); await m.runTarget(repaired.c, repaired.key, async () => { throw outcome.fail('infra', 'tool unavailable'); });
  await repaired.run(10, 10); await repaired.run(3, 3);
  assert.equal(m.situation(repaired.c, repaired.key).code, 0, 'a pass with the same total ends the pair');
  assert.equal(m.state(repaired.c).targets[repaired.key].belowMutants, undefined);
});
