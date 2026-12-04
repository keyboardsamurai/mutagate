// The session base (scripts/base.cjs, ADR-0029) against real temp Git repos: what counts as changed in the session.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import base from '../scripts/base.cjs';
import * as m from '../scripts/mutagate.mjs';
import {scrubEnv} from './scratch.mjs';

const isTest = f => /\.test\.js$/.test(f);
// A temp dir (with a Git repo unless git is false); file: the base file in a data dir beside it.
function fixture(t, {git: init = true} = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-base-'))), repo = path.join(dir, 'repo');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.mkdirSync(repo);
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], {cwd: repo, encoding: 'utf8'}); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const put = (f, s = 'x') => { fs.mkdirSync(path.dirname(path.join(repo, f)), {recursive: true}); fs.writeFileSync(path.join(repo, f), s); };
  const commit = (msg = 'c') => { git('add', '-A'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
  if (init) { git('init', '-q'); git('config', 'core.excludesFile', os.devNull); }
  const file = path.join(dir, 'data/base/s.json');
  return {dir, repo, git, put, commit, file, record: (r = repo) => base.record(r, file, isTest), changed: (r = repo) => base.changed(r, base.load(file), isTest)};
}

test('changes the user made before the session do not count; agent edits, commits and new files do', t => {
  const f = fixture(t);
  f.put('a.test.js', 'a1'); f.put('b.test.js', 'b1'); f.put('c.test.js', 'c1'); f.put('src/a.js'); const c1 = f.commit();
  f.put('a.test.js', 'a2'); f.put('old.test.js', 'u'); // user work before the session: dirty and untracked
  const {base: b, created} = f.record();
  assert.equal(created, true); assert.deepEqual(b, {schema: 1, head: c1, scope: 'all', dirty: {'a.test.js': b.dirty['a.test.js'], 'old.test.js': b.dirty['old.test.js']}});
  assert.match(b.dirty['a.test.js'], /^[0-9a-f]{40}$/);
  assert.deepEqual(f.changed(), {ref: c1, files: [], unsure: []}, 'the base itself has no change');
  f.put('b.test.js', 'b2'); f.commit('agent'); // an agent commit in the session
  f.put('new.test.js', 'n'); // a new file
  assert.deepEqual(f.changed().files, ['b.test.js', 'new.test.js']);
  f.put('a.test.js', 'a3'); f.put('old.test.js', 'u2'); // dirty or untracked before the session, changed again
  assert.deepEqual(f.changed().files, ['a.test.js', 'b.test.js', 'new.test.js', 'old.test.js']);
  f.put('a.test.js', 'a2'); f.commit('agent commits the user work as it was'); // the same bytes as at the base
  assert.deepEqual(f.changed(), {ref: c1, files: ['b.test.js', 'new.test.js', 'old.test.js'], unsure: []});
});

test('a deleted file does not count; a rename counts as its new path; a file deleted before the session and written again counts', t => {
  const f = fixture(t);
  f.put('a.test.js', 'a'); f.put('b.test.js', 'b'); f.put('gone.test.js', 'g'); f.commit();
  fs.rmSync(path.join(f.repo, 'gone.test.js')); // the user deleted it before the session
  const {base: b} = f.record();
  assert.deepEqual(b.dirty, {'gone.test.js': null});
  fs.rmSync(path.join(f.repo, 'a.test.js'));
  fs.renameSync(path.join(f.repo, 'b.test.js'), path.join(f.repo, 'moved.test.js'));
  assert.deepEqual(f.changed().files, ['moved.test.js']);
  f.git('add', '-A'); f.git('commit', '-qm', 'delete and rename');
  assert.deepEqual(f.changed().files, ['moved.test.js']);
  f.put('gone.test.js', 'g');
  assert.deepEqual(f.changed().files, ['gone.test.js', 'moved.test.js']);
});

test('after a branch switch or a rebase (the base commit is not an ancestor of HEAD) R is HEAD', t => {
  const f = fixture(t);
  f.put('y.test.js', 'v1'); const c1 = f.commit();
  f.put('y.test.js', 'v2'); const c2 = f.commit();
  f.record();
  assert.equal(base.reference(f.repo, base.load(f.file)), c2);
  f.git('checkout', '-q', c1);
  assert.deepEqual(f.changed(), {ref: c1, files: [], unsure: []}, 'y.test.js differs from the base commit, but not from HEAD');
  f.put('z.test.js'); f.git('checkout', '-q', '-b', 'side'); f.commit();
  const c3 = f.git('rev-parse', 'HEAD');
  assert.deepEqual(f.changed(), {ref: c3, files: [], unsure: []}, 'a commit in the session after the switch is hidden');
  const b = base.load(f.file); b.head = '0'.repeat(40); // a base commit that is gone (gc after a rebase)
  assert.equal(base.reference(f.repo, b), c3);
});

test('after git reset --soft or --mixed of the base commit, or a checkout of an older commit, a file counts only when it also differs from the base commit', t => {
  const f = fixture(t);
  f.put('a.test.js', 'a'); const c1 = f.commit();
  f.put('user.test.js', 'u'); f.put('src/u.js', 'u'); const c2 = f.commit('the user commits a test before the session');
  f.record();
  f.git('checkout', '-q', c1); f.git('checkout', '-q', c2, '--', 'user.test.js');
  assert.deepEqual(f.changed(), {ref: c1, files: [], unsure: []}, 'a checkout of an older commit that keeps a file of the base commit');
  f.git('checkout', '-q', c2);
  f.git('reset', '-q', '--soft', 'HEAD~1');
  assert.deepEqual(f.changed(), {ref: c1, files: [], unsure: []}, 'reset --soft: the user test is staged, with the bytes of the base commit');
  f.git('reset', '-q');
  assert.deepEqual(f.changed(), {ref: c1, files: [], unsure: []}, 'reset --mixed: the user test is untracked, with the bytes of the base commit');
  f.put('user.test.js', 'agent'); f.put('new.test.js');
  assert.deepEqual(f.changed().files, ['new.test.js', 'user.test.js'], 'a change after the reset and a new file count');
  f.git('add', '-A');
  assert.deepEqual(f.changed().files, ['new.test.js', 'user.test.js'], 'also when staged');
});

test('a repo with no commit: R is the empty tree, also after a commit in the session, and the base keeps only the test files', t => {
  const f = fixture(t);
  f.put('pre.test.js', 'p'); f.put('same.test.js', 's'); f.put('src/a.js');
  const {base: b} = f.record();
  assert.equal(b.head, null); assert.equal(b.scope, 'tests');
  assert.deepEqual(Object.keys(b.dirty), ['pre.test.js', 'same.test.js']);
  const empty = f.git('hash-object', '-t', 'tree', '--stdin');
  assert.deepEqual(f.changed(), {ref: empty, files: [], unsure: ['src/a.js']});
  f.put('pre.test.js', 'p2'); f.put('new.test.js');
  assert.deepEqual(f.changed(), {ref: empty, files: ['new.test.js', 'pre.test.js'], unsure: ['src/a.js']});
  f.commit('first commit in the session');
  assert.deepEqual(f.changed(), {ref: empty, files: ['new.test.js', 'pre.test.js'], unsure: ['src/a.js']});
});

test('outside Git there is no base and no file', t => {
  const f = fixture(t, {git: false}), env = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = f.dir; t.after(() => { if (env === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = env; });
  f.put('a.test.js');
  assert.equal(base.snapshot(f.repo), null); assert.equal(f.record(), null);
  assert.equal(fs.existsSync(f.file), false); assert.equal(base.load(f.file), null);
});

test('over 1,000 dirty files the base keeps only the test files, and over 1,000 of those none; it cannot compare the others', t => {
  const f = fixture(t);
  f.put('keep.test.js'); f.commit();
  for (let i = 0; i <= base.CAP; i++) f.put(`gen/f${i}.js`);
  f.put('pre.test.js', 'p');
  const {base: b} = f.record();
  assert.equal(b.scope, 'tests'); assert.deepEqual(Object.keys(b.dirty), ['pre.test.js']);
  f.put('new.test.js'); f.put('gen/f0.js', 'changed');
  let r = f.changed();
  assert.deepEqual(r.files, ['new.test.js']); assert.equal(r.unsure.length, base.CAP + 1);
  for (let i = 0; i <= base.CAP; i++) f.put(`many/t${i}.test.js`);
  fs.rmSync(f.file);
  const {base: n} = f.record();
  assert.equal(n.scope, 'none'); assert.deepEqual(n.dirty, {});
  f.put('late.test.js');
  r = f.changed();
  assert.deepEqual(r.files, []); assert.ok(r.unsure.includes('late.test.js') && r.unsure.includes('pre.test.js'));
});

test('paths with spaces and non-ASCII names', t => {
  const f = fixture(t);
  f.put('a b/ü x.test.js', '1'); f.put('ç/tab.test.js', '1'); f.commit();
  f.put('a b/ü x.test.js', '2'); f.put('neu ö.test.js', 'n');
  const {base: b} = f.record();
  assert.deepEqual(Object.keys(b.dirty), ['a b/ü x.test.js', 'neu ö.test.js']);
  assert.deepEqual(f.changed().files, []);
  f.put('a b/ü x.test.js', '3'); f.put('ç/tab.test.js', '2'); f.put('ä/new é.test.js');
  assert.deepEqual(f.changed().files, ['a b/ü x.test.js', 'ä/new é.test.js', 'ç/tab.test.js']);
});

test('a repo below the Git top: paths are relative to it and files outside it do not count', t => {
  const f = fixture(t), sub = path.join(f.repo, 'pkg');
  f.put('pkg/a.test.js', '1'); f.put('other/b.test.js', '1'); f.commit();
  f.put('pkg/a.test.js', '2'); f.put('other/b.test.js', '2'); f.put('pkg/u.test.js');
  const {base: b} = f.record(sub);
  assert.deepEqual(Object.keys(b.dirty), ['a.test.js', 'u.test.js']);
  assert.equal(b.dirty['a.test.js'], base.load(f.file).dirty['a.test.js']);
  f.put('pkg/a.test.js', '3'); f.put('other/b.test.js', '3'); f.put('other/n.test.js'); f.put('pkg/d/n.test.js');
  assert.deepEqual(f.changed(sub).files, ['a.test.js', 'd/n.test.js']);
});

test('a repo below the Git top, after git reset --mixed of the base commit: the user file does not count, a file written after it does', t => {
  const f = fixture(t), sub = path.join(f.repo, 'pkg');
  f.put('pkg/a.test.js', '1'); f.commit(); f.put('pkg/user test.js', '1'); f.commit('user'); f.record(sub);
  f.git('reset', '-q', 'HEAD~1'); // git hash-object --stdin-paths reads its paths from the Git top, not from the cwd
  assert.deepEqual(f.changed(sub).files, []);
  f.put('pkg/n.test.js'); f.put('pkg/user test.js', '2');
  assert.deepEqual(f.changed(sub).files, ['n.test.js', 'user test.js']);
});

test('the base is written once: a later record (resume, compact) keeps it; a file that is not a base throws', t => {
  const f = fixture(t);
  f.put('a.test.js', '1'); const c1 = f.commit();
  const first = f.record();
  f.put('a.test.js', '2'); f.commit(); f.put('u.test.js');
  const again = f.record();
  assert.equal(again.created, false); assert.deepEqual(again.base, first.base); assert.equal(again.base.head, c1);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['s.json'], 'no temp file is left');
  assert.deepEqual(f.changed().files, ['a.test.js', 'u.test.js']);
  fs.writeFileSync(f.file, '{"head":');
  assert.throws(() => f.record(), SyntaxError);
  fs.writeFileSync(f.file, '{"head":null}');
  assert.throws(() => base.load(f.file), /is not a session base/);
});

// The engine (ADR-0029 D3 to D8): a Java Git repo with Foo and Bar committed and FooTest under a Claude hook context; the cache is outside the repo.
// gateBudgetSec 0: a new Target is pending (one block), as after a PostToolUse write, with no run.
const ENGINE = path.resolve(import.meta.dirname, '../scripts/mutagate.mjs'), java = n => `package acme; public class ${n} { public int f(int n) { return n >= 5 ? 1 : 2; } }`;
function engine(t, config = {}) {
  const f = fixture(t), root = path.join(f.dir, 'cache'), data = path.join(root, 'repos', m.hash(f.repo));
  f.put('build.gradle', "plugins { id 'java' }"); f.put('src/main/java/acme/Foo.java', java('Foo')); f.put('src/main/java/acme/Bar.java', java('Bar')); f.put('src/test/java/acme/FooTest.java', 'package acme; class FooTest {}');
  f.git('config', 'user.name', 't'); f.git('config', 'user.email', 't@example.invalid'); f.git('config', 'commit.gpgsign', 'false'); f.commit('base');
  const session = m.hash('test'), spawned = [], c = {repo: f.repo, root, data, session, sid: 'test', harness: 'claude', profile: m.harness().profiles.claude, args: {}, errors: [], unknown: [],
    config: {...structuredClone(m.DEFAULTS), gateBudgetSec: 0, ...config}, stateFile: path.join(data, 'state', session + '.json'), // the session of the worker command (context)
    spawn: (cmd, args) => { spawned.push(args.slice(1)); return {on() { return this; }, unref() {}}; }}; // the detached workers: recorded, not started
  const hook = (event, p = {}) => m.handleHook(c, p, event), tests = () => Object.values(m.state(c).targets).flatMap(x => x.tests).sort();
  const write = file => hook('PostToolUse', {tool_use_id: file, tool_name: 'Write', tool_input: {file_path: path.join(f.repo, file)}});
  return {...f, c, hook, tests, write, spawned, baseFile: path.join(data, 'base', session + '.json')};
}
// The worker command of f.spawned, in this process: the clock skips its first 3 s wait, and changedAt is old, so it has no second wait.
async function worker(t, f, argv) {
  const env = {CLAUDE_PLUGIN_DATA: f.c.root, MUTAGATE_HOOK_SESSION: 'test'}, old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  await m.updateState(f.c, s => { s.targets[argv[argv.indexOf('--key') + 1]].changedAt = 0; });
  Object.assign(process.env, env); t.mock.timers.enable({apis: ['setTimeout']});
  try { const p = m.main(argv); t.mock.timers.tick(3000); t.mock.timers.reset(); return await p; }
  finally { t.mock.timers.reset(); for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
const SURVIVOR = {file: 'Bar.java', class: 'acme.Bar', line: 1, method: 'f', mutator: 'CONDITIONALS_BOUNDARY', description: 'changed conditional boundary', status: 'SURVIVED'};
const traced = (t, c) => { const old = process.env.MUTAGATE_TRACE; process.env.MUTAGATE_TRACE = '1'; t.after(() => { if (old === undefined) delete process.env.MUTAGATE_TRACE; else process.env.MUTAGATE_TRACE = old; });
  return () => { try { return fs.readFileSync(path.join(c.data, 'trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.event === 'base'); } catch { return []; } }; };

test('a test written with a shell command gets its Registration at the root Stop and blocks once as pending, as an edit-tool write does', async t => {
  const f = engine(t), g = engine(t);
  assert.match((await f.hook('SessionStart')).notice, /active/);
  assert.equal(base.load(f.baseFile).head, f.git('rev-parse', 'HEAD'), 'SessionStart writes the base');
  for (const x of [f, g]) x.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  await g.hook('SessionStart'); await g.write('src/test/java/acme/BarTest.java'); // the edit-tool write, for comparison
  const stop = await f.hook('Stop'), other = await g.hook('Stop');
  assert.deepEqual(stop, other); assert.match(stop.block, /^mutagate: acme\.Bar results pending/);
  const pick = x => Object.values(m.state(x.c).targets).map(({file, target, tests, testNames, generation, blocks}) => ({file, target, tests, testNames, generation, blocks}));
  assert.deepEqual(pick(f), pick(g)); assert.deepEqual(f.tests(), ['src/test/java/acme/BarTest.java']);
  assert.deepEqual(await f.hook('Stop'), await g.hook('Stop'), 'the next Stop: the same as for the edit-tool write');
  assert.deepEqual(f.tests(), ['src/test/java/acme/BarTest.java'], 'no second Registration');
});

test('the root gate runs a found test inline when the run fits, as for any pending Target (ADR-0005)', async t => {
  const f = engine(t, {gateBudgetSec: 120});
  await f.hook('SessionStart');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  let runs = 0;
  const g = await m.rootGate(f.c, {hook: true, runner: async () => { runs++; return {raw: [{file: 'Bar.java', class: 'acme.Bar', line: 1, method: 'f', mutator: 'CONDITIONALS_BOUNDARY', description: 'changed conditional boundary', status: 'SURVIVED'}]}; }});
  assert.equal(runs, 1); assert.equal(g.block, true); assert.match(g.reason, /acme\.Bar score 0\.00/);
});

test('check registers a test written with a shell command; its first call with no base records the base and registers nothing', t => {
  const f = engine(t);
  f.put('.mutagate/config.json', '{"gateBudgetSec":0}'); f.commit('config');
  const check = () => spawnSync(process.execPath, [ENGINE, 'check', '--repo', f.repo], {env: {...scrubEnv(), CLAUDE_PLUGIN_DATA: f.c.root, MUTAGATE_SESSION: 'cli'}, encoding: 'utf8'}),
    file = path.join(f.c.data, 'base', m.hash('cli') + '.json');
  f.put('src/test/java/acme/OldTest.java', 'package acme; class OldTest {}');
  let r = check();
  assert.equal(r.status, 1, r.stderr); assert.match(r.stdout, /no targets checked/); assert.ok(fs.existsSync(file), 'the base is recorded');
  assert.deepEqual(Object.keys(base.load(file).dirty), ['src/test/java/acme/OldTest.java']);
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}'); f.put('src/test/java/acme/NopeTest.java', 'package acme; class NopeTest {}');
  r = check();
  assert.equal(r.status, 1, r.stderr); assert.match(r.stdout, /acme\.Bar results pending/);
  assert.match(r.stdout, /target unresolved for src\/test\/java\/acme\/NopeTest\.java/); assert.doesNotMatch(r.stdout, /OldTest/);
});

test('an unresolved test gives the ADR-0010 hint at Stop and no block; check prints it also with no Target', async t => {
  const f = engine(t), cli = path.join(f.dir, 'cli.json');
  await f.hook('SessionStart');
  f.put('src/test/java/acme/NopeTest.java', 'package acme; class NopeTest {}');
  const stop = await f.hook('Stop');
  assert.equal(stop.block, undefined); assert.match(stop.warn, /^mutagate: target unresolved for src\/test\/java\/acme\/NopeTest\.java\. Candidates: acme\.Bar, acme\.Foo\./);
  assert.deepEqual(f.tests(), []);
  const c = {...f.c, session: 'cli', stateFile: cli}; fs.mkdirSync(path.join(f.c.data, 'base'), {recursive: true}); fs.copyFileSync(f.baseFile, path.join(f.c.data, 'base/cli.json'));
  const g = await m.rootGate(c);
  assert.equal(g.code, 1); assert.match(g.report, /no targets checked[\s\S]*target unresolved for src\/test\/java\/acme\/NopeTest\.java/);
});

test('tests the user changed before the session do not count; the agent changing one again, or committing a new one, does', async t => {
  const f = engine(t);
  f.put('src/test/java/acme/FooTest.java', 'package acme; class FooTest { int user; }'); f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  await f.hook('SessionStart');
  assert.deepEqual(await f.hook('Stop'), {}); assert.deepEqual(f.tests(), []);
  f.put('src/test/java/acme/FooTest.java', 'package acme; class FooTest { int agent; }');
  assert.match((await f.hook('Stop')).block, /acme\.Foo results pending/); assert.deepEqual(f.tests(), ['src/test/java/acme/FooTest.java']);
  f.put('src/main/java/acme/Baz.java', java('Baz')); f.put('src/test/java/acme/BazTest.java', 'package acme; class BazTest {}'); f.git('add', 'src/main/java/acme/Baz.java', 'src/test/java/acme/BazTest.java'); f.git('commit', '-qm', 'agent');
  await f.hook('Stop');
  assert.deepEqual(f.tests(), ['src/test/java/acme/BazTest.java', 'src/test/java/acme/FooTest.java'], 'a test the agent committed in the session');
});

test('git reset --soft or --mixed of a commit of the user in the session gives no block on the test of that commit', async t => {
  for (const mode of ['--soft', '--mixed']) {
    const f = engine(t);
    f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}'); f.commit('the user');
    await f.hook('SessionStart'); f.git('reset', '-q', mode, 'HEAD~1');
    assert.deepEqual(await f.hook('Stop'), {}, mode); assert.deepEqual(f.tests(), [], mode);
  }
});

test('the first Stop with no base records it and registers nothing; a later change counts', async t => {
  const f = engine(t);
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  assert.deepEqual(await f.hook('Stop'), {}); assert.ok(fs.existsSync(f.baseFile)); assert.deepEqual(f.tests(), []);
  assert.deepEqual(await f.hook('Stop'), {}, 'the test was there when the base was recorded');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest { int x; }');
  assert.match((await f.hook('Stop')).block, /acme\.Bar results pending/);
});

test('SubagentStop and TaskCompleted do not look for tests; the root Stop does', async t => {
  const f = engine(t);
  await f.hook('SessionStart');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  for (const e of ['SubagentStop', 'TaskCompleted']) assert.deepEqual(await f.hook(e), {}, e);
  assert.deepEqual(f.tests(), []);
  assert.match((await f.hook('Stop')).block, /acme\.Bar results pending/);
});

test('one call registers at most 20 tests; one hint line names the others (8 of them), also in the warnings, and the next Stop registers them', async t => {
  const f = engine(t), n = i => `T${String(i).padStart(2, '0')}`;
  for (let i = 0; i < 30; i++) f.put(`src/main/java/acme/${n(i)}.java`, java(n(i)));
  f.commit('classes'); await f.hook('SessionStart');
  for (let i = 0; i < 30; i++) f.put(`src/test/java/acme/${n(i)}Test.java`, `package acme; class ${n(i)}Test {}`);
  const g = await m.rootGate(f.c, {hook: true}), hint = `mutagate: 10 more test files changed in this session have no Registration yet: ${[20, 21, 22, 23, 24, 25, 26, 27].map(i => `src/test/java/acme/${n(i)}Test.java`).join(', ')}, .... The next Stop or check registers them, or run mutagate run <test>.`;
  assert.equal(f.tests().length, 20);
  assert.ok(g.reason.endsWith(hint), g.reason); assert.ok(g.warnings.includes(hint), 'check --json prints the warnings');
  await f.hook('Stop');
  assert.equal(f.tests().length, 30);
});

test('a Rust file whose test code changed in the session, also in a commit, is its own Target; testsChanged compares with R; rust must be enabled', async t => {
  const LIB = 'pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() {\n        assert_eq!(add(1, 2), 3);\n    }\n}\n';
  const f = engine(t, {languages: [...m.DEFAULTS.languages, 'rust']}), off = engine(t);
  for (const x of [f, off]) { x.put('Cargo.toml', '[package]\nname = "x"\n'); x.put('src/lib.rs', LIB); x.put('src/b.rs', LIB); x.put('src/c.rs', LIB); x.commit('crate'); await x.hook('SessionStart'); }
  for (const x of [f, off]) { x.put('src/lib.rs', LIB.replace('(1, 2), 3', '(2, 2), 4')); x.git('commit', '-qam', 'agent'); x.put('src/b.rs', LIB.replace('a + b', 'b + a')); }
  await off.hook('Stop'); assert.deepEqual(off.tests(), [], 'rust is opt-in');
  await f.hook('Stop');
  assert.deepEqual(f.tests(), ['src/lib.rs'], 'a committed test change counts; a production change (src/b.rs) does not');
  f.put('src/c.rs', LIB.replace('(1, 2), 3', '(3, 2), 5')); f.git('commit', '-qam', 'tests of c'); f.put('src/c.rs', LIB.replace('(1, 2), 3', '(3, 2), 5').replace('a + b', 'b + a'));
  await f.write('src/c.rs');
  assert.deepEqual(f.tests(), ['src/c.rs', 'src/lib.rs'], 'a PostToolUse write: the test change committed in the session counts against R, not HEAD');
});

test('a hook fails open when Git fails: SessionStart and Stop give their usual output and trace the error', async t => {
  const f = engine(t), events = traced(t, f.c);
  fs.writeFileSync(path.join(f.repo, '.git/index'), 'not an index');
  assert.match((await f.hook('SessionStart')).notice, /active/);
  assert.equal(fs.existsSync(f.baseFile), false);
  assert.deepEqual(events().map(e => [e.decision, !!e.error]), [['error', true]]);
  fs.rmSync(path.join(f.repo, '.git/index')); f.git('reset', '-q'); await f.hook('SessionStart');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  fs.writeFileSync(path.join(f.repo, '.git/index'), 'not an index');
  assert.deepEqual(await f.hook('Stop'), {});
  assert.deepEqual(events().map(e => [e.decision, !!e.error]), [['error', true], ['error', true]]);
});

test('the cache prune removes an idle base whose session state is gone', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-prune-'))), d = path.join(dir, 'repos/x'), put = (f, ms = 0) => {
    const p = path.join(d, f); fs.mkdirSync(path.dirname(p), {recursive: true}); fs.writeFileSync(p, '{}'); const at = new Date(Date.now() - ms); fs.utimesSync(p, at, at); };
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const idle = 15 * 86400000;
  put('repo-path'); fs.writeFileSync(path.join(d, 'repo-path'), dir);
  put('base/gone.json', idle); put('base/live.json', idle); put('state/live.json'); put('base/new.json');
  const r = spawnSync(process.execPath, [ENGINE, 'prune'], {env: {...scrubEnv(), CLAUDE_PLUGIN_DATA: dir}, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(path.join(d, 'base')).sort(), ['live.json', 'new.json']);
});

// A git on PATH that runs the real one, except for a call whose arguments contain match: it waits sec seconds first, or never answers (hang).
function slowGit(t, dir, match, sec = 'hang') {
  const bin = path.join(dir, 'slow-bin'), real = spawnSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'}).stdout.trim(), old = process.env.PATH;
  fs.mkdirSync(bin, {recursive: true}); fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *"${match}"*) ${sec === 'hang' ? 'exec sleep 30' : `sleep ${sec}`};; esac\nexec "${real}" "$@"\n`, {mode: 0o755});
  process.env.PATH = `${bin}${path.delimiter}${old}`; t.after(() => { process.env.PATH = old; });
}

test('each Git call of the base has 3 s: a hung git ends there, SessionStart and Stop fail open, trace it once and skip the base for the session', {skip: process.platform === 'win32'}, async t => {
  const f = engine(t), events = traced(t, f.c), timed = async (fn, ms) => { const t0 = Date.now(), r = await fn(); assert.ok(Date.now() - t0 < ms, `took ${Date.now() - t0} ms`); return r; };
  slowGit(t, f.dir, 'status --porcelain=v2');
  assert.match((await timed(() => f.hook('SessionStart'), 5000)).notice, /active/);
  assert.equal(fs.existsSync(f.baseFile), false);
  assert.deepEqual(events().map(e => [e.decision, e.error]), [['error', 'git status failed: no answer in 3 s']]);
  assert.match((await timed(() => f.hook('SessionStart'), 1500)).notice, /active/, 'a resume skips the base');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  assert.deepEqual(await timed(() => f.hook('Stop'), 1500), {}); assert.equal(events().length, 1, 'traced once');
  const g = engine(t), more = traced(t, g.c);
  process.env.PATH = process.env.PATH.split(path.delimiter).slice(1).join(path.delimiter); await g.hook('SessionStart');
  slowGit(t, path.join(g.dir, 'b'), 'merge-base');
  g.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  assert.deepEqual(await timed(() => g.hook('Stop'), 5000), {}, 'no empty tree as R');
  assert.deepEqual(more().map(e => [e.decision, e.error]), [['error', 'git merge-base failed: no answer in 3 s']]);
  assert.deepEqual(await timed(() => g.hook('Stop'), 1500), {}); assert.equal(more().length, 1, 'the look-up is off for the session too');
});

test('the gate of the root Stop gets the hook gate budget less the time of the look-up (ADR-0029 D7)', {skip: process.platform === 'win32'}, async t => {
  const f = engine(t, {gateBudgetSec: 60});
  await f.hook('SessionStart');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  slowGit(t, f.dir, 'ls-files -z -o --exclude-standard', 1.2); // the look-up takes more than 1 s
  let budget;
  await m.rootGate(f.c, {hook: true, runner: async c => { budget = c.budgetSec; return {raw: []}; }});
  assert.ok(budget >= 50 && budget <= 58, `the run gets the whole seconds left, 60 less the look-up (rounded down): ${budget}`);
});

test('the look-up does not send a test of a disabled language or a support file to register; it traces each Registration and a recorded base', async t => {
  const f = engine(t, {languages: ['java', 'python']}), events = traced(t, f.c);
  assert.deepEqual(await f.hook('Stop'), {}); assert.deepEqual(events().map(e => e.decision), ['recorded']);
  f.put('tests/conftest.py', 'import pytest'); f.put('calc_test.go', 'package calc'); f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  assert.match((await f.hook('Stop')).block, /acme\.Bar results pending/);
  assert.deepEqual(events().slice(1).map(e => [e.decision, e.file]), [['registered', 'src/test/java/acme/BarTest.java']]);
});

test('SessionStart marks the repo path of the data dir for the prune when it writes the base', async t => {
  const f = engine(t);
  await f.hook('SessionStart');
  assert.equal(fs.readFileSync(path.join(f.c.data, 'repo-path'), 'utf8'), f.repo);
});

test('the look-up skips the files that the repo file list drops: noise and hidden folders, and the config key exclude', async t => {
  const f = engine(t, {exclude: ['fixtures/**']}), events = traced(t, f.c);
  await f.hook('SessionStart');
  for (const d of ['node_modules/x/', 'build/', '.hidden/', 'fixtures/', 'venv/lib/']) f.put(`${d}src/test/java/acme/BarTest.java`, 'package acme; class BarTest {}');
  assert.deepEqual(await f.hook('Stop'), {}); assert.deepEqual(f.tests(), []); assert.deepEqual(events(), []);
});

test('the Copilot agentStop looks for tests that no hook saw: it registers one and starts its worker', async t => {
  const f = engine(t), spawned = [];
  await f.hook('SessionStart');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  const c = {...f.c, harness: 'copilot', spawn: (cmd, args) => { spawned.push(args); return {on() { return this; }, unref() {}}; }};
  assert.match((await m.copilot().agentStop(c, {})).block, /acme\.Bar results pending/);
  assert.deepEqual(f.tests(), ['src/test/java/acme/BarTest.java']); assert.equal(spawned.length, 1); assert.ok(spawned[0].includes('worker'));
});

// A git on PATH that runs the real one and logs the arguments of each call, one line each.
function gitLog(t, dir) {
  const bin = path.join(dir, 'log-bin'), log = path.join(dir, 'git.log'), real = spawnSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'}).stdout.trim(), old = process.env.PATH;
  fs.mkdirSync(bin, {recursive: true}); fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${real}" "$@"\n`, {mode: 0o755});
  process.env.PATH = `${bin}${path.delimiter}${old}`; t.after(() => { process.env.PATH = old; });
  return () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
}

test('each Git call of the base has --no-optional-locks and core.fileMode=false; status and diff skip submodules', {skip: process.platform === 'win32'}, t => {
  const f = fixture(t), calls = gitLog(t, f.dir);
  f.put('a.test.js'); f.commit(); f.put('u.test.js', 'u'); f.commit('user'); f.record();
  f.git('reset', '-q', 'HEAD~1'); f.put('n.test.js'); // R is not the base commit: differ runs too
  const before = calls().length;
  assert.deepEqual(f.changed().files, ['n.test.js']);
  const base = calls().filter(l => !/^-c user\.name/.test(l)); // the fixture's own calls
  assert.ok(calls().length > before && base.length >= 8, base.join('\n'));
  for (const l of base) assert.match(l, /^--no-optional-locks -c core\.fileMode=false /, l);
  for (const l of base.filter(l => / (status|diff) /.test(l))) assert.match(l, / --ignore-submodules=all /, l);
  assert.equal(base.filter(l => / diff /.test(l)).length, 2, 'the diff against R and the diff against the base commit');
});

test('a mode-only change (chmod +x) does not count', {skip: process.platform === 'win32'}, t => {
  const f = fixture(t);
  f.put('a.test.js'); f.put('b.test.js'); f.commit(); f.record();
  fs.chmodSync(path.join(f.repo, 'a.test.js'), 0o755);
  assert.deepEqual(f.changed().files, []);
  f.put('b.test.js', 'b2'); fs.chmodSync(path.join(f.repo, 'b.test.js'), 0o755);
  assert.deepEqual(f.changed().files, ['b.test.js'], 'a change of the bytes counts');
});

test('a file over 10 MB gets a null SHA-1 and is not read; the look-up reads only the dirty files that keep accepts', t => {
  const f = fixture(t), reads = [], read = fs.readFileSync;
  f.put('a.test.js'); f.put('data.bin', 'd'); f.commit();
  f.put('data.bin', 'd2'); f.put('big.test.js'); fs.truncateSync(path.join(f.repo, 'big.test.js'), base.BIG + 1); // sparse: nothing is written
  fs.readFileSync = function (p, ...a) { reads.push(path.basename(String(p))); return read.call(this, p, ...a); }; t.after(() => { fs.readFileSync = read; });
  const {base: b} = f.record();
  assert.equal(b.dirty['big.test.js'], null); assert.match(b.dirty['data.bin'], /^[0-9a-f]{40}$/); assert.ok(!reads.includes('big.test.js'), reads.join());
  reads.length = 0; f.put('data.bin', 'd3');
  assert.deepEqual(f.changed(), {ref: f.git('rev-parse', 'HEAD'), files: [], unsure: ['data.bin']}, 'a big file with a null SHA-1 does not count');
  assert.deepEqual(reads.filter(r => r !== 's.json'), [], 'no dirty file is read: data.bin is not a test file, big.test.js is too big');
});

test('the base file has mode 0600 and schema 1; load refuses another schema or scope', t => {
  const f = fixture(t);
  f.put('a.test.js'); f.commit(); f.record();
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  const b = base.load(f.file);
  for (const bad of [{...b, schema: 2}, {...b, scope: 'some'}, {...b, schema: undefined}]) { fs.writeFileSync(f.file, JSON.stringify(bad)); assert.throws(() => base.load(f.file), /is not a session base/); }
});

test('a base commit that Git no longer has: the look-up compares with R only', t => {
  const f = fixture(t);
  f.put('a.test.js'); f.commit(); f.record();
  const b = base.load(f.file); b.head = '0'.repeat(40); // gone (gc after a rebase)
  f.put('n.test.js');
  assert.deepEqual(base.changed(f.repo, b, isTest), {ref: f.git('rev-parse', 'HEAD'), files: ['n.test.js'], unsure: []});
});

test('a Git failure other than "not a git repository" (dubious ownership) is traced at each call and fails open', async t => {
  // No global and no system config: a CI runner has safe.directory = * there, which turns the ownership check off.
  const f = engine(t), events = traced(t, f.c), env = {GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1'}, old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env); t.after(() => { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  assert.match((await f.hook('SessionStart')).notice, /active/);
  assert.deepEqual(await f.hook('Stop'), {});
  assert.deepEqual(events().map(e => [e.decision, /^git rev-parse failed: (?!.*not a git repository)./.test(e.error)]), [['error', true], ['error', true]]);
  // The text of the Git failure is not pinned: Git for Windows words it in another way.
  assert.equal(fs.existsSync(f.baseFile), false);
});

test('a Target that the root Stop registers gets a worker when its run does not fit; the next Stop blocks on its score (each profile)', async t => {
  const runner = async () => ({raw: [{file: 'Bar.java', class: 'acme.Bar', line: 1, method: 'f', mutator: 'CONDITIONALS_BOUNDARY', description: 'changed conditional boundary', status: 'SURVIVED'}]});
  for (const name of ['claude', 'codex', 'opencode', 'pi']) {
    const f = engine(t); Object.assign(f.c, {profile: m.harness().profiles[name], harness: name});
    await f.hook('SessionStart');
    f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
    assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar results pending/, name);
    const [key] = Object.keys(m.state(f.c).targets);
    assert.deepEqual(f.spawned, [['worker', '--repo', f.repo, '--session', 'test', '--key', key, '--found']], name);
    await m.runTarget(f.c, key, runner); // what the worker does, with a stub runner
    assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar score 0\.00/, name);
    assert.equal(f.spawned.length, 1, `${name}: a Target with a Result gets no worker`);
  }
});

test('a Target that an edit-tool write registered gets no worker at the root Stop: its --mutate handler runs it and delivers the survivors (each profile)', async t => {
  const runner = async () => ({raw: [{file: 'Bar.java', class: 'acme.Bar', line: 1, method: 'f', mutator: 'CONDITIONALS_BOUNDARY', description: 'changed conditional boundary', status: 'SURVIVED'}]});
  const T = 'src/test/java/acme/BarTest.java', p = f => ({tool_use_id: T, tool_name: 'Write', tool_input: {file_path: path.join(f.repo, T)}});
  for (const name of ['claude', 'codex', 'opencode', 'pi']) {
    const f = engine(t); Object.assign(f.c, {profile: m.harness().profiles[name], harness: name});
    await f.hook('SessionStart');
    f.put(T, 'package acme; class BarTest {}'); await f.write(T); // the --mutate handler of this write waits for 6 s of quiet
    assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar results pending/, name); // the Stop at once
    for (const a of f.spawned) await m.runTarget(f.c, a.at(-1), runner); // a worker, when one starts: it ends before the handler looks
    await m.updateState(f.c, s => { s.editedAt = 0; });
    const h = await m.handleHook({...f.c, args: {mutate: true}, runner}, p(f), 'PostToolUse');
    assert.match(h.survivors ?? '', /acme\.Bar score 0\.00/, `${name}: the handler delivers the survivors`); assert.equal(h.wake, true, name);
    assert.deepEqual(f.spawned, [], `${name}: no worker`);
  }
});

test('the worker of a test written only with the shell runs it, and the next Stop blocks on the score; a later edit-tool write of a production file clears the mark, so its --mutate handler delivers the survivors (each profile)', async t => {
  const runs = []; t.mock.method(m.runners(), 'pit', async () => { runs.push(1); return {raw: [SURVIVOR]}; });
  const B = 'src/main/java/acme/Bar.java', p = f => ({tool_use_id: 'e1', tool_name: 'Edit', tool_input: {file_path: path.join(f.repo, B)}});
  for (const name of ['claude', 'codex', 'opencode', 'pi']) {
    const f = engine(t); Object.assign(f.c, {profile: m.harness().profiles[name], harness: name}); runs.length = 0;
    await f.hook('SessionStart');
    f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
    assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar results pending/, name);
    assert.equal(await worker(t, f, f.spawned[0]), 0); assert.equal(runs.length, 1, `${name}: the worker runs the found Target`);
    assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar score 0\.00/, name);
    f.spawned.length = 0; f.put(B, java('Bar') + '\n'); await f.hook('PostToolUse', p(f)); // the --mutate handler of this write waits for 6 s of quiet
    assert.equal(m.state(f.c).targets[m.hash('acme.Bar')].found, undefined, `${name}: the write clears the mark`);
    await f.hook('Stop'); // the Stop at once: no worker takes the run from the handler
    for (const a of f.spawned) await worker(t, f, a);
    await m.updateState(f.c, s => { s.editedAt = 0; });
    const h = await m.handleHook({...f.c, args: {mutate: true}}, p(f), 'PostToolUse');
    assert.match(h.survivors ?? '', /acme\.Bar score 0\.00/, `${name}: the handler delivers the survivors`); assert.deepEqual([f.spawned, runs.length], [[], 2], name);
  }
});

