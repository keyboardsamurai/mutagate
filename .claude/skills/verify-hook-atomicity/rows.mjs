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
export const scenarios = ['claude-new-weak','claude-test-edit-weak','claude-target-edit-weak','claude-new-strong','copilot-new-weak','copilot-redelivery','copilot-inline-weak'];
export const orders = name => name.startsWith('copilot') ? [calls] : [calls, ['twin','sync',...calls.slice(2)]];
export async function drive(m, tmp, name, order, fault) {
  const dir = fs.mkdtempSync(path.join(tmp,'row-')), repo = path.join(dir,'repo'), native = name.startsWith('copilot');
  const harness = native ? 'copilot' : 'claude', env = {...scrubEnv(), CLAUDE_PLUGIN_DATA:path.join(dir,'cache')};
  const recorded = f => recordedPayload(path.join(import.meta.dirname,'../../../test/payloads/copilot/cli-native',f),repo);
  const put = (f,s) => {const p = path.join(repo,f); fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p,s);};
  const oldTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn,ms,...a) => oldTimeout(fn,ms > 0 && ms <= 6000 && fault?.kind !== 'contention' ? 0 : ms,...a);
  process.env.CLAUDE_PLUGIN_DATA = env.CLAUDE_PLUGIN_DATA; // context's disk root
  try {
    const strong = name.endsWith('strong'), prior = name.includes('edit') || name.endsWith('redelivery');
    put(source,src); put(test,suite(strong || prior && !native)); put('build.gradle',"plugins { id 'java' }");
    if (native) cp.execFileSync('git',['init','-q',repo]);
    const inline = name === 'copilot-inline-weak', file = inline ? 'src/lib.rs' : name.includes('target-edit') ? source : test;
    const target = inline ? file : 'acme.Foo';
    if (inline) {
      put('Cargo.toml','[package]\nname="a"\nversion="0.1.0"\n');
      put('.mutagate/config.json','{"languages":["rust"]}');
      put(file,'pub fn one() -> usize { 1 }\n');
      cp.execFileSync('git',['add','.'],{cwd:repo});
      cp.execFileSync('git',['-c','user.name=row','-c','user.email=row@example.org','-c','commit.gpgsign=false','commit','-qm','base'],{cwd:repo});
      fs.appendFileSync(path.join(repo,file),'#[cfg(test)]\nmod tests { #[test] fn weak() { let _ = super::one(); } }\n');
      m.runners().cargoRunner = async () => ({raw:[{file, class:file, line:1, method:'one', mutator:'cargo-mutants:FnValue', description:'replace one with 0', status:'SURVIVED'}]});
    }
    const post = (f,id) => native ? {...recorded('postToolUse-create.json'), toolCallId:id,toolArgs:{path:path.join(repo,f),file_text:fs.readFileSync(path.join(repo,f),'utf8')}}
      : {cwd:repo,session_id:'S',hook_event_name:'PostToolUse',tool_name:'Write',tool_use_id:id,tool_input:{file_path:path.join(repo,f)}};
    const c = m.context({harness}, native ? m.copilot().normalize(post(test,'a')) : post(test,'a'), env);
    m.runners().pit = async () => ({raw:[{...javaSurvivor,
      status:fs.readFileSync(path.join(repo,test),'utf8').includes('assert') && !fs.readFileSync(path.join(repo,source),'utf8').includes('NEW') ? 'KILLED' : 'SURVIVED'}]});
    const invoke = async (argv,input,cut,spawned) => {
      const probe = intercept(c,cut,spawned);
      try {
        const started = performance.now(), r = await m.runHook(argv,input,env);
        if (cut?.kind === 'contention') {
          assert.match(r.stderr,/session state busy/);
          assert.ok(performance.now()-started >= 4900,'real lock wait was shortened');
        }
        verifyCut(probe, cut);
        if (argv[1] === 'Stop' && !probe.killed) {
          const blocked = JSON.parse(r.stdout.trim() || '{}').decision === 'block';
          assert.equal(r.code,blocked && !native ? 2 : 0,'Stop envelope');
        }
        return {commits:probe.commits,locks:probe.locks, answer:probe.killed ? {} : JSON.parse(r.stdout.trim() || '{}')};
      } finally { probe.restore(); }
    };
    const handler = ['hook','PostToolUse','--mutate','--harness',harness];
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
        stdin=JSON.stringify(native ? {...recorded('agentStop-main.json'),stop_hook_active:previousBlocked} : {cwd:repo,session_id:'S',hook_event_name:'Stop'});
      }
      const result = await invoke(argv,stdin,cut,spawned);
      trace.push(result);
      // The edit made the seed report stale: the uncut native write must drop it before the twin can queue a new one.
      if (name === 'copilot-redelivery' && call === 'sync' && !cut && m.state(c).outbox?.length) failures.push('native write kept the stale outbox entry');

      if (call !== 'Stop') continue;
      const {answer} = result, blocked = answer.decision === 'block', reason = answer.reason || answer.systemMessage || answer.message || '';
      previousBlocked = blocked; shown += Number(blocked);
      scope = (name === 'copilot-new-weak' || inline) && fault?.i === 0 && fault.kind === 'kill' && fault.n === 0;
      if (!cut && !scope && !strong && !(reason.includes(target) && /score 0\.00/.test(reason))) failures.push('weak Stop lacked below Result: '+JSON.stringify(answer));
      if (strong && blocked && /score/.test(reason)) failures.push('strong test blocked: '+reason);
      const t = Object.values(m.state(c).targets).find(t => t.file === (inline ? file : source));
      const claimed = (t?.blocks || 0) + Number(!!t?.pendingBlocked) + Number(!!t?.errorBlocked);
      if (claimed > shown) {
        if (fault?.kind === 'kill' && order[fault.i] === 'Stop' && trace[fault.i]?.commits.includes('claimBlock') && claimed === shown+1) knownGap=true;
        else failures.push(`claimed ${claimed}, showed ${shown}`);
      }
    }
    if (!fault && native) assert.ok(trace[1].commits.length,'native hook missed handler');
    if (strong && m.situation(c,m.hash('acme.Foo'))?.result?.status !== 'pass') failures.push('strong test lost its pass');
    if (scope && (shown || Object.keys(m.state(c).targets).length)) throw Error('native pre-registration scope changed');
    return {trace:trace.slice(0,-1),failures,knownGap,scope,missing: !Object.keys(m.state(c).targets).length};
  } finally { globalThis.setTimeout=oldTimeout; fs.rmSync(dir,{recursive:true,force:true}); }
}
