// Language profiles (scripts/languages.cjs): the contract of every profile, and a file with no language.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import * as m from '../scripts/mutagate.mjs';
import outcome from '../scripts/outcome.cjs';
import languages from '../scripts/languages.cjs';
import errors from '../scripts/errors.cjs';
import kotlin from '../scripts/kotlin-source.cjs';
import dotnet from '../scripts/dotnet.cjs';
import {glob} from '../scripts/glob.cjs';
import {scrubEnv} from './scratch.mjs';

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
  assert.deepEqual(ids, ['java', 'kotlin', 'python', 'typescript', 'go', 'csharp', 'rust']);
  assert.deepEqual(m.DEFAULTS.languages, ids.filter(id => id !== 'rust'), 'an opt-in profile is not in the default');
  assert.deepEqual(Object.keys(languages.PROFILES).filter(id => languages.PROFILES[id].optIn), ['rust']);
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
  for (const f of ['src/main.zig', 'src/app.component.html', 'src/app.component.scss', 'README.md', 'Makefile', 'src/foo.json']) assert.equal(m.language(f), undefined, f);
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
  assert.deepEqual(m.sessionFacts(c).edited, []);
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
  const {c, put} = fixture(t, {testGlobs: ['**/*_test.zig']});
  put('src/lib_test.zig', 'test "t" {}');
  assert.throws(() => m.resolveTargets(c, 'src/lib_test.zig'), e => e.usage === true && e.message.includes('java, kotlin, python, typescript, go, csharp, rust'));
});

test('PostToolUse ignores a written file with no language: no Edited file, no Registration', async t => {
  const {c, put} = fixture(t, {testGlobs: ['**/*_test.zig', '**/__tests__/**']});
  for (const f of ['src/lib.zig', 'src/lib_test.zig', '__tests__/data.json']) {
    put(f, 'x');
    assert.deepEqual(await m.handleHook(c, {tool_use_id: f, tool_name: 'Write', tool_input: {file_path: path.join(c.repo, f)}}, 'PostToolUse'), {}, f);
  }
  const s = m.state(c);
  assert.deepEqual(Object.keys(s.targets), []);
  assert.deepEqual(m.sessionFacts(c).edited, []);
});

test('the engine and errors.cjs read file extensions from the Language profiles', async t => {
  const engine = fs.readFileSync(path.join(root, 'scripts/mutagate.mjs'), 'utf8');
  assert.doesNotMatch(engine, /java\|kt\|py/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'scripts/errors.cjs'), 'utf8'), /java\|kt\|py/);
  const all = {languages: Object.keys(languages.PROFILES)}, {c, put} = fixture(t, all), written = []; // with the opt-in profiles
  for (const [id, p] of Object.entries(languages.PROFILES)) {
    for (const e of p.extensions) {
      const f = 'src/zz' + e;
      put(f, 'x');
      await m.handleHook(c, {tool_use_id: f, tool_name: 'Write', tool_input: {file_path: path.join(c.repo, f)}}, 'PostToolUse');
      written.push(f);
      // A failing Runner line that names a test path with this extension is agent-caused.
      const line = `x failed (1): /tmp/r/test/zz${e}:3: error`;
      assert.equal(errors.agentCause(line, [], undefined, f => f === '/tmp/r/test/zz' + e, {...all, quoted: true}), line, e);
    }
    const one = fixture(t, all);
    one.put('src/zz' + p.extensions[0], 'x');
    assert.equal(m.detect(one.c).language, id);
  }
  assert.deepEqual(m.sessionFacts(c).edited, written);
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
  await m.updateState(c, s => { s.targets[key].language = 'zig'; });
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
    assert.equal(m.state(c).targets[key].language, 'zig');
  }
  assert.ok(!fs.existsSync(path.join(c.data, 'results', c.session, key + '.json')));
  assert.deepEqual(calls, []);
  const trace = fs.readFileSync(path.join(c.data, 'trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(trace.map(e => [e.event, e.target, e.decision, e.error]), [1, 2].map(() => ['Result', 'acme.Foo', 'skipped', 'no Language profile for zig']));
});

test('the gate removes a Target whose file is gone; a Target with no Language profile beside it stays', async t => {
  const {c, put, key} = await javaTarget(t);
  put('src/main/java/acme/Bar.java', 'package acme; public class Bar {}');
  put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  await m.register(c, 'src/test/java/acme/BarTest.java');
  await m.updateState(c, s => { s.targets[key].language = 'zig'; });
  fs.rmSync(path.join(c.repo, 'src/main/java/acme/Bar.java'));
  assert.equal(Object.keys(m.state(c).targets).length, 2);
  const g = await m.gate(c, {hook: true});
  assert.deepEqual([g.code, g.block], [0, false]);
  assert.deepEqual(Object.keys(m.state(c).targets), [key]);
});

