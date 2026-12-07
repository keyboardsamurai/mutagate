// The Runner outcome (ADR-0030): classify gives each mutant its category, plain text, public and junk rule one time, at run time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as m from '../scripts/mutagate.mjs';
import outcome from '../scripts/outcome.cjs';
import { createRequire } from 'node:module';
const require_ = createRequire(import.meta.url);

function fixture(t, config = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-outcome-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const put = (f, s = '') => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  const cache = path.join(repo, '.cache'), data = path.join(cache, 'repos', m.hash(repo));
  const c = { repo, root: cache, data, session: 'test', sid: 'test', harness: 'claude', profile: m.harness().profiles.claude, args: {},
    config: { ...structuredClone(m.DEFAULTS), ...config }, errors: [], stateFile: path.join(data, 'state/test.json') };
  return { c, put };
}
const JAVA = 'package acme;\npublic class Foo {\n  public int p(int n) { return n >= 5 ? 1 : 2; }\n  int q(int n) { return n * 2; }\n}\n';
const mu = (o = {}) => ({ file: 'Foo.java', class: 'acme.Foo', line: 3, method: 'p', mutator: 'ConditionalsBoundaryMutator', description: 'changed conditional boundary', status: 'SURVIVED', ...o });

test('classify gives each survivor its category, plain text and public one time, and a junk mutant only its rule', t => {
  const { c, put } = fixture(t);
  put('src/main/java/acme/Foo.java', JAVA);
  const tj = { file: 'src/main/java/acme/Foo.java', language: 'java' };
  const raw = [mu(), mu({ line: 4, method: 'q', mutator: 'MathMutator' }), mu({ status: 'NO_COVERAGE' }), mu({ status: 'KILLED' }), mu({ status: 'NON_VIABLE', ignored: true })], before = structuredClone(raw);
  const out = outcome.classify({ raw, kotlinTier: null, runner: 'x' }, tj, c.repo);
  assert.equal(out.runner, 'x');
  assert.deepEqual(raw, before);
  assert.deepEqual([out.raw[0].short, out.raw[0].severity, out.raw[0].plain, out.raw[0].public, out.raw[0].file], ['boundary', 0, '>= became > and no test noticed', true, 'Foo.java']);
  assert.deepEqual([out.raw[1].short, out.raw[1].public], ['math', false]);
  assert.deepEqual([out.raw[2].short, out.raw[2].plain], ['no coverage', 'line was not covered by the scoped tests']);
  assert.deepEqual(out.raw[3], raw[3]);
  assert.deepEqual(out.raw[4], raw[4]);
  const tk = { file: 'src/main/kotlin/acme/Foo.kt', language: 'kotlin' }, k = { file: 'Foo.kt', class: 'acme.FooKt$load$1', method: 'invokeSuspend', line: 0, status: 'SURVIVED', mutator: 'x' };
  put(tk.file, 'package acme\nsuspend fun load() = 1\n');
  const junk = outcome.classify({ raw: [k] }, tk, c.repo).raw[0];
  assert.deepEqual(Object.keys(junk), [...Object.keys(k), 'rule']);
  assert.equal(junk.rule, 'source-continuation');
  const tierA = outcome.classify({ raw: [k], kotlinTier: 'A' }, tk, c.repo).raw[0];
  assert.equal(tierA.rule, undefined);
  assert.ok(tierA.short && tierA.plain);
  const outer = fixture(t), repo = path.join(outer.c.repo, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(outer.c.repo, 'outside.java'), 'a >= b\n');
  const far = outcome.classify({ raw: [mu({ file: '../outside.java', line: 1 })] }, tj, repo).raw[0];
  assert.equal(far.plain, 'comparison boundary changed and no test noticed');
});

async function injected(t) {
  const { c, put } = fixture(t);
  put('src/main/java/acme/Foo.java', JAVA);
  put('src/test/java/acme/FooTest.java', 'package acme; public class FooTest {}');
  await m.register(c, 'src/test/java/acme/FooTest.java');
  const key = m.hash('acme.Foo'), r = await m.runTarget(c, key, async () => ({ raw: [mu()] }));
  return { c, put, key, r, target: m.state(c).targets[key] };
}

test('normalize reads no source file: a stored Result keeps its plain text and public after the source changes', async t => {
  const { c, put, r, target } = await injected(t);
  put('src/main/java/acme/Foo.java', '\n'.repeat(10));
  const tt = m.resolveTargets(c, 'src/test/java/acme/FooTest.java').targets[0];
  assert.deepEqual(m.normalize(r.raw, c, tt).survivors.map(({ in_diff, ...s }) => s), r.survivors.map(({ in_diff, ...s }) => s));
  assert.ok(target);
  assert.doesNotMatch(m.normalize.toString(), /readOrEmpty|safePath|runtimeRequire|kotlin-junk|\.public \?\?/);
  const d = m.normalize([{ file: 'x.java', line: 1, method: 'f', mutator: 'M', description: 'd', status: 'SURVIVED' }], c, tt).survivors[0];
  assert.deepEqual([d.short, d.severity, d.public, d.plain], ['mutation', 99, false, 'd']);
});

