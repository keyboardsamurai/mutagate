// Language profiles (scripts/languages.cjs): the contract of every profile, and a file with no language.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as m from '../scripts/mutagate.mjs';
import languages from '../scripts/languages.cjs';
import {glob} from '../scripts/glob.cjs';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const schema = JSON.parse(fs.readFileSync(path.join(root, 'references/result-schema.json'), 'utf8')).properties;

function fixture(t, config = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-lang-')));
  t.after(() => fs.rmSync(repo, {recursive: true, force: true}));
  const put = (f, s = '') => { fs.mkdirSync(path.dirname(path.join(repo, f)), {recursive: true}); fs.writeFileSync(path.join(repo, f), s); };
  const cache = path.join(repo, '.cache'), data = path.join(cache, 'repos', m.hash(repo));
  const c = {repo, root: cache, data, session: 'test', sid: 'test', harness: 'claude', profile: m.harness().profiles.claude, args: {},
    config: {...structuredClone(m.DEFAULTS), ...config}, errors: [], stateFile: path.join(data, 'state/test.json')};
  return {c, put};
}

test('every Language profile meets the contract', () => {
  const ids = Object.keys(languages.PROFILES);
  assert.deepEqual(ids, ['java', 'kotlin', 'python', 'typescript', 'go', 'csharp']);
  assert.deepEqual(m.DEFAULTS.languages, ids);
  assert.deepEqual([...languages.DETECT].sort(), [...ids].sort());
  for (const [id, p] of Object.entries(languages.PROFILES)) {
    assert.ok(p.extensions.length, id);
    for (const e of p.extensions) { assert.match(e, /^\.\w+$/, id); assert.equal(m.language('src/x' + e), id, e); }
    assert.ok(p.tests.length, id);
    for (const g of p.tests) { assert.ok(glob(g) instanceof RegExp, g); assert.ok(m.isTest(g.replace(/\{([^,}]*)[^}]*\}/g, '$1').replaceAll('**/', 'a/').replaceAll('*', 'x')), g); }
    assert.ok(schema.language.enum.includes(id), id);
    assert.equal(m.RUNNER[id], p.resultRunner);
    assert.ok(schema.runner.enum.includes(m.RUNNER[id]), id);
    assert.equal(typeof m.runners()[p.runner], 'function', id);
    assert.ok(p.baselineRed.length && p.baselineRed.every(r => r instanceof RegExp), id);
  }
});

test('an extension that no Language profile owns has no language', () => {
  for (const f of ['src/lib.rs', 'x.mjs', 'x.cjs', 'x.mts', 'README.md', 'Makefile', 'src/foo.json']) assert.equal(m.language(f), undefined, f);
});

test('a TypeScript test resolves past a same-stem sibling with no language', t => {
  const {c, put} = fixture(t);
  put('src/foo.ts', 'export const foo = 1;');
  put('src/foo.json', '{}');
  put('src/foo.test.ts', "import {foo} from './foo';");
  const r = m.resolveTargets(c, 'src/foo.test.ts');
  assert.ok(!r.ambiguous, r.message);
  assert.deepEqual(r.targets.map(x => [x.file, x.language]), [['src/foo.ts', 'typescript']]);
});

test('run on a test with no language is a usage error that names the supported languages', t => {
  const {c, put} = fixture(t, {testGlobs: ['**/*_test.rs']});
  put('src/lib_test.rs', 'fn t() {}');
  assert.throws(() => m.resolveTargets(c, 'src/lib_test.rs'), e => e.usage === true && e.message.includes('java, kotlin, python, typescript, go, csharp'));
});

test('PostToolUse ignores a written file with no language: no Edited file, no Registration', async t => {
  const {c, put} = fixture(t, {testGlobs: ['**/*_test.rs', '**/__tests__/**']});
  for (const f of ['src/lib.rs', 'src/lib_test.rs', '__tests__/data.json']) {
    put(f, 'x');
    assert.deepEqual(await m.handleHook(c, {tool_use_id: f, tool_name: 'Write', tool_input: {file_path: path.join(c.repo, f)}}, 'PostToolUse'), {}, f);
  }
  const s = m.state(c);
  assert.deepEqual(Object.keys(s.targets), []);
  assert.deepEqual(s.edited ?? [], []);
});

test('the engine and errors.cjs read file extensions from the Language profiles', () => {
  const engine = fs.readFileSync(path.join(root, 'scripts/mutagate.mjs'), 'utf8');
  assert.doesNotMatch(engine, /java\|kt\|py/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'scripts/errors.cjs'), 'utf8'), /java\|kt\|py/);
});

// Target resolution without a disk: a Repo file list and a reader over a plain object.
const resolve = (repo, test, more = {}) => languages.resolve({test, files: Object.keys(repo), read: f => repo[f] ?? '', config: {testGlobs: [], mainRoots: []}, ...more});

