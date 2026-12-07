import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {scratch, root} from './scratch.mjs';
import * as m from '../scripts/mutagate.mjs';
const records = JSON.parse(fs.readFileSync(new URL('./recordings/python-inventory.json', import.meta.url)));
// Real mutmut 2.5.1 / 3.5.0 / 3.8.1 stdout and bridge rows. Only the executable is replaced;
// the Runner, Result publication and gate use the same path as a real run.
for (const record of [...records, {version:'3.8.1',module:'failure',run:{code:1,output:'generation failed',error:''},raw:[]},
  {version:'3.8.1',module:'failure',run:{code:2,output:'could not find any test case for any mutant',error:''},raw:[]},
  {version:'3.8.1',module:'failure',run:{code:1,output:'Stopping early, because we could not find any test case for any mutant.',error:'mutmut/__main__.py:119: SyntaxWarning: Unsupported syntax in pricing.py (Syntax Error @ 1:1.), skipping'},raw:[]},
  {version:'2.5.1',module:'failure',run:{code:1,output:'could not find any test case for any mutant',error:''},raw:[]}]) {
  test(`Python inventory ${record.version} ${record.module}`, {skip: process.platform === 'win32' && 'fake Python executable'}, async t => {
    const s = scratch(path.join(root, 'test/fixtures/python-pip'));
    t.after(() => s.rm());
    const bin = path.join(s.dir, 'venv/bin'); fs.mkdirSync(bin, {recursive:true});
    fs.writeFileSync(path.join(bin, 'python'), `#!${process.execPath}\nconst r=${JSON.stringify(record)},args=process.argv.slice(2);\nif(args.includes('run')){process.stdout.write(r.run.output);process.stderr.write(r.run.error);process.exit(r.run.code);}\nconsole.log(args.some(a=>a.includes('importlib.metadata'))?r.version:JSON.stringify(r.raw));\n`, {mode:0o755});
    const old = process.env.VIRTUAL_ENV; process.env.VIRTUAL_ENV = path.dirname(bin);
    t.after(() => old === undefined ? delete process.env.VIRTUAL_ENV : process.env.VIRTUAL_ENV = old);
    const data = path.join(s.dir, 'data'), c = {repo:s.repo,root:s.dir,data,stateFile:path.join(data,'state.json'),session:'inventory',sid:'inventory',
      config:structuredClone(m.DEFAULTS),harness:'claude',profile:m.harness().profiles.claude,args:{},errors:[]};
    const [target] = (await m.register(c, 'test_pricing.py')).targets, key = m.targetKey(target);
    const r = await m.runTarget(c,key), v = m.verdict(c,key,m.state(c).targets[key],r);
    if (record.module === 'failure') {
      assert.equal(r.status,'error'); assert.match(r.error,/mutmut failed/); assert.equal(v.code,3);
    } else if (!record.raw.length) {
      assert.equal(r.status,'unscored',r.error); assert.match(r.error,/no mutants to test/);
      assert.deepEqual([v.kind,v.code,v.obligation],['unscored',0,'none']);
      const g = await m.gate(c,{hook:true}); assert.equal(g.block,false);
    } else {
      assert.deepEqual(r.raw.map(x=>x.status),record.raw.map(x=>x.status));
      assert.equal(v.code,1); assert.notEqual(v.obligation,'none');
      assert.equal(r.status,record.version.startsWith('2.')?'below':'unscored');
    }
  });
}
