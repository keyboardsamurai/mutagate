// The session base (scripts/base.cjs, ADR-0029) against real temp Git repos: what counts as changed in the session.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  const c = {repo: f.repo, root, data, session: 'test', sid: 'test', harness: 'claude', profile: m.harness().profiles.claude, args: {}, errors: [], unknown: [],
    config: {...structuredClone(m.DEFAULTS), gateBudgetSec: 0, ...config}, stateFile: path.join(data, 'state/test.json')};
  const hook = (event, p = {}) => m.handleHook(c, p, event), tests = () => Object.values(m.state(c).targets).flatMap(x => x.tests).sort();
  const write = file => hook('PostToolUse', {tool_use_id: file, tool_name: 'Write', tool_input: {file_path: path.join(f.repo, file)}});
  return {...f, c, hook, tests, write, baseFile: path.join(data, 'base/test.json')};
}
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

test('one call registers at most 20 tests; one hint line names the others, and the next Stop registers them', async t => {
  const f = engine(t), n = i => `T${String(i).padStart(2, '0')}`;
  for (let i = 0; i < 23; i++) f.put(`src/main/java/acme/${n(i)}.java`, java(n(i)));
  f.commit('classes'); await f.hook('SessionStart');
  for (let i = 0; i < 23; i++) f.put(`src/test/java/acme/${n(i)}Test.java`, `package acme; class ${n(i)}Test {}`);
  const stop = await f.hook('Stop');
  assert.equal(f.tests().length, 20);
  assert.match(stop.block, /mutagate: 3 more test files changed in this session have no Registration yet: src\/test\/java\/acme\/T20Test\.java, src\/test\/java\/acme\/T21Test\.java, src\/test\/java\/acme\/T22Test\.java\. The next Stop or check registers them, or run mutagate run <test>\.$/);
  await f.hook('Stop');
  assert.equal(f.tests().length, 23);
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

test('each Git call of the base has 3 s: a hung git ends there, SessionStart and Stop fail open and trace it', {skip: process.platform === 'win32'}, async t => {
  const f = engine(t), events = traced(t, f.c);
  slowGit(t, f.dir, 'status --porcelain=v2');
  let t0 = Date.now();
  assert.match((await f.hook('SessionStart')).notice, /active/);
  assert.ok(Date.now() - t0 < 5000, `SessionStart took ${Date.now() - t0} ms`); assert.equal(fs.existsSync(f.baseFile), false);
  assert.deepEqual(events().map(e => [e.decision, e.error]), [['error', 'git status failed: no answer in 3 s']]);
  process.env.PATH = process.env.PATH.split(path.delimiter).slice(1).join(path.delimiter); await f.hook('SessionStart');
  slowGit(t, path.join(f.dir, 'b'), 'merge-base');
  f.put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}'); t0 = Date.now();
  assert.deepEqual(await f.hook('Stop'), {}, 'no empty tree as R'); assert.ok(Date.now() - t0 < 5000, `Stop took ${Date.now() - t0} ms`);
  assert.deepEqual(events().slice(1).map(e => [e.decision, e.error]), [['error', 'git merge-base failed: no answer in 3 s']]);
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