test('resolve: a JVM test targets the class of its stem, and an imported class of the other JVM language is Secondary', () => {
  const repo = {'build.gradle': '', 'src/main/java/acme/Foo.java': 'package acme; public class Foo {}', 'src/main/kotlin/acme/Bar.kt': 'package acme\nclass Bar',
    'src/main/java/other/Baz.java': 'package other; class Baz {}', 'src/test/java/acme/FooTest.java': 'package acme;\nimport acme.Bar;\nclass FooTest {}'};
  const r = resolve(repo, 'src/test/java/acme/FooTest.java');
  assert.deepEqual(r.targets.map(x => [x.file, x.target, x.language, x.testNames[0], x.secondary]), [
    ['src/main/java/acme/Foo.java', 'acme.Foo', 'java', 'acme.FooTest', false], ['src/main/kotlin/acme/Bar.kt', 'acme.Bar', 'kotlin', 'acme.FooTest', true]]);
  const app = {'app/acme/Foo.java': 'package acme; class Foo {}', 'src/test/java/acme/FooTest.java': 'package acme; class FooTest {}'};
  assert.deepEqual(resolve(app, 'src/test/java/acme/FooTest.java'), {candidates: []}); // only src/main and mainRoots hold production classes
  assert.deepEqual(resolve(app, 'src/test/java/acme/FooTest.java', {config: {testGlobs: [], mainRoots: ['app']}}).targets.map(x => x.target), ['acme.Foo']);
});

test('resolve: a Python test targets the module of its stem; a dotted import names a Secondary target', () => {
  const repo = {'matrix/api.py': '', 'matrix/core.py': '', 'matrix/__init__.py': '', 'tests/test_api.py': 'from matrix.api import get\nimport matrix.core\n'};
  const r = resolve(repo, 'tests/test_api.py');
  assert.deepEqual(r.targets.map(x => [x.file, x.target, x.language, x.tests, x.testNames, x.secondary]), [
    ['matrix/api.py', 'matrix/api.py', 'python', ['tests/test_api.py'], ['tests/test_api.py'], false], ['matrix/core.py', 'matrix/core.py', 'python', ['tests/test_api.py'], ['tests/test_api.py'], true]]);
});

test('resolve: a TypeScript test targets its sibling; a relative import names a Secondary target; a file with no language is no candidate', () => {
  const repo = {'src/foo.ts': '', 'src/foo.json': '', 'lib/bar.ts': '', 'src/foo.test.ts': "import {foo} from './foo';\nimport {bar} from '../lib/bar.js';"};
  assert.deepEqual(resolve(repo, 'src/foo.test.ts', {module: ''}).targets.map(x => [x.file, x.secondary]), [['src/foo.ts', false], ['lib/bar.ts', true]]);
});

test('resolve: a Go test targets the lone source file of its package and has no Secondary targets; the module is passed through', () => {
  const repo = {'mod/go.mod': '', 'mod/only.go': 'package foo', 'mod/zz_generated.go': 'package foo', 'lib/other.go': '', 'mod/thing_test.go': "package foo\n// from 'lib/other.go' would name a Secondary target in another language"};
  assert.deepEqual(resolve(repo, 'mod/thing_test.go', {module: 'mod'}).targets, [
    {file: 'mod/only.go', target: 'mod/only.go', language: 'go', module: 'mod', tests: ['mod/thing_test.go'], testNames: ['mod/thing_test.go'], secondary: false}]);
});

test('resolve: an unresolved C# test lists the production files of every project; exclude drops test project files', () => {
  const repo = {'Acme/Pricing.cs': '', 'Acme/Pricing.Designer.cs': '', 'Other/Thing.cs': '', 'Acme.Tests/Helper.cs': '', 'Acme.Tests/ApiTests.cs': ''};
  assert.deepEqual(resolve(repo, 'Acme.Tests/ApiTests.cs', {exclude: f => f.startsWith('Acme.Tests/')}), {candidates: ['Acme/Pricing.cs', 'Other/Thing.cs']});
});

test('resolve: two exact matches away from the test are ambiguous until a choice names one; a choice that matches nothing is unmatched', () => {
  const repo = {'matrix/api.py': '', 'other/api.py': '', 'tests/test_api.py': ''};
  assert.deepEqual(resolve(repo, 'tests/test_api.py'), {candidates: ['matrix/api.py', 'other/api.py']});
  assert.deepEqual(resolve(repo, 'tests/test_api.py', {chosen: 'other/api.py'}).targets.map(x => x.file), ['other/api.py']);
  assert.deepEqual(resolve(repo, 'tests/test_api.py', {chosen: 'nope'}), {unmatched: true});
});

test('moduleRoot: a build file marks a module when the file system finds its name; a broken symlink does not; a .csproj suffix does', t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-mod-')));
  t.after(() => fs.rmSync(repo, {recursive: true, force: true}));
  const put = f => { fs.mkdirSync(path.dirname(path.join(repo, f)), {recursive: true}); fs.writeFileSync(path.join(repo, f), ''); };
  const root = f => path.relative(repo, m.moduleRoot(repo, f)) || '.';
  put('lib/build.gradle'); put('lib/src/main/java/a/Bar.java'); put('g/go.mod'); put('g/x_test.go'); put('cs/App.csproj'); put('cs/x/FooTests.cs');
  assert.deepEqual(['lib/src/main/java/a/Bar.java', 'g/x_test.go', 'cs/x/FooTests.cs'].map(root), ['lib', 'g', 'cs']);
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(repo, 'missing'), path.join(repo, 'lib/src/go.mod'));
    assert.equal(root('lib/src/main/java/a/Bar.java'), 'lib');
  }
  put('svc/POM.XML'); put('svc/src/test/java/a/FooTest.java');
  const caseless = fs.existsSync(path.join(repo, 'svc/pom.xml'));
  assert.equal(root('svc/src/test/java/a/FooTest.java'), caseless ? 'svc' : '.');
});