test('a worker of the root Stop that wakes after an edit-tool write of its test does not run: the --mutate handler of the write runs the new bytes and delivers the survivors', async t => {
  const runs = []; t.mock.method(m.runners(), 'pit', async () => { runs.push(1); return {raw: [SURVIVOR]}; });
  const T = 'src/test/java/acme/BarTest.java', f = engine(t), key = m.hash('acme.Bar');
  await f.hook('SessionStart');
  f.put(T, 'package acme; class BarTest {}');
  assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar results pending/);
  assert.deepEqual(f.spawned, [['worker', '--repo', f.repo, '--session', 'test', '--key', key, '--found']]);
  f.put(T, 'package acme; class BarTest { int x; }'); await f.write(T); // in the 3 s before the worker wakes
  assert.equal(await worker(t, f, f.spawned[0]), 0); assert.deepEqual([runs.length, m.loadResult(f.c, key, m.state(f.c).targets[key])], [0, null], 'the worker returns with no run');
  await m.updateState(f.c, s => { s.editedAt = 0; });
  const h = await m.handleHook({...f.c, args: {mutate: true}}, {tool_use_id: T, tool_name: 'Write', tool_input: {file_path: path.join(f.repo, T)}}, 'PostToolUse');
  assert.match(h.survivors ?? '', /acme\.Bar score 0\.00/); assert.equal(runs.length, 1);
  const g = engine(t), k = m.hash('acme.Bar');
  await g.hook('SessionStart'); g.put(T, 'package acme; class BarTest {}'); await g.write(T);
  await m.rootGate(g.c, {hook: true, schedulePending: true}); // the option of the Copilot agentStop: a worker without the mark for each pending Target
  assert.deepEqual(g.spawned, [['worker', '--repo', g.repo, '--session', 'test', '--key', k]]);
  assert.equal(await worker(t, g, g.spawned[0]), 0); assert.equal(runs.length, 2, 'the Copilot worker runs the Target that a write registered');
});

