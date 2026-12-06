// Each drive starts at fresh paths, including for the engine's per-process file memos.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { intercept, verifyCut } from './intercept.mjs';
import { scrubEnv, recordedPayload } from '../../../test/scratch.mjs';

const source = 'src/main/java/acme/Foo.java', test = 'src/test/java/acme/FooTest.java';
const src = 'package acme; public class Foo { public int price(int n) { return n >= 5 ? 10 : 20; }}';
const suite = strong => 'package acme; public class FooTest {' + (strong ? 'void check() { assert true; }' : '') + '}';
export const javaSurvivor = {file:'Foo.java',class:'acme.Foo',line:1,method:'price',mutator:'CONDITIONALS_BOUNDARY',description:'changed boundary',status:'SURVIVED'};
const calls = ['sync', 'twin', 'Stop', 'Stop', 'Stop'];
export const scenarios = ['claude-new-weak','claude-test-edit-weak','claude-target-edit-weak','claude-new-strong','copilot-new-weak','copilot-redelivery','copilot-inline-weak','pi-test-edit-weak','opencode-test-edit-weak'];
export const orders = name => name.startsWith('copilot') ? [calls] : [calls, ['twin','sync',...calls.slice(2)]];
export async function withWriteRepo(m, tmp, {native, inline, strong, git = native, commit = inline, realWait, agent}, exercise) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp,'row-'))), repo = path.join(dir,'repo');
  const harness = native ? 'copilot' : agent || 'claude', env = {...scrubEnv(), CLAUDE_PLUGIN_DATA:path.join(dir,'cache')};
  const recorded = f => recordedPayload(path.join(import.meta.dirname,'../../../test/payloads/copilot/cli-native',f),repo);
  const put = (f,s) => {const p = path.join(repo,f); fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p,s);};
  const oldTimeout = globalThis.setTimeout, oldRoot = process.env.CLAUDE_PLUGIN_DATA;
  globalThis.setTimeout = (fn,ms,...a) => oldTimeout(fn,ms > 0 && ms <= 6000 && !realWait ? 0 : ms,...a);
  process.env.CLAUDE_PLUGIN_DATA = env.CLAUDE_PLUGIN_DATA; // context's disk root
  try {
    put(source,src); put(test,suite(strong)); put('build.gradle',"plugins { id 'java' }");
    if (git) cp.execFileSync('git',['init','-q',repo]);
    const file = inline ? 'src/lib.rs' : test, target = inline ? file : 'acme.Foo';
    let runs = 0;
    if (inline) {
      put('Cargo.toml','[package]\nname="a"\nversion="0.1.0"\n');
      put('.mutagate/config.json','{"languages":["rust"]}');
      put(file,'pub fn one() -> usize { 1 }\n');
      m.runners().cargoRunner = async () => {
        runs++;
        return {raw:[{file, class:file, line:1, method:'one', mutator:'cargo-mutants:FnValue', description:'replace one with 0', status:'SURVIVED'}]};
      };
    }
    if (commit) {
      cp.execFileSync('git',['add','.'],{cwd:repo});
      cp.execFileSync('git',['-c','user.name=row','-c','user.email=row@example.org','-c','commit.gpgsign=false','commit','-qm','base'],{cwd:repo});
    }
    const addInline = () => fs.appendFileSync(path.join(repo,file),'#[cfg(test)]\nmod tests { #[test] fn weak() { let _ = super::one(); } }\n');
    const post = (f,id) => native ? {...recorded('postToolUse-create.json'), toolCallId:id,toolArgs:{path:path.join(repo,f),file_text:fs.readFileSync(path.join(repo,f),'utf8')}}
      : {cwd:repo,session_id:'S',hook_event_name:'PostToolUse',tool_name:'Write',tool_use_id:id,tool_input:{file_path:path.join(repo,f)}};
    const c = m.context({harness}, native ? m.copilot().normalize(post(test,'a')) : post(test,'a'), env);
    m.runners().pit = async () => {
      runs++;
      const killed = fs.readFileSync(path.join(repo,test),'utf8').includes('assert') &&
        !fs.readFileSync(path.join(repo,source),'utf8').includes('NEW');
      return {raw:[{...javaSurvivor,status:killed ? 'KILLED' : 'SURVIVED'}]};
    };
    const invoke = async (argv,input,cut,spawned = []) => {
      const probe = intercept(c,cut,spawned);
      try {
        const started = performance.now(), r = await m.runHook(argv,input,env);
        if (cut?.kind === 'contention') {
          assert.match(r.stderr,/session state busy/);
          assert.ok(performance.now()-started >= 4900,'real lock wait was shortened');
        }
        verifyCut(probe, cut);
        const answer = probe.killed || argv[1] === 'SessionStart' ? {} : JSON.parse(r.stdout.trim() || '{}');
        if (argv[1] === 'Stop' && !probe.killed) {
          const blocked = answer.decision === 'block';
          assert.equal(r.code,blocked && !native ? 2 : 0,'Stop envelope');
        }
        return {commits:probe.commits,locks:probe.locks,spawned,raw:probe.killed ? null : r,answer};
      } finally { probe.restore(); }
    };
    const handler = ['hook','PostToolUse','--mutate','--harness',harness];
    const payload = (event,blocked = false) => native ? (event === 'Stop'
      ? {...recorded('agentStop-main.json'),stop_hook_active:blocked} : recorded('sessionStart-new.json'))
      : {cwd:repo,session_id:'S',hook_event_name:event};
    const hook = (event,input = payload(event),cut) => invoke(
      ['hook',event,'--harness',harness,...(native && event === 'Stop' ? ['--timeout','600'] : [])],JSON.stringify(input),cut);
    return await exercise({c,repo,file,target,handler,harness,put,post,recorded,invoke,hook,payload,addInline,runs:()=>runs});
  } finally {
    globalThis.setTimeout=oldTimeout;
    if (oldRoot === undefined) delete process.env.CLAUDE_PLUGIN_DATA; else process.env.CLAUDE_PLUGIN_DATA=oldRoot;
    fs.rmSync(dir,{recursive:true,force:true});
  }
}

