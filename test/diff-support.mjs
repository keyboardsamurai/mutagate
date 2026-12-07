// Shared fixtures for the diff suite and the Stop gate replays.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import * as m from '../scripts/mutagate.mjs';

export const source = 'src/main/java/acme/Foo.java', testFile = 'src/test/java/acme/FooTest.java';
export const text = 'package acme;\npublic class Foo {\n  public int price(int n) { return n >= 5 ? 10 : 20; }\n  public int other(int n) { return n + 1; }\n}\n';
export const mu = (status = 'SURVIVED', line = 3, extra = {}) => ({ file: 'Foo.java', class: 'acme.Foo', line, method: 'price', mutator: 'ConditionalsBoundaryMutator', status, ...extra });
export const counts = r => [r.killed, r.survived, r.timed_out, r.no_coverage, r.filtered_junk, r.waived, r.error_mutants];
export const meta = { started_at: '2026-12-07T00:00:00.000Z', duration_ms: 10 };
export function fixture(t, config = { scoreScope: 'diff' }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-diff-engine-'))), repo = path.join(dir, 'repo');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); fs.mkdirSync(repo);
  const put = (f, s) => { const p = path.join(repo, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
  const git = (...a) => { const r = cp.spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  put(source, text); put(testFile, 'package acme; public class FooTest {}'); put('build.gradle', "plugins { id 'java' }");
  git('init', '-q'); git('config', 'core.autocrlf', 'false'); git('add', '.'); git('commit', '-qm', 'base');
  const root = path.join(dir, 'cache'), data = path.join(root, 'repos', m.hash(repo)), session = 'test';
  const c = { repo, root, data, session, sid: session, harness: 'claude', profile: m.harness().profiles.claude, args: {}, config: { ...structuredClone(m.DEFAULTS), ...config }, errors: [], unknown: [], stateFile: path.join(data, 'state/test.json'), spawn: () => ({ on() { return this; }, unref() {} }) };
  const baseFile = path.join(data, 'base/test.json'), target = m.resolveTargets(c, testFile).targets[0], key = m.targetKey(target);
  return { c, put, git, target, key, baseFile, start: () => m.handleHook(c, {}, 'SessionStart'), record: () => m.state(c).targets[key], loaded: () => m.loadResult(c, key, m.state(c).targets[key]) };
}