test('a worker of the root Stop whose run sees an edit-tool write of its test publishes nothing and does not run again: the --mutate handler of the write runs the new bytes', async t => {
  const T = 'src/test/java/acme/BarTest.java', f = engine(t), key = m.hash('acme.Bar'), runs = [];
  t.mock.method(m.runners(), 'pit', async () => { runs.push(1); if (runs.length === 1) { f.put(T, 'package acme; class BarTest { int x; }'); await f.write(T); } return {raw: [SURVIVOR]}; });
  await f.hook('SessionStart');
  f.put(T, 'package acme; class BarTest {}');
  assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar results pending/);
  assert.equal(await worker(t, f, f.spawned[0]), 0); assert.deepEqual([runs.length, m.loadResult(f.c, key, m.state(f.c).targets[key])], [1, null], 'one run, no Result');
  await m.updateState(f.c, s => { s.editedAt = 0; });
  const h = await m.handleHook({...f.c, args: {mutate: true}}, {tool_use_id: T, tool_name: 'Write', tool_input: {file_path: path.join(f.repo, T)}}, 'PostToolUse');
  assert.match(h.survivors ?? '', /acme\.Bar score 0\.00/); assert.equal(runs.length, 2);
});

test('a worker of the root Stop whose run sees an edit-tool write of a file outside its Target (README.md) publishes nothing: the --mutate handler of that write runs the Target and delivers the survivors', async t => {
  const R = 'README.md', f = engine(t), key = m.hash('acme.Bar'), runs = [], p = {tool_use_id: R, tool_name: 'Edit', tool_input: {file_path: path.join(f.repo, R)}};
  t.mock.method(m.runners(), 'pit', async () => { runs.push(1); if (runs.length === 1) { f.put(R, '# readme\n'); await f.hook('PostToolUse', p); } return {raw: [SURVIVOR]}; });
  await f.hook('SessionStart');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar results pending/);
  assert.equal(await worker(t, f, f.spawned[0]), 0); assert.deepEqual([runs.length, m.loadResult(f.c, key, m.state(f.c).targets[key])], [1, null], 'one run, no Result: the bytes of the Target did not change, the mark did');
  await m.updateState(f.c, s => { s.editedAt = 0; });
  const h = await m.handleHook({...f.c, args: {mutate: true}}, p, 'PostToolUse');
  assert.match(h.survivors ?? '', /acme\.Bar score 0\.00/); assert.equal(h.wake, true); assert.equal(runs.length, 2);
});