export async function drive(m, tmp, name, order, fault) {
  const agent = name.startsWith('pi-') ? 'pi' : name.startsWith('opencode-') ? 'opencode' : undefined, native = name.startsWith('copilot'), inline = name === 'copilot-inline-weak';
  const strong = name.endsWith('strong'), prior = name.includes('edit') || name.endsWith('redelivery');
  return withWriteRepo(m,tmp,{native,inline,agent,strong:strong || prior && !native,realWait:fault?.kind === 'contention'},async f => {
    const {c,handler,harness,put,post,invoke,payload,target} = f, file = name.includes('target-edit') ? source : f.file;
    if (inline) f.addInline();
    if (prior) {
      await invoke(handler,JSON.stringify(post(test,'seed')),null,[]);
      const v = m.situation(c,m.hash('acme.Foo'));
      assert.equal(v?.result?.status,native ? 'below':'pass','seed Result');
      if (native) assert.equal(m.state(c).outbox.length,1);
      if (name.includes('target-edit')) put(source,src+' // NEW'); else put(test,suite(false) + (native ? ' // edited' : ''));
    }
    const input = JSON.stringify(post(file,'write')), spawned = [], trace = [], failures = [];
    let shown = 0, knownGap = false, scope = false, previousBlocked = false;
    for (const [i,call] of order.entries()) {
      const cut = fault?.i === i ? fault : null;
      let argv, stdin = input;
      if (call === 'sync') argv = ['hook','PostToolUse','--harness',harness];
      else if (call === 'twin') {
        argv = handler;
        if (native) {
          const child = spawned.shift();
          if (!child) { trace.push({commits:[],locks:[]}); continue; }
          assert.deepEqual(child.argv,handler); assert.equal(child.input,input); stdin=child.input;
        }
      } else {
        argv=['hook','Stop','--harness',harness,...(native?['--timeout','600']:[])];
        stdin=JSON.stringify(payload('Stop',previousBlocked));
      }
      const result = await invoke(argv,stdin,cut,spawned);
      trace.push(result);
      // The edit made the seed report stale: the uncut native write must drop it before the twin can queue a new one.
      if (name === 'copilot-redelivery' && call === 'sync' && !cut && m.state(c).outbox?.length) failures.push('native write kept the stale outbox entry');

      if (call !== 'Stop') { shown += Number(result.answer.wake === true); continue; }
      const {answer} = result, blocked = answer.decision === 'block', reason = answer.reason || answer.systemMessage || answer.message || '';
      previousBlocked = blocked; shown += Number(blocked);
      scope = (name === 'copilot-new-weak' || inline) && fault?.i === 0 && fault.kind === 'kill' && fault.n === 0;
      if (!cut && !scope && !strong && !(reason.includes(target) && /score 0\.00/.test(reason))) failures.push('weak Stop lacked below Result: '+JSON.stringify(answer));
      if (strong && blocked && /score/.test(reason)) failures.push('strong test blocked: '+reason);
      const t = Object.values(m.state(c).targets).find(t => t.file === (inline ? file : source));
      const claimed = (t?.blocks || 0) + Number(!!t?.pendingBlocked) + Number(!!t?.errorBlocked);
      if (agent && claimed < shown) failures.push('showed more blocks than claimed');
      if (claimed > shown) {
        if (fault?.kind === 'kill' && (order[fault.i] === 'Stop' || agent && order[fault.i] === 'twin') && trace[fault.i]?.commits.includes('claimBlock') && claimed === shown+1) knownGap=true;
        else failures.push(`claimed ${claimed}, showed ${shown}`);
      }
    }
    if (!fault && native) assert.ok(trace[1].commits.length,'native hook missed handler');
    if (strong && m.situation(c,m.hash('acme.Foo'))?.result?.status !== 'pass') failures.push('strong test lost its pass');
    if (scope && (shown || Object.keys(m.state(c).targets).length)) throw Error('native pre-registration scope changed');
    return {trace:trace.slice(0,-1),failures,knownGap,scope,missing: !Object.keys(m.state(c).targets).length};
  });
}

