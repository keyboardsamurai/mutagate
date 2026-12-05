// Each drive starts at fresh paths, including for the engine's per-process file memos.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { scrubEnv, recordedPayload } from '../../../test/scratch.mjs';

const source = 'src/main/java/acme/Foo.java', test = 'src/test/java/acme/FooTest.java';
const src = 'package acme; public class Foo { public int price(int n) { return n >= 5 ? 10 : 20; }}';
const suite = strong => 'package acme; public class FooTest {' + (strong ? 'void check() { assert true; }' : '') + '}';
const calls = ['sync', 'twin', 'Stop', 'Stop', 'Stop'];
export const scenarios = ['claude-new-weak','claude-test-edit-weak','claude-target-edit-weak','claude-new-strong','copilot-new-weak','copilot-redelivery','copilot-inline-weak'];
export const orders = name => name.startsWith('copilot') ? [calls] : [calls, ['twin','sync',...calls.slice(2)]];
// Copilot captures spawn when the profile loads. Install one dispatcher before that first lookup.
let capture;
cp.spawn = (...args) => { assert.ok(capture,'unexpected child process'); return capture(...args); };
syncBuiltinESMExports();
const label = () => new Error().stack.match(/\bat (?:async )?(?:Object\.)?(recordWrite|register|noteEdited|publish|claimBlock|reached|deliverReport|drain|survivor|agentStop)\b/)?.[1] || 'state';

// Keep the files written before a cut. Lock release can finish:
// dead-owner recovery belongs to verify-cache-lock. Do not expose output or a spawn after the cut.
function intercept(c, fault, spawned) {
  const { writeFileSync, appendFileSync, openSync, closeSync, renameSync, linkSync } = fs;
  const commits = [], locks = [], handles = new Map();
  let killed = fault?.kind === 'kill' && fault.n === 0, hit = killed, linkCount = 0;
  function checkAlive() { if (killed) throw Error('hook cut'); }
  const name = file => {
    if (file === c.stateFile) return locks.at(-1);
    const rel = path.relative(c.data, file).split(path.sep).join('/');
    if (rel.startsWith('../') || path.isAbsolute(rel)) return;
    if (/\.\d+\.[\w-]+\.tmp$/.test(rel)) return 'temp:' + name(file.replace(/\.\d+\.[\w-]+\.tmp$/, ''));
    if (rel.includes('.lock.')) return 'lock:' + label();
    return rel.replace(/^results\/.+$/, 'result').replace(/^logs\/.+$/, 'log').replace(/\.probe-\d+$/, '.probe');
  };
  function committed(file) {
    const point = name(file);
    if (!point) return;
    commits.push(point);
    if (fault?.kind === 'kill' && commits.length === fault.n) { killed = hit = true; checkAlive(); }
  }
  fs.openSync = (file, ...args) => { const fd = openSync(file, ...args); handles.set(fd,file); return fd; };
  fs.closeSync = fd => { handles.delete(fd); return closeSync(fd); };
  fs.writeFileSync = (file, ...args) => {
    checkAlive();
    const dest = handles.get(file) ?? file;
    if (String(dest).startsWith(c.stateFile + '.lock.')) {
      locks.push(label());
      if (fault?.kind === 'busy' && locks.length === fault.n) { hit = true; throw Error('session state busy'); }
    }
    writeFileSync(file, ...args);
    committed(dest);
  };
  fs.appendFileSync = (file, ...args) => {
    checkAlive();
    const count = commits.length;
    appendFileSync(file, ...args);
    if (commits.length === count) committed(handles.get(file) ?? file); // some Node versions delegate to writeFileSync
  };
  fs.renameSync = (from, to) => { checkAlive(); renameSync(from,to); committed(to); };
  if (fault?.kind === 'contention') fs.linkSync = (from, to) => {
    if (to === c.stateFile + '.lock' && ++linkCount >= 2) { hit = true; throw Object.assign(Error('held'), {code:'EEXIST'}); }
    return linkSync(from, to);
  };
  capture = (_exe, argv) => {
    const child = {argv:argv.slice(1)};
    if (!killed) spawned.push(child);
    return {on(){return this;}, unref(){}, stdin:{on(){return this;}, end(input){child.input=input;}}};
  };
  return { commits, locks, get killed(){return killed;}, get hit(){return hit;},
    restore(){ Object.assign(fs, {writeFileSync, appendFileSync, openSync, closeSync, renameSync, linkSync}); capture = null; } };
}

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
    m.runners().pit = async () => ({raw:[{file:'Foo.java',class:'acme.Foo',line:1,method:'price',mutator:'CONDITIONALS_BOUNDARY',description:'changed boundary',
      status:fs.readFileSync(path.join(repo,test),'utf8').includes('assert') && !fs.readFileSync(path.join(repo,source),'utf8').includes('NEW') ? 'KILLED' : 'SURVIVED'}]});
    const invoke = async (argv,input,cut,spawned) => {
      const probe = intercept(c,cut,spawned);
      try {
        const started = performance.now(), r = await m.runHook(argv,input,env);
        if (cut?.kind === 'contention') {
          assert.match(r.stderr,/session state busy/);
          assert.ok(performance.now()-started >= 4900,'real lock wait was shortened');
        }
        assert.ok(!cut || probe.hit,'fault point disappeared: '+JSON.stringify(cut));
        if (cut?.label && cut.n) {
          const points = cut.kind === 'kill' ? probe.commits : probe.locks;
          assert.equal(points[cut.n-1],cut.label,'cut differs from the uncut trace');
        }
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
    return {trace,failures,knownGap,scope,missing: !Object.keys(m.state(c).targets).length};
  } finally { globalThis.setTimeout=oldTimeout; fs.rmSync(dir,{recursive:true,force:true}); }
}
