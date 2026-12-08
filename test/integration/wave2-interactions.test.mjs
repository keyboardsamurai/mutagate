import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {cases,fixture,git,start,run} from '../diff-integration.mjs';
import {hash} from '../../scripts/mutagate.mjs';

const selected=(process.env.MUTAGATE_FIXTURES||'java-maven,kotlin-source-set,python-pip').split(',');
if(selected.includes('java-maven'))test('Maven diff scope keeps the test module and excludes the PIT launch classpath (#116, #122, #30)',{timeout:180000},t=>{
  const row=cases.find(r=>r.fixture==='java-maven'),s=fixture(row);t.after(()=>s.rm());
  const foreign=path.join(s.repo,'other-module');fs.mkdirSync(path.join(foreign,path.dirname(row.file)),{recursive:true});
  fs.writeFileSync(path.join(foreign,'pom.xml'),'<project/>');
  fs.writeFileSync(path.join(foreign,row.file),s.source);
  git(s,'add','.');git(s,'commit','-qm','same class name in another module');
  start(s,'module-diff');fs.writeFileSync(path.join(s.repo,row.file),s.changed);
  const {r,code}=run(s,'module-diff');assert.equal(code,1);assert.equal(r.target,'acme.UserService');
  assert.equal(r.scope,'diff');assert.equal(r.scope_fallback,null);assert.ok(r.survived>0);assert.ok(r.outside_scope_survivors.length>0);
  const data=path.join(s.env.CLAUDE_PLUGIN_DATA,'repos',hash(s.repo));
  const state=JSON.parse(fs.readFileSync(path.join(data,'state',hash('module-diff')+'.json')));
  assert.deepEqual(Object.values(state.targets).map(t=>t.file),[row.file]);
  const calls=fs.readFileSync(path.join(data,'logs',hash(r.target)+'.log'),'utf8').trim().split('\n').map(JSON.parse);
  const pit=calls.filter(c=>c.args.includes('--targetTests'));assert.ok(pit.length);
  for(const call of pit)assert.equal(call.args[call.args.indexOf('--includeLaunchClasspath')+1],'false');
});

if(selected.includes('kotlin-source-set'))test('Kotlin shared source-set Targets receive a diff score on the changed production line (#32, #30)',{timeout:180000},t=>{
  const row={fixture:'kotlin-source-set',file:'src/shared/kotlin/acme/UserService.kt',from:'age >= 18',to:'age >= 19'};
  const s=fixture(row);t.after(()=>s.rm());
  start(s,'shared-diff');fs.writeFileSync(path.join(s.repo,row.file),s.changed);
  const {r,code}=run(s,'shared-diff');
  assert.equal(code,1);assert.equal(r.target,'acme.UserService');assert.equal(r.status,'below');
  assert.equal(r.scope,'diff');assert.equal(r.scope_fallback,null);assert.equal(r.scope_empty,false);
  assert.ok(Number.isFinite(r.score));assert.ok(r.survived>0);assert.ok(r.outside_scope_survivors.length>0);
  assert.ok(r.survivors.every(m=>m.file===row.file&&m.line===s.line));
  t.diagnostic(JSON.stringify({fixture:row.fixture,line:s.line,score:r.score,selected:r.survived,outside:r.outside_scope_survivors.length}));
});

if(selected.includes('python-pip'))test('Python declarations retain No mutants to test with a known diff comparison (#128, #30)',{timeout:180000},t=>{
  const row=cases.find(r=>r.fixture==='python-pip'),s=fixture(row);t.after(()=>s.rm());
  fs.writeFileSync(path.join(s.repo,row.file),'from typing import NamedTuple\nclass Point(NamedTuple):\n    x: int\n');
  fs.writeFileSync(path.join(s.repo,s.expected.test),'from pricing import Point\ndef test_point():\n    assert Point(1).x == 1\n');
  git(s,'add','.');git(s,'commit','-qm','declarations and their test');
  for(const scope of ['target','diff']) {
    const id='inventory-'+scope;start(s,id,scope);const {r,code}=run(s,id,scope);
    assert.equal(r.raw.length,0);assert.equal(r.status,'unscored');assert.equal(r.score,null);assert.equal(code,0);
    assert.equal(r.error,'no mutants to test in '+row.file);assert.notEqual(r.scope_empty,true);
    if(scope==='diff'){assert.equal(r.scope_fallback,null);assert.equal(r.whole_target.status,'unscored');}
  }
});
