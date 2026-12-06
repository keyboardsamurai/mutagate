import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import * as m from '../../scripts/mutagate.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),until=async f=>{for(let i=0;i<500&&!f();i++)await sleep(10);assert.ok(f());};
async function setup(t,name,rel=false,prepare=()=>{}) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-adapter-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const calls=path.join(dir,'calls.jsonl'),cli=path.join(dir,'cli.mjs');
 fs.writeFileSync(cli,`import fs from 'node:fs';const p=JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(p)+'\\n');const event=p.hook_event_name;const hold=${JSON.stringify(dir)}+'/hold-'+(process.argv.includes('--mutate')?'mutate':event);if(fs.existsSync(hold+'-skip'))fs.rmSync(hold+'-skip');else while(fs.existsSync(hold))await new Promise(r=>setTimeout(r,10));console.log(JSON.stringify(event==='PreToolUse'?{hookSpecificOutput:{permissionDecision:'deny',permissionDecisionReason:'human approval'}}:event==='Stop'?{decision:'block',reason:'score below'}:event==='SessionStart'?{systemMessage:'active'}:process.argv.includes('--mutate')?{hookSpecificOutput:{additionalContext:'async '+p.tool_input?.file_path},...(p.wake===false||String(p.tool_input?.file_path).startsWith('infra')?{}:{wake:true})}:{hookSpecificOutput:{additionalContext:'surviving mutant'}}));`);
 const source=fs.readFileSync(path.resolve(import.meta.dirname,'../../scripts/adapters',name==='pi'?'pi.ts':'opencode.js'),'utf8');assert.ok(source.split('\n').length <= (name==='pi'?61:71));assert.ok([...source.matchAll(/from ['"]([^'"]+)/g)].every(m=>m[1].startsWith('node:')));
 const adapter=path.join(dir,rel?'plugins/adapter.mjs':'adapter.mjs');fs.mkdirSync(path.dirname(adapter),{recursive:true});fs.writeFileSync(adapter,source.replace('"__MUTAGATE_CLI__"',JSON.stringify(rel?'../cli.mjs':cli)));
 prepare(dir);return {dir,calls,mod:await import(pathToFileURL(adapter).href)};
}
test('OpenCode maps arguments, blocks waivers, appends context and reprompts; an async report with wake starts a reply (noReply: false), not while the Stop gate of its session runs (#71)',async t=>{
 const {dir,calls,mod}=await setup(t,'opencode'),prompts=[],hold=e=>path.join(dir,'hold-'+e);
 let slow;const hooks=await mod.Mutagate({directory:dir,client:{session:{get:async()=>({data:{id:'s'}}),prompt:async p=>{prompts.push(p);if(p.body.parts[0].text==='score below')await slow;}}}});
 const write=file=>hooks['tool.execute.after']({tool:'write',sessionID:'s',args:{filePath:file}},{output:''}),idle=sessionID=>hooks.event({event:{type:'session.idle',properties:{sessionID}}});
 const sent=text=>prompts.filter(p=>p.body.parts[0].text===text).map(p=>({id:p.path.id,noReply:p.body.noReply}));
 const readOutput={output:'read'};await hooks['tool.execute.after']({tool:'read',sessionID:'s',args:{filePath:'foo.test.ts'}},readOutput);
 await assert.doesNotReject(hooks['tool.execute.before']({tool:'read',sessionID:'s'},{args:{filePath:'foo.test.ts'}}));
 assert.equal(readOutput.output,'read');assert.equal(fs.existsSync(calls),false);
 await assert.rejects(hooks['tool.execute.before']({tool:'write',sessionID:'s'},{args:{filePath:'.mutagate/waivers.json'}}),/human approval/);
 fs.writeFileSync(hold('mutate'),'');fs.writeFileSync(hold('Stop'),'');
 const output={output:'written'};await hooks['tool.execute.after']({tool:'write',sessionID:'s',args:{filePath:'foo.test.ts'}},output);assert.match(output.output,/surviving mutant/);
 const ended=idle('s');fs.rmSync(hold('mutate'));await until(()=>sent('async foo.test.ts').length);fs.rmSync(hold('Stop'));await ended;
 assert.deepEqual(sent('async foo.test.ts'),[{id:'s',noReply:true}]); // the gate waits for this result and blocks with it
 assert.deepEqual(sent('score below'),[{id:'s',noReply:false}]);
 await write('bar.test.ts');await until(()=>sent('async bar.test.ts').length);assert.deepEqual(sent('async bar.test.ts'),[{id:'s',noReply:false}]); // after the gate: idle, a reply starts
 await write('infra.test.ts');await until(()=>sent('async infra.test.ts').length);assert.deepEqual(sent('async infra.test.ts'),[{id:'s',noReply:true}]); // no wake (an infrastructure error): no reply, as Claude
 fs.writeFileSync(hold('Stop'),'');const other=idle('child');await write('baz.test.ts');await until(()=>sent('async baz.test.ts').length);fs.rmSync(hold('Stop'));await other;
 assert.deepEqual(sent('async baz.test.ts'),[{id:'s',noReply:false}]); // the Stop gate of another session (a subagent) does not hold back the wake
 const stops=()=>fs.readFileSync(calls,'utf8').split('"hook_event_name":"Stop"').length-1,n=stops();
 fs.writeFileSync(hold('Stop'),'');const long=idle('s');await until(()=>stops()===n+1);fs.writeFileSync(hold('Stop-skip'),'');await idle('s'); // a second Stop gate of the session starts and ends while the first one runs
 await write('qux.test.ts');await until(()=>sent('async qux.test.ts').length);fs.rmSync(hold('Stop'));await long;
 assert.deepEqual(sent('async qux.test.ts'),[{id:'s',noReply:true}]); // the end of one Stop gate does not release the wake while another gate of the session runs
 let out;slow=new Promise(r=>out=r);const k=sent('score below').length;fs.writeFileSync(hold('mutate'),'');await write('zap.test.ts');const gate=idle('s');await until(()=>sent('score below').length===k+1);
 fs.rmSync(hold('mutate'));await until(()=>sent('async zap.test.ts').length);out();await gate;
 assert.deepEqual(sent('async zap.test.ts'),[{id:'s',noReply:true}]); // the gate ended first and its block prompt is not out yet: the report still starts no reply of its own
 assert.equal(JSON.parse(fs.readFileSync(calls,'utf8').split('\n')[0]).tool_input.filePath,'.mutagate/waivers.json');
});
test('OpenCode apply_patch and patch (the patch in patchText, as OpenCode 1.18.30 sends it): the payload of the adapter registers the test file of the patch and the engine denies a patch on .mutagate/waivers.json (#81)',async t=>{
 const {dir,calls,mod}=await setup(t,'opencode'),hooks=await mod.Mutagate({directory:dir,client:{session:{get:async()=>({data:{id:'s'}}),}}}),old={...process.env},root=path.join(dir,'cache');
 t.after(()=>{for(const k of Object.keys(process.env))if(!(k in old))delete process.env[k];Object.assign(process.env,old);});
 for(const k of Object.keys(process.env))if(/^(MUTAGATE_|CLAUDE_|CODEX_|COPILOT_)/.test(k))delete process.env[k];process.env.CLAUDE_PLUGIN_DATA=root;fs.mkdirSync(path.join(root,'repos'),{recursive:true});fs.writeFileSync(path.join(root,'repos/.pruned'),'');
 const put=(f,s)=>{fs.mkdirSync(path.dirname(path.join(dir,f)),{recursive:true});fs.writeFileSync(path.join(dir,f),s);};put('src/main/java/acme/Foo.java','package acme; public class Foo { public int price(int n) { return n >= 5 ? 10 : 20; }}');put('src/test/java/acme/FooTest.java','package acme; public class FooTest {}');put('build.gradle',"plugins { id 'java' }");
 const patch=(verb,file,body)=>`*** Begin Patch\n*** ${verb} File: ${file}\n${body}\n*** End Patch`,sent=(event,session)=>fs.readFileSync(calls,'utf8').trim().split('\n').find(l=>JSON.parse(l).hook_event_name===event&&JSON.parse(l).session_id===session);
 for(const tool of ['apply_patch','patch']){
  fs.rmSync(calls,{force:true});const sessionID='s-'+tool;
  await hooks['tool.execute.after']({tool,sessionID,callID:'c',args:{patchText:patch('Update','src/test/java/acme/FooTest.java','@@\n-package acme; public class FooTest {}\n+package acme; public class FooTest { }')}},{output:''});
  const post=sent('PostToolUse',sessionID);assert.equal((await m.runHook(['hook','PostToolUse'],post,process.env)).code,0);
  assert.deepEqual(Object.values(m.state(m.context({},JSON.parse(post))).targets).map(x=>[x.target,x.tests]),[['acme.Foo',['src/test/java/acme/FooTest.java']]],tool+' registers the Target of the test file in the patch');
  await assert.rejects(hooks['tool.execute.before']({tool,sessionID,callID:'c'},{args:{patchText:patch('Add','.mutagate/waivers.json','+{}')}}),/human approval/); // the fake CLI denies every PreToolUse; the engine decides below
  const pre=await m.runHook(['hook','PreToolUse'],sent('PreToolUse',sessionID),process.env);assert.equal(pre.code,0);
  assert.equal(JSON.parse(pre.stdout).hookSpecificOutput?.permissionDecision,'deny',tool+' on waivers.json is denied');assert.match(JSON.parse(pre.stdout).hookSpecificOutput.permissionDecisionReason,/Add File: \.mutagate\/waivers\.json/);
  // OpenCode also takes a header with no space after the colon, or a tab, a CR, U+2028 or NBSP there, and trims the path
  for(const gap of ['','\t',' \r',' \u2028','\u00a0']){
   const d=JSON.parse(sent('PreToolUse',sessionID)),r=JSON.parse(post);d.tool_input.patchText=`*** Begin Patch\n*** Add File:${gap}.mutagate/waivers.json\n+{}\n*** End Patch`;r.session_id+=JSON.stringify(gap);r.tool_input.patchText=`*** Begin Patch\n*** Update File:${gap}src/test/java/acme/FooTest.java\n@@\n-a\n+b\n*** End Patch`;
   assert.equal(JSON.parse((await m.runHook(['hook','PreToolUse'],JSON.stringify(d),process.env)).stdout||'{}').hookSpecificOutput?.permissionDecision,'deny',tool+JSON.stringify(gap));
   assert.equal((await m.runHook(['hook','PostToolUse'],JSON.stringify(r),process.env)).code,0);assert.deepEqual(Object.values(m.state(m.context({},r)).targets).map(x=>x.target),['acme.Foo'],tool+JSON.stringify(gap));
  }
 }
});
test('Pi maps session and tool inputs, blocks waivers, injects reports; an async report with wake starts a turn when idle, not while the Stop gate runs (#34)',async t=>{
 const {dir,calls,mod}=await setup(t,'pi'),handlers={},messages=[],prompts=[],hold=e=>path.join(dir,'hold-'+e);
 mod.default({on:(e,f)=>handlers[e]=f,sendMessage:(...p)=>messages.push(p),sendUserMessage:(...p)=>prompts.push(p)});
 const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'pi-session'}},write=file=>handlers.tool_result({toolName:'write',input:{path:file}},ctx);
 const sent=text=>messages.filter(([m])=>m.content===text).map(([m,o])=>({display:m.display,...o}));
 await handlers.tool_result({toolName:'read',input:{path:'foo.test.ts'}},ctx);
 assert.equal(await handlers.tool_call({toolName:'read',input:{path:'foo.test.ts'}},ctx),undefined);assert.equal(fs.existsSync(calls),false);assert.deepEqual(messages,[]);
 const result=await handlers.tool_call({toolName:'write',input:{path:'.mutagate/waivers.json'}},ctx);assert.equal(result.block,true);
 await handlers.session_start({},ctx);fs.writeFileSync(hold('mutate'),'');fs.writeFileSync(hold('Stop'),'');await write('foo.test.ts');
 const ended=handlers.agent_end({},ctx);fs.rmSync(hold('mutate'));await until(()=>sent('async foo.test.ts').length);fs.rmSync(hold('Stop'));await ended;
 assert.deepEqual(sent('active'),[{display:false,deliverAs:'nextTurn',triggerTurn:false}]);assert.deepEqual(sent('surviving mutant'),[{display:false,deliverAs:'steer',triggerTurn:false}]);
 assert.deepEqual(sent('async foo.test.ts'),[{display:false,deliverAs:'steer',triggerTurn:false}]); // the gate waits for this result and blocks with it
 assert.deepEqual(prompts,[['score below',{deliverAs:'followUp'}]]); // idle: Pi starts a turn; in a turn (a user prompt) it rejects a prompt without deliverAs
 await write('bar.test.ts');await until(()=>sent('async bar.test.ts').length);assert.deepEqual(sent('async bar.test.ts'),[{display:false,deliverAs:'steer',triggerTurn:true}]); // after the gate: idle, a turn starts
 await write('infra.test.ts');await until(()=>sent('async infra.test.ts').length);assert.deepEqual(sent('async infra.test.ts'),[{display:false,deliverAs:'steer',triggerTurn:false}]); // no wake (an infrastructure error): no turn, as Claude
 assert.equal(JSON.parse(fs.readFileSync(calls,'utf8').split('\n')[0]).session_id,'pi-session');
});
test('OpenCode joins bash commands to the hook session through shell.env, skipping shells without a session',async t=>{
 const {dir,mod}=await setup(t,'opencode'),hooks=await mod.Mutagate({directory:dir,client:{session:{get:async()=>({data:{id:'s'}}),}}});
 const out={env:{KEEP:'1'}};await hooks['shell.env']({cwd:dir,sessionID:'ses_1',callID:'c'},out);assert.deepEqual(out.env,{KEEP:'1',MUTAGATE_HOOK_SESSION:'ses_1',MUTAGATE_HARNESS:'opencode'});
 const pty={env:{}};await hooks['shell.env']({cwd:dir},pty);assert.deepEqual(pty.env,{});
});
test('Pi exports the session id to its in-process bash tool at session start',async t=>{
 const {dir,mod}=await setup(t,'pi'),handlers={},old=process.env.MUTAGATE_HOOK_SESSION,oldHarness=process.env.MUTAGATE_HARNESS;t.after(()=>{if(oldHarness===undefined)delete process.env.MUTAGATE_HARNESS;else process.env.MUTAGATE_HARNESS=oldHarness;if(old===undefined)delete process.env.MUTAGATE_HOOK_SESSION;else process.env.MUTAGATE_HOOK_SESSION=old;});
 mod.default({on:(e,f)=>handlers[e]=f,sendMessage:()=>{},sendUserMessage:()=>{}});
 await handlers.session_start({},{cwd:dir,sessionManager:{getSessionId:()=>'pi-session-2'}});assert.equal(process.env.MUTAGATE_HOOK_SESSION,'pi-session-2');assert.equal(process.env.MUTAGATE_HARNESS,'pi');
});
test('OpenCode reprompts with the session model from the last assistant message and fails open',async t=>{
 const {dir,mod}=await setup(t,'opencode'),prompts=[],info=(role,extra)=>({info:{id:'m',sessionID:'s',role,...extra},parts:[]});
 const run=async messages=>{prompts.length=0;const hooks=await mod.Mutagate({directory:dir,client:{session:{get:async()=>({data:{id:'s'}}),messages,prompt:async p=>prompts.push(p)}}});await hooks.event({event:{type:'session.idle',properties:{sessionID:'s'}}});return prompts[0].body;};
 const seen=[];const body=await run(async q=>{seen.push(q);return {data:[info('assistant',{providerID:'anthropic',modelID:'old'}),info('assistant',{providerID:'openrouter',modelID:'deepseek/deepseek-v4.1-flash'}),info('user',{model:{providerID:'x',modelID:'y'}})]};});
 assert.deepEqual(body.model,{providerID:'openrouter',modelID:'deepseek/deepseek-v4.1-flash'});assert.equal(seen[0].path.id,'s');assert.equal(body.parts[0].text,'score below');
 assert.equal('model' in await run(async()=>({data:[info('user',{model:{providerID:'x',modelID:'y'}})]})),false);
 assert.equal('model' in await run(async()=>{throw new Error('down');}),false);
 assert.equal('model' in await run(async()=>({error:{name:'NotFoundError'}})),false);
});
test('adapters resolve a relative runtime path and pick Node from MUTAGATE_NODE, then .node-path, then PATH',{skip:process.platform==='win32'},async t=>{
 const old=process.env.MUTAGATE_NODE,oldSession=process.env.MUTAGATE_HOOK_SESSION,oldHarness=process.env.MUTAGATE_HARNESS;t.after(()=>{for(const [k,v] of [['MUTAGATE_NODE',old],['MUTAGATE_HOOK_SESSION',oldSession],['MUTAGATE_HARNESS',oldHarness]])if(v===undefined)delete process.env[k];else process.env[k]=v;});
 const fake=(dir,name)=>{const f=path.join(dir,name);fs.writeFileSync(f,`#!/bin/sh\ncat >/dev/null\necho '{"systemMessage":"${name}"}'\n`,{mode:0o755});return f;};
 const started=async(name,prepare)=>{delete process.env.MUTAGATE_NODE;const {dir,mod}=await setup(t,name,true,prepare),seen=[];
  if(name==='pi'){const handlers={};mod.default({on:(e,f)=>handlers[e]=f,sendMessage:m=>seen.push(m.content),sendUserMessage:()=>{}});await handlers.session_start({},{cwd:dir,sessionManager:{getSessionId:()=>'s'}});}
  else await (await mod.Mutagate({directory:dir,client:{session:{get:async()=>({data:{id:'s'}}),prompt:async p=>seen.push(p.body.parts[0].text)}}})).event({event:{type:'session.created',properties:{sessionID:'s'}}});
  return seen[0];};
 const recorded=dir=>fs.writeFileSync(path.join(dir,'.node-path'),fake(dir,'recorded')+'\n'); // next to the runtime (cli.mjs), as install writes it
 for(const name of ['opencode','pi']){
  assert.equal(await started(name,()=>{}),'active',name); // PATH node runs ../cli.mjs resolved against the adapter file
  assert.equal(await started(name,recorded),'recorded',name);
  assert.equal(await started(name,dir=>{recorded(dir);process.env.MUTAGATE_NODE=fake(dir,'env');}),'env',name);
  assert.equal(await started(name,dir=>{recorded(dir);process.env.MUTAGATE_NODE=path.join(dir,'missing');}),'recorded',name);
  assert.equal(await started(name,dir=>{process.env.MUTAGATE_NODE=path.join(dir,'missing');}),'active',name);
  assert.equal(await started(name,dir=>{recorded(dir);process.env.MUTAGATE_NODE=path.join(dir,'cli.mjs');}),'recorded',name); // exists, not executable
  assert.equal(await started(name,dir=>fs.writeFileSync(path.join(dir,'.node-path'),path.join(dir,'cli.mjs'))),'active',name);
 }
});

test('adapters keep a wake until Stop allows (#79)',async t=>{
 for(const name of ['pi','opencode']){
  const {dir,mod}=await setup(t,name,false,d=>{const f=path.join(d,'cli.mjs');fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace("{decision:'block',reason:'score below'}","{}"));});
  const prompts=[],handlers={},hold=e=>path.join(dir,'hold-'+e);let write,idle;
  if(name==='pi'){
   mod.default({on:(e,f)=>handlers[e]=f,sendMessage:(m,o)=>prompts.push({text:m.content,wake:o.triggerTurn}),sendUserMessage:(text)=>prompts.push({text,wake:true})});
   const ctx={cwd:dir,sessionManager:{getSessionId:()=> 'S'}};write=file=>handlers.tool_result({toolName:'write',input:{path:file}},ctx);idle=()=>handlers.agent_end({},ctx);
  }else{
   const h=await mod.Mutagate({directory:dir,client:{session:{get:async()=>({data:{id:'s'}}),prompt:async p=>prompts.push({text:p.body.parts[0].text,wake:!p.body.noReply})}}});
   write=file=>h['tool.execute.after']({tool:'write',sessionID:'S',args:{filePath:file}},{output:''});idle=()=>h.event({event:{type:'session.idle',properties:{sessionID:'S'}}});
  }
  fs.writeFileSync(hold('mutate'),'');fs.writeFileSync(hold('Stop'),'');await write('race.test.ts');const gate=idle();
  await until(()=>fs.readFileSync(path.join(dir,'calls.jsonl'),'utf8').includes('"hook_event_name":"Stop"'));
  fs.rmSync(hold('mutate'));await until(()=>prompts.some(p=>p.text==='async race.test.ts'));fs.rmSync(hold('Stop'));await gate;
  assert.deepEqual(prompts.filter(p=>p.text==='async race.test.ts').map(p=>p.wake),[false,true]);
  assert.equal(prompts.filter(p=>p.wake).length,1);
 }
});

