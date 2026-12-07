import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {HOOK_BUDGETS,RUNNER_BUDGETS} from './performance-budgets.mjs';
import {selectNights,checkArtifacts,releasePerformance} from './release-performance.mjs';

const before='2026-12-08T12:00:00Z';
function fixture(){
 const runs=Array.from({length:7},(_,i)=>({databaseId:100+i,createdAt:`2026-12-0${7-i}T03:17:00Z`,attempt:1,status:'completed',conclusion:'success',event:'schedule',headBranch:'main'}));
 const artifacts=new Map(runs.map(r=>[r.databaseId,{
  'performance.json':{filesystems:{cache:{storage:'memory'}},budgets_ms:{...HOOK_BUDGETS},distribution_ms:Object.fromEntries(Object.keys(HOOK_BUDGETS).map(p=>[p,{p95:40}])),replace_guard:{pass:true}},
  'runner-performance.json':{measurements:['java-gradle','kotlin-gradle'].map(fixture=>({fixture,cold_ms:20000,warm_ms:3000,report_ms:1}))}
 }]));
 const output=[],read=(run,file)=>artifacts.get(run.databaseId)[file];
 return {runs,artifacts,output,read,hook:i=>read(runs[i],'performance.json'),check:()=>checkArtifacts(selectNights(runs,before),read,line=>output.push(line))};
}
test('release performance accepts seven nights and all fixed budgets',()=>{
 const f=fixture(),result=f.check();assert.equal(result.pass,true);assert.equal(result.rows.length,18);
 assert.deepEqual(result.rows.slice(0,12).map(r=>[r.path,r.budget_ms]),Object.entries(HOOK_BUDGETS));
 assert.deepEqual(result.rows.slice(12,15).map(r=>r.budget_ms),Object.values(RUNNER_BUDGETS));
});
test('one red night is retained and printed; four red nights fail the median',()=>{
 const f=fixture();f.hook(0).distribution_ms.copilot_drain.p95=120;f.runs[0].conclusion='failure';
 assert.equal(f.check().pass,true);assert.match(f.output.join('\n'),/2026-12-07.*100.*failure/);
 assert.match(f.output.join('\n'),/2026-12-07.*copilot_drain.*120.*RED/);
 for(let i=1;i<4;i++)f.hook(i).distribution_ms.copilot_drain.p95=120;
 const result=f.check();assert.equal(result.pass,false);assert.equal(result.rows.find(r=>r.path==='copilot_drain').median_ms,120);
});
test('release performance rejects missing nights, date gaps, and stale nights',()=>{
 const f=fixture();f.runs.pop();assert.throws(f.check,/exactly seven nights; found 6/);
 const gap=fixture();gap.runs[3].createdAt='2026-11-30T03:17:00Z';assert.throws(gap.check,/missing night 2026-12-04/);
 const stale=fixture();assert.throws(()=>selectNights(stale.runs,'2026-12-10T12:00:00Z'),/missing night before tag commit/);
});
test('release performance rejects every missing or invalid nightly hook figure with its night and path',()=>{
 for(const path of Object.keys(HOOK_BUDGETS))for(const value of [undefined,null,'40',NaN,Infinity,-1]){
  const f=fixture();f.hook(2).distribution_ms[path].p95=value;
  assert.throws(f.check,error=>error.message.includes('2026-12-05')&&error.message.includes(path)&&error.message.includes('finite'));
 }
 const f=fixture();delete f.hook(0).distribution_ms.copilot_drain;assert.throws(f.check,/2026-12-07.*copilot_drain.*finite/);
});
test('artifacts cannot omit a red path or raise a fixed budget',()=>{
 const f=fixture();for(let i=0;i<7;i++)f.hook(i).distribution_ms.copilot_drain.p95=120;
 delete f.hook(0).budgets_ms.copilot_drain;assert.throws(f.check,/2026-12-07.*copilot_drain.*budget/);
 for(let i=0;i<7;i++)f.hook(i).budgets_ms.copilot_drain=130;
 assert.throws(f.check,/2026-12-07.*copilot_drain.*80/);
 const extra=fixture();extra.hook(0).budgets_ms.extra=80;assert.throws(extra.check,/2026-12-07.*extra.*unexpected/);
});
test('release performance rejects invalid JVM figures and a missing artifact',()=>{
 for(const key of Object.keys(RUNNER_BUDGETS)){
  const f=fixture();f.read(f.runs[1],'runner-performance.json').measurements[0][key]=null;
  assert.throws(f.check,error=>error.message.includes('2026-12-06')&&error.message.includes('java-gradle.'+key));
 }
 const f=fixture();delete f.artifacts.get(102)['performance.json'];assert.throws(f.check,/2026-12-05.*performance.json/);
});
test('release performance rejects retries, incomplete jobs, disk cache and failed count guards',()=>{
 const retry=fixture();retry.runs[0].attempt=2;assert.throws(retry.check,/2026-12-07.*attempt 2.*no retry/);
 const absent=fixture();delete absent.runs[0].attempt;assert.throws(absent.check,/attempt/);
 const pending=fixture();pending.runs[0].status='in_progress';assert.throws(pending.check,/2026-12-07.*incomplete/);
 const disk=fixture();disk.hook(0).filesystems.cache.storage='disk';assert.throws(disk.check,/2026-12-07.*memory/);
 const guard=fixture();guard.hook(0).replace_guard.pass=false;assert.throws(guard.check,/2026-12-07.*replace guard/);
});
test('release performance never reads legacy or the on-disk pass',()=>{
 const f=fixture();for(let i=0;i<7;i++)for(const key of ['legacy','on_disk'])Object.defineProperty(f.hook(i),key,{get(){throw Error('must not read '+key);}});
 assert.equal(f.check().pass,true);
});
test('selection uses the latest scheduled main runs before the tag commit, including red runs',()=>{
 const f=fixture(),old={...f.runs[6],databaseId:99,createdAt:'2026-11-30T03:17:00Z'};
 const later={...f.runs[0],databaseId:200,createdAt:'2026-12-09T03:17:00Z'};
 const dispatch={...f.runs[0],databaseId:201,event:'workflow_dispatch'},branch={...f.runs[0],databaseId:202,headBranch:'perf/55-median-of-batches'};
 f.runs[0].conclusion='failure';
 assert.deepEqual(selectNights([old,later,dispatch,branch,...f.runs.toReversed()],before),f.runs);
 f.runs[0].attempt=2;assert.throws(()=>selectNights([old,...f.runs],before),/no retry/);
});
test('release command fixes workflow, branch, event and commit-date cutoff and downloads every selected run',t=>{
 const f=fixture(),calls=[];
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'release-performance-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const command=(exe,args)=>{calls.push([exe,...args]);if(exe==='git')return before;if(args[1]==='list')return JSON.stringify(f.runs);return '';};
 const result=releasePerformance('HEAD',{dir,command,read:f.read,print:()=>{}});
 assert.equal(result.pass,true);
 assert.deepEqual(calls[0],['git','show','-s','--format=%cI','HEAD^{commit}']);
 const list=calls[1];for(const [flag,value] of [['--workflow','nightly.yml'],['--branch','main'],['--event','schedule'],['--created','<'+before],['--limit','7']])assert.equal(list[list.indexOf(flag)+1],value);
 assert.ok(list.at(-1).split(',').includes('attempt'));
 assert.deepEqual(calls.slice(2).map(c=>c[3]),f.runs.map(r=>String(r.databaseId)));
});
