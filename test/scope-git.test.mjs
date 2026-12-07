// Keep Git's diagnostics on an unexpected fallback, including on Windows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const calls = [], spawnSync = cp.spawnSync;
cp.spawnSync = (exe, args, opts) => {
  const r = spawnSync(exe, args, opts);
  if (exe === 'git') calls.push({ args, cwd: opts?.cwd, index: opts?.env?.GIT_INDEX_FILE, status: r.status, stderr: r.stderr?.toString() });
  return r;
};
syncBuiltinESMExports();
const m = await import('../scripts/mutagate.mjs');
const { fixture, source, text } = await import('./diff-support.mjs');
test('a private index compares a changed Target with the base commit', async t => {
  const f = fixture(t); await f.start(); f.put(source, text.replace('>= 5', '>= 6'));
  calls.length = 0;
  const d = m.scoreDescriptor(f.c, f.target);
  assert.deepEqual([d.kind, d.lines], ['lines', [[3, 3]]], JSON.stringify({ d, calls }, null, 2));
});