test('a stored language that is an Object.prototype key has no Language profile', async t => {
  assert.equal(languages.byId('java'), languages.PROFILES.java);
  for (const id of ['constructor', '__proto__', 'toString', 'zig', undefined]) assert.equal(languages.byId(id), undefined, id);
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

test('resolve: JVM source sets include custom production names, with test sets and resources excluded', () => {
  for (const [ext, lang] of [['java', 'java'], ['kt', 'kotlin']]) {
    const test = `app/src/jvmTest/${lang}/a/WidgetTest.${ext}`;
    for (const root of [`src/commonMain/${lang}`, `src/jvmMain/${lang}`, `src/commonJvmAndroid/${lang}`, `src/feature2/${lang}`, 'common/src', 'jvm/src', 'jvmAndPosix/src']) {
      const target = `app/${root}/a/Types.${ext}`, repo = {'app/build.gradle.kts': '', [target]: 'package a;\nclass Widget {}', [test]: 'package a;\nclass WidgetTest {}'};
      assert.equal(resolve(repo, test).targets[0].file, target, root);
      repo['app/child/pom.xml'] = ''; repo[`app/child/${root}/a/Widget.${ext}`] = repo[target]; delete repo[target];
      assert.deepEqual(resolve(repo, test), {candidates: ['a.Widget']}, 'source sets keep module boundaries');
    }
    for (const root of [`src/commonTest/${lang}`, `src/testFixtures/${lang}`, `src/integrationTest/${lang}`, `src/jvmMain/resources`, 'common/test', 'jvm/test', 'custom/src']) {
      const target = `app/${root}/a/Widget.${ext}`, repo = {[test]: 'package a; class WidgetTest {}', [target]: 'package a; class Widget {}'};
      assert.deepEqual(resolve(repo, test), {candidates: []}, root);
      if (root === 'custom/src') assert.equal(resolve(repo, test, {config: {mainRoots: ['app/custom/src']}}).targets[0].file, target);
    }
  }
});

test('resolve: JVM imports veto another package with the same simple name, without choosing an import', () => {
  const test = 'server/jvm/test/a/CIOHttpClientTest.kt', target = 'server/common/src/server/CIO.kt',
    repo = {'server/build.gradle.kts': '', 'client/build.gradle.kts': '', [target]: 'package server\nobject CIO',
      'client/common/src/client/CIOCommon.kt': 'package client\nobject CIO',
      'server/common/src/a/HttpClient.kt': 'package a\nclass HttpClient'};
  for (const imp of ['import client.CIO', 'import client.*', 'import external.CIO', 'import client.Other as CIO']) {
    repo[test] = 'package a\n' + imp + '\nclass CIOHttpClientTest {}';
    assert.equal(resolve(repo, test).targets, undefined, imp);
    for (const chosen of [target, 'server.CIO']) assert.equal(resolve(repo, test, {chosen}).targets[0].file, target, 'explicit choice wins');
  }
  for (const imp of ['import server.CIO', 'import client.CIO as ClientCIO', 'import absent.*', '/*\nimport client.CIO\n*/', 'val text = """\nimport client.CIO\n"""']) {
    repo[test] = 'package a\n' + imp + '\nclass CIOHttpClientTest {}';
    assert.equal(resolve(repo, test).targets[0].file, target, imp);
  }
  repo[test] = 'package a\nimport client.CIO\nclass CIOHttpClientTest {}';
  delete repo[target];
  assert.equal(resolve(repo, test).targets, undefined, 'an import cannot select another module');
  const behavior = 'server/jvm/test/a/BehaviorTest.kt';
  repo[behavior] = 'package a\nimport a.HttpClient\nclass BehaviorTest {}';
  assert.equal(resolve(repo, behavior).targets, undefined, 'no same-package or import fallback');
});

test('resolve: JVM flat roots cannot admit test source sets', () => {
  for (const [ext, lang] of [['java', 'java'], ['kt', 'kotlin']]) for (const flat of ['common', 'jvm', 'jvmAndPosix']) {
    const test = `app/src/test/${lang}/a/HTest.${ext}`;
    for (const set of ['jvmTest', 'integrationTest', 'testFixtures', 'androidTest', 'TEST', 'contest']) {
      const target = `app/${flat}/src/${set}/${lang}/a/H.${ext}`, repo = {[test]: 'package a; class HTest {}', [target]: 'package a; class H {}'};
      assert.deepEqual(resolve(repo, test), {candidates: []}, target);
      assert.equal(resolve(repo, test, {config: {mainRoots: [`app/${flat}/src/${set}`]}}).targets[0].file, target, 'mainRoots remains an explicit override');
    }
    for (const suffix of [`a/H.${ext}`, `shared/${lang}/a/H.${ext}`]) {
      const target = `app/${flat}/src/${suffix}`;
      assert.equal(resolve({[test]: 'package a; class HTest {}', [target]: 'package a; class H {}'}, test).targets[0].file, target);
    }
  }
});

test('resolve: JVM source-set case folding applies only to the test check', () => {
  for (const [ext, lang] of [['java', 'java'], ['kt', 'kotlin']]) {
    const test = `src/test/${lang}/a/HTest.${ext}`;
    for (const root of [`SRC/shared/${lang}`, `src/shared/${lang.toUpperCase()}`, `src/shared/${lang[0].toUpperCase() + lang.slice(1)}`, `src/TeStSupport/${lang}`]) {
      const target = `${root}/a/H.${ext}`;
      assert.deepEqual(resolve({[test]: 'package a; class HTest {}', [target]: 'package a; class H {}'}, test), {candidates: []}, root);
    }
  }
});

for (const [ext, lang] of [['java', 'java'], ['kt', 'kotlin']]) for (const explicit of [false, true]) {
  test(`resolve: ${lang} ${explicit ? 'explicit import' : 'same package'} takes precedence over a wildcard`, () => {
    const test = `src/test/${lang}/a/WidgetTest.${ext}`, repo = {
      [`src/main/${lang}/a/Widget.${ext}`]: 'package a; class Widget {}',
      [`src/main/${lang}/b/Widget.${ext}`]: 'package b; class Widget {}',
      [test]: `package a;\n${explicit ? 'import a.Widget;\n' : ''}import b.*;\nclass WidgetTest {}`};
    assert.equal(resolve(repo, test).targets[0].target, 'a.Widget');
    if (!explicit) {
      repo[test] = repo[test].replace('package a;', '');
      repo[`src/main/${lang}/a/Widget.${ext}`] = 'class Widget {}';
      assert.equal(resolve(repo, test).targets[0].target, 'Widget', 'the default package also wins over a wildcard');
    }
    if (explicit) {
      repo[test] = repo[test].replace('package a;', 'package c;');
      assert.equal(resolve(repo, test).targets[0].target, 'a.Widget', 'explicit binding also wins outside the package');
      if (lang === 'kotlin') {
        repo[test] = repo[test].replace('import a.Widget;', 'import a.Widget as Widget;');
        assert.equal(resolve(repo, test).targets[0].target, 'a.Widget', 'an alias is an explicit binding');
      }
    }
  });
}

test('resolve: Java import veto reads semicolon-separated imports and Java comment ends', () => {
  const test = 'src/test/java/a/WidgetTest.java', target = 'src/shared/java/a/Widget.java', repo = {[target]: 'package a; class Widget {}'};
  for (const source of ['package a; import other.Widget; class WidgetTest {}', '/* Java comments do not nest: /* */\nimport other.Widget;\nclass WidgetTest {}']) {
    repo[test] = source;
    assert.equal(resolve(repo, test).targets, undefined);
  }
  for (const imp of ['// import other.Widget;', '/* import other.Widget; */', 'class Text { String text = "import other.Widget;"; }', 'class Text { String text = """\nimport other.Widget;\n"""; }']) {
    repo[test] = 'package a;\n' + imp + '\nclass WidgetTest {}';
    assert.equal(resolve(repo, test).targets[0].file, target, 'comments and literals do not import');
  }
});

test('resolve: Java single static imports veto a conflicting type or member', () => {
  const test = 'src/test/java/a/WidgetTest.java', target = 'src/shared/java/a/Widget.java', owner = 'src/main/java/b/Outer.java';
  // ponytail: a same-named static member vetoes; inspect the owner if this ever costs a right Target.
  for (const member of ['public static class Widget {}', 'public static final int Widget = 1;', 'public static int Widget() { return 1; }']) {
    const repo = {[target]: 'package a; class Widget {}', [owner]: 'package b; public class Outer { ' + member + ' }',
      [test]: 'package a;\nimport static b.Outer.Widget;\nclass WidgetTest {}'};
    assert.equal(resolve(repo, test).targets, undefined, member);
    assert.equal(resolve(repo, test, {chosen: 'a.Widget'}).targets[0].file, target, '--target overrides a static member veto');
    repo[test] = repo[test].replace('b.Outer.Widget', 'b.Outer.*');
    assert.equal(resolve(repo, test).targets[0].file, target, 'static stars do not veto');
    repo[test] = repo[test].replace('b.Outer.*', 'b.Outer.Other');
    assert.equal(resolve(repo, test).targets[0].file, target, 'another static name does not veto');
    repo[test] = repo[test].replace('static b.Outer.Other', 'b.Outer.Widget');
    assert.equal(resolve(repo, test).targets, undefined, 'ordinary nested-type imports still veto');
  }
});

for (const imp of ['import\nb.Outer.Widget;', 'import b . Outer . Widget;', 'import b.Outer . Widget;', 'import b./* space */Outer.Widget;', 'import\nstatic\nb . Outer . Widget;']) {
  test(`resolve: JVM import whitespace keeps the complete binding: ${JSON.stringify(imp)}`, () => {
    for (const [ext, lang] of [['java', 'java'], ['kt', 'kotlin']]) {
      if (lang === 'kotlin' && imp.includes('static')) continue;
      const test = `src/test/${lang}/a/WidgetTest.${ext}`, target = `src/shared/${lang}/a/Widget.${ext}`, repo = {
        [target]: 'package a; class Widget {}', [`src/main/${lang}/b/Outer.${ext}`]: 'package b; class Outer { class Widget {} }',
        [test]: 'package a;\n' + imp + '\nclass WidgetTest {}'};
      assert.equal(resolve(repo, test).targets, undefined, lang);
      repo[test] = repo[test].replace('class WidgetTest', 'class OuterTest');
      const other = test.replace('WidgetTest', 'OuterTest'); repo[other] = repo[test]; delete repo[test];
      repo[`src/shared/${lang}/a/Outer.${ext}`] = 'package a; class Outer {}';
      assert.equal(resolve(repo, other).targets[0].target, 'a.Outer', 'an import path prefix is not a binding');
    }
  });
}

test('resolve: a JVM source-set scan visits the Repo file list once and reads each production file once', () => {
  const test = 'src/test/kotlin/a/WidgetTest.kt', repo = {[test]: 'package a\nclass WidgetTest', 'src/commonMain/kotlin/a/Widget.kt': 'package a\nclass Widget', 'build.gradle.kts': ''}, counts = new Map();
  let visits = 0;
  const files = { *[Symbol.iterator]() { for (const f of Object.keys(repo)) { visits++; yield f; } } };
  const result = languages.resolve({test, files, read: f => { counts.set(f, (counts.get(f) || 0) + 1); return repo[f]; }});
  assert.equal(result.targets[0].target, 'a.Widget');
  assert.equal(visits, Object.keys(repo).length);
  assert.equal(counts.get('src/commonMain/kotlin/a/Widget.kt'), 1);
});

// #116: name matching cannot make a class of another JVM module a Target.
test('resolve: JVM exact, prefix and guess matches in another module are only candidates; explicit choices still work', () => {
  for (const build of ['pom.xml', 'build.gradle', 'build.gradle.kts']) for (const ext of ['java', 'kt']) for (const stem of ['Widget', 'WidgetFunctional', 'Wid']) {
    const test = `core/src/test/${ext}/consumer/${stem}Test.${ext}`, target = `extras/src/main/${ext}/example/Widget.${ext}`;
    const repo = {[build]: '', [`core/${build}`]: '', [`extras/${build}`]: '', [target]: 'package example;\nclass Widget {}',
      [test]: `package consumer;\nclass ${stem}Test { class Widget {} }`};
    assert.deepEqual(resolve(repo, test), {candidates: ['example.Widget']}, `${build}, ${ext}, ${stem}`);
    for (const chosen of ['example.Widget', target]) assert.equal(resolve(repo, test, {chosen}).targets[0].file, target);
    repo[`core/src/main/${ext}/local/Widget.${ext}`] = 'package local;\nclass Widget {}';
    assert.equal(resolve(repo, test).targets[0].file, `core/src/main/${ext}/local/Widget.${ext}`);
  }
});

test('resolve: JVM module boundaries use the nearest JVM build file in the Repo file list', () => {
  const test = 'app/src/test/java/a/WidgetTest.java', nested = 'app/child/src/main/kotlin/a/Widget.kt';
  const repo = {'build.gradle.kts': '', 'app/build.gradle.kts': '', 'app/child/build.gradle': '',
    [test]: 'package a; class WidgetTest {}', [nested]: 'package a\nclass Widget'};
  assert.deepEqual(resolve(repo, test, {module: 'app'}), {candidates: ['a.Widget']}, 'a child module is not its parent');
  delete repo['app/child/build.gradle'];
  repo['app/child/package.json'] = '{}';
  assert.equal(resolve(repo, test, {module: 'app'}).targets[0].file, nested, 'a non-JVM build file is no JVM boundary');
  delete repo['app/build.gradle.kts'];
  assert.equal(resolve(repo, test).targets[0].file, nested, 'one root build file');
  delete repo['build.gradle.kts'];
  assert.equal(resolve(repo, test).targets[0].file, nested, 'no build file');
  repo['app/child/pom.xml'] = '';
  assert.deepEqual(resolve(repo, test), {candidates: ['a.Widget']}, 'the root does not reach into a child module');
});

test('resolve: a JVM local prefix wins over a foreign exact match, with imported Secondary targets unchanged', () => {
  const test = 'core/src/test/java/a/WidgetFunctionalTest.java', repo = {'core/pom.xml': '', 'extras/pom.xml': '',
    [test]: 'package a;\nimport other.Helper;\nclass WidgetFunctionalTest {}',
    'core/src/main/java/a/Widget.java': 'package a; class Widget {}',
    'extras/src/main/java/a/WidgetFunctional.java': 'package a; class WidgetFunctional {}',
    'extras/src/main/kotlin/other/Helper.kt': 'package other\nclass Helper'};
  assert.deepEqual(resolve(repo, test).targets.map(x => [x.target, x.secondary]), [['a.Widget', false], ['other.Helper', true]]);
  delete repo['core/src/main/java/a/Widget.java'];
  repo['extras/src/main/java/b/WidgetFunctional.java'] = 'package b; class WidgetFunctional {}';
  assert.deepEqual(resolve(repo, test), {candidates: ['a.WidgetFunctional', 'b.WidgetFunctional']});
});

test('JVM unresolved hint names the foreign class and a stored explicit choice reaches it', async t => {
  const {c, put} = fixture(t), test = 'core/src/test/java/consumer/WidgetFunctionalTest.java', target = 'extras/src/main/java/example/Widget.java';
  for (const [file, source] of Object.entries({'pom.xml': '', 'core/pom.xml': '', 'extras/pom.xml': '',
    [test]: 'package consumer; class WidgetFunctionalTest { class Widget {} }', [target]: 'package example; public class Widget {}'})) put(file, source);
  const r = m.resolveTargets(c, test);
  assert.equal(r.ambiguous, true);
  assert.deepEqual(r.candidates, ['example.Widget']);
  assert.match(r.message, /target unresolved.*Candidates: example\.Widget\..*--target <target>/);
  await m.register(c, test, 'example.Widget');
  assert.equal(m.resolveTargets(c, test).targets[0].file, target);
});

// #82: the JVM class scan reads only top-level declarations outside comments and string literals.
test('resolve: a JVM Target is a top-level class; a class word in a comment or a string and a nested class are no Target', () => {
  const at = (files, test) => resolve(Object.fromEntries([...Object.entries(files).map(([f, s]) => ['src/main/java/a/' + f, 'package a;\r\n' + s]),
    ['src/test/java/a/' + test + '.java', `package a;\nclass ${test} {}`]]), 'src/test/java/a/' + test + '.java');
  const target = r => r.targets?.map(x => x.target) ?? r;
  assert.deepEqual(target(at({'Foo.java': 'class Foo {}', 'Bar.java': '// Bar calls the class Foo\nclass Bar {}'}, 'FooTest')), ['a.Foo']);
  assert.deepEqual(target(at({'Foo.java': 'class Foo {}', 'Bar.java': 'class Bar { String s = "class Foo"; char c = \'{\'; }'}, 'FooTest')), ['a.Foo']);
  assert.deepEqual(at({'Bar.java': '/** This class handles input. An object that parses. */\nclass Bar {}'}, 'ParserTest'), {candidates: ['a.Bar']});
  // a nested class gives no Target: the Target of its outer class covers it (pitTargets adds a.Order$*)
  const order = {'Order.java': 'public class Order {\r\n  public static class Builder {\r\n    interface Step {}\r\n  }\r\n}\r\nclass Line {}\r\n'};
  assert.deepEqual(at(order, 'BuilderTest'), {candidates: ['a.Order', 'a.Line']});
  assert.deepEqual(target(at(order, 'OrderTest')), ['a.Order']);
  assert.deepEqual(target(at(order, 'OrderBuilderTest')), ['a.Order']);
  // a file with only nested declarations at the top of its body falls back to its base name; an enum is no declaration of the scan
  assert.deepEqual(target(at({'Color.java': 'public enum Color { RED; static class Helper {} }'}, 'ColorTest')), ['a.Color']);
  // Kotlin: nested /* */ comments, a raw string, a char literal, a companion object and a nested data class
  const kt = {'src/main/kotlin/a/Shop.kt': 'package a\n/* outer /* class Ghost */ still a comment class Ghost2 */\nclass Shop {\n  val s = """\nclass Raw {\n"""\n  val c = \'}\'\n  companion object Factory\n  data class Item(val n: Int)\n}\nobject Registry\n',
    'src/test/kotlin/a/ItemTest.kt': 'package a\nclass ItemTest'};
  assert.deepEqual(resolve(kt, 'src/test/kotlin/a/ItemTest.kt'), {candidates: ['a.Shop', 'a.Registry']});
});

// #82 review: no literal or comment hides the declarations after it.
test('resolve: the JVM class scan reads a text block escape, a raw string end, a `name`, and a literal or a // comment ends at a CR or LF', () => {
  const at = (file, source) => { const test = file.replace('/main/', '/test/').replace(/\/\w+(\.\w+)$/, '/BarTest$1'), r = resolve({[file]: source, [test]: 'package a\nclass BarTest'}, test); return r.targets?.map(x => x.target) ?? r; };
  // Java: \""" is text in a text block. Kotlin: a raw string has no escapes, and its end is the last 3 quotes of a run.
  assert.deepEqual(at('src/main/java/a/S.java', 'package a;\nclass S {\n  String s = """\n    a \\""" class Ghost { """;\n}\nclass Bar {}\n'), ['a.Bar']);
  assert.deepEqual(at('src/main/kotlin/a/S.kt', 'package a\nval s = """say "hi""""\nclass Bar\n'), ['a.Bar']);
  assert.deepEqual(at('src/main/kotlin/a/S.kt', 'package a\nval p = """C:\\dir\\"""\nclass Bar\nval q = """x"""\n'), ['a.Bar']);
  // a ' in a Kotlin `name`; a template with a string in it: the " after it ends at the line end
  assert.deepEqual(at('src/main/kotlin/a/S.kt', 'package a\nclass Foo {\n  fun `it\'s ok`() {}\n}\nclass Bar\n'), ['a.Bar']);
  assert.deepEqual(at('src/main/kotlin/a/S.kt', 'package a\nval s = "${"\\""}"\nclass Bar\nval t = "x"\n'), ['a.Bar']);
  // CR line ends
  assert.deepEqual(at('src/main/java/a/S.java', 'package a;\r// note\rclass Foo {}\rclass Bar {}\r'), ['a.Bar']);
});

// #82 final review: a Java /* comment ends at the first */ (only Kotlin comments nest), and Foo::class is no declaration.
test('resolve: a /* in a Java comment does not nest, a Kotlin one does; a Kotlin Foo::class before class Foo gives a.Foo', () => {
  const at = (file, source, name) => { const test = file.replace('/main/', '/test/').replace(/\/\w+(\.\w+)$/, `/${name}Test$1`), r = resolve({[file]: source, [test]: `package a\nclass ${name}Test`}, test); return r.targets?.map(x => x.target) ?? r; };
  // JDK java/io/FilePermission.java: a "/*" in the Javadoc of a class hid the class after it
  const perm = 'package a;\npublic final class FilePermission {\n  /**\n   * "/*" names all files of a directory.\n   */\n  int mask;\n}\nfinal class FilePermissionCollection {}\n';
  assert.deepEqual(at('src/main/java/a/FilePermission.java', perm, 'FilePermissionCollection'), ['a.FilePermissionCollection']);
  assert.deepEqual(at('src/main/java/a/Api.java', 'package a;\ninterface Mapper { }\n/** Maps /api/* */\npublic class ApiServlet {}\n', 'ApiServlet'), ['a.ApiServlet']);
  // the same text in Kotlin: the comment nests and goes on to the end of the file, so the scan finds Mapper only
  assert.deepEqual(at('src/main/kotlin/a/Api.kt', 'package a\ninterface Mapper\n/** Maps /api/* */\nclass ApiServlet\n', 'ApiServlet'), {candidates: ['a.Mapper']});
  assert.deepEqual(at('src/main/kotlin/a/S.kt', 'package a\n/* a /* class Ghost */ class Ghost2 */\nclass Bar\n', 'Bar'), ['a.Bar']);
  assert.deepEqual(at('src/main/kotlin/a/S.kt', 'package a\nval k = Foo::class\nclass Foo\n', 'Foo'), ['a.Foo']);
  assert.deepEqual(at('src/main/java/a/S.java', 'package a;\nclass S { Object k = Foo.class\n; }\nclass Foo {}\n', 'Foo'), ['a.Foo']);
});

// Hook latency: a test edit strips (kotlinCode) only the JVM files that can give a Target of the test, not each JVM file of the repo.
test('resolve: the JVM class scan strips the files of the package of the test and the files with a wanted name, not the others', () => {
  const repo = n => { const r = {'src/main/java/a/Foo.java': 'package a;\nclass Foo {}', 'src/main/java/a/Help.java': 'package a;\nclass Help {}',
    'src/main/java/b/Bar.java': 'package b;\nclass Bar {}', 'src/main/java/c/FooImpl.java': '/* class Foo */ package c;\nclass FooImpl {}',
    'src/test/java/a/FooTest.java': 'package a;\nimport b.Bar;\nclass FooTest {}'};
    for (let i = 0; i < n; i++) r[`src/main/java/p${i}/C${i}.java`] = `package p${i};\nimport a.Foo;\n/** The class C${i} calls a Foo. */\npublic class C${i} { String s = "a Foo"; Foo foo; }\n`;
    return r; };
  const strips = n => { const real = kotlin.kotlinCode; let calls = 0; kotlin.kotlinCode = (...a) => (calls++, real(...a));
    try { const r = resolve(repo(n), 'src/test/java/a/FooTest.java'); return [calls, r.targets.map(x => x.target)]; } finally { kotlin.kotlinCode = real; } };
  // Four production files: a.Foo, a.Help (package), b.Bar (import), c.FooImpl (guess), plus the test for the import veto.
  assert.deepEqual(strips(0), [5, ['a.Foo', 'b.Bar']]);
  assert.deepEqual(strips(500), strips(0));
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

// #83: gomutants runs only the tests of the package of the Target, so a Go name match in another directory is no Target.
test('resolve: a Go test resolves only to a file of its own directory: a name match in another package is dropped', () => {
  const go = (repo, test) => { const r = resolve({'go.mod': '', ...repo}, test); return r.targets?.map(x => x.file) ?? r; };
  // a prefix match (matrix_api -> matrix.go) and an exact match (service -> service.go) in another package: the lone file of the package
  assert.deepEqual(go({'cmd/matrixd/main.go': 'package main', 'internal/matrix/matrix.go': 'package matrix', 'cmd/matrixd/matrix_api_test.go': 'package main'}, 'cmd/matrixd/matrix_api_test.go'), ['cmd/matrixd/main.go']);
  assert.deepEqual(go({'cmd/x/main.go': 'package main', 'internal/matrix/service.go': 'package matrix', 'cmd/x/service_test.go': 'package main'}, 'cmd/x/service_test.go'), ['cmd/x/main.go']);
  // a match in the same directory still wins, also a prefix match over an exact match in another directory
  assert.deepEqual(go({'cmd/x/main.go': 'package main', 'cmd/x/service.go': 'package main', 'internal/matrix/service.go': 'package matrix', 'cmd/x/service_test.go': 'package main'}, 'cmd/x/service_test.go'), ['cmd/x/service.go']);
  assert.deepEqual(go({'cmd/x/main.go': 'package main', 'cmd/x/service.go': 'package main', 'internal/api/service_api.go': 'package api', 'cmd/x/service_api_test.go': 'package main'}, 'cmd/x/service_api_test.go'), ['cmd/x/service.go']);
  // a prefix match of the same package name in another directory does not count either
  assert.deepEqual(go({'cmd/a/main.go': 'package main', 'cmd/a/util.go': 'package main', 'cmd/b/service.go': 'package main', 'cmd/a/service_api_test.go': 'package main'}, 'cmd/a/service_api_test.go'), {candidates: ['cmd/a/main.go', 'cmd/a/util.go']});
  // ADR-0010: a test with several source files and no name match in its package stays unresolved, also with a match elsewhere
  assert.deepEqual(go({'internal/api/controller.go': 'package api', 'internal/api/page.go': 'package api', 'internal/api/api_test.go': 'package api'}, 'internal/api/api_test.go'), {candidates: ['internal/api/controller.go', 'internal/api/page.go']});
  assert.deepEqual(go({'internal/api/controller.go': 'package api', 'internal/api/page.go': 'package api', 'cmd/api/api.go': 'package main', 'internal/api/api_test.go': 'package api'}, 'internal/api/api_test.go'), {candidates: ['internal/api/controller.go', 'internal/api/page.go']});
  // --target takes a file of the directory, never one in another directory: gomutants does not run the test there (inPackage)
  const x = {'go.mod': '', 'cmd/x/main.go': '', 'cmd/x/util.go': '', 'internal/matrix/service.go': '', 'cmd/x/service_test.go': ''};
  assert.deepEqual(resolve(x, 'cmd/x/service_test.go', {chosen: 'cmd/x/util.go'}).targets.map(x => x.file), ['cmd/x/util.go']);
  assert.deepEqual(resolve(x, 'cmd/x/service_test.go', {chosen: 'internal/matrix/service.go'}), {unmatched: true, inPackage: true});
  assert.deepEqual(resolve(x, 'cmd/x/service_test.go', {chosen: 'cmd/x/none.go'}), {unmatched: true});
  // no source file in the directory: no candidate, and no --target can help
  assert.deepEqual(resolve({'go.mod': '', 'internal/matrix/service.go': '', 'cmd/x/service_test.go': ''}, 'cmd/x/service_test.go'), {candidates: [], inPackage: true});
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
  checked.length = 0;
  assert.equal(languages.isModule(repo, 'rust'), false);
  assert.deepEqual(checked.sort(), ['Cargo.toml', 'build.gradle', 'build.gradle.kts', 'go.mod', 'pom.xml']);
});

test('a Cargo.toml marks a module root only for a Rust file: a Go test beside a crate keeps its module and Target key', t => {
  const {c, put} = fixture(t, {languages: [...m.DEFAULTS.languages, 'rust']});
  put('go.mod', 'module x\n'); put('ffi/ffi.go', 'package ffi\n'); put('ffi/ffi_test.go', 'package ffi\n'); put('ffi/src/lib.rs', 'pub fn f() {}\n');
  const before = m.resolveTargets(c, 'ffi/ffi_test.go').targets;
  put('ffi/Cargo.toml', '[package]\nname = "ffi"\n');
  const after = m.resolveTargets(c, 'ffi/ffi_test.go').targets;
  assert.deepEqual(after.map(x => [x.file, x.module]), [['ffi/ffi.go', '']]);
  assert.equal(m.targetKey(after[0]), m.targetKey(before[0]));
  assert.equal(path.relative(c.repo, m.moduleRoot(c.repo, 'ffi/src/lib.rs')), 'ffi', 'a Rust file still finds its crate');
});

// Rust (issue #64): opt-in (D8), inline tests (D1, D2), Target resolution by name (D3).
const rust = {languages: [...m.DEFAULTS.languages, 'rust']};
const write = (c, f, id = f) => m.handleHook(c, {tool_use_id: id, tool_name: 'Write', tool_input: {file_path: path.join(c.repo, f)}}, 'PostToolUse');
const rs = (s, file = 'src/a.rs') => languages.inline(file, () => s); // the rust hook answer for a text
const LIB = 'pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() {\n        assert_eq!(add(1, 2), 3);\n    }\n}\n';

test('the Rust hook inline gives the test code: each item under #[cfg(test)] or #[test], to the line that closes its body or ends it with ;', () => {
  const ranges = s => rs(s, 'src/lib.rs').ranges;
  assert.deepEqual(ranges('pub fn f() {}\n'), []);
  assert.deepEqual(ranges('// #[test]\nfn f() {}\n#[cfg(not(test))]\nfn g() {}\n'), [], 'a comment and cfg(not(test)) are no tests');
  assert.deepEqual(ranges(LIB), [[5, 12]]);
  const src = 'fn a() {}\n#[test]\n#[should_panic]\nfn t() {\n    let s = "}"; // }\n    let c = \'}\';\n    if true {\n    }\n}\nfn b() {}\n  #[cfg(test)]\nmod tests;\n';
  assert.deepEqual(ranges(src), [[2, 9], [11, 12]], 'braces in a string, a char and a comment do not end the function');
  assert.deepEqual(ranges('#[test]\nfn t() { assert!(true); }\nfn b() {}\n'), [[1, 2]], 'a one-line body');
  assert.deepEqual(ranges('mod util;\n#[cfg(test)]\nmod tests;\npub fn add() {}\n'), [[2, 3]], 'a test module in its own file');
  assert.deepEqual(ranges('#[cfg(test)]\nuse mockall::{\n    automock,\n};\n#[cfg(test)]\nfn helper() -> u8 {\n    1\n}\npub fn f() {}\n' + LIB), [[1, 4], [5, 8], [14, 21]], 'a use and a helper');
  assert.equal(languages.inline('src/Foo.java', () => LIB), null, 'a profile without the hook');
});

test('languages.inline: null with no read for a profile with no hook or a file with no language; one read and one answer for rust', () => {
  for (const f of ['src/Foo.java', 'calc.py', 'src/a.ts', 'README.md']) assert.equal(languages.inline(f, () => assert.fail('read')), null, f);
  const reads = [], x = languages.inline('src/lib.rs', f => (reads.push(f), LIB));
  assert.deepEqual(reads, ['src/lib.rs']);
  assert.deepEqual(Object.keys(x), ['ranges', 'own', 'only', 'modules']);
  assert.deepEqual({...x}, {ranges: [[5, 12]], own: true, only: false, modules: []});
});

test('a second profile with the hook inline: callers read only its answer, so no Rust parsing reaches a Python file', async t => {
  languages.PROFILES.python.inline = source => ({ranges: source.startsWith('>>>') ? [[1, 1]] : [], own: source.startsWith('>>>'), only: false, modules: []});
  t.after(() => { delete languages.PROFILES.python.inline; });
  const {c, put} = fixture(t);
  put('doc.py', '>>> f()\ndef f():\n    return 1\n'); put('rusty.py', LIB);
  assert.deepEqual({...languages.inline('rusty.py', () => LIB)}, {ranges: [], own: false, only: false, modules: []});
  assert.throws(() => m.resolveTargets(c, 'rusty.py'), /rusty\.py is not a test file/);
  await write(c, 'rusty.py');
  assert.deepEqual(Object.keys(m.state(c).targets), []);
  await write(c, 'doc.py');
  assert.deepEqual(Object.values(m.state(c).targets).map(x => [x.file, x.tests]), [['doc.py', ['doc.py']]]);
});

test('resolve: a Rust integration test targets src/<stem>.rs or src/<stem>/mod.rs of its package; a test module file targets its module', () => {
  const repo = {'Cargo.toml': '', 'src/lib.rs': 'pub mod calc;', 'src/calc.rs': '', 'src/shape/mod.rs': '', 'src/shape/tests.rs': '#[test]\nfn t() {}', 'src/net/tests.rs': '',
    'src/net.rs': '', 'tests/calc.rs': '', 'tests/shape_test.rs': '', 'tests/calc_edges.rs': '', 'tests/common/mod.rs': '', 'examples/calc.rs': '', 'benches/shape.rs': ''};
  const target = test => resolve(repo, test).targets?.map(x => [x.file, x.target, x.language, x.tests, x.testNames, x.secondary]);
  assert.deepEqual(target('tests/calc.rs'), [['src/calc.rs', 'src/calc.rs', 'rust', ['tests/calc.rs'], ['tests/calc.rs'], false]]);
  assert.deepEqual(target('tests/shape_test.rs'), [['src/shape/mod.rs', 'src/shape/mod.rs', 'rust', ['tests/shape_test.rs'], ['tests/shape_test.rs'], false]]);
  assert.deepEqual(target('tests/calc_edges.rs')?.map(x => x[0]), ['src/calc.rs'], 'the shared prefix rule');
  assert.deepEqual(target('src/shape/tests.rs')?.map(x => x[0]), ['src/shape/mod.rs']);
  assert.deepEqual(target('src/net/tests.rs')?.map(x => x[0]), ['src/net.rs']);
  assert.ok(languages.isTest('tests/common/mod.rs') && languages.matches('tests/common/mod.rs', 'support'), 'tests/common/mod.rs is a support file');
  assert.ok(!languages.isTest('src/calc.rs') && !languages.matches('tests/calc.rs', 'support'));
});

test('resolve: a Rust test with no name match is unresolved with the source files of its package; a package with one source file is the Target', () => {
  const repo = {'Cargo.toml': '', 'src/lib.rs': '', 'src/calc.rs': '', 'build.rs': '', 'tests/other.rs': '', 'b/Cargo.toml': '', 'b/src/lib.rs': '', 'b/src/zeta.rs': '', 'b/tests/other.rs': ''};
  assert.deepEqual(resolve(repo, 'tests/other.rs'), {candidates: ['src/lib.rs', 'src/calc.rs']}, 'not build.rs, not the files of the nested crate b');
  assert.deepEqual(resolve(repo, 'b/tests/other.rs', {module: 'b'}), {candidates: ['b/src/lib.rs', 'b/src/zeta.rs']});
  const lone = {'Cargo.toml': '', 'src/main.rs': '', 'tests/cli.rs': '', 'b/Cargo.toml': '', 'b/src/lib.rs': ''};
  assert.deepEqual(resolve(lone, 'tests/cli.rs').targets.map(x => x.file), ['src/main.rs']);
});

test('B1: named tells a Rust name match (stem, prefix) from the one source file of the crate and from src/tests.rs to the crate root', () => {
  // src/calc.rs dropped, as when the test-code check misses a shape: tests/calc.rs gets src/lib.rs as the one source file of the crate.
  const repo = {'Cargo.toml': '', 'src/lib.rs': 'pub mod calc;\n#[cfg(test)]\nmod tests;\n', 'tests/calc.rs': '', 'src/tests.rs': ''};
  assert.deepEqual(resolve(repo, 'tests/calc.rs').targets.map(x => x.file), ['src/lib.rs']);
  assert.equal(languages.named('tests/calc.rs', 'src/lib.rs'), false, 'the one source file of the crate');
  assert.deepEqual(resolve(repo, 'src/tests.rs').targets.map(x => x.file), ['src/lib.rs']);
  assert.equal(languages.named('src/tests.rs', 'src/lib.rs'), false, 'src/tests.rs to the crate root');
  for (const [test, target] of [['tests/calc.rs', 'src/calc.rs'], ['tests/calc_edges.rs', 'src/calc.rs'], ['tests/shape_test.rs', 'src/shape/mod.rs'], ['src/net/tests.rs', 'src/net.rs'],
    ['tests/calc/main.rs', 'src/calc.rs'], ['tests/lib.rs', 'src/lib.rs']]) assert.equal(languages.named(test, target), true, `${test} names ${target}`);
});

test('B1: a new --target choice of a registered Rust Target runs it again (its Runner reads the choice); a Python Target keeps its generation', async t => {
  const gen = async (c, test, target, explicit) => { await m.register(c, test, explicit); return Object.values(m.state(c).targets).find(x => x.target === target).generation; };
  const r = rustRepo(t);
  r.put('src/lib.rs', 'pub mod calc;\n'); r.put('tests/calc.rs', '#[test]\nfn t() {}\n');
  assert.deepEqual([await gen(r.c, 'tests/calc.rs', 'src/lib.rs'), await gen(r.c, 'tests/calc.rs', 'src/lib.rs', 'src/lib.rs'), await gen(r.c, 'tests/calc.rs', 'src/lib.rs', 'src/lib.rs')], [1, 2, 2]);
  const p = fixture(t);
  p.put('src/app.py', 'X = 1\n'); p.put('tests/test_app.py', 'def test_x(): pass\n');
  assert.deepEqual([await gen(p.c, 'tests/test_app.py', 'src/app.py'), await gen(p.c, 'tests/test_app.py', 'src/app.py', 'src/app.py')], [1, 1]);
});

test('resolve: Rust locality is the module root (local "module"), not the package clause that pkg reads', () => {
  // A raw string line "package util" gives pkg a package; with locality from pkg, a/src/util.rs would not be local to a/tests/util.rs.
  const repo = {'Cargo.toml': '[workspace]', 'a/Cargo.toml': '', 'a/src/util.rs': 'const S: &str = r"\npackage util\n";', 'b/Cargo.toml': '', 'b/src/util.rs': '', 'a/tests/util.rs': '',
    'src/util.rs': '', 'tests/util.rs': ''};
  assert.deepEqual(resolve(repo, 'a/tests/util.rs', {module: 'a'}).targets.map(x => x.file), ['a/src/util.rs']);
  assert.deepEqual(resolve(repo, 'tests/util.rs', {module: ''}).targets.map(x => x.file), ['src/util.rs'], 'the root crate does not reach into member crates');
  assert.equal(languages.PROFILES.rust.local, 'module');
});

test('resolve: a Rust file with inline tests is its own Target; a test-only file with #[test] is not', () => {
  const repo = {'Cargo.toml': '', 'src/lib.rs': LIB, 'src/calc.rs': '', 'tests/lib.rs': '#[test]\nfn t() {}'};
  assert.deepEqual(resolve(repo, 'src/lib.rs').targets, [{file: 'src/lib.rs', target: 'src/lib.rs', language: 'rust', module: '', tests: ['src/lib.rs'], testNames: ['src/lib.rs'], secondary: false}]);
  assert.deepEqual(resolve(repo, 'tests/lib.rs').targets.map(x => [x.file, x.tests]), [['src/lib.rs', ['tests/lib.rs']]]);
  // No stem match needed: src/main.rs (stem src) and src/calc_test.rs (stem calc) are their own Targets.
  assert.deepEqual(resolve({...repo, 'src/main.rs': LIB}, 'src/main.rs').targets.map(x => x.file), ['src/main.rs']);
  assert.deepEqual(resolve({...repo, 'src/calc_test.rs': LIB}, 'src/calc_test.rs').targets.map(x => x.file), ['src/calc_test.rs']);
});

// F1: a file under src/ that only a #[cfg(test)] mod includes, with nothing but test code: no Target of its own (it would have 0 mutants).
const ONLY = '//! Tests of calc.\nuse crate::calc;\n#[cfg(test)]\nuse super::*;\n\n#[test]\nfn weak() {\n    let _ = calc::eligible(18);\n}\n';
const TEST_MOD = {'Cargo.toml': '', 'src/lib.rs': 'pub mod calc;\n#[cfg(test)]\nmod foo_test;\n', 'src/calc.rs': 'pub fn eligible(n: i32) -> bool {\n    n >= 18\n}\n', 'src/foo_test.rs': ONLY};

test('resolve: a Rust file with only test code is a test-only file: it resolves by stem, else it is unresolved with the files of its crate', () => {
  assert.deepEqual(resolve(TEST_MOD, 'src/foo_test.rs'), {candidates: ['src/lib.rs', 'src/calc.rs']}, 'not its own Target and not a candidate');
  assert.deepEqual(resolve({...TEST_MOD, 'src/foo.rs': 'pub fn f() {}\n'}, 'src/foo_test.rs').targets.map(x => [x.file, x.tests]), [['src/foo.rs', ['src/foo_test.rs']]]);
  assert.deepEqual(resolve({'Cargo.toml': '', 'src/foo_test.rs': ONLY, 'src/main.rs': ''}, 'src/foo_test.rs').targets.map(x => x.file), ['src/main.rs'], 'a crate with one source file');
  assert.deepEqual(resolve({...TEST_MOD, 'src/foo_test.rs': ONLY + 'pub fn g() -> u8 {\n    1\n}\n'}, 'src/foo_test.rs').targets.map(x => x.file), ['src/foo_test.rs'], 'one line of code outside the test code');
  assert.deepEqual(resolve({...TEST_MOD, 'src/foo_test.rs': '/* a\n * b */\n#![allow(unused)]\npub(crate) use x::y;\n' + ONLY}, 'src/foo_test.rs').candidates, ['src/lib.rs', 'src/calc.rs'], 'block comments, inner attributes, pub use');
});

test('resolve: a Rust file with only test code is no Target and no candidate for another test either', () => {
  const repo = {...TEST_MOD, 'src/checks.rs': ONLY, 'tests/checks.rs': '#[test]\nfn t() {}\n'};
  assert.deepEqual(resolve(repo, 'tests/checks.rs'), {candidates: ['src/lib.rs', 'src/calc.rs']}, 'no name match on src/checks.rs');
  assert.deepEqual(resolve(repo, 'tests/edge.rs'), {candidates: ['src/lib.rs', 'src/calc.rs']}, 'not in the candidate list');
  // H7: the user chose it; a miss of the text check is no dead end (the Runner tells a file with only test code).
  assert.deepEqual(resolve(repo, 'tests/checks.rs', {chosen: 'src/foo_test.rs'}).targets.map(x => x.file), ['src/foo_test.rs'], 'an explicit choice takes it');
  assert.deepEqual(resolve(repo, 'tests/checks.rs', {chosen: 'tests/checks.rs'}), {unmatched: true}, 'never a file of a test glob');
  assert.deepEqual(resolve({'Cargo.toml': '', 'src/lib.rs': 'pub fn f() {}\n#[cfg(test)]\nmod foo_test;\n', 'src/foo_test.rs': ONLY}, 'tests/x.rs').targets.map(x => x.file), ['src/lib.rs'], 'a crate with one source file');
});

test('H7: code after an attribute or a block comment on its line is code, a use in a block comment swallows nothing; attributes and comments alone are no code', () => {
  const tests = '#[cfg(test)]\nmod tests {\n    #[test]\n    fn weak() {\n        let _ = super::add(1, 2);\n    }\n}\n';
  for (const code of ['#[inline] pub fn add(a: i32, b: i32) -> i32 { a + b }\n', '#[derive(Debug)] pub struct P(i32);\n', '/* c */ pub fn f() {}\n', '#[macro_export] macro_rules! add { ($a:expr) => { $a } }\n',
    '/*\nuse this module to add numbers\n*/\npub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n', 'pub fn bump(x: &mut i32) {\n    *x += 1;\n}\n', '#[cfg_attr(a, b[c])] /* x */ pub const A: i32 = 1;\n'])
    assert.equal(rs(code + tests, 'src/calc.rs').only, false, code);
  for (const head of ['#![allow(dead_code)]\n', '#[allow(unused)] // why\n', '/* a\n * b */\n', '/// doc\n#[doc = "x ] y"]\n', '#[derive(\n'])
    assert.equal(rs(head + tests, 'src/calc.rs').only, true, head);
});

test('a Rust file is all test code also with a use over several lines (rustfmt) or #![cfg(test)] above its first item', () => {
  const multi = 'use crate::calc::{\n    double,\n    eligible,\n};\n\n#[test]\nfn weak4() {\n    let _ = eligible(18);\n}\n';
  assert.ok(rs(multi, 'src/checks.rs').only, 'a use to its closing ;');
  assert.ok(!rs(multi.replace('};\n', '};\nfn helper() {}\n'), 'src/checks.rs').only, 'a fn after it is code');
  const inner = '//! Fixtures.\n#![allow(unused)]\n#![cfg(test)]\n\nconst LIMIT: i32 = 18;\nfn fixture() -> i32 {\n    LIMIT\n}\n';
  assert.deepEqual(rs(inner, 'src/inner.rs').ranges, [[1, 9]], 'the whole file');
  assert.ok(rs(inner, 'src/inner.rs').only && rs(inner + '#[test]\nfn t() {}\n', 'src/inner.rs').only);
  assert.deepEqual(rs('pub fn f() {}\n#![cfg(test)]\n', 'src/lib.rs').ranges, [], 'not below an item');
  const header = '/*\n * Copyright\n */\n#![allow(\n    unused,\n)]\n#![cfg(test)]\npub fn fixture() -> i32 {\n    18\n}\n';
  assert.ok(rs(header, 'src/fx.rs').only, 'a /* */ header and a #![..] over several lines');
  const repo = {...TEST_MOD, 'src/checks.rs': multi, 'src/inner.rs': inner, 'tests/checks.rs': '', 'tests/inner.rs': ''};
  for (const test of ['tests/checks.rs', 'tests/inner.rs']) assert.deepEqual(resolve(repo, test), {candidates: ['src/lib.rs', 'src/calc.rs']}, test);
});

test('A1, A2: the #![cfg(test)] head check is linear, and a comment that names #![cfg(test)] is no attribute', () => {
  const links = Array.from({length: 40}, (_, i) => `//! [l${i}]: https://docs.rs/x/${i}`).join('\n'), banner = '/'.repeat(60) + '\n// x\n' + '/'.repeat(60);
  const head = links + '\n' + banner + '\n', body = 'pub mod a;\npub fn f() -> i32 { 1 }\n', start = performance.now();
  assert.deepEqual(rs(head + body, 'src/lib.rs').ranges, []);
  assert.deepEqual(rs(head + '#![cfg(test)]\n' + body, 'src/lib.rs').ranges, [[1, 47]]);
  assert.ok(performance.now() - start < 200, 'no backtracking over the // runs of the head');
  assert.deepEqual(rs('﻿// MIT\r\n\r\n#![cfg(test)]\r\nfn h() {}\r\n', 'src/a.rs').ranges, [[1, 5]], 'a BOM and CRLF');
  assert.deepEqual(rs('/* open\n#![cfg(test)]\n', 'src/a.rs').ranges, [], 'an unterminated /* ends the head');
  const mention = '//! Price rules. Unlike a `#![cfg(test)]` helper file, this module ships.\npub fn eligible(age: u32) -> bool { age >= 18 }\n';
  assert.deepEqual([rs(mention, 'src/calc.rs').ranges, rs('/* #![cfg(test)] */\n' + body, 'src/calc.rs').ranges], [[], []]);
  assert.deepEqual(resolve({'Cargo.toml': '', 'src/lib.rs': 'pub mod calc;\n', 'src/calc.rs': mention, 'tests/calc.rs': ''}, 'tests/calc.rs').targets.map(x => x.file), ['src/calc.rs']);
});

test('A1: the inline ranges and only stay fast on a 5,000-line file with long comment lines, nested generics and unbalanced braces', () => {
  const lines = Array.from({length: 5000}, (_, i) => i % 5 === 0 ? '// ' + 'see https://x.io/a//b '.repeat(40) : i % 5 === 1 ? `fn f${i}<T: Into<Vec<Option<Box<dyn Fn(&str) -> Result<T, E>>>>>>(x: T) -> T {` :
    i % 5 === 2 ? `    let s = "{{{ \\" ${'"'.repeat(i % 7)} '{'; // }}} //` : i % 5 === 3 ? (i % 1000 === 3 ? '#[test]' : '    x') : '/* { */ } {'), src = '#![allow(x)]\n' + lines.join('\n'), start = performance.now();
  const x = rs(src, 'src/big.rs'); assert.ok(x.ranges.length > 0); assert.equal(x.only, false);
  assert.ok(performance.now() - start < 200, `${performance.now() - start} ms`);
});

test('A7: a use declaration ends at the first ; of its line outside a comment; code after it is code', () => {
  const t = '\n#[test]\nfn t() {}\nconst X: i32 = 1;\n';
  assert.equal(rs('use a::b; pub fn p() -> i32 {\n    1\n}' + t, 'src/a.rs').only, false, 'code after the ; on the use line');
  assert.equal(rs('use x; /* c */' + t, 'src/a.rs').only, false, 'a comment after the ; does not keep the use open');
  assert.equal(rs('use x; /* c */\n#[test]\nfn t() {}\n', 'src/a.rs').only, true);
  assert.equal(rs('use a::b; pub fn p() -> i32 { 1 }\n#[test]\nfn t() {}\n', 'src/a.rs').only, false, 'code after the ; on a one-line use');
  assert.equal(rs('use super::*; use x::y;\n#[test]\nfn t() {}\n', 'src/a.rs').only, true, 'two uses on one line');
  assert.equal(rs('use a; pub use b::{\n    c,\n};\n#[test]\nfn t() {}\n', 'src/a.rs').only, true, 'a second use that goes on to the next lines');
});

test('a nested /* */ comment in the head, or a cfg(test) item that does not end (a brace miscount or a /* */ comment), makes no production code test code', () => {
  const body = 'pub fn eligible(age: u32) -> bool { age >= 18 }\npub fn double(x: i32) -> i32 { x * 2 }\n';
  const nested = '/* Notes: /* nested */\n#![cfg(test)] is not used here */\n' + body;
  const raw = '#[cfg(test)]\nmod tests {\n    #[test]\n    fn label() { assert_eq!(super::label(), r#"say "hi{"#); }\n}\n\npub fn label() -> &\'static str { "say \\"hi{" }\n' + body;
  const commented = '/* old tests, kept for reference:\n#[cfg(test)]\nmod old {\n    fn helper() {\n*/\n' + body;
  for (const src of [nested, raw, commented]) {
    assert.deepEqual((x => [x.ranges, x.only])(rs(src, 'src/calc.rs')), [[], false], src);
    assert.deepEqual(resolve({'Cargo.toml': '', 'src/lib.rs': 'pub mod calc;\n', 'src/calc.rs': src, 'tests/calc.rs': ''}, 'tests/calc.rs').targets.map(x => x.file), ['src/calc.rs']);
  }
  assert.deepEqual(rs('/* a /* b */ c */\n#![cfg(test)]\nfn h() {}\n', 'src/a.rs').ranges, [[1, 4]], '#![cfg(test)] below a nested comment');
  assert.deepEqual(rs('#[test]\nfn t() { let p = "/x"; let c = \'/\'; /* } */ if p {\n    }\n}\npub fn f() {}\n', 'src/a.rs').ranges, [[1, 4]], 'a / in a string or char, a } in a /* */');
});

test('modules: the mod x; declarations of a Rust file outside its test code, also with a raw identifier and over more than one line', () => {
  const src = 'pub mod a;\n#[path = "x.rs"] pub mod r#type;\npub(crate) mod\n    b\n    ;\nmod /* c */ c; mod d {\n}\npub mod e\n{\n}\nmod\n\n// f\nf;\nmod g // no ;\nfn h() {}\n#[cfg(test)]\nmod tests;\n';
  assert.deepEqual(rs(src, 'src/a.rs').modules, ['a', 'type', 'b', 'c', 'f']);
  assert.deepEqual(rs(src.replaceAll('\n', '\r\n'), 'src/a.rs').modules, ['a', 'type', 'b', 'c', 'f'], 'CRLF');
});

test('A6: src/tests.rs goes to the one of src/lib.rs and src/main.rs that declares mod tests;, else it is unresolved', () => {
  const repo = {'Cargo.toml': '', 'src/lib.rs': 'pub fn l(a: i32) -> i32 { a + 1 }\n', 'src/main.rs': 'fn m(a: i32) -> i32 { a * 2 }\nfn main() {}\n#[cfg(test)]\nmod tests;\n', 'src/tests.rs': 'use super::*;\n#[test]\nfn t() {}\n'};
  assert.deepEqual(resolve(repo, 'src/tests.rs').targets.map(x => x.file), ['src/main.rs']);
  assert.deepEqual(resolve({...repo, 'src/main.rs': repo['src/main.rs'].replaceAll('\n', '\r\n')}, 'src/tests.rs').targets.map(x => x.file), ['src/main.rs'], 'CRLF');
  assert.deepEqual(resolve({...repo, 'src/main.rs': 'fn main() {}\n'}, 'src/tests.rs'), {candidates: ['src/lib.rs', 'src/main.rs']}, 'neither declares it');
  assert.deepEqual(resolve({...repo, 'src/lib.rs': 'pub fn l() {}\n#[cfg(test)] mod tests;\n'}, 'src/tests.rs'), {candidates: ['src/lib.rs', 'src/main.rs']}, 'both declare it');
});

test('the Rust test-code checks stay linear: many #[ in a test item, many ranges, a long line with an unterminated string', () => {
  const time = f => { const start = performance.now(); f(); return performance.now() - start; };
  const hashes = '#[cfg(test)]\nmod t {\n' + '#['.repeat(50000) + '\n}\n', tests = Array.from({length: 20000}, (_, i) => `#[test]\nfn t${i}() {\n}`).join('\n');
  const quotes = '#[cfg(test)]\nmod t {\n    let s = "' + '\\"'.repeat(30000) + '\n}\n';
  // JSON in a string literal that goes on after the line-end \ (also with CRLF): no " may scan to the line end and fail.
  const json = eol => 'pub fn f() -> &\'static str {\n    "' + '{\\"key\\": \\"value\\"}, '.repeat(10000) + '\\' + eol + '\n    "\n}\n';
  for (const [name, f] of [['own', () => rs(hashes).own], ['only', () => rs(tests).only], ['ranges', () => rs(quotes).ranges],
    ['ranges, JSON line', () => rs(json('')).ranges], ['ranges, JSON line, CRLF', () => rs(json('\r')).ranges],
    // src/tests.rs with src/lib.rs and src/main.rs reads both for mod tests;: no line start may scan past its line end
    ['stem, 60 KB of newlines', () => languages.PROFILES.rust.stem('src/tests.rs', ['src/lib.rs', 'src/main.rs'], () => '\n'.repeat(60000))]]) {
    const ms = time(f);
    assert.ok(ms < 200, `${name}: ${ms} ms`);
  }
});

// H10: every function that reads Rust file text or cargo output, on adversarial inputs of about 300 KB. A linear scan takes under 50 ms
// for each pair. The bound is 2,000 ms, so that a slow CI runner with suites in parallel keeps it (400 ms failed at 401 ms); a quadratic
// pattern takes many seconds here, so a regression still fails. A new pattern on such text gets a row.
test('H10: the Rust text and cargo output scans stay linear on adversarial inputs: each function and input pair ends in 2,000 ms', () => {
  const N = 300000, rep = (s, n = N) => s.repeat(Math.ceil(n / s.length)).slice(0, n), lines = n => Array.from({length: n}, (_, i) => `#[test]\nfn t${i}() {\n}`).join('\n');
  const inputs = {
    'one line of \\" that ends in \\': '    let s = "' + rep('\\"') + '\\', 'the same with CRLF': '    let s = "' + rep('\\"') + '\\\r\n}\n', 'quotes': rep('"'), 'quote and \\': rep('"\\'),
    'newlines': rep('\n'), 'CRLF': rep('\r\n'), 'a constant table with no /': 'pub const T: [u32; 9] = [\n' + rep('    1, 2, 3, 4, 5, 6, 7, 8, 9,\n') + '];\n',
    '#[ with no ]': rep('#['), '#[ lines in a test item': '#[cfg(test)]\nmod t {\n' + rep('#[a\n') + '}\n', '#![ with no ]': '#![' + rep('a'),
    'braces on one line': '#[cfg(test)]\nmod t ' + rep('{'), 'brace pairs on one line': '#[cfg(test)]\n' + rep('{}'), 'closing braces': '#[test]\n' + rep('}\n'),
    '// runs and URLs in the head': rep('//// see https://example.com/a//b ///\n') + '#![cfg(test)]\n', 'slashes': rep('/'), 'unterminated /*': '/*' + rep('a'), '/* runs': rep('/*'), '/* lines': rep('/*\n'),
    'nested /* /* */': rep('/* /* */\n'), '*/ runs': rep('*/'), '20,000 three-line tests': lines(20000), 'tests then an open one': lines(15000) + '\n#[test]\nfn b() {\n',
    'a long use list': 'use a::{\n' + rep('    b,\n') + '};\n', 'use lines': rep('use a::b;\n'), 'use; on one line': rep('use a;'), 'pub( with no )': 'pub(' + rep('a'),
    'mod and spaces': rep('mod' + ' '.repeat(500) + '\n'), 'mod names with no ;': rep('mod ' + 'a'.repeat(500) + '\n'), 'a line of spaces': ' '.repeat(N), 'spaces then x': rep(' ') + 'x',
    'chars and lifetimes': rep("'a' &'b x '\\'' "), 'pub and spaces': rep('pub' + ' '.repeat(200) + '\n'), 'fn lines': rep('pub fn f() {\n'),
    'error --> lines': 'error\n' + rep('  --> src/a.rs:1:1\n'), '--> with colons': 'error\n --> ' + rep(':1'), 'FAILED lines': rep('test a::b ... FAILED\n'), 'test ... dots': rep('test a ... ... ... \n'), 'ERROR then spaces': rep('ERROR' + ' '.repeat(100) + '\n'),
    '[ and spaces lines': rep(' [' + ' '.repeat(100) + '\n'), 'blank lines with spaces': rep('  \n'), 'import lines': rep('import a.b\n'), 'from and spaces lines': rep('from' + ' '.repeat(100) + '\n'), 'func and spaces lines': rep('func' + ' '.repeat(100) + '\n'),
    // from x import ( with no ) after it; 600 KB, as the old scan took 2 s on 300 KB (8 s on 600 KB)
    'from import ( lines': rep('from a import (\n', 2 * N),
    // mod x; over more lines: the open end of a line goes on with the next line that is not blank
    'mod lines': rep('pub mod\n'), 'mod r# lines': rep('mod r#\n'), 'mod and name lines': rep('mod\n    a\n'), 'mod, blank lines, then a name': 'mod' + rep('\n', N - 10) + '\n  a;\n',
    'mod and a long name, then lines': 'mod ' + 'a'.repeat(N / 2) + rep('\n  b', N / 2), 'mod and spaces, then lines of words': 'mod' + ' '.repeat(N / 2) + rep('\nmod a', N / 2),
    // the JVM class scan: declarations, braces, raw strings and class literals
    'class lines': rep('class A {\n'), 'class and spaces lines': rep('class' + ' '.repeat(200) + '\n'), 'class literal lines': rep('A.class x\n'), 'triple quotes': rep('"""'), 'unterminated """': '"""' + rep('a'),
    // literals and comments that end at a line end, text block escapes, quote runs and Kotlin `names`
    '""" and escapes': '"""' + rep('\\"'), 'quote run lines': rep('""""\n'), 'open literal lines': rep('"a\\\n\'b\n'), '// lines': rep('// a\n'), 'backtick lines': rep('fun `a\'\n'), 'backticks': rep('`'),
    // a Java /* in a comment, a keyword before a comment, ::class
    '/* in /** lines': '/**' + rep(' /* a\n'), 'class /* lines': rep('class /*\n'), '::class lines': rep('A::class\n'),
    // patch headers with no path after the colon (#81)
    'patch headers and spaces': rep('*** Add File:' + ' '.repeat(100) + '\n'), 'a patch header, then spaces': '*** Update File:' + ' '.repeat(N), 'patch header runs': rep('*** Move to:'), 'patch headers and tabs': rep('*** Delete File:\t\n'),
    // blanks and U+0085 before "***", and U+0085 at the end of the path, which the waiver guard reads (#96)
    'blanks before ***': rep(' '.repeat(100) + '*** Add\n'), 'blank and U+0085 runs': rep(' \t\u0085'), 'blanks, then ***': ' '.repeat(N - 3) + '***', 'U+0085 lines': rep('\u0085\u0085\u0085\n'),
    'a patch header, then U+0085': '*** Add File: a' + rep('\u0085'), 'patch headers and U+0085 lines': rep('  *** Update File: a' + '\u0085 '.repeat(50) + 'b\n')
  };
  // A JS regex also ends a line at a bare CR, U+2028 and U+2029 (^ with the m flag, .), the scans split at \n only: each input with line ends again with those.
  for (const [name, s] of Object.entries(inputs)) if (s.includes('\n')) for (const eol of ['\r', ' ', ' ']) inputs[`${name}, ${JSON.stringify(eol)} line ends`] = s.replaceAll('\n', eol);
  const rust = languages.PROFILES.rust, {cargoCause, cargoLocated, cargoPackage, goTests} = m.runners();
  const fns = {
    ranges: s => rs(s).ranges, own: s => rs(s).own, only: s => rs(s).only, modules: s => rs(s).modules,
    'only, the input outside any range': s => rs('#[test]\nfn t() {}\n' + s).only, 'only, the input in one range': s => rs('#![cfg(test)]\n' + s).only,
    'stem of src/tests.rs': s => rust.stem('src/tests.rs', ['src/lib.rs', 'src/main.rs'], () => s), named: s => languages.named('tests/' + s + '.rs', 'src/' + s + '.rs'),
    rustPublic: s => { const l = s.split('\n'); return outcome.rustPublic({method: '<impl ' + s.slice(0, 1000), fn_line: 1, line: l.length}, l); },
    cargoCause, cargoLocated: s => cargoLocated(s, cargoCause(s), true, '/r', '/r'), cargoPackage,
    // shared with the other languages: the package clause (JVM, Go), the import scan and the Go Test function scan
    pkg: languages.pkg, importsOf: languages.importsOf, goTests, 'JVM targets': s => languages.PROFILES.java.targets('src/main/java/a/A.java', () => s),
    'Kotlin targets': s => languages.PROFILES.kotlin.targets('src/main/kotlin/a/A.kt', () => s),
    // the raw name scan of resolve that skips a file with no wanted name (a want that takes no name scans all names)
    'JVM targets, no wanted name': s => languages.PROFILES.java.targets('src/main/java/a/A.java', () => s, () => false),
    // the package clause of the Kotlin filter
    facadeClass: s => kotlin.facadeClass('A.kt', s), dataClassRule: s => kotlin.dataClassRule({file: 'A.kt', method: 'equals', class: 'a.B'}, s),
    continuationRule: s => kotlin.continuationRule({file: 'A.kt', method: 'invokeSuspend', class: 'a.B$c$1', line: 0}, s),
    // the file headers of a patch (PATCH_HEADER, #81): extractPaths on each hook call with a patch, and the Copilot rewrite against cwd
    extractPaths: s => m.extractPaths({tool_name: 'apply_patch', tool_input: {command: s, patchText: s}}), 'extractPaths of the waiver guard': s => m.extractPaths({tool_name: 'apply_patch', tool_input: {command: s}}, true), 'Copilot patch rewrite': s => m.copilot().normalize({toolName: 'apply_patch', toolArgs: s, cwd: '/r'})
  };
  const slow = [];
  for (const [fn, f] of Object.entries(fns)) for (const [name, s] of Object.entries(inputs)) {
    const start = performance.now(); f(s); const ms = performance.now() - start;
    if (ms > 2000) slow.push(`${fn} on ${name} (${s.length} B): ${ms.toFixed(0)} ms`);
  }
  assert.deepEqual(slow, []);
});

// The C# test filter reads a file, so it is not in the H10 matrix: its namespace scan on 300 KB of blank lines, the same bound.
test('H10: the namespace scan of the C# test filter stays linear on blank lines: each input ends in 2,000 ms', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-h10-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  for (const eol of ['\n', '\r\n', '\r', '\u2028', '\u2029']) for (const blank of [eol, '  ' + eol]) {
    fs.writeFileSync(path.join(dir, 'A.cs'), blank.repeat(Math.ceil(300000 / blank.length)) + 'using X;\nnamespace N;\nclass C {}\n'); // the using line: with the namespace right after the blank lines, the old scan matched at offset 0 in linear time
    const start = performance.now(), filter = dotnet.testFilter(dir, ['A.cs']), ms = performance.now() - start;
    assert.equal(filter, 'FullyQualifiedName~N.C');
    assert.ok(ms <= 2000, `${JSON.stringify(blank)}: ${ms.toFixed(0)} ms`); // at the first slow input: the old scan took over 10 s for each
  }
});

test('A6: a crate-root src/tests.rs belongs to src/lib.rs, else to src/main.rs', () => {
  const repo = {'Cargo.toml': '', 'src/lib.rs': 'pub fn f() {}\n#[cfg(test)]\nmod tests;\n', 'src/main.rs': 'fn main() {}\n', 'src/util.rs': '', 'src/tests.rs': '#[test]\nfn t() {}\n'};
  assert.deepEqual(resolve(repo, 'src/tests.rs').targets.map(x => x.file), ['src/lib.rs']);
  const {['src/lib.rs']: _, ...bin} = repo;
  assert.deepEqual(resolve(bin, 'src/tests.rs').targets.map(x => x.file), ['src/main.rs']);
  assert.deepEqual(resolve({...repo, 'b/Cargo.toml': '', 'b/src/lib.rs': '', 'b/src/tests.rs': ''}, 'b/src/tests.rs', {module: 'b'}).targets.map(x => x.file), ['b/src/lib.rs']);
});

test('G7: a bare mod or use declaration under #[cfg(test)] makes no own test, but it is test code', async t => {
  const lib = 'mod calc;\n#[cfg(test)]\nmod calc_test;\n#[cfg(test)] use super::*;\n';
  assert.deepEqual((x => [x.ranges, x.own])(rs(lib, 'src/lib.rs')), [[[2, 3], [4, 4]], false]);
  assert.equal(rs(lib + LIB, 'src/lib.rs').own, true, 'a test module with a body');
  assert.ok(rs('#[cfg(test)]\nmod inner;\n#[test]\nfn t() {}\n', 'src/t.rs').only);
  assert.deepEqual(resolve({'Cargo.toml': '', 'src/lib.rs': lib, 'src/calc.rs': ''}, 'src/lib.rs').targets.map(x => x.file), ['src/calc.rs'], 'resolve: no own Target');
  // Wiring a test module into src/lib.rs (untracked: the diff counts as changed) registers no Target src/lib.rs; `run` on it is a usage error.
  const {c, put} = rustRepo(t);
  put('src/lib.rs', lib); put('src/calc.rs', 'pub fn f() {}\n'); put('src/calc_test.rs', '#[test]\nfn t() {}\n');
  await write(c, 'src/lib.rs');
  assert.deepEqual([Object.keys(m.state(c).targets), m.sessionFacts(c).edited], [[], ['src/lib.rs']]);
  assert.throws(() => m.resolveTargets(c, 'src/lib.rs'), /src\/lib\.rs is not a test file/);
});

test('G3: Rust resolution reads only the candidates of the crate of the test and the chosen one, also with a name match in each crate', () => {
  const repo = {'Cargo.toml': '[workspace]'};
  for (let i = 0; i < 50; i++) for (const f of ['Cargo.toml', 'src/lib.rs', `src/m${i}.rs`, 'src/calc.rs']) repo[`crates/c${i}/${f}`] = 'pub fn f() {}\n';
  repo['crates/c0/tests/calc.rs'] = '#[test]\nfn t() {}\n';
  const reads = [], at = (more = {}) => { reads.length = 0; return languages.resolve({test: 'crates/c0/tests/calc.rs', files: Object.keys(repo), read: f => { reads.push(f); return repo[f] ?? ''; }, config: {}, module: 'crates/c0', ...more}); };
  assert.deepEqual(at().targets.map(x => x.file), ['crates/c0/src/calc.rs']);
  assert.deepEqual(reads.sort(), ['crates/c0/src/calc.rs', 'crates/c0/tests/calc.rs'], 'A3: only the name match');
  assert.deepEqual(at({chosen: 'crates/c9/src/calc.rs'}).targets.map(x => x.file), ['crates/c9/src/calc.rs']);
  assert.deepEqual(reads.sort(), ['crates/c0/src/calc.rs', 'crates/c0/tests/calc.rs', 'crates/c9/src/calc.rs']);
});

test('A3: in a large crate a Rust test reads only the files that resolution needs: the name match, else as many as the candidate list', () => {
  const repo = {'Cargo.toml': '', 'tests/calc.rs': '#[test]\nfn t() {}\n', 'tests/zzz.rs': '', 'src/calc.rs': 'pub fn f() {}\n', 'src/a_test.rs': '#[test]\nfn t() {}\n'};
  for (let i = 0; i < 3000; i++) repo[`src/m${i}.rs`] = 'pub fn f() {}\n';
  const reads = [], at = test => { reads.length = 0; return languages.resolve({test, files: Object.keys(repo), read: f => { reads.push(f); return repo[f] ?? ''; }, config: {}}); };
  assert.deepEqual(at('tests/calc.rs').targets.map(x => x.file), ['src/calc.rs']);
  assert.equal(reads.length, 2, reads.join());
  const r = at('tests/zzz.rs');
  assert.deepEqual([r.candidates.length, r.candidates.includes('src/a_test.rs')], [10, false], 'a test-only file is no candidate');
  assert.equal(reads.length, 12, 'the test and the files up to the tenth candidate (one is test-only)');
});

test('resolve: a Rust name match in another crate is dropped: the test is unresolved with the files of its own crate', () => {
  const ws = {'Cargo.toml': '[workspace]', 'crates/core/Cargo.toml': '', 'crates/core/src/lib.rs': '', 'crates/core/src/calc.rs': '', 'crates/itests/Cargo.toml': '',
    'crates/itests/src/lib.rs': '', 'crates/itests/tests/calc.rs': '', 'crates/itests/tests/calc_edges.rs': ''}, at = {module: 'crates/itests'};
  assert.deepEqual(resolve(ws, 'crates/itests/tests/calc.rs', at), {candidates: ['crates/itests/src/lib.rs']}, 'by stem; and not the one source file of its crate');
  assert.deepEqual(resolve(ws, 'crates/itests/tests/calc_edges.rs', at), {candidates: ['crates/itests/src/lib.rs']}, 'by prefix');
  assert.deepEqual(resolve({...ws, 'crates/itests/src/calc.rs': ''}, 'crates/itests/tests/calc.rs', at).targets.map(x => x.file), ['crates/itests/src/calc.rs']);
  assert.deepEqual(resolve(ws, 'crates/itests/tests/calc.rs', {...at, chosen: 'crates/core/src/calc.rs'}).targets.map(x => [x.file, x.module]), [['crates/core/src/calc.rs', 'crates/itests']], 'an explicit choice still holds');
  assert.deepEqual(resolve({'pkg/a.py': '', 'other/test_a.py': ''}, 'other/test_a.py').targets.map(x => x.file), ['pkg/a.py'], 'other languages keep a name match outside their locality');
  assert.deepEqual(resolve({'pkg/a.go': 'package pkg', 'other/a_test.go': 'package other'}, 'other/a_test.go'), {candidates: [], inPackage: true}, 'except Go (#83)');
});

test('D2: a write to a Rust file with only test code registers no Target of its own; it gives the target-unresolved hint', async t => {
  const {c, put} = rustRepo(t);
  for (const [f, s] of Object.entries(TEST_MOD)) put(f, s);
  const r = await write(c, 'src/foo_test.rs');
  assert.deepEqual(Object.keys(m.state(c).targets), []);
  assert.match(r.context, /target unresolved for src\/foo_test\.rs\. Candidates: src\/calc\.rs, src\/lib\.rs\./);
});

function rustRepo(t, config = rust, git = false) {
  const f = fixture(t, config), run = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], {cwd: f.c.repo, encoding: 'utf8'});
  f.put('Cargo.toml', '[package]\nname = "x"\n');
  if (git) { assert.equal(run('init', '-q').status, 0); run('config', 'core.excludesFile', os.devNull); }
  return {...f, git: run};
}

test('D2: a write to a committed Rust file registers it as its own test only when it changed the test code; then each write is one generation step', async t => {
  const {c, put, git} = rustRepo(t, rust, true);
  put('src/lib.rs', LIB);
  put('src/b.rs', 'pub fn b() -> u32 {\n    1\n}\n#[test]\nfn one() {\n    assert_eq!(b(), 1);\n    assert!(true);\n}\n');
  put('src/same.rs', LIB);
  git('add', '.'); git('commit', '-qm', 'base');
  put('src/lib.rs', LIB.replace('a + b', 'b + a'));
  await write(c, 'src/lib.rs', 'w1');
  assert.deepEqual(Object.keys(m.state(c).targets), [], 'a change to production code only');
  assert.deepEqual(m.sessionFacts(c).edited, ['src/lib.rs'], 'it makes an Edited file');
  put('src/lib.rs', LIB.replace('a + b', 'b + a').replace('(1, 2), 3', '(2, 2), 4'));
  await write(c, 'src/lib.rs', 'w2');
  const [key] = Object.keys(m.state(c).targets), at = () => m.state(c).targets[key];
  assert.deepEqual([at().file, at().tests, at().testNames, at().generation], ['src/lib.rs', ['src/lib.rs'], ['src/lib.rs'], 1]);
  put('src/lib.rs', LIB);
  await write(c, 'src/lib.rs', 'w3');
  assert.equal(at().generation, 2, 'a later write, also to production code only, is one step');
  await write(c, 'src/lib.rs', 'w3');
  assert.equal(at().generation, 2, 'the same event again is no step');
  put('src/b.rs', 'pub fn b() -> u32 {\n    1\n}\n#[test]\nfn one() {\n    assert_eq!(b(), 1);\n}\n');
  await write(c, 'src/b.rs');
  assert.deepEqual(Object.values(m.state(c).targets).map(x => x.file).sort(), ['src/b.rs', 'src/lib.rs'], 'a removed line in a #[test] function above #[cfg(test)]');
  await write(c, 'src/same.rs');
  assert.ok(!Object.values(m.state(c).targets).some(x => x.file === 'src/same.rs'), 'a tracked file with no change');
  put('src/new.rs', LIB);
  await write(c, 'src/new.rs');
  assert.ok(Object.values(m.state(c).targets).some(x => x.file === 'src/new.rs'), 'a file that Git does not track counts as changed');
});

test('D2 bounds: a hunk counts when it meets the test code; a deletion counts when its place is inside it', async t => {
  // EDGE: the test module is lines 5 to 14; '// first' is line 6, '    // last' line 13, then two production lines.
  const EDGE = LIB.replace('#[cfg(test)]\n', '#[cfg(test)]\n// first\n').replace('    }\n}\n', '    }\n    // last\n}\n') + 'pub fn x() {}\npub fn y() {}\n';
  const {c, put, git} = rustRepo(t, rust, true), edits = {
    above: LIB.replace('}\n\n#[cfg', '}\n// x\n#[cfg'), first: LIB.replace('#[cfg(test)]\n', '#[cfg(test)] \n'),
    goneAbove: LIB.replace('}\n\n#[cfg', '}\n#[cfg'), goneBelow: LIB.replace('mod tests {\n', ''),
    mock: '#[cfg(test)]\nuse mockall::automock;\n' + LIB.replace('a + b', 'b + a'),
    goneAfterLast: EDGE.replace('pub fn x() {}\n', ''), goneAfterFirst: EDGE.replace('// first\n', ''), goneBeforeLast: EDGE.replace('    // last\n', '')};
  const base = f => f === 'mock' ? '#[cfg(test)]\nuse mockall::automock;\n' + LIB : f.startsWith('goneAfter') || f === 'goneBeforeLast' ? EDGE : LIB;
  for (const f of Object.keys(edits)) put(`src/${f}.rs`, base(f));
  git('add', '.'); git('commit', '-qm', 'base');
  for (const [f, s] of Object.entries(edits)) { put(`src/${f}.rs`, s); await write(c, `src/${f}.rs`); }
  // Git gives a deletion the line before it (+14,0 after line 14): directly below the last line of the test code is outside it.
  assert.deepEqual(Object.values(m.state(c).targets).map(x => x.file).sort(), ['src/first.rs', 'src/goneAfterFirst.rs', 'src/goneBeforeLast.rs', 'src/goneBelow.rs']);
});

test('D2: with diff.interHunkContext, a production edit above and one below the test code are two hunks, so they do not register the file', async t => {
  const {c, put, git} = rustRepo(t, rust, true), tail = 'pub fn x() -> u32 {\n    1\n}\n';
  put('src/lib.rs', LIB + tail);
  git('add', '.'); git('commit', '-qm', 'base');
  git('config', 'diff.interHunkContext', '20');
  put('src/lib.rs', LIB.replace('a + b', 'b + a') + tail.replace('1', '2'));
  await write(c, 'src/lib.rs');
  assert.deepEqual(Object.keys(m.state(c).targets), []);
  assert.deepEqual(m.sessionFacts(c).edited, ['src/lib.rs']);
});

test('D2: a test edit registers also when Git config sets diff.external or color.ui=always', {skip: process.platform === 'win32'}, async t => {
  const {c, put, git} = rustRepo(t, rust, true), ext = path.join(c.repo, '.ext.sh');
  fs.writeFileSync(ext, '#!/bin/sh\necho changed\nexit 0\n', {mode: 0o755});
  put('src/lib.rs', LIB);
  git('add', 'Cargo.toml', 'src'); git('commit', '-qm', 'base');
  git('config', 'diff.external', ext); git('config', 'color.ui', 'always');
  put('src/lib.rs', LIB.replace('(1, 2), 3', '(2, 2), 4'));
  await write(c, 'src/lib.rs');
  assert.deepEqual(Object.values(m.state(c).targets).map(x => x.file), ['src/lib.rs']);
});

test('D2: outside Git each write to a Rust file with inline tests registers it; without inline tests it is an Edited file', async t => {
  const {c, put} = rustRepo(t);
  put('src/lib.rs', LIB);
  put('src/plain.rs', 'pub fn p() {}\n');
  await write(c, 'src/lib.rs');
  await write(c, 'src/plain.rs');
  assert.deepEqual(Object.values(m.state(c).targets).map(x => [x.file, x.tests, x.generation]), [['src/lib.rs', ['src/lib.rs'], 1]]);
  assert.deepEqual(m.sessionFacts(c).edited, ['src/lib.rs', 'src/plain.rs']);
  assert.match(m.status(c), /not mutation-tested, no test targets them: src\/plain\.rs\./);
  assert.throws(() => m.resolveTargets(c, 'src/plain.rs'), e => e.usage && /is not a test file/.test(e.message));
});

test('D8: with the default config a write to a .rs file registers nothing; with languages naming rust it registers; an opt-in language is not foreign', async t => {
  const off = rustRepo(t, {});
  for (const [f, s] of [['src/lib.rs', LIB], ['src/calc.rs', ''], ['tests/calc.rs', '#[test]\nfn t() {}']]) { off.put(f, s); await write(off.c, f); }
  assert.deepEqual([Object.keys(m.state(off.c).targets), m.sessionFacts(off.c).edited], [[], []]);
  assert.ok(!fs.existsSync(off.c.stateFile), 'a test of an opt-in language that the config does not name writes no state');
  assert.deepEqual(m.detect(off.c), {harness: 'claude', language: null, buildTool: null, runner: null, kotlinTier: null});
  const r = await m.register(off.c, 'src/lib.rs');
  assert.deepEqual([r.disabled, r.targets, r.message], [true, [], 'mutagate: language disabled by configuration; rust is opt-in: add "rust" to languages in .mutagate/config.json'], 'disabled by configuration, not an unknown language');
  const py = fixture(t, {languages: ['java']});
  py.put('calc.py'); py.put('test_calc.py');
  assert.equal((await m.register(py.c, 'test_calc.py')).message, 'mutagate: language disabled by configuration', 'a language that is not opt-in gets no hint');
  assert.equal(languages.byId('rust'), languages.PROFILES.rust);
  const on = rustRepo(t);
  for (const [f, s] of [['src/lib.rs', LIB], ['src/calc.rs', ''], ['tests/calc.rs', '#[test]\nfn t() {}']]) { on.put(f, s); await write(on.c, f); }
  assert.deepEqual(Object.values(m.state(on.c).targets).map(x => [x.file, x.tests]), [['src/lib.rs', ['src/lib.rs']], ['src/calc.rs', ['tests/calc.rs']]]);
  on.put('web/app.ts', '');
  assert.deepEqual(m.detect(on.c), {harness: 'claude', language: 'rust', buildTool: 'cargo', runner: 'cargo-mutants', kotlinTier: null}, 'rust before typescript');
  on.c.config.languages = m.DEFAULTS.languages; // a stored Target of an opt-in language that the config does not name
  assert.deepEqual(JSON.parse(m.status(on.c, true)).map(x => x.file), ['src/lib.rs', 'src/calc.rs']);
});

test('mutagate run src/foo.rs registers a Rust file with inline tests without the diff check; a file without them is a usage error', async t => {
  const {c, put, git} = rustRepo(t, rust, true);
  put('src/lib.rs', LIB);
  put('src/plain.rs', 'pub fn p() {}\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const r = await m.register(c, 'src/lib.rs'); // what `run` calls
  assert.deepEqual(r.targets.map(x => [x.file, x.tests]), [['src/lib.rs', ['src/lib.rs']]]);
  assert.deepEqual(Object.values(m.state(c).targets).map(x => x.file), ['src/lib.rs']);
  const cli = (...a) => spawnSync(process.execPath, [path.join(root, 'scripts/mutagate.mjs'), ...a, '--repo', c.repo], {env: {...scrubEnv(), CLAUDE_PLUGIN_DATA: c.root}, encoding: 'utf8'});
  const plain = cli('run', 'src/plain.rs');
  assert.deepEqual([plain.status, /src\/plain\.rs is not a test file/.test(plain.stderr)], [2, true], plain.stderr);
  const off = cli('run', 'src/lib.rs', '--json'); // the default config: disabled
  assert.deepEqual([off.status, JSON.parse(off.stdout).status], [0, 'disabled'], off.stderr);
});

test('G6: an explicit Target for a file with inline tests removes its Registration with itself only when its own Target has other tests and a usable Result with no mutant', async t => {
  const none = async () => ({raw: []}), own = async (c, runner = none) => m.runTarget(c, Object.keys(m.state(c).targets).find(k => m.state(c).targets[k].file === 'src/lib.rs'), runner);
  const {c, put} = rustRepo(t);
  put('src/lib.rs', LIB); put('src/calc.rs', 'pub fn f() -> u32 {\n    1\n}\n'); put('tests/lib.rs', '#[test]\nfn t() {}\n');
  await m.register(c, 'src/lib.rs');
  await m.register(c, 'tests/lib.rs');
  await own(c);
  await m.register(c, 'src/lib.rs', 'src/calc.rs');
  const files = () => Object.values(m.state(c).targets).map(x => [x.file, x.tests]).sort();
  assert.deepEqual(files(), [['src/calc.rs', ['src/lib.rs']], ['src/lib.rs', ['tests/lib.rs']]], 'src/lib.rs keeps the Registration of tests/lib.rs');
  await m.register(c, 'tests/lib.rs', 'src/calc.rs');
  assert.deepEqual(files(), [['src/calc.rs', ['src/lib.rs', 'tests/lib.rs']], ['src/lib.rs', ['tests/lib.rs']]], 'only the Registration of a file with itself goes');
  const {c: d, put: p2} = rustRepo(t);
  p2('src/lib.rs', LIB); p2('src/calc.rs', 'pub fn f() -> u32 {\n    1\n}\n');
  await m.register(d, 'src/lib.rs');
  const empty = async () => { throw Object.assign(Error('cargo-mutants finds no mutant in src/lib.rs'), {kind: 'unscored', noMutants: true}); }, codes = (x, k) => (({code, obligation}) => [code, obligation])(m.verdict(x, k, m.state(x).targets[k]));
  await own(d, empty);
  const key = Object.keys(m.state(d).targets).find(k => m.state(d).targets[k].file === 'src/lib.rs');
  assert.deepEqual(codes(d, key), [1, 'warn'], 'no choice yet: unscored');
  await m.register(d, 'src/lib.rs', 'src/calc.rs');
  const both = [['src/calc.rs', ['src/lib.rs']], ['src/lib.rs', ['src/lib.rs']]], seen = () => JSON.parse(m.status(d, true)).map(x => [x.file, x.tests]).sort();
  assert.deepEqual(seen(), both, 'its only test: the Registration with itself stays');
  assert.deepEqual(codes(d, key), [0, 'none'], 'its Result with no mutant passes');
  // check and status name the choice and give no advice; the Stop hook prints nothing for it.
  const text = 'src/lib.rs unscored: no mutants to test in src/lib.rs; its tests check src/calc.rs';
  assert.ok(m.status(d).split('\n').includes(text.replace(' unscored', ': unscored')), m.status(d));
  assert.ok((await m.gate(d, {runner: none})).report.split('\n').includes('mutagate: ' + text));
  const stop = await m.gate(d, {hook: true, runner: none});
  assert.ok(!stop.reason.includes('src/lib.rs') && !stop.block, stop.reason);
  await write(d, 'src/lib.rs');
  assert.deepEqual(seen(), both, 'a later write keeps the choice and the own Target');
  await m.register(d, 'src/lib.rs', 'src/lib.rs'); await own(d, empty);
  assert.deepEqual(codes(d, key), [1, 'warn'], 'the file chose itself: unscored');
  // Other tests and no Result at the choice: the Registration with itself stays, and its Result with no mutant stays unscored until --target again.
  const {c: e, put: p3} = rustRepo(t);
  p3('src/lib.rs', LIB); p3('src/calc.rs', 'pub fn f() -> u32 {\n    1\n}\n'); p3('tests/lib.rs', '#[test]\nfn t() {}\n');
  await m.register(e, 'src/lib.rs'); await m.register(e, 'tests/lib.rs'); await m.register(e, 'src/lib.rs', 'src/calc.rs'); await own(e, empty);
  assert.deepEqual(codes(e, Object.keys(m.state(e).targets).find(k => m.state(e).targets[k].file === 'src/lib.rs')), [1, 'warn'], 'other tests: unscored');
});

// The hollow flow: weak inline tests, the code made a constant, run, --target to a file with no mutant, the code back; and a facade that
// gains code. The own Target stays, its Result goes stale, and the run with mutants blocks.
test('G6: after an explicit Target, an edit that gives the file with inline tests mutants makes its own Target run again and block', async t => {
  const survivor = {file: 'src/lib.rs', line: 2, method: 'add', mutator: 'cargo-mutants:FnValue', description: 'replace add -> u32 with 0', mutation_key: '5:FnValue:0', fn_line: 1, status: 'SURVIVED'};
  for (const flow of ['hollow', 'facade']) {
    const {c, put} = rustRepo(t), tests = '#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\n';
    put('src/lib.rs', flow === 'hollow' ? 'pub const X: u32 = 1;\n' + tests : 'mod calc;\npub use calc::*;\n' + tests); put('src/calc.rs', 'pub const Y: u32 = 2;\n');
    await m.register(c, 'src/lib.rs');
    const key = Object.keys(m.state(c).targets)[0];
    await m.runTarget(c, key, async () => { throw Object.assign(Error('cargo-mutants finds no mutant in src/lib.rs'), {kind: 'unscored', noMutants: true}); });
    await m.register(c, 'src/lib.rs', 'src/calc.rs');
    put('src/lib.rs', LIB.replace('\n\n#', '\npub fn four(x: u32) -> u32 {\n    x + 4\n}\n\n#'));
    await write(c, 'src/lib.rs');
    const v = () => m.verdict(c, key, m.state(c).targets[key]);
    assert.deepEqual([v().kind, v().obligation], ['pending', 'block'], flow);
    await m.runTarget(c, key, async () => ({raw: [survivor]}));
    assert.deepEqual([v().kind, v().obligation], ['below', 'block'], flow);
  }
});

// K2: the CLI path, with no hooked write before it. A file with tests of its own that chose another Target stays its own Target.
test('G6: an explicit or stored choice of another Target keeps a file with tests of its own its own Target: register adds it, and run --sync runs both and folds their exit codes', async t => {
  const CALC = 'pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn weak() {}\n}\n', files = r => r.targets.map(x => [x.file, x.tests]);
  const repo = () => { const f = rustRepo(t); f.put('src/lib.rs', 'pub mod calc;\npub mod consts;\n'); f.put('src/calc.rs', CALC); f.put('src/consts.rs', 'pub const MAX: u32 = 10;\n'); return f; };
  const {c} = repo(), both = [['src/consts.rs', ['src/calc.rs']], ['src/calc.rs', ['src/calc.rs']]];
  assert.deepEqual(files(await m.register(c, 'src/calc.rs', 'src/consts.rs')), both, 'not yet registered: the chosen Target and the own Target');
  assert.deepEqual(Object.values(m.state(c).targets).map(x => [x.file, x.tests]), both);
  assert.deepEqual(files(await m.register(c, 'src/calc.rs')), both, 'the stored choice');
  assert.deepEqual(files(await m.register(c, 'src/calc.rs', 'src/calc.rs')), [['src/calc.rs', ['src/calc.rs']]], 'the file chose itself');
  const {c: d, put} = repo(), out = [], keys = ['CLAUDE_PLUGIN_DATA', 'MUTAGATE_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'MUTAGATE_HOOK_SESSION', 'COPILOT_AGENT_SESSION_ID', 'COPILOT_CLI', 'CLAUDE_PROJECT_DIR'], old = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => { for (const k of keys) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; });
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, {CLAUDE_PLUGIN_DATA: d.root, MUTAGATE_SESSION: d.session});
  put('.mutagate/config.json', JSON.stringify(rust));
  const survivor = {file: 'src/calc.rs', line: 2, method: 'add', mutator: 'cargo-mutants:FnValue', description: 'replace add -> u32 with 0', mutation_key: '5:FnValue:0', fn_line: 1, status: 'SURVIVED'};
  t.mock.method(m.runners(), 'cargoRunner', async (_, x) => ({raw: x.file === 'src/calc.rs' ? [survivor] : []}));
  t.mock.method(console, 'log', s => out.push(s));
  assert.equal(await m.main(['run', 'src/calc.rs', '--target', 'src/consts.rs', '--sync', '--repo', d.repo]), 1, 'the own Target is below');
  assert.match(out.join('\n'), /src\/consts\.rs unscored: no mutants to test/);
  assert.match(out.join('\n'), /src\/calc\.rs score 0\.00 \(0\/1\)/);
  out.length = 0;
  assert.equal(await m.main(['run', 'src/calc.rs', '--sync', '--repo', d.repo]), 1, 'the stored choice');
  assert.match(out.join('\n'), /src\/calc\.rs score 0\.00 \(0\/1\)/);
});

// The own Target comes from the resolution with no choice: a file outside src/ and mainRoots is no candidate for --target.
test('G6: a file with tests of its own outside the production roots stays its own Target when it chose another Target', t => {
  const {c, put} = rustRepo(t);
  put('Cargo.toml', '[package]\nname = "x"\n\n[lib]\npath = "core/lib.rs"\n');
  put('core/lib.rs', 'pub mod calc;\n#[path = "../src/consts.rs"]\npub mod consts;\n');
  put('core/calc.rs', 'pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn weak() {}\n}\n');
  put('src/consts.rs', 'pub const MAX: u32 = 10;\n');
  const files = ({targets, own}) => [...targets.map(x => [x.file, x.tests, false]), ...own.map(x => [x.file, x.tests, true])];
  assert.deepEqual(files(m.resolveTargets(c, 'core/calc.rs', 'src/consts.rs')), [['src/consts.rs', ['core/calc.rs'], false], ['core/calc.rs', ['core/calc.rs'], true]]);
  assert.deepEqual(files(m.resolveTargets(c, 'core/calc.rs')), [['core/calc.rs', ['core/calc.rs'], false]], 'no choice');
  put('src/ffi/go.mod', 'module ffi\n'); put('src/ffi/calc.rs', 'pub fn sub(a: u32, b: u32) -> u32 {\n    a - b\n}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn weak() {}\n}\n');
  assert.deepEqual(files(m.resolveTargets(c, 'src/ffi/calc.rs', 'src/consts.rs')), [['src/consts.rs', ['src/ffi/calc.rs'], false], ['src/ffi/calc.rs', ['src/ffi/calc.rs'], true]], 'unresolved with no choice (a go.mod between the file and Cargo.toml): its own choice finds it');
});

test('G6: a new choice of another Target keeps the own Target of the file as it is: no new generation, and register still gives it', async t => {
  const {c, put} = rustRepo(t);
  put('src/lib.rs', 'pub mod calc;\npub mod consts;\npub mod more;\n');
  put('src/calc.rs', 'pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn weak() {}\n}\n');
  put('src/consts.rs', 'pub const MAX: u32 = 10;\n'); put('src/more.rs', 'pub const MIN: u32 = 1;\n');
  await m.register(c, 'src/calc.rs', 'src/consts.rs');
  const own = () => Object.values(m.state(c).targets).find(x => x.file === 'src/calc.rs'), before = own().generation;
  const r = await m.register(c, 'src/calc.rs', 'src/more.rs');
  assert.deepEqual(r.targets.map(x => [x.file, x.tests]), [['src/more.rs', ['src/calc.rs']], ['src/calc.rs', ['src/calc.rs']]]);
  assert.equal(own().generation, before, 'kept as it is: a regular update would raise it, as rust readsChoice');
  assert.ok(!('own' in own()));
});

test('G6: an explicit Target keeps the Registration of a file with itself when its own Target has mutants, no Result yet, a stale Result or another unscored Result', async t => {
  const survivor = {file: 'src/lib.rs', line: 2, method: 'add', mutator: 'cargo-mutants:FnValue', description: 'replace add -> u32 with 0', mutation_key: '5:FnValue:0', fn_line: 1, status: 'SURVIVED'};
  const runners = {mutants: async () => ({raw: [survivor]}), 'no Result': null, stale: async () => ({raw: []}), 'budget': async () => { throw Object.assign(Error('mutation run budget exceeded'), {kind: 'budget'}); }};
  for (const [name, runner] of Object.entries(runners)) {
    const {c, put} = rustRepo(t);
    put('src/lib.rs', LIB); put('src/calc.rs', 'pub fn f() -> u32 {\n    1\n}\n');
    await m.register(c, 'src/lib.rs');
    const [key] = Object.keys(m.state(c).targets);
    if (runner) await m.runTarget(c, key, runner);
    if (name === 'stale') put('src/lib.rs', LIB + 'pub fn g() -> u32 {\n    2\n}\n');
    await m.register(c, 'src/lib.rs', 'src/calc.rs');
    assert.deepEqual(Object.values(m.state(c).targets).map(x => [x.file, x.tests]).sort(), [['src/calc.rs', ['src/lib.rs']], ['src/lib.rs', ['src/lib.rs']]], name);
    if (name === 'mutants') assert.equal(m.verdict(c, key, m.state(c).targets[key]).obligation, 'block', 'the weak own tests still block');
  }
});

test('G5: an Edited file that is a test of a Target or holds only test code is no file without a test', async t => {
  const {c, put} = rustRepo(t);
  put('src/calc.rs', 'pub fn f() -> u32 {\n    1\n}\n'); put('src/calc_test.rs', '#[test]\nfn t() {}\n'); put('src/only_test.rs', '#![cfg(test)]\nfn h() {}\n'); put('src/plain.rs', 'pub fn p() {}\n');
  put('src/seed_test.rs', 'fn seed() -> u32 {\n    1\n}\n#[test]\nfn t() {}\n'); // a helper: not only test code
  await m.register(c, 'src/calc_test.rs'); await m.register(c, 'src/seed_test.rs', 'src/calc.rs');
  await m.noteEdited(c, ['src/calc_test.rs', 'src/only_test.rs', 'src/seed_test.rs', 'src/plain.rs']);
  assert.deepEqual(m.status(c).split('\n').filter(l => l.includes('not mutation-tested')), ['mutagate: not mutation-tested, no test targets them: src/plain.rs. Write tests for them to gate them.']);
});

test('runTarget: a Rust file whose inline tests are gone counts as a deleted test, and its test name goes', async t => {
  const {c, put} = rustRepo(t);
  put('src/lib.rs', LIB);
  put('tests/lib.rs', '#[tokio::test]\nasync fn t() {}\n'); // a test-only file stays a test without a #[test] line
  await m.register(c, 'src/lib.rs');
  await m.register(c, 'tests/lib.rs');
  const [key] = Object.keys(m.state(c).targets), seen = [];
  assert.deepEqual(m.state(c).targets[key].tests, ['src/lib.rs', 'tests/lib.rs']);
  const runner = async (cc, tt) => { seen.push([tt.tests, tt.testNames]); return {raw: []}; };
  put('src/lib.rs', 'pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n');
  await m.runTarget(c, key, runner);
  assert.deepEqual(seen, [[['tests/lib.rs'], ['tests/lib.rs']]]);
  fs.rmSync(path.join(c.repo, 'tests/lib.rs'));
  const r = await m.runTarget(c, key, runner);
  assert.deepEqual([r.status, r.tests_deleted, seen.length], ['unscored', true, 1]);
});

test('D8: a failing Runner line that names a tests/*.rs path is agent-caused only when config.languages names rust', async t => {
  const line = '--> native/tests/smoke.rs:3:5', entry = {exe: 'python', args: [], code: 1, signal: null, output: `Building native extension\nerror[E0308]: mismatched types\n  ${line}\n`, error: ''};
  for (const [config, caused] of [[{}, false], [{languages: [...m.DEFAULTS.languages, 'rust']}, true]]) {
    const {c, put} = fixture(t, config);
    put('calc.py', ''); put('tests/test_calc.py', '');
    const [target] = (await m.register(c, 'tests/test_calc.py')).targets;
    const r = await m.runTarget(c, m.targetKey(target), async (cc, tt, dir, opts) => { fs.appendFileSync(opts.log, JSON.stringify(entry) + '\n'); throw Error('python failed (1): build of the extension failed'); });
    assert.deepEqual([r.agent_caused, r.error.includes(line)], [caused, caused], JSON.stringify(config));
    const log = path.join(c.repo, 'x.log');
    fs.writeFileSync(log, JSON.stringify(entry) + '\n');
    assert.equal(errors.agentCause('python failed (1): x', ['tests/test_calc.py'], log, f => languages.isTest(f, []), {languages: c.config.languages}), caused ? line : '');
    if (!caused) assert.equal(errors.agentCause('python failed (1): x', ['tests/test_calc.py'], log, f => languages.isTest(f, [])), '', 'with no languages: the profiles that are not opt-in');
  }
});

test('runTarget asks the inline hook only for a profile that has it: a registered test of another language that no test glob matches now stays', async t => {
  const {c, key} = await javaTarget(t), seen = [];
  c.config.testGlobs = ['**/*.none'];
  await m.runTarget(c, key, async (cc, tt) => { seen.push(tt.tests); return {raw: []}; });
  assert.deepEqual(seen, [['src/test/java/acme/FooTest.java']]);
});

test('D2: under a harness with no async hook, each write to a Rust file that is its own test schedules its Target, also once it is a Target', async t => {
  const {c, put} = rustRepo(t), spawned = [], spawn = (exe, argv) => { spawned.push(argv.at(-1)); return {on() { return this; }, unref() {}}; };
  const u = {...c, harness: 'unknown', profile: m.harness().profiles.unknown, spawn};
  put('src/lib.rs', LIB);
  await write(u, 'src/lib.rs', 'a');
  await write(u, 'src/lib.rs', 'b');
  const [key] = Object.keys(m.state(c).targets);
  assert.deepEqual([spawned, m.state(c).targets[key].generation], [[key, key], 2]);
});

test('D2 cost: the hook runs git only for a Rust file with inline tests that is not yet a Target, with rust in languages', {skip: process.platform === 'win32'}, async t => {
  const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-git-'))), log = path.join(bin, 'log'), real = spawnSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'}).stdout.trim();
  t.after(() => fs.rmSync(bin, {recursive: true, force: true}));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`, {mode: 0o755});
  const PATH = process.env.PATH;
  process.env.PATH = bin + path.delimiter + PATH;
  t.after(() => { process.env.PATH = PATH; });
  const diffs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n') : []).filter(l => /^(--no-optional-locks )?diff |--error-unmatch/.test(l)).length;
  const off = rustRepo(t, {}, true);
  off.put('src/lib.rs', LIB);
  off.put('tests/zzz.rs', '#[test]\nfn t() {}\n');
  const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  await write(off.c, 'src/lib.rs');
  await write(off.c, 'tests/zzz.rs');
  assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', before, 'rust is not in languages: no git call');
  off.put('calc.py', ''); off.put('test_calc.py', '');
  await m.register(off.c, 'test_calc.py');
  const known = fs.readFileSync(log, 'utf8');
  assert.deepEqual([await write(off.c, 'tests/zzz.rs', 'z'), await write(off.c, 'tests/zzz.rs', 'z')], [{}, {}], 'also with a Target of another language and a seen event');
  assert.equal(fs.readFileSync(log, 'utf8'), known);
  const {c, put} = rustRepo(t);
  put('src/plain.rs', 'pub fn p() {}\n');
  put('src/lib.rs', LIB);
  await write(c, 'src/plain.rs');
  assert.equal(diffs(), 0, 'no inline tests');
  await write(c, 'src/lib.rs', 'a');
  assert.equal(diffs(), 1, 'outside Git: one diff call, then it registers');
  assert.equal(Object.keys(m.state(c).targets).length, 1);
  await write(c, 'src/lib.rs', 'a');
  await write(c, 'src/lib.rs', 'b');
  assert.equal(diffs(), 1, 'a Target reruns with no diff');
  const g = rustRepo(t, rust, true);
  g.put('src/same.rs', LIB);
  g.git('add', '.'); g.git('commit', '-qm', 'base');
  await write(g.c, 'src/same.rs', 's');
  assert.equal(diffs(), 3, 'a tracked file with no change: the diff and ls-files');
  await write(g.c, 'src/same.rs', 's');
  assert.equal(diffs(), 3, 'the same event again runs no git');
  assert.deepEqual(Object.keys(m.state(g.c).targets), []);
});

test('PostToolUse cost: a TypeScript write with a Target reads the session state as often as before Rust: the early-return check and one read per updateState', async t => {
  const {c, put} = fixture(t), read = fs.readFileSync, reads = [];
  put('src/foo.ts', 'export const f = 1;\n'); put('src/foo.test.ts', "import {f} from './foo';\n");
  await m.register(c, 'src/foo.test.ts');
  t.after(() => { fs.readFileSync = read; });
  fs.readFileSync = function (p, ...a) { if (p === c.stateFile) reads.push(p); return read.call(this, p, ...a); };
  await write(c, 'src/foo.ts');
  fs.readFileSync = read;
  assert.equal(reads.length, 3);
});