test('OpenCode gives the engine cached parent ownership; child and unknown sessions receive only context (#79)',async t=>{
 const {dir,calls,mod}=await setup(t,'opencode'),prompts=[],gets=[];
 const h=await mod.Mutagate({directory:dir,client:{session:{get:async({path:{id}})=>{gets.push(id);if(id==='unknown')throw Error('offline');return {data:{id,...id==='child-resumed'?{parentID:'parent'}:{}}};},prompt:async p=>prompts.push(p)}}});
 const created=(id,parentID)=>h.event({event:{type:'session.created',properties:{info:{id,parentID}}}}),write=(sessionID,file)=>h['tool.execute.after']({tool:'write',sessionID,args:{filePath:file}},{output:''});
 await created('root');await created('child','root');
 for(const id of ['root','child','root-resumed','child-resumed','unknown'])for(let n=0;n<2;n++){const file=id+n+'.test.ts';await write(id,file);await until(()=>prompts.some(p=>p.body.parts[0].text==='async '+file));}
 assert.deepEqual(gets,['root-resumed','child-resumed','unknown']);
 const reports=prompts.filter(p=>p.body.parts[0].text.startsWith('async '));assert.equal(reports.length,10);
 for(const p of reports)assert.equal(p.body.noReply,!['root','root-resumed'].includes(p.path.id),p.path.id);
 const payloads=fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse).filter(p=>'wake' in p);assert.equal(payloads.length,10);
 for(const p of payloads)assert.equal(p.wake,['root','root-resumed'].includes(p.session_id),p.session_id);
});
test('overlapping allowed Stops release their session wake only after the last hook; another session wakes at once (#79)',async t=>{
 for(const name of ['pi','opencode']){
  const {dir,calls,mod}=await setup(t,name,false,d=>{const f=path.join(d,'cli.mjs');fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace("{decision:'block',reason:'score below'}","{}"));}),prompts=[],handlers={},hold=e=>path.join(dir,'hold-'+e);let write,idle;
  if(name==='pi'){
   mod.default({on:(e,f)=>handlers[e]=f,sendMessage:(m,o)=>prompts.push({text:m.content,wake:o.triggerTurn}),sendUserMessage:text=>prompts.push({text,wake:true})});
   const ctx=id=>({cwd:dir,sessionManager:{getSessionId:()=>id}});write=(id,file)=>handlers.tool_result({toolName:'write',input:{path:file}},ctx(id));idle=id=>handlers.agent_end({},ctx(id));
  }else{const h=await mod.Mutagate({directory:dir,client:{session:{get:async()=>({data:{id:'s'}}),prompt:async p=>prompts.push({text:p.body.parts[0].text,wake:!p.body.noReply})}}});write=(id,file)=>h['tool.execute.after']({tool:'write',sessionID:id,args:{filePath:file}},{output:''});idle=id=>h.event({event:{type:'session.idle',properties:{sessionID:id}}});}
  fs.writeFileSync(hold('Stop'),'');const long=idle('A');await until(()=>fs.existsSync(calls)&&fs.readFileSync(calls,'utf8').includes('"hook_event_name":"Stop"'));
  fs.writeFileSync(hold('Stop-skip'),'');await idle('A');await write('A','held.test.ts');await until(()=>prompts.some(p=>p.text==='async held.test.ts'));
  assert.deepEqual(prompts.filter(p=>p.text==='async held.test.ts').map(p=>p.wake),[false]);
  await write('B','other.test.ts');await until(()=>prompts.some(p=>p.text==='async other.test.ts'));assert.deepEqual(prompts.filter(p=>p.text==='async other.test.ts').map(p=>p.wake),[true]);
  fs.rmSync(hold('Stop'));await long;assert.deepEqual(prompts.filter(p=>p.text==='async held.test.ts').map(p=>p.wake),[false,true]);
 }
});