test('the unknown profile has no --mutate handler: an edit-tool write of another file keeps the found mark, before the worker wakes and during its run, so the worker publishes and the next Stop blocks on the score; a --mutate handler clears the mark on any profile', async t => {
  const R = 'README.md', key = m.hash('acme.Bar'), runs = [];
  const session = () => { const f = engine(t), p = {tool_use_id: R, tool_name: 'Edit', tool_input: {file_path: path.join(f.repo, R)}}, edit = async () => { f.put(R, '# readme\n'); assert.deepEqual(await f.hook('PostToolUse', p), {}); };
    Object.assign(f.c, {profile: m.harness().profiles.unknown, harness: 'unknown'}); runs.length = 0; return {f, p, edit}; };
  for (const during of [false, true]) {
    const {f, edit} = session();
    t.mock.method(m.runners(), 'pit', async () => { runs.push(1); if (during) await edit(); return {raw: [SURVIVOR]}; });
    await f.hook('SessionStart');
    f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
    assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar results pending/);
    if (!during) { await edit(); assert.equal(m.state(f.c).targets[key].found, true, 'the mark stays'); } // in the 3 s before the worker wakes
    assert.deepEqual(f.spawned, [['worker', '--repo', f.repo, '--session', 'test', '--key', key, '--found']], 'the write starts no worker of its own: it wrote no test');
    assert.equal(await worker(t, f, f.spawned[0]), 0); assert.equal(runs.length, 1, `during ${during}: the worker runs the found Target once`);
    assert.equal(m.loadResult(f.c, key, m.state(f.c).targets[key])?.status, 'below', `during ${during}: and publishes`);
    assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Bar score 0\.00/);
    t.mock.restoreAll();
  }
  const {f, p, edit} = session(); // a harness wired by hand with the async hook: its handler clears the mark and delivers
  t.mock.method(m.runners(), 'pit', async () => { runs.push(1); return {raw: [SURVIVOR]}; });
  await f.hook('SessionStart'); f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}'); await f.hook('Stop'); await edit();
  await m.updateState(f.c, s => { s.editedAt = 0; });
  const h = await m.handleHook({...f.c, args: {mutate: true}}, p, 'PostToolUse');
  assert.equal(m.state(f.c).targets[key].found, undefined); assert.match(h.survivors ?? '', /acme\.Bar score 0\.00/); assert.equal(runs.length, 1);
});

