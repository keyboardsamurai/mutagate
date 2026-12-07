import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {createRequire} from 'node:module';
// The engine the hooks below run: a Result is fresh only for the engine file that made it (#58).
const {context,hookConfig,register,runTarget,hash,updateState,DEFAULTS}=createRequire(import.meta.url)('../scripts/mutagate-hook.cjs');
const repo=fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-perf-')),big=fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-perf-big-')),root=path.resolve(import.meta.dirname,'..');
try {
 // The installed project command: sh wrapper plus git rev-parse, as Claude and Codex run it.
 const hooks=hookConfig('claude',context({repo:root})).hooks,installed=hooks.PostToolUse[0].hooks[0].command,count=Number(process.env.MUTAGATE_PERF_COUNT||100),env={...process.env,CLAUDE_PLUGIN_DATA:path.join(repo,'.cache'),MUTAGATE_NODE:process.execPath};
 assert.equal(installed,'f="$(git rev-parse --show-toplevel)/scripts/hook" && [ -f "$f" ] && sh "$f" PostToolUse || true # mutagate');
 const distribution_ms={},samples_ms={},controls_ms={},control_distribution_ms={},sample_started_ms={},profile_pairs={},prepare_samples_ms={},spawn_samples_ms={},spawn_distribution_ms={};
 const profileDir=path.join(repo,'.cache/profiles');fs.mkdirSync(profileDir,{recursive:true});
 const summary=samples=>{const sorted=[...samples].sort((a,b)=>a-b),q=p=>sorted[Math.ceil(sorted.length*p)-1];return {p50:q(.5),p90:q(.9),p95:q(.95),p99:q(.99),max:q(1)};};
 // Each uninstrumented hook is followed by bare Node and engine --help, in that order. Both controls use no session state.
 // This adds spacing between edits. Profiled calls follow in a separate pass and never decide the budget.
 const control=args=>{const at=performance.now(),r=spawnSync(process.execPath,args,{cwd:root,env,encoding:'utf8'});if(r.status!==0)throw Error(r.stderr);return performance.now()-at;};
 const p95=(exe,args,payload=n=>({cwd:repo,session_id:'perf',harness:'claude',tool_name:'Edit',tool_input:{file_path:'production.java'},tool_use_id:String(n)}),total=count,name)=>{
  const samples=[],bare=[],help=[],starts=[],preparations=[],spawns=[];
  for(let n=0;n<total+5;n++){
   const start=performance.now(),input=JSON.stringify(payload(n)),spawnStart=performance.now(),r=spawnSync(exe,args,{cwd:root,input,env,encoding:'utf8'}),end=performance.now(),wall=end-start;
   if(r.status!==0)throw Error(r.stderr);
   const b=control(['-e','']),h=control([path.join(root,'scripts/mutagate-hook.cjs'),'--help']);
   if(n>=5){samples.push(wall);bare.push(b);help.push(h);starts.push(performance.timeOrigin+start);preparations.push(spawnStart-start);spawns.push(end-spawnStart);}
  }
  samples_ms[name]=samples;distribution_ms[name]=summary(samples);controls_ms[name]={bare,help};
  control_distribution_ms[name]={bare:summary(bare),help:summary(help)};sample_started_ms[name]=starts;
  prepare_samples_ms[name]=preparations;spawn_samples_ms[name]=spawns;spawn_distribution_ms[name]=summary(spawns);
  profile_pairs[name]=[];
  const profileEnv={...env,NODE_OPTIONS:(env.NODE_OPTIONS||'')+' --require '+JSON.stringify(path.join(root,'test/performance-profile.cjs')),MUTAGATE_PERF_TRACE:profileDir};
  for(let n=0;n<Math.min(total,100)+5;n++){
   const sample=name+':'+n,start=performance.now(),input=JSON.stringify(payload(total+5+n)),spawnStart=performance.now(),r=spawnSync(exe,args,{cwd:root,input,env:{...profileEnv,MUTAGATE_PERF_SAMPLE:sample},encoding:'utf8'}),end=performance.now(),wall=end-start;
   if(r.status!==0)throw Error(r.stderr);
   const b=control(['-e','']),h=control([path.join(root,'scripts/mutagate-hook.cjs'),'--help']);
   profile_pairs[name].push({sample,warmup:n<5,start_ms:performance.timeOrigin+start,hook_ms:wall,prepare_ms:spawnStart-start,spawn_ms:end-spawnStart,bare_ms:b,help_ms:h});
  }
  return distribution_ms[name].p95;
 };
 const runtime=p95(process.execPath,[path.join(root,'scripts/mutagate-hook.cjs'),'hook','PostToolUse'],undefined,count,'runtime'),p95_ms=p95('sh',['-c',installed],undefined,count,'installed');
 // A 15k-file Git repo (5k Java sources, 10k resources): edits must not scale with it, SessionStart and test edits list it once. Each SessionStart is a new session, so each writes its Session base (ADR-0029).
 const put=(f,s)=>{fs.mkdirSync(path.dirname(path.join(big,f)),{recursive:true});fs.writeFileSync(path.join(big,f),s);};put('pom.xml','<project/>');put('src/test/java/acme/p0/C0Test.java','package acme.p0;\npublic class C0Test {}\n');
 for(let n=0;n<5000;n++)put(`src/main/java/acme/p${n%50}/C${n}.java`,`package acme.p${n%50};\npublic class C${n} { int value() { return ${n}; } }\n`);
 for(let n=0;n<10000;n++)put(`src/main/resources/r${n%100}/f${n}.txt`,'x\n');
 for(const args of [['init','-q'],['add','-A']])if(spawnSync('git',args,{cwd:big}).status!==0)throw Error('git '+args.join(' ')+' failed');
 const large=Math.min(count,100),event=(name,input,key=name)=>p95('sh',['-c',hooks[name][0].hooks[0].command],n=>({cwd:big,session_id:'perf-big',harness:'claude',...input(n)}),large,'large_tree.'+key);
 const large_tree={files:15002,samples:large,SessionStart:event('SessionStart',n=>({source:'startup',session_id:'perf-start-'+n})),PreToolUse:event('PreToolUse',()=>({tool_name:'Edit',tool_input:{file_path:'src/main/java/acme/p1/C1.java'}})),
  test_PostToolUse:event('PostToolUse',n=>({tool_name:'Edit',tool_input:{file_path:'src/test/java/acme/p0/C0Test.java'},tool_use_id:'test-'+n}),'test_PostToolUse'),PostToolUse:event('PostToolUse',n=>({tool_name:'Edit',tool_input:{file_path:'src/main/java/acme/p1/C1.java'},tool_use_id:'edit-'+n})),
  // Copilot CLI runs the Claude project hooks; its test edit is inert (ADR-0015).
  inherited_PostToolUse:event('PostToolUse',n=>({harness:undefined,timestamp:new Date().toISOString(),tool_name:'Write',tool_input:{path:'src/test/java/acme/p0/C0Test.java'},tool_result:{result_type:'success'},tool_use_id:'copilot-'+n}),'inherited_PostToolUse'),budget_ms:80,listing_budget_ms:300};
 // Before the Copilot seed below, which registers the same class.
 const registered=fs.readdirSync(path.join(repo,'.cache/repos')).some(d=>{const dir=path.join(repo,'.cache/repos',d,'state');return fs.existsSync(dir)&&fs.readdirSync(dir).some(f=>fs.readFileSync(path.join(dir,f),'utf8').includes('"target": "acme.p0.C0"'));});assert.ok(registered,'the test edit registers acme.p0.C0');
 // Native Copilot postToolUse (ADR-0019): a test edit, which registers and spawns the detached handler; a path-less bash call with an empty outbox;
 // and a drain of one fresh report queued before each call.
 // A drain checks the result fingerprint, which hashes the target's module: the small repo carries its budget; in the 15k-file module it is reported only.
 process.env.CLAUDE_PLUGIN_DATA=env.CLAUDE_PLUGIN_DATA;
 const seed=async(dir,cls)=>{const c=context({harness:'copilot'},{cwd:dir,sessionId:'perf-copilot'}),key=hash(cls),name=cls.split('.').at(-1);await register(c,`src/test/java/${cls.replaceAll('.','/')}Test.java`);
  const r=await runTarget(c,key,async()=>({raw:[{file:name+'.java',class:cls,line:2,method:'value',mutator:'PRIMITIVE_RETURNS',description:'replaced int return with 0',status:'SURVIVED'}]}));return {c,key,run:r.started_at};};
 const copilot=(c,payload,total,name)=>p95(process.execPath,[path.join(root,'scripts/mutagate-hook.cjs'),'hook','PostToolUse','--harness','copilot'],n=>({sessionId:'perf-copilot',timestamp:Date.now(),cwd:c.repo,toolCallId:'call-'+n,...payload(n)}),total,name);
 const bash=({c,key,run},queue,total,name)=>copilot(c,n=>{if(queue){const s=JSON.parse(fs.readFileSync(c.stateFile,'utf8'));s.outbox=[{key,run,text:'mutagate: report '+n}];fs.writeFileSync(c.stateFile,JSON.stringify(s));}return {toolName:'bash',toolArgs:{command:'echo '+n}};},total,name);
 for(const [f,s] of [['pom.xml','<project/>'],['src/main/java/acme/C.java','package acme;\npublic class C { int value() { return 1; } }\n'],['src/test/java/acme/CTest.java','package acme;\npublic class CTest {}\n']]){fs.mkdirSync(path.dirname(path.join(repo,f)),{recursive:true});fs.writeFileSync(path.join(repo,f),s);}
 const small=await seed(repo,'acme.C'),large_target=await seed(big,'acme.p0.C0'),
  claude_test_edit_p95_ms=p95('sh',['-c',installed],n=>({cwd:repo,session_id:'perf-claude',harness:'claude',tool_name:'Edit',tool_input:{file_path:'src/test/java/acme/CTest.java'},tool_use_id:'test-'+n}),count,'claude_test_edit'),
  copilot_drain_p95_ms=bash(small,true,count,'copilot_drain'),
  copilot_test_edit_p95_ms=copilot(small.c,n=>({toolName:'edit',toolArgs:{path:path.join(small.c.repo,'src/test/java/acme/CTest.java'),old_str:'{}',new_str:'{ }'.repeat(n+1)}}),count,'copilot_test_edit');
 // Each edit spawned a handler that waits up to 6 s for quiet and yields to a newer event: a last event ends them with no mutation run.
 await updateState(small.c,s=>{s.events.push('perf-end');});const handlersDone=Date.now()+7000;Object.assign(large_tree,{copilot_PostToolUse:bash(large_target,false,large,'large_tree.copilot_PostToolUse'),copilot_drain_unbudgeted:bash(large_target,true,large,'large_tree.copilot_drain_unbudgeted')});
 // A write to a Rust file with inline tests that is not yet a Target runs the test-code check on each new event (git diff HEAD, and git ls-files when the diff is empty).
 // The 2,000-line file stays as committed, so each sample pays both git calls and the write stays an Edited file. After the other events, which keep their 15,002 files.
 put('.mutagate/config.json',JSON.stringify({languages:[...DEFAULTS.languages,'rust']}));put('rs/Cargo.toml','[package]\nname = "rs"\nversion = "0.1.0"\n');
 // A3: a crate with 10,000 source files; a test registration reads only the files that resolution needs, not each source file of the crate.
 for(let n=0;n<10000;n++)put(`rs/src/m${n}.rs`,`pub fn m${n}() -> u32 {\n    ${n}\n}\n`);put('rs/src/calc.rs','pub fn add(a: u32, b: u32) -> u32 {\n    a + b\n}\n');put('rs/tests/calc.rs','#[test]\nfn adds() {\n    assert_eq!(rs::calc::add(1, 2), 3);\n}\n');
 put('rs/src/lib.rs',Array.from({length:665},(_,n)=>`pub fn f${n}() -> u32 {\n    ${n}\n}\n`).join('')+'#[cfg(test)]\nmod tests {\n    #[test]\n    fn f0_is_0() {\n        assert_eq!(super::f0(), 0);\n    }\n}\n');
 for(const args of [['add','-A'],['-c','user.name=perf','-c','user.email=perf@example.invalid','-c','commit.gpgsign=false','commit','-q','--no-verify','-m','perf']])if(spawnSync('git',args,{cwd:big}).status!==0)throw Error('git '+args.join(' ')+' failed');
 large_tree.rust_PostToolUse=event('PostToolUse',n=>({tool_name:'Edit',tool_input:{file_path:'rs/src/lib.rs'},tool_use_id:'rust-'+n}),'rust_PostToolUse');
 large_tree.rust_test_PostToolUse=event('PostToolUse',n=>({tool_name:'Edit',tool_input:{file_path:'rs/tests/calc.rs'},tool_use_id:'rust-test-'+n}),'rust_test_PostToolUse');
 const states=()=>fs.readdirSync(path.join(repo,'.cache/repos')).flatMap(d=>{const dir=path.join(repo,'.cache/repos',d,'state');return fs.existsSync(dir)?fs.readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>JSON.parse(fs.readFileSync(path.join(dir,f),'utf8'))):[];}),own=()=>states().some(s=>Object.values(s.targets).some(t=>t.file==='rs/src/lib.rs'));
 assert.ok(states().some(s=>s.edited?.includes('rs/src/lib.rs'))&&!own(),'the Rust write is an Edited file: rust is on and the check found no test change');
 assert.ok(states().some(s=>Object.values(s.targets).some(t=>t.file==='rs/src/calc.rs'&&t.tests.includes('rs/tests/calc.rs'))),'the Rust test registers rs/src/calc.rs');
 // The same path registers the file when a write changes its test code, so the samples above ran the check (the Claude sync hook starts no run).
 {const f=path.join(big,'rs/src/lib.rs');fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace('assert_eq!(super::f0(), 0);','assert_eq!(super::f0(), 0, "f0");'));}spawnSync('sh',['-c',hooks.PostToolUse[0].hooks[0].command],{cwd:root,input:JSON.stringify({cwd:big,session_id:'perf-big',harness:'claude',tool_name:'Edit',tool_input:{file_path:'rs/src/lib.rs'},tool_use_id:'rust-test'}),env});
 assert.ok(own(),'a write to the inline tests registers the file');
 await new Promise(r=>setTimeout(r,Math.max(0,handlersDone-Date.now()))); // the handlers exit before the repo is removed
 const profile=fs.readdirSync(profileDir).filter(f=>f.endsWith('.json')).map(f=>JSON.parse(fs.readFileSync(path.join(profileDir,f),'utf8')));
 // The installed shell command fails open. Missing preload records or source anchors must still fail this diagnostic.
 const observed=new Map();for(const record of profile)if(record.kind==='hook'&&record.counts.engine_load===1){assert.ok(!observed.has(record.sample),'duplicate profile: '+record.sample);observed.set(record.sample,record);}
 for(const pair of Object.values(profile_pairs).flat())assert.ok(observed.has(pair.sample),'missing profile: '+pair.sample);
 console.error(JSON.stringify({distribution_ms,control_distribution_ms,spawn_distribution_ms}));
 const system={node:process.version,platform:process.platform,arch:process.arch,logical_cpus:os.cpus().length,cpu:os.cpus()[0]?.model,order:['hook','bare','help'],profile_limit:100};
 console.log(JSON.stringify({system,entrypoint:installed+' (installed hook command)',samples:count,p95_ms,runtime_entrypoint:'scripts/mutagate-hook.cjs',runtime_p95_ms:runtime,claude_test_edit_p95_ms,distribution_ms,samples_ms,controls_ms,control_distribution_ms,sample_started_ms,prepare_samples_ms,spawn_samples_ms,spawn_distribution_ms,profile_pairs,profile,copilot_test_edit_p95_ms,copilot_drain_p95_ms,budget_ms:80,tolerance_ms:80,large_tree}));
 if(p95_ms>80||claude_test_edit_p95_ms>80||copilot_test_edit_p95_ms>80||copilot_drain_p95_ms>80||[large_tree.PreToolUse,large_tree.PostToolUse,large_tree.inherited_PostToolUse,large_tree.copilot_PostToolUse].some(v=>v>large_tree.budget_ms)||[large_tree.SessionStart,large_tree.test_PostToolUse,large_tree.rust_PostToolUse,large_tree.rust_test_PostToolUse].some(v=>v>large_tree.listing_budget_ms))process.exitCode=1;
}finally{for(const dir of [repo,big])fs.rmSync(dir,{recursive:true,force:true});}
