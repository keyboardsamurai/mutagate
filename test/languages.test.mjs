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
  const start = engine.indexOf('export function resolveTargets('), end = engine.indexOf('\n}\n', start);
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(engine.slice(0, start) + engine.slice(end), /java\|kt\|py/); // stage 2 removes the rest from resolveTargets
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'scripts/errors.cjs'), 'utf8'), /java\|kt\|py/);
});
