import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {cases,fixture,git,start,run,counts,ids,snapshot,testOnly} from '../../../test/diff-integration.mjs';
import {prepareDiff} from './tools.mjs';
export const diffRows = [
  ...['edit-commit-revert','dirty-start','new-file'].map(history=>({id:'java-maven/diff-'+history,fixture:'java-maven',history})),
  ...['ts-vitest','go-module','dotnet-xunit','python-uv','rust-inline','kotlin-gradle'].map(name=>({id:name+'/diff-edit-commit-revert',fixture:name,history:'edit-commit-revert',full:true}))
];
const compared = r => ({status:r.status,score:r.score,error:r.error,scope:r.scope,empty:r.scope_empty,fallback:r.scope_fallback,
  counts:counts(r),ids:ids(r.survivors),whole:r.whole_target,outside:ids(r.outside_scope_survivors)});
export function compareDiff(row,skill) {
  const spec=cases.find(r=>r.fixture===row.fixture),s=prepareDiff(fixture(spec,skill),row),id='history';
  try {
    const source=path.join(s.repo,spec.file),test=path.join(s.repo,s.expected.test);
    if(row.history==='new-file'){git(s,'rm',spec.file);git(s,'commit','-qm','base without Target');}
    if(row.history==='dirty-start')fs.writeFileSync(source,s.changed);
    start(s,id);const base=fs.readFileSync(s.baseFile(id),'utf8');
    const fresh=()=>{
      const clean=prepareDiff(fixture(spec,skill),row);try {
        fs.rmSync(path.join(clean.repo,'.git'),{recursive:true,force:true});
        fs.cpSync(path.join(s.repo,'.git'),path.join(clean.repo,'.git'),{recursive:true});
        fs.writeFileSync(path.join(clean.repo,spec.file),fs.readFileSync(source));
        if(test!==source)fs.writeFileSync(path.join(clean.repo,s.expected.test),fs.readFileSync(test));
        fs.mkdirSync(path.dirname(clean.baseFile(id)),{recursive:true});fs.writeFileSync(clean.baseFile(id),base);
        assert.deepEqual(snapshot(clean.repo),snapshot(s.repo),'clean and reused inputs must have equal bytes');
        assert.equal(fs.readFileSync(clean.baseFile(id),'utf8'),fs.readFileSync(s.baseFile(id),'utf8'),'equal Session bases');
        return run(clean,id).r;
      }finally{clean.rm();}
    };
    let last,checks=0;const observations=[];
    function check(label,{cached=false,empty=false}={}) {
      const history=run(s,id).r,clean=fresh();checks++;
      assert.equal(history.scope_empty,empty,label+' empty fact');
      if(last)assert.equal(history.started_at===last.started_at,cached,label+' reuse');
      last=history;observations.push(label+':'+history.status);
      if(!equal(compared(history),compared(clean))) {
        const again=fresh();return {state:equal(compared(clean),compared(again))?'BROKEN':'FLAKY',detail:label+' '+JSON.stringify({history:compared(history),clean:compared(clean)})};
      }
    }
    let failure;
    if(row.history==='new-file') {fs.mkdirSync(path.dirname(source),{recursive:true});fs.writeFileSync(source,s.source);failure=check('new Target');}
    else if(row.history==='dirty-start') failure=check('dirty at start');
    else {
      fs.writeFileSync(test,testOnly(s));
      failure=check('test-only',{empty:true});
    }
    if(failure)return failure;
    if(row.history!=='dirty-start') {
      fs.writeFileSync(source,test===source?testOnly(s,s.changed):s.changed);
      if(failure=check('production edit'))return failure;
    }
    git(s,'add','.');git(s,'commit','-qm','commit without changing bytes');
    if(failure=check('commit',{cached:true}))return failure;
    fs.writeFileSync(source,test===source?testOnly(s,s.source):s.source);
    if(failure=check('revert',{empty:row.history!=='new-file'}))return failure;
    return {state:'HOLDS',detail:checks+' equal source/base comparisons; '+observations.join(', ')};
  }finally{s.rm();}
}
