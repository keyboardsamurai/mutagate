// Language profiles (scripts/languages.cjs): the contract of every profile, and a file with no language.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as m from '../scripts/mutagate.mjs';
import languages from '../scripts/languages.cjs';
import errors from '../scripts/errors.cjs';
import {glob} from '../scripts/glob.cjs';

const root = path.resolve(import.meta.dirname, '..');
const resultSchema = JSON.parse(fs.readFileSync(path.join(root, 'references/result-schema.json'), 'utf8')), schema = resultSchema.properties;
// A Result has every required field of references/result-schema.json, and its const and enum values.
const conforms = r => {
  for (const k of resultSchema.required) assert.ok(k in r, `missing ${k}`);
  for (const [k, p] of Object.entries(schema)) if (k in r && (p.enum && !p.enum.includes(r[k]) || 'const' in p && r[k] !== p.const)) assert.fail(`${k}: ${r[k]}`);
};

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
  for (const f of ['src/lib.rs', 'src/app.component.html', 'src/app.component.scss', 'README.md', 'Makefile', 'src/foo.json']) assert.equal(m.language(f), undefined, f);
});

test('files that Stryker mutates (.mjs .cjs .mts .cts .vue .svelte) have the TypeScript profile but are not watched', () => {
  for (const e of ['.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte']) {
    assert.equal(m.language('src/x' + e), 'typescript', e);
    assert.equal(languages.watched('src/x' + e), undefined, e);
  }
  assert.equal(languages.watched('src/x.ts'), 'typescript');
  assert.equal(languages.watched('src/x.html'), undefined);
});

test('a test of an unwatched TypeScript file resolves it as its Target', t => {
  const targets = (files, test, config, explicit) => {
    const {c, put} = fixture(t, config);
    for (const f of files) put(f);
    return m.resolveTargets(c, test, explicit).targets?.map(x => [x.file, x.language]);
  };
  const ts = f => [[f, 'typescript']];
  assert.deepEqual(targets(['src/foo.test.js', 'src/foo.mjs'], 'src/foo.test.js'), ts('src/foo.mjs'));
  assert.deepEqual(targets(['src/foo.test.js', 'src/foo.mjs'], 'src/foo.test.js', {}, 'src/foo.mjs'), ts('src/foo.mjs'));
  assert.deepEqual(targets(['src/__tests__/foo.mjs', 'src/foo.mjs'], 'src/__tests__/foo.mjs'), ts('src/foo.mjs'));
  assert.deepEqual(targets(['test/core.test.mjs', 'scripts/core.mjs'], 'test/core.test.mjs', {testGlobs: ['**/*.test.mjs']}), ts('scripts/core.mjs'));
  assert.deepEqual(targets(['src/Foo.spec.ts', 'src/Foo.vue'], 'src/Foo.spec.ts'), ts('src/Foo.vue'));
  assert.deepEqual(targets(['src/Foo.spec.ts', 'src/Foo.svelte'], 'src/Foo.spec.ts'), ts('src/Foo.svelte'));
  // An Angular template and style beside the component have no language: the spec resolves to the .ts.
  assert.deepEqual(targets(['src/app.component.spec.ts', 'src/app.component.ts', 'src/app.component.html', 'src/app.component.scss'], 'src/app.component.spec.ts'), ts('src/app.component.ts'));
  // The candidates of an unresolved test name its unwatched siblings too: each is a valid --target.
  const {c, put} = fixture(t);
  for (const f of ['src/zzz.test.js', 'src/a.mjs', 'src/b.js', 'src/c.vue', 'src/e.cjs']) put(f);
  assert.deepEqual(m.resolveTargets(c, 'src/zzz.test.js').candidates, ['src/a.mjs', 'src/b.js', 'src/c.vue', 'src/e.cjs']);
  // A test with an unwatched extension gets its stem by the same rule as a .js test.
  assert.deepEqual(targets(['test/FooSpec.mjs', 'lib/Foo.mjs'], 'test/FooSpec.mjs', {testGlobs: ['**/*Spec.mjs']}), ts('lib/Foo.mjs'));
  assert.deepEqual(targets(['test/a.b.test.mjs', 'test/a.mjs', 'lib/a.b.mjs'], 'test/a.b.test.mjs', {testGlobs: ['**/*.test.mjs']}), ts('lib/a.b.mjs'));
});

