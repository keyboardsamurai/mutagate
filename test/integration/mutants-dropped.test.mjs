// Real opt-outs after a below Result: the w2 cargo witness, its source annotation, and mutmut's pragma.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { root, scratch } from '../scratch.mjs';
const selected = process.env.MUTAGATE_FIXTURES?.split(',');
for (const [name, kind, file] of [['rust-tests-dir', 'config', 'src/calc.rs'], ['rust-tests-dir', 'annotation', 'src/calc.rs'], ['python-pip', 'pragma', 'pricing.py']]) {
  if (selected && !selected.includes(name)) continue;
  test(`${name}: session opt-out with ${kind} blocks once`, { timeout: 600000 }, t => {
    const original = path.join(root, 'test/fixtures', name), s = scratch(original, { session: 'optout-' + kind });
    t.after(() => s.rm());
    if (name === 'python-pip') s.env.VIRTUAL_ENV = path.join(root, 'test/.cache/py2');
    const expected = JSON.parse(fs.readFileSync(path.join(original, 'expected.json')));
    s.swap(expected.test, 'weak');
    const run = () => { const r = s.cli(['run', expected.test, '--sync', '--json']); assert.ok(r.stdout, r.stderr); return { code: r.status, r: JSON.parse(r.stdout) }; };
    const before = run(); assert.equal(before.code, 1); assert.equal(before.r.status, 'below');
    const count = before.r.raw.filter(m => !m.ignored).length; assert.ok(count > 0);
    if (kind === 'config') { fs.mkdirSync(path.join(s.repo, '.cargo'), { recursive: true }); fs.writeFileSync(path.join(s.repo, '.cargo/mutants.toml'), 'exclude_globs = ["src/calc.rs"]\n'); }
    else {
      const p = path.join(s.repo, file), src = fs.readFileSync(p, 'utf8');
      fs.writeFileSync(p, kind === 'annotation' ? src.replace(/^pub fn /gm, '#[cfg_attr(nope, mutants::skip)]\npub fn ') : src.replace(/^(\s*\S.*)$/gm, '$1  # pragma: no mutate'));
    }
    const after = run(); assert.equal(after.code, 1, JSON.stringify(after)); assert.equal(after.r.status, 'unscored');
    assert.match(after.r.error, new RegExp(`went from ${count} to 0`));
    const check = s.cli(['check']); assert.equal(check.status, 1); assert.match(check.stdout, /stop again/);
    const status = s.cli(['status']); assert.match(status.stdout, /mutants.*to 0/);
    const stop = () => s.cli(['hook', 'Stop'], { input: JSON.stringify({ cwd: s.repo, session_id: s.env.MUTAGATE_SESSION }) });
    const first = stop(); assert.equal(first.status, 2, first.stderr); assert.match(first.stdout + first.stderr, /mutants.*to 0/);
    assert.equal(stop().status, 0); assert.equal(s.cli(['check']).status, 0);
    assert.equal(run().code, 0, 'unchanged rerun after the one block');
    t.diagnostic(`${kind}: ${count} -> 0 mutants; run/check 1, Stop 2 then 0, check/run 0`);
  });
}
