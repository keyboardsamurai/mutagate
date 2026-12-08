import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {cases,fixture,git,start,run,counts,ids,selected,covers,snapshot,testOnly} from '../diff-integration.mjs';
const chosen=(process.env.MUTAGATE_FIXTURES||cases.map(r=>r.fixture).filter(n=>n!=='python-pip').join(',')).split(',');
for(const row of cases.filter(r=>chosen.includes(r.fixture)))test(row.fixture+' diff score uses the early commit and keeps the whole run',{timeout:1200000},t=>{
  const began=Date.now(),s=fixture(row);t.after(()=>s.rm());
  start(s,'diff');const base=JSON.parse(fs.readFileSync(s.baseFile('diff'))).head;
  fs.writeFileSync(path.join(s.repo,row.file),s.changed);git(s,'add',row.file);git(s,'commit','-qm','one production line');
  const before=snapshot(s.repo),{r:whole,code:wholeCode}=run(s,'target','target');
  assert.equal(whole.status,'below');assert.equal(wholeCode,1);assert.equal(whole.error,null);
  assert.ok(whole.score>=s.expected.weak[0]&&whole.score<=s.expected.weak[1],String(whole.score));
  for(const method of s.expected.must_report)assert.ok(whole.survivors.some(m=>m.method===method),method);
  const {r:diff,code}=run(s,'diff');
  assert.equal(JSON.parse(fs.readFileSync(s.baseFile('diff'))).head,base,'commit must not move the base');
  assert.deepEqual(counts(diff.whole_target),counts(whole));assert.equal(diff.whole_target.score,whole.score);assert.equal(diff.whole_target.status,whole.status);
  assert.deepEqual(ids([...diff.survivors,...diff.outside_scope_survivors]),ids(whole.survivors));
  assert.deepEqual(counts(diff),selected(whole.raw,s.line));
  const inScope = m => whole.raw.some(r=>r.line===m.line&&r.method===m.method&&r.mutator===m.mutator&&r.mutation_key===m.mutation_key&&covers(r,s.line));
  assert.deepEqual(ids(diff.survivors),ids(whole.survivors.filter(inScope)));
  assert.deepEqual(ids(diff.outside_scope_survivors),ids(whole.survivors.filter(m=>!inScope(m))));
  assert.ok(diff.survived>0,'changed line needs a known Survivor');
  if(['dotnet-xunit','ts-vitest'].includes(row.fixture))assert.equal(diff.outside_scope_survivors.length,0,'reported spans cover this fixture for the edit');
  else assert.ok(diff.outside_scope_survivors.length>0,'fixture needs an outside Survivor');
  assert.equal(diff.score,diff.killed/(diff.killed+diff.survived));assert.equal(diff.status,'below');assert.equal(diff.error,null);assert.equal(code,1);
  assert.equal(diff.scope,'diff');assert.equal(diff.scope_fallback,null);assert.equal(diff.scope_empty,false);
  assert.deepEqual(snapshot(s.repo),before,'mutation run changed source or build files');
  if(row.fixture==='kotlin-gradle') {
    assert.ok(diff.survivors.every(m=>m.file===row.file&&m.line===3),'Kotlin source line locations');
    // Constructs is in the same source file and has a compiler-generated lateinit guard.
    const {r:junk}=run(s,'kotlin-junk','target','acme.Constructs');
    assert.ok(junk.filtered_junk>0,'Kotlin fixture must exercise the junk filter');
    const {r:scoped}=run(s,'diff','diff','acme.Constructs');
    assert.deepEqual(counts(scoped.whole_target),counts(junk));assert.equal(scoped.filtered_junk,0);
    assert.deepEqual(snapshot(s.repo),before);
  }
  // Same production bytes, new early base, then only test code changes (including inline Rust).
  start(s,'tests-only');
  const testFile=path.join(s.repo,s.expected.test);
  fs.writeFileSync(testFile,testOnly(s));
  const testBefore=snapshot(s.repo),{r:empty,code:emptyCode}=run(s,'tests-only');
  assert.equal(empty.scope_empty,true);assert.equal(empty.status,'unscored');assert.equal(empty.score,null);assert.equal(emptyCode,0);
  assert.equal(empty.scope_fallback,null);assert.equal(empty.error,`no mutants on lines changed since the Session base commit in ${row.file}`);
  assert.deepEqual(counts(empty),Object.fromEntries(Object.keys(counts(whole)).map(k=>[k,0])));
  assert.deepEqual(counts(empty.whole_target),counts(whole));assert.deepEqual(ids(empty.outside_scope_survivors),ids(whole.survivors));
  assert.deepEqual(empty.survivors,[]);assert.deepEqual(snapshot(s.repo),testBefore);
  // Optional release comparison runs exactly these final bytes with the no-fault engine.
  if(process.env.MUTAGATE_DIFF_CONTROL) {
    const control=fixture(row,process.env.MUTAGATE_DIFF_CONTROL);try {
      fs.copyFileSync(path.join(s.repo,row.file),path.join(control.repo,row.file));
      fs.copyFileSync(testFile,path.join(control.repo,control.expected.test));
      const {r:old,code:oldCode}=run(control,'control','target');
      assert.deepEqual(counts(old),counts(whole));assert.deepEqual(ids(old.survivors),ids(whole.survivors));assert.equal(oldCode,wholeCode);
    }finally{control.rm();}
  }
  t.diagnostic(JSON.stringify({fixture:row.fixture,line:s.line,selected:counts(diff),whole:counts(whole),outside:diff.outside_scope_survivors.length,emptyCode,seconds:(Date.now()-began)/1000}));
});
