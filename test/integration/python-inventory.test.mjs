import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {root,scratch} from '../scratch.mjs';
const modules = {
  declarations: ['from typing import NamedTuple\nclass Point(NamedTuple):\n    x: int\n    y: int\n', 'from declarations import Point\ndef test_point():\n    assert Point(1, 2).x == 1\n'],
  sentinel: ['import enum\nclass Sentinel(enum.Enum):\n    UNSET = object()\n    def __repr__(self):\n        return f"{self.__class__.__name__}.{self.name}"\n    def __reduce_ex__(self, protocol):\n        return getattr, (self.__class__, self.name)\n', 'from sentinel import Sentinel\ndef test_sentinel():\n    assert repr(Sentinel.UNSET) == "Sentinel.UNSET"\n    func, args = Sentinel.UNSET.__reduce_ex__(4)\n    assert func(*args) is Sentinel.UNSET\n'],
  unreached: ['def increment(x):\n    return x + 1\n', 'def test_unrelated():\n    assert True\n']
};
const selected = (process.env.MUTAGATE_FIXTURES || 'python-pip,python-uv').split(',');
for (const name of ['python-pip','python-uv'].filter(n => selected.includes(n))) for (const [module,[source,tests]] of Object.entries(modules)) {
  test(`${name} inventory ${module}`, {timeout:180000}, t => {
    const venv = path.join(root,'test/.cache',name === 'python-pip' ? 'py2' : 'py3');
    const s = scratch(path.join(root,'test/fixtures',name),{env:{VIRTUAL_ENV:venv,UV_PROJECT_ENVIRONMENT:venv}});
    t.after(() => s.rm());
    fs.writeFileSync(path.join(s.repo,module+'.py'),source); fs.writeFileSync(path.join(s.repo,'test_'+module+'.py'),tests);
    // A project coverage restriction must not hide unreached mutable code from the inventory.
    if (name === 'python-uv') fs.appendFileSync(path.join(s.repo,'pyproject.toml'),'\n[tool.mutmut]\nmutate_only_covered_lines = true\n');
    const py = path.join(venv,process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const baseline = spawnSync(py,['-m','pytest','-q','test_'+module+'.py'],{cwd:s.repo,env:s.env,encoding:'utf8'});
    assert.equal(baseline.status,0,baseline.stdout+baseline.stderr);
    const p = s.cli(['run','test_'+module+'.py','--target',module+'.py','--sync','--json']), r = JSON.parse(p.stdout);
    if (module === 'declarations' || module === 'sentinel' && name === 'python-uv') {
      assert.equal(r.status,'unscored',r.error); assert.match(r.error,/no mutants to test/); assert.equal(p.status,0);
      const check = s.cli(['check']); assert.equal(check.status,0,check.stdout+check.stderr);
      const stop = s.cli(['hook','Stop','--harness','claude'],{input:JSON.stringify({cwd:s.repo,session_id:'scratch',hook_event_name:'Stop'})});
      assert.equal(stop.status,0,stop.stdout+stop.stderr); assert.notEqual(JSON.parse(stop.stdout || '{}').decision,'block');
    } else {
      assert.equal(p.status,1,JSON.stringify(r)); assert.ok(r.raw.length>0);
      assert.equal(r.status,name === 'python-pip' ? 'below' : 'unscored');
    }
    t.diagnostic(`${r.status}, exit ${p.status}, ${r.raw?.length ?? 0} mutants`);
  });
}
