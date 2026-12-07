// PR #138 and #137: empty inventories and failing-test advice keep their meaning in both Score scopes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as m from '../scripts/mutagate.mjs';
import {fixture,testFile} from './diff-support.mjs';
import outcome from '../scripts/outcome.cjs';
const records=JSON.parse(fs.readFileSync(new URL('./recordings/python-inventory.json',import.meta.url)));
for(const scope of ['target','diff'])for(const skip of [false,true])test(`Python inventory and diff scope: ${skip?'parser-skip':'empty inventory'} in ${scope}`,{skip:process.platform==='win32'&&'fake Python executable'},async t=>{
 const f=fixture(t,{scoreScope:scope}),c=f.c;
 f.put('declarations.py','from typing import NamedTuple\nclass Point(NamedTuple):\n    x: int\n');
 f.put('test_declarations.py','from declarations import Point\ndef test_point():\n    assert Point(1).x == 1\n');
 f.git('add','.');f.git('commit','-qm','declarations');await f.start();
 const record=records.find(r=>r.version==='3.8.1'&&r.module==='declarations');assert.ok(record);assert.equal(record.raw.length,0);
 const venv=path.join(c.root,'venv'),bin=path.join(venv,'bin');fs.mkdirSync(bin,{recursive:true});
 const error=skip?'SyntaxWarning: Unsupported syntax in declarations.py (Syntax Error @ 1:1.), skipping':record.run.error;
 fs.writeFileSync(path.join(bin,'python'),`#!${process.execPath}\nconst r=${JSON.stringify({...record,run:{...record.run,error}})},a=process.argv.slice(2);if(a.includes('run')){process.stdout.write(r.run.output);process.stderr.write(r.run.error);process.exit(r.run.code);}console.log(a.some(x=>x.includes('importlib.metadata'))?r.version:JSON.stringify(r.raw));\n`,{mode:0o755});
 const old=process.env.VIRTUAL_ENV;process.env.VIRTUAL_ENV=venv;t.after(()=>old===undefined?delete process.env.VIRTUAL_ENV:process.env.VIRTUAL_ENV=old);
 const [target]=(await m.register(c,'test_declarations.py')).targets,key=m.targetKey(target),r=await m.runTarget(c,key),v=m.verdict(c,key,m.state(c).targets[key],r);
 t.diagnostic(JSON.stringify({scope,skip,status:r.status,error:r.error,scope_empty:r.scope_empty,code:v.code,obligation:v.obligation}));
 if(skip){assert.equal(r.status,'error');assert.equal(v.code,3);assert.notEqual(r.scope_empty,true);return;}
 assert.equal(r.status,'unscored');assert.equal(r.score,null);assert.equal(v.code,0);assert.equal(v.obligation,'none');assert.match(r.error,/^no mutants to test/);assert.notEqual(r.scope_empty,true);
});
for(const scope of ['target','diff'])test(`Red-baseline advice and diff scope: in ${scope}`,async t=>{
 const f=fixture(t,{scoreScope:scope});await f.start();await m.register(f.c,testFile);
 const r=await m.runTarget(f.c,f.key,async()=>{throw outcome.fail(undefined,'PIT red baseline',{located:[{line:'red baseline'}]});});
 assert.equal(r.agent_caused,true);const report=m.report(r,f.c.config);t.diagnostic(report);
 assert.ok(report.includes("If these tests pass in the project's own test command, the mutation tool could not run them as the build does; leave the tests as they are, tell the user, and see README: Runner limits."));
});
