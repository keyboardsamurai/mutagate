import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {HOOK_BUDGETS,RUNNER_BUDGETS} from './performance-budgets.mjs';

const repository='keyboardsamurai/mutagate',day=86400000;
const night=run=>`${run.createdAt} (run ${run.databaseId})`;
const requireThat=(ok,message)=>{if(!ok)throw Error(message);};
const command=(exe,args)=>execFileSync(exe,args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
function requireNights(runs){
 requireThat(runs.length===7,`need exactly seven nights; found ${runs.length}`);
 requireThat(new Set(runs.map(r=>r.databaseId)).size===7,'duplicate nightly run');
}
export function selectNights(runs,before){
 const cutoff=Date.parse(before);requireThat(Number.isFinite(cutoff),'invalid tag commit date: '+before);
 const selected=runs.filter(r=>r.event==='schedule'&&r.headBranch==='main'&&Date.parse(r.createdAt)<cutoff)
  .sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)).slice(0,7);
 requireNights(selected);
 return selected;
}
function nightNotes(runs,before){
 const notes=[],ordered=[...runs].sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt));
 const days=ordered.map(r=>Math.floor(Date.parse(r.createdAt)/day));
 if(Math.floor(Date.parse(before)/day)-days[0]>1)notes.push(`latest night is older than the day before tag commit ${before}: ${night(ordered[0])}`);
 for(let i=1;i<days.length;i++){
  if(days[i]===days[i-1])notes.push(`multiple runs on the same UTC night: ${night(ordered[i-1])} and ${night(ordered[i])}`);
  if(days[i]<days[i-1]-1)notes.push(`gap between ${night(ordered[i-1])} and ${night(ordered[i])}: ${days[i-1]-days[i]-1} missing UTC night(s)`);
 }
 for(const run of ordered){
  if(run.attempt!==1)notes.push(`${night(run)}: ${run.attempt>1?'rerun, attempt '+run.attempt:'attempt unknown'}`);
  if(run.status!=='completed')notes.push(`${night(run)}: unfinished night (${run.status})`);
  else if(run.conclusion!=='success')notes.push(`${night(run)}: night concluded ${run.conclusion}`);
 }
 return notes;
}
export function checkArtifacts(runs,read,print=console.log,before){
 const notes=nightNotes(runs,before),note=text=>{notes.push(text);print('NOTE: '+text);};
 for(const text of notes)print('NOTE: '+text);
 let result,error;
 try{
  requireNights(runs);
  result=evaluateArtifacts(runs,read,print,note);
  return {...result,notes};
 }catch(e){error=e;throw e;}
 finally{
  print(`Summary: ${error?'FAIL: '+error.message:result.pass?'PASS: all medians fit their budgets':'FAIL: a median exceeds its budget'}`);
  for(const text of notes)print('NOTE: '+text);
  print('The seven nights are guidance. The maintainer records the release decision in #60.');
 }
}
function evaluateArtifacts(runs,read,print,note){
 const hooks=[],runners=[];
 const readNight=(run,file)=>{
  try {const value=read(run,file);requireThat(value&&typeof value==='object','missing object');return value;}
  catch(error){throw Error(`${night(run)}: ${file}: ${error.message}`);}
 };
 for(const run of runs){
  const hook=readNight(run,'performance.json');
  requireThat(hook.filesystems?.cache?.storage==='memory',`${night(run)}: hook cache must use memory`);
  if(hook.replace_guard?.pass!==true)note(`${night(run)}: replace guard missing or failed`);
  for(const [name,budget] of Object.entries(HOOK_BUDGETS))requireThat(hook.budgets_ms?.[name]===budget,`${night(run)}: ${name}: expected budget ${budget} ms`);
  for(const name of Object.keys(hook.budgets_ms))requireThat(Object.hasOwn(HOOK_BUDGETS,name),`${night(run)}: ${name}: unexpected budget path`);
  hooks.push(hook);runners.push(readNight(run,'runner-performance.json'));
 }
 for(const run of runs)print(`${night(run)}: ${run.conclusion}, attempt ${run.attempt}`);
 const rows=[];
 const check=(name,budget,values)=>{
  for(let i=0;i<values.length;i++){
   const value=values[i];
   requireThat(Number.isFinite(value)&&value>=0,`${night(runs[i])}: ${name}: expected a finite nonnegative number, got ${value}`);
   print(`${night(runs[i])}: ${name} ${value} ms / ${budget} ms ${value<=budget?'PASS':'RED'}`);
  }
  const median=[...values].sort((a,b)=>a-b)[3],pass=median<=budget;
  rows.push({path:name,median_ms:median,budget_ms:budget,pass});
  print(`${name}: median ${median} ms / ${budget} ms ${pass?'PASS':'FAIL'}`);
 };
 for(const [name,budget] of Object.entries(HOOK_BUDGETS))check(name,budget,hooks.map(h=>h.distribution_ms?.[name]?.p95));
 for(const fixture of ['java-gradle','kotlin-gradle'])for(const [key,budget] of Object.entries(RUNNER_BUDGETS)){
  const values=runners.map((r,i)=>{
   const matches=Array.isArray(r.measurements)?r.measurements.filter(m=>m.fixture===fixture):[];
   requireThat(matches.length===1,`${night(runs[i])}: ${fixture}.${key}: expected one Runner measurement`);return matches[0][key];
  });
  check(`${fixture}.${key}`,budget,values);
 }
 return {rows,pass:rows.every(r=>r.pass)};
}
export function readArtifact(dir,run,file){
 const text=fs.readFileSync(path.join(dir,String(run.databaseId),file),'utf8');
 return JSON.parse(text.slice(text.indexOf('{'))); // tolerate an npm banner in older artifacts
}
export function releasePerformance(commit,{dir,command:run=command,read=(r,f)=>readArtifact(dir,r,f),print=console.log}={}){
 requireThat(typeof commit==='string'&&commit&&!commit.startsWith('-'),'usage: node test/release-performance.mjs <tag-commit>');
 const before=run('git',['show','-s','--format=%cI',commit+'^{commit}']).trim();
 const runs=JSON.parse(run('gh',['run','list','--repo',repository,'--workflow','nightly.yml','--branch','main','--event','schedule',
  '--created','<'+before,'--limit','7','--json','databaseId,createdAt,status,conclusion,attempt,event,headBranch']));
 fs.writeFileSync(path.join(dir,'runs.json'),JSON.stringify(runs,null,2)+'\n');
 const selected=selectNights(runs,before),downloaded=new Set();
 return checkArtifacts(selected,(r,file)=>{
  if(!downloaded.has(r.databaseId)){
   try{run('gh',['run','download',String(r.databaseId),'--repo',repository,'--name','performance','--dir',path.join(dir,String(r.databaseId))]);}
   catch(error){throw Error(`performance artifact download: ${error.message}`);}
   downloaded.add(r.databaseId);
  }
  return read(r,file);
 },print,before);
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
 try{
  requireThat(process.argv.length===3,'usage: node test/release-performance.mjs <tag-commit>');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-release-performance-'));console.log('Evidence: '+dir);
  if(!releasePerformance(process.argv[2],{dir}).pass)process.exitCode=1;
 }catch(error){console.error(error.message);process.exitCode=1;}
}
