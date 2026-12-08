import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {scrubEnv,rmTree} from './scratch.mjs';
import {replaceGuard,benchmark} from './performance.mjs';

test('performance profile keeps hook output and records Registration, state writes and loading',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-profile-'));t.after(()=>rmTree(dir));
 const repo=path.join(dir,'repo'),traces=path.join(dir,'traces'),root=path.resolve(import.meta.dirname,'..');
 for(const [f,text] of [['pom.xml','<project/>'],['src/main/java/acme/C.java','package acme; public class C {}'],['src/test/java/acme/CTest.java','package acme; public class CTest {}']]){
  fs.mkdirSync(path.dirname(path.join(repo,f)),{recursive:true});fs.writeFileSync(path.join(repo,f),text);
 }
 fs.mkdirSync(traces);
 const engine=path.join(root,'scripts/mutagate-hook.cjs'),preload=path.join(root,'test/performance-profile.cjs');
 const payload={cwd:repo,session_id:'profile',harness:'claude',tool_name:'Edit',tool_input:{file_path:'src/test/java/acme/CTest.java'},tool_use_id:'edit'};
 const calls=[];
 for(const variant of ['plain','observed','extra-write']){
  const profiled=variant!=='plain',cache=path.join(dir,variant);
  let entry=engine;
  if(variant==='extra-write'){
   // Negative control: the real hook in a scratch engine publishes one extra state copy.
   const scripts=path.join(dir,'scripts');fs.cpSync(path.join(root,'scripts'),scripts,{recursive:true});entry=path.join(scripts,'mutagate-hook.cjs');
   const source=fs.readFileSync(entry,'utf8'),anchor='return { seen, known };';assert.ok(source.includes(anchor));
   fs.writeFileSync(entry,source.replace(anchor,'atomic(c.stateFile, s); '+anchor));
  }
  const r=spawnSync(process.execPath,[...profiled?['--require',preload]:[],entry,'hook','PostToolUse'],{
   cwd:root,input:JSON.stringify(payload),encoding:'utf8',env:{...scrubEnv(),CLAUDE_PLUGIN_DATA:cache,MUTAGATE_PERF_TRACE:traces,MUTAGATE_PERF_SAMPLE:'test:0'}
  });
  assert.equal(r.status,0,r.stderr);calls.push({stdout:r.stdout,stderr:r.stderr});
  const repos=path.join(cache,'repos'),data=path.join(repos,fs.readdirSync(repos)[0]);
  const states=path.join(data,'state'),state=JSON.parse(fs.readFileSync(path.join(states,fs.readdirSync(states).find(f=>f.endsWith('.json'))),'utf8'));
  assert.ok(Object.values(state.targets).some(v=>v.target==='acme.C'));
  if(profiled){
   const record=JSON.parse(fs.readFileSync(path.join(traces,r.pid+'.json'),'utf8'));
   for(const name of ['engine_load','context','register','lock','state_write','handleHook']){
    assert.ok(record.counts[name]>0,name);assert.ok(record.values[name]>=0,name);
   }
   assert.equal(record.kind,'hook');assert.equal(record.sample,'test:0');
   assert.ok(record.events.some(e=>e.name==='state_write'&&e.start_ms>0));
   const writes=variant==='extra-write'?3:2;
   for(const name of ['open','writeFile','write','close'])assert.equal(record.counts['state_io.'+name],writes,name);
   assert.ok(record.counts['state_io.rename']>=writes); // Windows may retry a refused rename.
   for(const name of ['fsync.file','fsync.directory','fdatasync','readFile','read'])assert.equal(record.counts['state_io.'+name],0,name);
   assert.equal(record.state_writes.length,writes);assert.equal(record.replaces.length,writes,JSON.stringify(record.state_writes));
   const guard=replaceGuard({claude_test_edit:[{sample:'test:0',warmup:false}]},[record]);
   assert.equal(guard.pass,variant!=='extra-write');
   if(variant==='extra-write')assert.deepEqual(guard.failures,['claude_test_edit test:0: 3 replaces != 2 expected']);
   assert.ok(record.state_writes.every(w=>w.bytes>0&&w.same_directory&&w.temp.startsWith(w.directory+'/')));
   assert.equal(record.state_writes.at(-1).bytes,fs.statSync(path.join(states,fs.readdirSync(states).find(f=>f.endsWith('.json')))).size);
   assert.ok(record.directory_io.some(e=>e.operation==='rename'&&e.write_id===record.state_writes[0].id));
  }
 }
 assert.deepEqual(calls[1],calls[0]);
 assert.deepEqual(calls[2],calls[0]);
});

test('performance guard rejects a real hook that failed open before its state writes',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-profile-fail-'));t.after(()=>rmTree(dir));
 const root=path.resolve(import.meta.dirname,'..'),scripts=path.join(dir,'scripts'),traces=path.join(dir,'traces');
 fs.cpSync(path.join(root,'scripts'),scripts,{recursive:true});fs.mkdirSync(traces);
 const engine=path.join(scripts,'mutagate-hook.cjs'),source=fs.readFileSync(engine,'utf8'),anchor='async function handleHook(c, p, event, raw = p) {';
 assert.ok(source.includes(anchor));fs.writeFileSync(engine,source.replace(anchor,anchor+' throw Error("profile fail-open witness");'));
 const r=spawnSync(process.execPath,['--require',path.join(root,'test/performance-profile.cjs'),engine,'hook','PostToolUse'],{
  cwd:root,input:JSON.stringify({cwd:dir,harness:'claude',session_id:'profile',tool_name:'Edit',tool_input:{file_path:'CTest.java'}}),encoding:'utf8',
  env:{...scrubEnv(),CLAUDE_PLUGIN_DATA:path.join(dir,'cache'),MUTAGATE_PERF_TRACE:traces,MUTAGATE_PERF_SAMPLE:'fail:0'}
 });
 assert.equal(r.status,0);assert.match(r.stderr,/profile fail-open witness/);
 const record=JSON.parse(fs.readFileSync(path.join(traces,r.pid+'.json'),'utf8'));
 const guard=replaceGuard({claude_test_edit:[{sample:'fail:0',warmup:false}]},[record]);
 assert.equal(guard.pass,false);assert.deepEqual(guard.failures,['claude_test_edit fail:0: 0 replaces != 2 expected']);
});

test('benchmark saves gated figures before a disk profile failure and keeps its reason',async()=>{
 const gated={distribution_ms:{copilot_drain:{p95:45}},failures:[]},saved=[];
 const result=await benchmark({save:r=>saved.push(structuredClone(r)),measurePass:async({profiled})=>{
  if(!profiled)return gated;
  assert.equal(saved.length,1);assert.deepEqual(saved[0].distribution_ms,gated.distribution_ms);
  assert.equal(saved[0].replace_guard.pass,false);throw Error('missing source anchor');
 }});
 assert.equal(saved.length,2);assert.deepEqual(result.distribution_ms,gated.distribution_ms);
 assert.deepEqual(result.failures,['on-disk profile: missing source anchor']);assert.equal(result.replace_guard.pass,false);
});

test('benchmark publishes the count guard separately from on-disk times and retains nightly failures',async()=>{
 const gated={failures:['copilot_drain: p95 120 ms > 80 ms']},on_disk={replace_guard:{pass:true,failures:[]},distribution_ms:{copilot_drain:{p95:500}}};
 const result=await benchmark({measurePass:async({profiled})=>profiled?on_disk:gated});
 assert.deepEqual(result.failures,gated.failures);assert.equal(result.replace_guard.pass,true);assert.equal(result.on_disk_error,undefined);
});