test('the root Stop starts a worker only for a pending Target that discover registered; a PostToolUse Registration of its test clears the mark', async t => {
  const f = engine(t), key = m.hash('acme.Bar');
  await f.hook('SessionStart');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}'); f.put('src/main/java/acme/Baz.java', java('Baz')); f.put('src/test/java/acme/BazTest.java', 'package acme; class BazTest {}');
  await f.write('src/test/java/acme/BazTest.java');
  await f.hook('Stop');
  assert.deepEqual(f.spawned, [['worker', '--repo', f.repo, '--session', 'test', '--key', key, '--found']], 'the found Target only, not acme.Baz');
  assert.equal(m.state(f.c).targets[key].found, true); assert.equal(m.state(f.c).targets[m.hash('acme.Baz')].found, undefined);
  await f.write('src/test/java/acme/BarTest.java');
  assert.equal(m.state(f.c).targets[key].found, undefined, 'the write clears the mark: its --mutate handler runs the Target');
  f.spawned.length = 0; await f.hook('Stop'); assert.deepEqual(f.spawned, []);
  assert.deepEqual(m.status(f.c, true) && Object.keys(JSON.parse(m.status(f.c, true))[0]), ['target', 'file', 'tests', 'secondary', 'blocks', 'stale', 'in_flight', 'result'], 'status --json shows no mark');
});