test('OpenCode bounds a hung session lookup and caches unknown ownership as context only (#79)',async t=>{
 const {dir,calls,mod}=await setup(t,'opencode'),prompts=[];let gets=0,resolve;
 const h=await mod.Mutagate({directory:dir,client:{session:{get:()=>{gets++;return new Promise(r=>resolve=r);},prompt:async p=>prompts.push(p)}}});
 const write=file=>h['tool.execute.after']({tool:'write',sessionID:'hung',args:{filePath:file}},{output:''});
 const start=Date.now();await write('one.test.ts');await write('two.test.ts');
 await until(()=>prompts.filter(p=>p.body.parts[0].text.startsWith('async ')).length===2);
 assert.equal(gets,1);assert.ok(Date.now()-start>=1900);assert.ok(Date.now()-start<4500);
 for(const p of prompts)assert.equal(p.body.noReply,true);
 resolve({data:{id:'hung'}});await write('three.test.ts');await until(()=>prompts.length===3);assert.equal(gets,1);assert.equal(prompts[2].body.noReply,true);
 const payloads=fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse).filter(p=>'wake' in p);assert.equal(payloads.length,3);assert.ok(payloads.every(p=>p.wake===false));
 await h.event({event:{type:'session.created',properties:{info:{id:'hung'}}}});await write('four.test.ts');await until(()=>prompts.some(p=>p.body.parts[0].text==='async four.test.ts'));
 assert.equal(prompts.find(p=>p.body.parts[0].text==='async four.test.ts').body.noReply,false);assert.equal(gets,1);
});