test('a written unwatched file is no Edited file, and detect does not count it', async t => {
  const {c, put} = fixture(t);
  put('src/foo.mjs', 'export const foo = 1;');
  assert.deepEqual(await m.handleHook(c, {tool_use_id: 'w', tool_name: 'Write', tool_input: {file_path: path.join(c.repo, 'src/foo.mjs')}}, 'PostToolUse'), {});
  assert.deepEqual(m.state(c).edited ?? [], []);
  assert.equal(m.detect(c).language, null);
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

test('the engine and errors.cjs read file extensions from the Language profiles', async t => {
  const engine = fs.readFileSync(path.join(root, 'scripts/mutagate.mjs'), 'utf8');
  assert.doesNotMatch(engine, /java\|kt\|py/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'scripts/errors.cjs'), 'utf8'), /java\|kt\|py/);
  const {c, put} = fixture(t), written = [];
  for (const [id, p] of Object.entries(languages.PROFILES)) {
    for (const e of p.extensions) {
      const f = 'src/zz' + e;
      put(f, 'x');
      await m.handleHook(c, {tool_use_id: f, tool_name: 'Write', tool_input: {file_path: path.join(c.repo, f)}}, 'PostToolUse');
      written.push(f);
      // A failing Runner line that names a test path with this extension is agent-caused.
      const line = `x failed (1): /tmp/r/test/zz${e}:3: error`;
      assert.equal(errors.agentCause(line, [], undefined, f => f === '/tmp/r/test/zz' + e), line, e);
    }
    const one = fixture(t);
    one.put('src/zz' + p.extensions[0], 'x');
    assert.equal(m.detect(one.c).language, id);
  }
  assert.deepEqual(m.state(c).edited, written);
});

async function javaTarget(t) {
  const {c, put} = fixture(t);
  put('pom.xml', '<project/>');
  put('src/main/java/acme/Foo.java', 'package acme; public class Foo {}');
  put('src/test/java/acme/FooTest.java', 'package acme; class FooTest {}');
  await m.register(c, 'src/test/java/acme/FooTest.java');
  return {c, put, key: Object.keys(m.state(c).targets)[0]};
}

test('the error Result of a Runner that throws meets result-schema.json', async t => {
  const {c, key} = await javaTarget(t);
  const result = await m.runTarget(c, key, async () => { throw Error('pitest failed (1): no tool'); });
  assert.equal(result.status, 'error');
  conforms(result);
});