test('a test with the unresolved hint is tried again at each Stop, after the others: once its Target exists, it registers', async t => {
  const f = engine(t), events = traced(t, f.c);
  await f.hook('SessionStart');
  f.put('src/test/java/acme/BazTest.java', 'package acme; class BazTest {}');
  const hint = /^mutagate: target unresolved for src\/test\/java\/acme\/BazTest\.java\./;
  assert.match((await f.hook('Stop')).warn, hint);
  assert.match((await f.hook('Stop')).warn, hint, 'the same hint');
  assert.equal(m.state(f.c).warnings.length, 1, 'one warning'); assert.deepEqual(events().map(e => e.decision), ['unresolved', 'unresolved'], 'one trace a Stop');
  f.put('src/main/java/acme/Baz.java', java('Baz')); f.put('src/test/java/acme/BazTest.java', 'package acme; class BazTest { int x; }');
  assert.match((await f.hook('Stop')).block, /^mutagate: acme\.Baz results pending/);
  assert.deepEqual(f.tests(), ['src/test/java/acme/BazTest.java']); assert.deepEqual(m.state(f.c).warnings, []);
});

test('the 20 Registrations of a call go first to tests that have no unresolved hint', async t => {
  const f = engine(t), n = i => `src/test/java/acme/Nope${String(i).padStart(2, '0')}Test.java`;
  f.put('src/main/java/acme/Zed.java', java('Zed')); f.commit('zed'); await f.hook('SessionStart');
  for (let i = 0; i < 20; i++) f.put(n(i), 'package acme; class X {}');
  await f.hook('Stop'); assert.equal(m.state(f.c).warnings.length, 20);
  f.put('src/test/java/acme/ZedTest.java', 'package acme; class ZedTest {}');
  assert.match((await f.hook('Stop')).block, /acme\.Zed results pending/); assert.deepEqual(f.tests(), ['src/test/java/acme/ZedTest.java']);
});