test('runTarget classifies the outcome of an injected test runner, and loadResult gives the same Result', async t => {
  const { c, key, r, target } = await injected(t);
  assert.equal(r.survivors[0].short, 'boundary');
  assert.equal(r.raw[0].short, 'boundary');
  const { raw, ...published } = r;
  assert.deepEqual(m.loadResult(c, key, target), published);
});

test('a Runner error has one shape: runTarget maps kind budget, unscored and infra and reads no message text', async t => {
  const { c, key } = await injected(t), { fail } = outcome, named = 'x failed (1): src/test/java/acme/FooTest.java:3: error: cannot find symbol';
  const run = e => m.runTarget(c, key, async () => { throw e; });
  assert.equal((await run(Error('x failed (SIGKILL): budget exceeded'))).status, 'error', 'text alone is no kill');
  const killed = await run(fail('budget', 'cut'));
  assert.deepEqual([killed.status, killed.error.startsWith('mutation run exceeded runBudgetSec')], ['unscored', true]);
  const none = await run(fail('unscored', 'u', { noMutants: true }));
  assert.deepEqual([none.status, none.no_mutants], ['unscored', true]);
  assert.deepEqual((r => [r.status, r.agent_caused])(await run(fail('infra', named))), ['error', false]);
  assert.equal((await run(fail(undefined, named, { quoted: true }))).agent_caused, true);
  assert.equal((await run(fail(undefined, named))).agent_caused, false);
});

test('agentCause skips the warning lines of the Language profiles: a kotlinc w: line that names a test is no cause', t => {
  const languages = require_('../scripts/languages.cjs'), { agentCause } = require_('../scripts/errors.cjs');
  assert.deepEqual(languages.PROFILES.kotlin.warnings.map(String), ['/^w: /i']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-warn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = output => { const p = path.join(dir, String(Math.random())); fs.writeFileSync(p, JSON.stringify({ code: 1, error: '', output }) + '\n'); return p; };
  const w = 'w: src/test/kotlin/FooTest.kt: (3, 5): unused';
  assert.equal(agentCause('x', ['src/test/kotlin/FooTest.kt'], log(w)), '');
  assert.equal(agentCause('x', ['src/test/kotlin/FooTest.kt'], log(w.replace('w:', 'e:'))), w.replace('w:', 'e:'));
});

test('a wrapped tool error keeps the tags of the command error', async t => {
  const { c } = fixture(t), old = process.env.MUTAGATE_OFFLINE;
  t.after(() => { if (old === undefined) delete process.env.MUTAGATE_OFFLINE; else process.env.MUTAGATE_OFFLINE = old; });
  delete process.env.MUTAGATE_OFFLINE;
  await assert.rejects(m.runners().tool(c, 'mutagate-no-such-tool', { exe: process.execPath, args: ['-e', 'process.exit(1)'], env: {}, hint: 'h' }, { deadline: Date.now() + 10000 }),
    e => e.quoted === true && e.kind === undefined && e.message.endsWith('; install with: h'));
});

test('a lock wait cut at the deadline is kind budget, and selectGo and the cargo-mutants install keep it: no gremlins fallback, no infra', async t => {
  const { c } = fixture(t), r = require_('../scripts/runners.cjs')({ lock: async () => null }), opts = { deadline: Date.now() + 10000 };
  const cut = name => e => e.kind === 'budget' && e.message === 'budget exceeded waiting to install ' + name;
  await assert.rejects(r.selectGo(c, opts), e => cut('gomutants')(e) && e.runner === 'gomutants');
  await assert.rejects(r.cargoRunner(c, {}, '', opts), cut('cargo-mutants'));
});

test('every language reports the project-test fallback for an agent-caused error', () => {
  for (const language of ['java','kotlin','python','typescript','javascript','go','csharp','rust']) {
    const r = {target:'example',language,status:'error',error:'tests failed before mutation',agent_caused:true};
    const report = m.report(r,m.DEFAULTS);
    assert.match(report,/Fix the failing or non-compiling tests/);
    assert.ok(report.includes("If these tests pass in the project's own test command"));
    assert.match(report,/leave the tests as they are, tell the user, and see README: Runner limits\./);
    assert.doesNotMatch(m.report({...r,agent_caused:false},m.DEFAULTS),/leave the tests/);
  }
});