// A Target of a newer mutagate with one more language: two installed versions share one session state (ADR-0015).
test('a stored Target whose language has no Language profile stays in the session state: no Result, no Runner; the gate skips it with a trace', async t => {
  const {c, key} = await javaTarget(t);
  await m.updateState(c, s => { s.targets[key].language = 'rust'; });
  const r = m.runners(), calls = [];
  for (const name of new Set(Object.values(languages.PROFILES).map(p => p.runner))) {
    const real = r[name];
    r[name] = async () => { calls.push(name); return {raw: []}; };
    t.after(() => { r[name] = real; });
  }
  const traced = process.env.MUTAGATE_TRACE;
  t.after(() => { if (traced === undefined) delete process.env.MUTAGATE_TRACE; else process.env.MUTAGATE_TRACE = traced; });
  process.env.MUTAGATE_TRACE = '1';
  assert.equal(await m.runTarget(c, key), null);
  assert.deepEqual(JSON.parse(m.status(c, true)), []);
  const check = await m.gate(c); // a session whose only Target has no Language profile is a session with no Target
  assert.equal(check.code, 1);
  assert.match(check.report, /^mutagate: no targets checked in this session/);
  for (let stop = 0; stop < 2; stop++) {
    const g = await m.gate(c, {hook: true});
    assert.deepEqual([g.code, g.block, g.warnings], [0, false, []]);
    assert.deepEqual(Object.keys(m.state(c).targets), [key], 'the gate of the newer mutagate still finds its Target');
    assert.equal(m.state(c).targets[key].language, 'rust');
  }
  assert.ok(!fs.existsSync(path.join(c.data, 'results', c.session, key + '.json')));
  assert.deepEqual(calls, []);
  const trace = fs.readFileSync(path.join(c.data, 'trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(trace.map(e => [e.event, e.target, e.decision, e.error]), [1, 2].map(() => ['Result', 'acme.Foo', 'skipped', 'no Language profile for rust']));
});

test('the gate removes a Target whose file is gone; a Target with no Language profile beside it stays', async t => {
  const {c, put, key} = await javaTarget(t);
  put('src/main/java/acme/Bar.java', 'package acme; public class Bar {}');
  put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  await m.register(c, 'src/test/java/acme/BarTest.java');
  await m.updateState(c, s => { s.targets[key].language = 'rust'; });
  fs.rmSync(path.join(c.repo, 'src/main/java/acme/Bar.java'));
  assert.equal(Object.keys(m.state(c).targets).length, 2);
  const g = await m.gate(c, {hook: true});
  assert.deepEqual([g.code, g.block], [0, false]);
  assert.deepEqual(Object.keys(m.state(c).targets), [key]);
});

test('a stored language that is an Object.prototype key has no Language profile', async t => {
  assert.equal(languages.byId('java'), languages.PROFILES.java);
  for (const id of ['constructor', '__proto__', 'toString', 'rust', undefined]) assert.equal(languages.byId(id), undefined, id);
  const {c, key} = await javaTarget(t);
  for (const id of ['constructor', '__proto__']) {
    await m.updateState(c, s => { s.targets[key].language = id; });
    assert.equal(await m.runTarget(c, key), null, id); // before: an error Result "run is not a function" with no runner
    assert.deepEqual(JSON.parse(m.status(c, true)), [], id);
    await m.gate(c, {hook: true});
    assert.equal(m.state(c).targets[key]?.language, id);
  }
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
  const {c: {repo}, put} = fixture(t);
  const moduleOf = f => path.relative(repo, m.moduleRoot(repo, f)) || '.';
  put('lib/build.gradle'); put('lib/src/main/java/a/Bar.java'); put('g/go.mod'); put('g/x_test.go'); put('cs/App.csproj'); put('cs/x/FooTests.cs');
  assert.deepEqual(['lib/src/main/java/a/Bar.java', 'g/x_test.go', 'cs/x/FooTests.cs'].map(moduleOf), ['lib', 'g', 'cs']);
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(repo, 'missing'), path.join(repo, 'lib/src/go.mod'));
    assert.equal(moduleOf('lib/src/main/java/a/Bar.java'), 'lib');
  }
  put('svc/POM.XML'); put('svc/src/test/java/a/FooTest.java');
  const caseless = fs.existsSync(path.join(repo, 'svc/pom.xml'));
  assert.equal(moduleOf('svc/src/test/java/a/FooTest.java'), caseless ? 'svc' : '.');
});

test('isModule checks each build file name once, also when two profiles share it', t => {
  const {c: {repo}} = fixture(t), checked = [];
  t.mock.method(fs, 'existsSync', f => { checked.push(path.basename(f)); return false; });
  assert.equal(languages.isModule(repo), false);
  assert.deepEqual(checked.sort(), ['build.gradle', 'build.gradle.kts', 'go.mod', 'pom.xml']);
});
