// Diff scope (ADR-0033): the run stamps the Session base record before it prepares the changed-line descriptor.
// A base record that changes during the preparation and is restored must not publish the other base's
// descriptor under the Fingerprint of the first: that would give an empty scope for a changed line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const m = await import('../scripts/mutagate.mjs');
const base = createRequire(import.meta.url)('../scripts/base.cjs');
const { fixture, source, testFile, text, mu } = await import('./diff-support.mjs');
test('a Session base record replaced and restored during descriptor preparation gives no empty scope', async t => {
  const f = fixture(t); await f.start(); await m.register(f.c, testFile); f.put(source, text.replace('>= 5', '>= 6'));
  const A = fs.readFileSync(f.baseFile, 'utf8'); f.git('add', '.'); f.git('commit', '-qm', 'later');
  const B = JSON.stringify({ ...JSON.parse(A), head: f.git('rev-parse', 'HEAD') });
  const load = base.load; let fired = 0;
  t.mock.method(base, 'load', file => { if (!fired && /scoreDescriptor/.test(new Error().stack)) { fired++; fs.writeFileSync(file, B); const r = load(file); fs.writeFileSync(file, A); return r; } return load(file); });
  const r = await m.runTarget(f.c, f.key, async () => ({ raw: [mu('SURVIVED', 3)] }));
  const stored = JSON.parse(fs.readFileSync(path.join(f.c.data, 'results', f.c.session, f.key + '.json'))).scope_descriptor;
  assert.equal(fired, 1, 'the replacement ran');
  assert.equal(stored.head, JSON.parse(A).head);
  assert.deepEqual(stored.lines, [[3, 3]]);
  assert.equal(r.status, 'below');
  assert.notEqual(r.scope_empty, true);
});
