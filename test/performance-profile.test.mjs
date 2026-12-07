import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {scrubEnv,rmTree} from './scratch.mjs';
import {replaceGuard} from './performance.mjs';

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
   if(variant==='extra-write')assert.deepEqual(guard.failures,['claude_test_edit test:0: 3 replaces > 2 allowed']);
   assert.ok(record.state_writes.every(w=>w.bytes>0&&w.same_directory&&w.temp.startsWith(w.directory+'/')));
   assert.equal(record.state_writes.at(-1).bytes,fs.statSync(path.join(states,fs.readdirSync(states).find(f=>f.endsWith('.json')))).size);
   assert.ok(record.directory_io.some(e=>e.operation==='rename'&&e.write_id===record.state_writes[0].id));
  }
 }
 assert.deepEqual(calls[1],calls[0]);
 assert.deepEqual(calls[2],calls[0]);
});
