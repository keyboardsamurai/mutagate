import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {HOOK_BUDGETS,RUNNER_BUDGETS} from './performance-budgets.mjs';
import {selectNights,checkArtifacts,releasePerformance} from './release-performance.mjs';

const before='2026-12-08T12:00:00Z';
function fixture(cutoff=before){
 const runs=Array.from({length:7},(_,i)=>({databaseId:100+i,createdAt:`2026-12-0${7-i}T03:17:00Z`,attempt:1,status:'completed',conclusion:'success',event:'schedule',headBranch:'main'}));
 const artifacts=new Map(runs.map(r=>[r.databaseId,{
  'performance.json':{filesystems:{cache:{storage:'memory'}},budgets_ms:{...HOOK_BUDGETS},distribution_ms:Object.fromEntries(Object.keys(HOOK_BUDGETS).map(p=>[p,{p95:40}])),replace_guard:{pass:true}},
  'runner-performance.json':{measurements:['java-gradle','kotlin-gradle'].map(fixture=>({fixture,cold_ms:20000,warm_ms:3000,report_ms:1}))}
 }]));
 const output=[],read=(run,file)=>artifacts.get(run.databaseId)[file];
 return {runs,artifacts,output,read,hook:i=>read(runs[i],'performance.json'),check:()=>checkArtifacts(selectNights(runs,cutoff),read,line=>output.push(line),cutoff)};
}
function assertNotes(f,result,pattern){
 assert.ok(result.notes.some(n=>pattern.test(n)),JSON.stringify(result.notes));
 assert.match(f.output[0],/^NOTE: /);
 const summary=f.output.findIndex(line=>line.startsWith('Summary: '));assert.ok(summary>0);
 for(const note of result.notes){
  assert.equal(f.output.slice(0,summary).filter(line=>line==='NOTE: '+note).length,1);
  assert.equal(f.output.slice(summary+1).filter(line=>line==='NOTE: '+note).length,1);
 }
}
test('release performance accepts seven nights and all fixed budgets',()=>{
 const f=fixture(),result=f.check();assert.equal(result.pass,true);assert.equal(result.rows.length,18);
 assert.deepEqual(result.rows.slice(0,12).map(r=>[r.path,r.budget_ms]),Object.entries(HOOK_BUDGETS));
 assert.deepEqual(result.rows.slice(12,15).map(r=>r.budget_ms),Object.values(RUNNER_BUDGETS));
 assert.deepEqual(result.notes,[]);assert.match(f.output.at(-2),/^Summary: PASS/);
});
test('one red night is retained and printed; four red nights fail the median',()=>{
 const f=fixture();f.hook(0).distribution_ms.copilot_drain.p95=120;f.runs[0].conclusion='failure';
 const first=f.check();assert.equal(first.pass,true);assertNotes(f,first,/2026-12-07.*100.*failure/);
 assert.match(f.output.join('\n'),/2026-12-07.*copilot_drain.*120.*RED/);
 for(let i=1;i<4;i++)f.hook(i).distribution_ms.copilot_drain.p95=120;
 f.output.length=0;
 const result=f.check();assert.equal(result.pass,false);assert.equal(result.rows.find(r=>r.path==='copilot_drain').median_ms,120);
 assertNotes(f,result,/2026-12-07.*failure/);assert.match(f.output.at(-3),/^Summary: FAIL/);
});
test('release performance rejects fewer than seven nights and duplicate run ids',()=>{
 const f=fixture();f.runs.pop();assert.throws(f.check,/exactly seven nights; found 6/);
 const duplicate=fixture();duplicate.runs[1].databaseId=duplicate.runs[0].databaseId;assert.throws(duplicate.check,/duplicate nightly run/);
});
test('a gap between nights is a note at the top and in the summary',()=>{
 const f=fixture();f.runs[3].createdAt='2026-11-30T03:17:00Z';
 const result=f.check();assert.equal(result.pass,true);assert.equal(result.notes.length,1);
 assertNotes(f,result,/gap between 2026-12-05.*2026-12-03.*1 missing UTC night/);
});
test('a stale latest night is a note at the top and in the summary',()=>{
 const f=fixture('2026-12-10T12:00:00Z'),result=f.check();assert.equal(result.pass,true);
 assertNotes(f,result,/older than.*2026-12-10.*2026-12-07/);
});
test('a rerun and an unknown attempt are notes without dropping their figures',()=>{
 for(const attempt of [2,undefined]){
  const f=fixture();f.runs[0].attempt=attempt;f.hook(0).distribution_ms.copilot_drain.p95=120;
  const result=f.check();assert.equal(result.pass,true);
  assertNotes(f,result,attempt===2?/2026-12-07.*rerun, attempt 2/:/2026-12-07.*attempt unknown/);
  assert.match(f.output.join('\n'),/2026-12-07.*copilot_drain.*120.*RED/);
 }
});
test('an unfinished night with readable figures is a note',()=>{
 const f=fixture();f.runs[0].status='in_progress';f.runs[0].conclusion=null;
 const result=f.check();assert.equal(result.pass,true);assertNotes(f,result,/2026-12-07.*unfinished night \(in_progress\)/);
});
test('multiple scheduled runs on one UTC night remain in the set with a note',()=>{
 const f=fixture();f.runs[0].createdAt='2026-12-06T23:17:00Z';
 const result=f.check();assert.equal(result.pass,true);assertNotes(f,result,/same UTC night.*run 100.*run 101/);
});
test('an over-budget median fails for every required hook and JVM path',()=>{
 for(const [name,budget] of Object.entries(HOOK_BUDGETS)){
  const f=fixture();for(let i=0;i<4;i++)f.hook(i).distribution_ms[name].p95=budget+1;
  const result=f.check();assert.equal(result.pass,false);assert.equal(result.rows.find(r=>r.path===name).median_ms,budget+1);
 }
 for(const name of ['java-gradle','kotlin-gradle'])for(const [key,budget] of Object.entries(RUNNER_BUDGETS)){
  const f=fixture();for(let i=0;i<4;i++)f.read(f.runs[i],'runner-performance.json').measurements.find(m=>m.fixture===name)[key]=budget+1;
  const result=f.check();assert.equal(result.pass,false);assert.equal(result.rows.find(r=>r.path===`${name}.${key}`).median_ms,budget+1);
 }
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
test('release performance rejects invalid JVM figures and missing or duplicate measurements',()=>{
 for(const name of ['java-gradle','kotlin-gradle'])for(const key of Object.keys(RUNNER_BUDGETS))for(const value of [undefined,null,'40',NaN,Infinity,-1]){
  const f=fixture();f.read(f.runs[1],'runner-performance.json').measurements.find(m=>m.fixture===name)[key]=value;
  assert.throws(f.check,error=>error.message.includes('2026-12-06')&&error.message.includes(name+'.'+key));
 }
 for(const count of [0,2]){
  const f=fixture(),runner=f.read(f.runs[1],'runner-performance.json');
  runner.measurements=Array(count).fill(runner.measurements[0]);
  assert.throws(f.check,/2026-12-06.*java-gradle.cold_ms.*expected one Runner measurement/);
 }
});
test('missing artifacts still fail an unfinished night and repeat its note in the summary',()=>{
 for(const file of ['performance.json','runner-performance.json']){
  const f=fixture();f.runs[0].status='in_progress';delete f.artifacts.get(100)[file];
  assert.throws(f.check,error=>error.message.includes('2026-12-07')&&error.message.includes(file));
  assertNotes(f,{notes:['2026-12-07T03:17:00Z (run 100): unfinished night (in_progress)']},/unfinished/);
  assert.match(f.output.at(-3),/^Summary: FAIL/);
 }
});
test('release performance rejects a disk-cache figure and notes failed or absent count guards',()=>{
 const disk=fixture();disk.hook(0).filesystems.cache.storage='disk';assert.throws(disk.check,/2026-12-07.*memory/);
 for(const guard of [{pass:false},undefined]){
  const f=fixture();f.hook(0).replace_guard=guard;
  const result=f.check();assert.equal(result.pass,true);assertNotes(f,result,/2026-12-07.*replace guard missing or failed/);
 }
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
 f.runs[0].attempt=2;f.runs[0].status='in_progress';
 assert.deepEqual(selectNights([old,...f.runs],before),f.runs);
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
test('release command prints notes before a failed download and again in its failure summary',t=>{
 const f=fixture();f.runs[0].status='in_progress';
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'release-performance-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const command=(exe,args)=>{
  if(exe==='git')return before;if(args[1]==='list')return JSON.stringify(f.runs);
  assert.match(f.output[0],/^NOTE: .*unfinished/);throw Error('artifact unavailable');
 };
 assert.throws(()=>releasePerformance('HEAD',{dir,command,read:f.read,print:line=>f.output.push(line)}),/2026-12-07.*performance.json.*download.*artifact unavailable/);
 assertNotes(f,{notes:['2026-12-07T03:17:00Z (run 100): unfinished night (in_progress)']},/unfinished/);
 assert.match(f.output.at(-3),/^Summary: FAIL/);
});
