// The session base (scripts/base.cjs, ADR-0029) against real temp Git repos: what counts as changed in the session.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import base from '../scripts/base.cjs';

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
