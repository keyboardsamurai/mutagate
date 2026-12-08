import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import {root,scratch} from './scratch.mjs';
import {packageSkill} from './package.mjs';
const harness=process.env.MUTAGATE_DRIVER_HARNESS||'claude';
if(!['claude','codex','opencode','pi','copilot'].includes(harness))throw Error('unknown harness');
// The hooks and the CLI run from a package, as users get it: mutagate-hook.cjs is its only engine file (#58).
const skill=path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-driver-skill-'))),'skill');packageSkill(skill);
const s=scratch(path.join(root,'test/fixtures/java-gradle'),{session:'driver',skill,env:{MUTAGATE_HOOK_SESSION:'driver',MUTAGATE_HARNESS:harness}}),{repo}=s,entry='mutagate-hook.cjs';
try {
 const file='src/test/java/acme/UserServiceTest.java';
 // Policy writes use each harness envelope through the packaged runtime. No edit reaches the fixture.
 for(const config of [path.join(repo,'.mutagate/config.json'),path.join(s.env.CLAUDE_PLUGIN_DATA,'config.json')]) {
  const tool=harness==='copilot'?{toolName:'edit',toolArgs:{path:config,new_str:'{"threshold":0.1}'}}:harness==='codex'?{tool_name:'apply_patch',tool_input:{command:'*** Update File: '+config}}:
   harness==='opencode'?{tool_name:'patch',tool_input:{patchText:'*** Update File: '+config}}:{tool_name:'Write',tool_input:{file_path:config,content:'{"threshold":0.1}'}};
  const r=s.cli(['hook','PreToolUse',...harness==='copilot'?['--harness','copilot']:[]],{entry,input:JSON.stringify({cwd:repo,session_id:'driver',sessionId:'driver',harness,...tool})});
  assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');const out=JSON.parse(r.stdout||'{}'),answer=out.hookSpecificOutput||out;
  assert.equal(answer.permissionDecision,harness==='claude'?'ask':'deny',harness+' config guard');assert.match(answer.permissionDecisionReason,/only the user changes the mutagate config/i);assert.match(answer.permissionDecisionReason,/improve the tests/i);
 }
 const hook=(event,tool,mutate=false)=>s.cli(['hook',event,...(mutate?['--mutate']:[])],{entry,timeout:300000,input:JSON.stringify({cwd:repo,session_id:'driver',hook_event_name:event,harness,tool_name:harness==='codex'?'apply_patch':'Write',tool_use_id:tool,tool_input:harness==='codex'?{command:'*** Update File: '+file}:{file_path:file}})});
 let native; // the Copilot native hook call
 if(harness==='copilot'){
 // Copilot (#35 AC 42): camelCase payloads through the installed bash commands, minus their `|| true`, so the exit code is the hook's: always 0, no stderr.
 // The native postToolUse spawns the background run (no --mutate); a block is one JSON object beside progress lines.
 s.env.COPILOT_HOME=path.join(s.dir,'copilot-home'); // install refuses the project scope beside a real ~/.copilot user install (#35 D5)
 assert.equal(s.cli(['install','--agent','copilot'],{entry}).status,0);
 const bash=Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(repo,'.github/hooks/mutagate.json'),'utf8')).hooks).map(([e,[h]])=>[e,h.bash.replace(' || true # mutagate','')]));
 native=(event,p)=>{const r=spawnSync('bash',['-c',bash[event]],{cwd:repo,env:s.env,encoding:'utf8',timeout:600000,input:JSON.stringify({sessionId:'driver',timestamp:Date.now(),cwd:repo,...p})}); // 600 s: the agentStop timeout T
  assert.equal(r.status,0,event);assert.equal(r.stderr,'',event);return r.stdout.split('\n').filter(Boolean).map(l=>JSON.parse(l)).filter(o=>o.type!=='progress');};
 const post=id=>native('postToolUse',{toolCallId:id,toolName:'create',toolArgs:{path:path.join(repo,file),file_text:fs.readFileSync(path.join(repo,file),'utf8')},toolResult:{resultType:'success'}}),status=()=>JSON.parse(s.cli(['status','--json'],{entry}).stdout);
 const write=async id=>{post(id);for(const end=Date.now()+300000;Date.now()<end;await new Promise(r=>setTimeout(r,1000))){const t=status();if(t.length&&t.every(x=>!x.stale&&!x.in_flight))return;}throw Error('no background run after the '+id+' write');};
 assert.match(native('sessionStart',{source:'new'})[0].additionalContext,/^mutagate \S+ active\./);
 // Overlap (#35 AC 18): agentStop while the real background PIT run holds the target lock; the gate waits for it (gateWaitSec up to G = 120 s) and blocks on its survivors.
 s.env.MUTAGATE_GATE_WAIT_SEC='120';const start=Date.now();post('weak');
 for(const end=Date.now()+120000;;await new Promise(r=>setTimeout(r,250))){const t=status();if(t.some(x=>x.in_flight))break;if(Date.now()>end||t.length&&t.every(x=>!x.stale))throw Error('no background run in flight after the weak write');}
 const block=native('agentStop',{stopReason:'end_turn',stop_hook_active:false});assert.equal(block.length,1,JSON.stringify(block));assert.equal(block[0].decision,'block');assert.match(block[0].reason,/isEligible/);
 console.log(`copilot overlap: agentStop blocked ${Math.round((Date.now()-start)/1000)} s after the weak write`);
 s.swap(file,'strong');await write('strong');
 assert.deepEqual(native('agentStop',{stopReason:'end_turn',stop_hook_active:true}),[]);
 }else{
 assert.equal(hook('SessionStart').status,0);
 const weak=hook('PostToolUse','weak',true);assert.ok([0,2].includes(weak.status),weak.stderr);
 const block=hook('Stop');assert.equal(block.status,2,block.stderr);assert.match(block.stdout,/isEligible/);
 s.swap(file,'strong');
 const strong=hook('PostToolUse','strong',true);assert.equal(strong.status,0,strong.stderr);
 assert.equal(hook('Stop').status,0);
 }
 const check=s.cli(['check'],{entry});assert.equal(check.status,0,check.stdout+check.stderr);
 // #31, ADR-0029: a new session in a Git repo; a generator (another process, no hook call) writes the weak test; the root Stop registers it, runs it inline and blocks.
 const git=(...a)=>{const r=spawnSync('git',['-c','user.name=t','-c','user.email=t@example.invalid','-c','commit.gpgsign=false',...a],{cwd:repo,encoding:'utf8'});assert.equal(r.status,0,r.stderr);};
 git('init','-q');fs.appendFileSync(path.join(repo,'.git/info/exclude'),'build/\n.gradle/\n');git('add','-A');git('commit','-qm','strong');
 const generate=()=>assert.equal(spawnSync(process.execPath,['-e',`require('fs').copyFileSync('variants/UserServiceTest.weak.java',${JSON.stringify(file)})`],{cwd:repo}).status,0);
 if(harness==='copilot'){
  const shell=(event,p)=>native(event,{sessionId:'shell',...p});
  assert.match(shell('sessionStart',{source:'new'})[0].additionalContext,/^mutagate \S+ active\./);generate();
  const block=shell('agentStop',{stopReason:'end_turn',stop_hook_active:false});assert.equal(block.length,1,JSON.stringify(block));assert.equal(block[0].decision,'block');assert.match(block[0].reason,/isEligible/);
 }else{
  const shell=event=>s.cli(['hook',event],{entry,timeout:300000,input:JSON.stringify({cwd:repo,session_id:'shell',hook_event_name:event,harness})});
  assert.equal(shell('SessionStart').status,0);generate();
  const block=shell('Stop');assert.equal(block.status,2,block.stderr);assert.match(block.stdout,/isEligible/);
 }
 // ADR-0033: an early diff session with only a weak-test edit has no production-change obligation.
 s.env.MUTAGATE_SCORE_SCOPE='diff';s.env.MUTAGATE_HOOK_SESSION='driver-diff';
 const diffHook=event=>s.cli(['hook',event],{entry,timeout:300000,input:JSON.stringify({cwd:repo,session_id:'driver-diff',hook_event_name:event,harness})});
 if(harness==='copilot') assert.match(native('sessionStart',{sessionId:'driver-diff',source:'new'})[0].additionalContext,/^mutagate \S+ active\./);
 else assert.equal(diffHook('SessionStart').status,0);
 const empty=s.cli(['run',file,'--sync','--json'],{entry});assert.equal(empty.status,0,empty.stdout+empty.stderr);
 const result=JSON.parse(empty.stdout);assert.equal(result.scope,'diff');assert.equal(result.scope_empty,true);assert.equal(result.status,'unscored');assert.equal(result.score,null);assert.ok(result.whole_target.survived>0);assert.ok(result.outside_scope_survivors.length>0);
 if(harness==='copilot') assert.deepEqual(native('agentStop',{sessionId:'driver-diff',stopReason:'end_turn',stop_hook_active:false}),[]);
 else assert.equal(diffHook('Stop').status,0);
 const diffCheck=s.cli(['check'],{entry});assert.equal(diffCheck.status,0,diffCheck.stdout+diffCheck.stderr);assert.match(diffCheck.stdout,/no mutants on lines changed since the Session base/);assert.match(diffCheck.stdout,/Whole Target:/);
 console.log('PASS '+harness+' diff: early base → weak test only → Final unscored, CLI 0 → Stop allows');
 console.log('PASS '+harness+' real scripted harness: write weak → block → write strong → allow → check; a generator writes the weak test → Stop blocks');
}finally{s.rm();fs.rmSync(path.dirname(skill),{recursive:true,force:true});}