// Reports arrive while Stop waits. The adapter holds each wake, then drops it on a block.
export const wakeRows = ['pi-wake-during-stop','opencode-wake-during-stop','pi-error-wake-during-stop','opencode-error-wake-during-stop'];
export async function replayWake(m, tmp, name) {
  const agent = name.startsWith('pi-') ? 'pi' : 'opencode', error = name.includes('-error-');
  return withWriteRepo(m,tmp,{agent,realWait:true},async ({c,put,post}) => {
    const key = m.hash('acme.Foo'); let shown = 0;
    for (const n of error ? [1] : [1,2]) {
      put(test,suite(false)+' // '+n); const p=post(test,String(n));
      await m.handleHook(c,p,'PostToolUse'); await m.updateState(c,s=>{s.editedAt=0;});
      let started,finish; const running=new Promise(r=>started=r),done=new Promise(r=>finish=r);
      const outcome=()=>{if(error)throw Error('pitest failed (1): 1 tests did not pass without mutation when calculating line coverage');return {raw:[{...javaSurvivor,line:n}]};};
      const asyncCall=m.handleHook({...c,args:{mutate:true},runner:async()=>{started();await done;return outcome();}},p,'PostToolUse');
      await running; const stop=m.gate(c,{hook:true,runner:async()=>outcome()}); finish();
      const wake=await asyncCall, gate=await stop;
      assert.equal(wake.wake,true,'async call must claim the held wake');
      // A warning releases the held wake; a block replaces it. Only one reaches the agent.
      shown += Number(gate.block || wake.wake);
      const t=m.state(c).targets[key],claimed=t.blocks+Number(!!t.errorBlocked);
      assert.equal(claimed,shown,'dropped wake claim');
      assert.equal(gate.block,true,'waiting Stop must take over the held wake');
    }
    assert.equal((await m.gate(c,{hook:true,runner:async()=>{throw Error('unexpected rerun');}})).block,false);
    return error ? 'one error block, no round' : 'two Stops block, rounds 1 then 2';
  });
}