test('over 20 tests with the unresolved hint: each Stop tries the ones tried longest ago, and the hint of more names no tried test', async t => {
  const f = engine(t), n = i => `src/test/java/acme/Nope${String(i).padStart(2, '0')}Test.java`, more = /1 more test files changed/;
  await f.hook('SessionStart');
  for (let i = 0; i < 21; i++) f.put(n(i), 'package acme; class X {}');
  const stop = async () => { const g = await m.rootGate(f.c, {hook: true}); return {...g, text: g.warnings.join('\n')}; }; // the root Stop: its hook output cuts the hint lines at 1,800 characters
  assert.match((await stop()).text, more, 'the first Stop: Nope20Test is not tried yet');
  for (let i = 0; i < 2; i++) assert.doesNotMatch((await stop()).text, more, 'each test was tried');
  f.put('src/main/java/acme/Nope20.java', java('Nope20')); f.put(n(20), 'package acme; class Nope20Test { int x; }');
  const g = await stop();
  assert.equal(g.block, true); assert.match(g.reason, /acme\.Nope20 results pending/); assert.doesNotMatch(g.text, more); assert.deepEqual(f.tests(), [n(20)]);
});

test('a symlinked test registers once, under its real path; a symlink out of the repo is skipped', {skip: process.platform === 'win32'}, async t => {
  const f = engine(t), events = traced(t, f.c), out = path.join(f.dir, 'out');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}'); f.commit('bar test'); await f.hook('SessionStart');
  fs.mkdirSync(out); fs.writeFileSync(path.join(out, 'OutTest.java'), 'package acme; class OutTest {}');
  fs.symlinkSync('BarTest.java', path.join(f.repo, 'src/test/java/acme/LinkTest.java')); fs.symlinkSync(path.join(out, 'OutTest.java'), path.join(f.repo, 'src/test/java/acme/OutTest.java'));
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest { int x; }');
  assert.match((await f.hook('Stop')).block, /acme\.Bar results pending/); await f.hook('Stop');
  assert.deepEqual(f.tests(), ['src/test/java/acme/BarTest.java']);
  assert.deepEqual(events().map(e => [e.decision, e.file]), [['registered', 'src/test/java/acme/BarTest.java']]);
});

