import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {pathToFileURL} from 'node:url';
import * as m from '../../scripts/mutagate.mjs';
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const until = async f => { for (let i=0;i<500 && !f();i++) await sleep(10); assert.ok(f(), 'condition did not arrive'); };
export function latch() { let release; const promise=new Promise(r=>release=r); return {promise,release}; }
// Only the process boundary is replaced. Payloads, async handler, Result publication and Stop use the real engine.
export async function fixture(t, name, config={}) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-wake-'))), contexts=new Map(), calls=[], messages=[], errors=[], tasks=new Set(), busy=new Set();
  const put=(f,s)=>{fs.mkdirSync(path.dirname(path.join(dir,f)),{recursive:true});fs.writeFileSync(path.join(dir,f),s);};
  put('build.gradle',"plugins { id 'java' }");
  for (const cls of ['Foo','Bar']) { put(`src/main/java/acme/${cls}.java`,`package acme; public class ${cls} {}`); put(`src/test/java/acme/${cls}Test.java`,`package acme; public class ${cls}Test {}`); }
  const context=id=>{if(!contexts.has(id)){const root=path.join(dir,'cache'),data=path.join(root,'repos',m.hash(dir));contexts.set(id,{repo:dir,root,data,session:m.hash(id),sid:id,harness:name,profile:m.harness().profiles[name],args:{},config:{...structuredClone(m.DEFAULTS),gateWaitSec:2,...config},errors:[],stateFile:path.join(data,'state',m.hash(id)+'.json')});}return contexts.get(id);};
  const f={dir,calls,messages,errors,context,put,cleanup:[],sessionId:id=>id,before:async()=>{},after:async()=>{},lookup:async id=>({data:{id}}),model:async()=>({data:[]}),onPrompt:async()=>{},runner:async(c,target)=>({raw:[{file:target.file,class:target.target,line:1,method:'price',mutator:'CONDITIONALS_BOUNDARY',description:'changed conditional boundary',status:'SURVIVED'}]})};
  const originalRunner=m.runners().pit;m.runners().pit=(...a)=>f.runner(...a);
  const key='mutagate-spawn-'+dir;
  globalThis[key]=(_node,args)=>{
    const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr={resume(){}};child.stdin=new EventEmitter();
    child.stdin.end=input=>{
      const p=JSON.parse(input),event=args[2],mutate=args.includes('--mutate'),entry={event,mutate,p};calls.push(entry);
      const task=(async()=>{
        await f.before(entry);
        const c={...context(p.session_id),args:{mutate},runner:(...a)=>f.runner(...a)};
        const intent=await m.handleHook(c,p,event),answer=c.profile.write(intent,event);entry.answer=answer;
        // Skip the six-second quiet wait in the adapter's following async handler.
        if(event==='PostToolUse'&&!mutate) await m.updateState(c,s=>{s.editedAt=0;});
        await f.after(entry);child.stdout.emit('data',answer.stdout);child.emit('close',answer.code);
      })().catch(e=>{errors.push(e);child.emit('error',e);}).finally(()=>tasks.delete(task));tasks.add(task);
    };return child;
  };
  const source=fs.readFileSync(path.resolve(import.meta.dirname,'../../scripts/adapters',name==='pi'?'pi.ts':'opencode.js'),'utf8');
  put('adapter.mjs',source.replace("import { spawn } from 'node:child_process';",`const spawn = globalThis[${JSON.stringify(key)}];`));
  const mod=await import(pathToFileURL(path.join(dir,'adapter.mjs')));
  const ctx=id=>({cwd:dir,sessionManager:{getSessionId:()=>f.sessionId(id)},isIdle:()=>!busy.has(id)});
  let current='s', serial=0;
  if(name==='pi'){
    const handlers={};mod.default({on:(e,fn)=>handlers[e]=fn,sendMessage:(msg,opts)=>messages.push({id:current,text:msg.content,turn:opts.triggerTurn,opts}),sendUserMessage:(text,opts)=>messages.push({id:current,text,turn:true,opts})});
    f.write=(id='s',cls='Foo')=>{current=id;return handlers.tool_result({toolName:'write',input:{path:`src/test/java/acme/${cls}Test.java`,content:String(++serial)}},ctx(id));};
    f.stop=(id='s')=>{current=id;return handlers.agent_end({},ctx(id));};
    f.start=(id='s')=>{current=id;busy.add(id);return handlers.agent_start?.({},ctx(id));};
    f.status=async(id,status)=>{status==='idle'?busy.delete(id):busy.add(id);};
  }else{
    const hooks=await mod.Mutagate({directory:dir,client:{session:{get:({path:{id}})=>f.lookup(id),messages:({path:{id}})=>f.model(id),prompt:async p=>{messages.push({id:p.path.id,text:p.body.parts[0].text,turn:!p.body.noReply});await f.onPrompt(p);}}}});
    f.write=(id='s',cls='Foo')=>hooks['tool.execute.after']({tool:'write',sessionID:id,args:{filePath:`src/test/java/acme/${cls}Test.java`,content:String(++serial)}},{output:''});
    f.event=(type,properties)=>hooks.event({event:{type,properties}});
    f.stop=(id='s')=>f.event('session.idle',{sessionID:id});
    f.status=(id,type)=>f.event('session.status',{sessionID:id,status:{type}});
    f.start=(id='s')=>f.status(id,'busy');
  }
  f.blocks=(id='s',cls='Foo')=>m.situation(context(id),m.hash('acme.'+cls))?.blocks??0;
  f.stops=(id='s')=>calls.filter(c=>c.event==='Stop'&&c.p.session_id===id);
  f.turns=(id='s')=>messages.filter(x=>x.id===id&&x.turn);
  f.reports=(id='s')=>messages.filter(x=>x.id===id&&!x.turn&&/score 0\.00|could not be scored/.test(x.text));
  f.drain=async()=>{while(tasks.size)await Promise.all([...tasks]);await sleep(20);assert.deepEqual(errors,[]);};
  t.after(async()=>{for(const release of f.cleanup)release();await f.drain();m.runners().pit=originalRunner;delete globalThis[key];fs.rmSync(dir,{recursive:true,force:true});});
  return f;
}