test('the look-up runs one git diff for many changed files with inline tests, with the same result', {skip: process.platform === 'win32'}, async t => {
  const LIB = 'pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() {\n        assert_eq!(add(1, 2), 3);\n    }\n}\n';
  const f = engine(t, {languages: [...m.DEFAULTS.languages, 'rust']}), r = i => `src/m${String(i).padStart(2, '0')}.rs`;
  f.put('Cargo.toml', '[package]\nname = "x"\n'); f.put('src/lib.rs', LIB); for (let i = 0; i < 25; i++) f.put(r(i), LIB); f.commit('crate'); await f.hook('SessionStart');
  for (let i = 0; i < 25; i++) f.put(r(i), LIB.replace('a + b', 'b + a')); // production code only
  f.put(r(24), LIB.replace('(1, 2), 3', '(2, 2), 4')); f.put('src/new.rs', LIB); // a test change; a new file
  const calls = gitLog(t, f.dir);
  await f.hook('Stop');
  assert.deepEqual(f.tests(), ['src/m24.rs', 'src/new.rs']);
  assert.equal(calls().filter(l => /^--no-optional-locks -c core\.quotePath=false diff .*--unified=0/.test(l)).length, 1, calls().join('\n'));
  assert.equal(calls().filter(l => /^--no-optional-locks diff .*--unified=0/.test(l)).length, 0, 'no diff for each file');
});

test('when the one git diff fails, each file with inline tests runs its own diff: a production-only change does not count', {skip: process.platform === 'win32'}, async t => {
  const LIB = 'pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() {\n        assert_eq!(add(1, 2), 3);\n    }\n}\n';
  const f = engine(t, {languages: [...m.DEFAULTS.languages, 'rust']}), r = i => `src/m${i}.rs`;
  f.put('Cargo.toml', '[package]\nname = "x"\n'); f.put('src/lib.rs', LIB); for (let i = 0; i < 3; i++) f.put(r(i), LIB); f.commit('crate'); await f.hook('SessionStart');
  for (let i = 0; i < 3; i++) f.put(r(i), LIB.replace('a + b', 'b + a')); // production code only
  f.put(r(2), LIB.replace('(1, 2), 3', '(2, 2), 4')); // a test change
  const bin = path.join(f.dir, 'fail-bin'), real = spawnSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'}).stdout.trim(), old = process.env.PATH;
  fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n[ "$2 $3 $4" = "-c core.quotePath=false diff" ] && exit 128\nexec "${real}" "$@"\n`, {mode: 0o755}); // the one diff fails
  process.env.PATH = `${bin}${path.delimiter}${old}`; t.after(() => { process.env.PATH = old; });
  await f.hook('Stop');
  assert.deepEqual(f.tests(), ['src/m2.rs']);
});

test('carries counts the files with inline tests: a repo with no commit keeps them in its base', async t => {
  const f = engine(t, {languages: [...m.DEFAULTS.languages, 'rust']});
  f.put('Cargo.toml', '[package]\nname = "x"\n'); f.put('src/lib.rs', 'pub fn a() {}\n#[cfg(test)]\nmod tests {}\n'); f.git('update-ref', '-d', 'HEAD');
  await f.hook('SessionStart');
  const b = base.load(f.baseFile);
  assert.equal(b.scope, 'tests'); assert.ok(Object.hasOwn(b.dirty, 'src/lib.rs') && Object.hasOwn(b.dirty, 'src/test/java/acme/FooTest.java'), Object.keys(b.dirty).join());
  assert.ok(!Object.hasOwn(b.dirty, 'src/main/java/acme/Foo.java'));
});

test('a changed test that the base cannot compare (scope none) is traced as unsure and not registered', async t => {
  const f = engine(t), events = traced(t, f.c);
  await f.hook('SessionStart');
  fs.writeFileSync(f.baseFile, JSON.stringify({...base.load(f.baseFile), scope: 'none'}));
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  assert.deepEqual(await f.hook('Stop'), {}); assert.deepEqual(f.tests(), []);
  assert.deepEqual(events().map(e => [e.decision, e.file, e.count]), [['unsure', ['src/test/java/acme/BarTest.java'], 1]]);
});

test('SessionStart writes no base when the profile says no state can be kept (ready)', async t => {
  const f = engine(t);
  f.c.profile = {...f.c.profile, ready: () => 'mutagate inactive: no state'};
  assert.deepEqual(await f.hook('SessionStart'), {notice: 'mutagate inactive: no state'});
  assert.equal(fs.existsSync(f.baseFile), false);
});

test('a survivor on a line changed against HEAD has in_diff, as before the Session base', async t => {
  const f = engine(t), T = 'src/test/java/acme/BarTest.java';
  await f.hook('SessionStart'); f.put(T, 'package acme; class BarTest {}'); await f.write(T);
  f.put('src/main/java/acme/Bar.java', java('Bar') + '\n');
  const r = await m.runTarget(f.c, m.hash('acme.Bar'), async () => ({raw: [{file: 'Bar.java', class: 'acme.Bar', line: 1, method: 'f', mutator: 'CONDITIONALS_BOUNDARY', description: 'changed conditional boundary', status: 'SURVIVED'}]}));
  assert.equal(r.survivors[0].in_diff, true);
});

test('a changed file that is no regular file (a FIFO behind a symlink) is not read: the base has no SHA-1 for it and the call ends', {skip: process.platform === 'win32' && 'no mkfifo', timeout: 10000}, t => {
  const f = fixture(t); f.put('a.test.js', '1'); f.commit();
  assert.equal(spawnSync('mkfifo', [path.join(f.dir, 'pipe')]).status, 0); fs.symlinkSync(path.join(f.dir, 'pipe'), path.join(f.repo, 'link.test.js')); fs.symlinkSync('/dev/zero', path.join(f.repo, 'zero.test.js'));
  const {base: b} = f.record();
  assert.deepEqual([b.dirty['link.test.js'], b.dirty['zero.test.js']], [null, null]);
  assert.deepEqual(f.changed().files, [], 'two nulls are equal: it does not count');
});

test('the engine reads a file that is no regular file as empty: a source file that became a FIFO in the session does not hold a hook', {skip: process.platform === 'win32' && 'no mkfifo', timeout: 10000}, t => {
  const f = fixture(t), read = createRequire(import.meta.url)('../scripts/inputs.cjs').read;
  assert.equal(spawnSync('mkfifo', [path.join(f.repo, 'p.rs')]).status, 0); fs.symlinkSync('p.rs', path.join(f.repo, 'y.rs')); fs.symlinkSync('/dev/zero', path.join(f.repo, 'z.rs')); f.put('a.rs', 'fn a() {}');
  assert.deepEqual(['p.rs', 'y.rs', 'z.rs', '.', 'none.rs', 'a.rs'].map(x => read(path.join(f.repo, x))), ['', '', '', '', '', 'fn a() {}']);
});

test('on a file system that ignores case, a test that an edit tool wrote under a path in another case is known: the look-up does not register it again', {skip: !/^(darwin|win32)$/.test(process.platform) && 'the file system keeps case apart'}, async t => {
  const f = engine(t); await f.hook('SessionStart');
  f.put('src/test/java/acme/FooTest.java', 'package acme; class FooTest { void t() {} }');
  if (!fs.existsSync(path.join(f.repo, 'SRC/test/java/acme/FooTest.java'))) return t.skip('this volume keeps case apart');
  await f.write('SRC/test/java/acme/FooTest.java'); const before = f.tests();
  await f.hook('Stop');
  assert.deepEqual([f.tests(), Object.values(m.state(f.c).targets).some(x => x.found), f.spawned.some(a => a.includes('--found'))], [before, false, false]);
});
