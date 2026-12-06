// Each row cuts one call between a real Git edit and its recovery observations.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { recordedPayload, scrubEnv } from '../../../test/scratch.mjs';
import { javaSurvivor } from './rows.mjs';
import { intercept, verifyCut } from './intercept.mjs';

const source = 'src/main/java/acme/Foo.java', test = 'src/test/java/acme/FooTest.java', target = 'acme.Foo';
const testText = 'package acme; class FooTest {}';
const register = ['lock:register','temp:register','register'];
const publish = ['lock:publish','temp:result','result','temp:publish','publish'];
const clear = ['lock:recordWrite','temp:recordWrite','recordWrite'];
const baseLink = ['temp:base','link:base','temp:repo-path','repo-path'];
const boundaries = {
  'base-link':baseLink,
  'base-rename':['temp:base','rename:base','temp:repo-path','repo-path'],
  'base-late':baseLink,
  'base-timeout':['temp:base-off','base-off'],
  'discover-stop':[...register,'claimBlock'],
  'discover-check':register,
  'copilot-discover':['state/.probe',...register,'claimBlock'],
  'worker-publish':publish,
  'worker-clear':clear,
  'copilot-register':[...clear,...register],
  'worker-during':[...clear,'lock:publish','temp:publish','publish'],
};
export const discoveryRows = Object.keys(boundaries);

// Force only the Git timeout input to sessionBase. The marker and its recovery use the real engine.
async function timeoutOnce(base, fn) {
  const record = base.record;
  base.record = () => { throw Object.assign(Error('no answer in 3 s'), {code:'ETIMEDOUT'}); };
  try { return await fn(); } finally { base.record = record; }
}
export async function replayDiscovery(entry, tmp, name, cut) {
  const m = await import(entry), base = createRequire(entry)('./base.cjs');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp,'discovery-'))), repo = path.join(dir,'repo');
  const native = name.startsWith('copilot'), harness = native ? 'copilot' : 'claude';
  const env = {...scrubEnv(), CLAUDE_PLUGIN_DATA:path.join(dir,'cache')};
  const recorded = f => recordedPayload(path.join(import.meta.dirname,'../../../test/payloads/copilot/cli-native',f),repo);
  const payload = native ? recorded('sessionStart-new.json') : {cwd:repo,session_id:'S'};
  const put = (file, s) => {const p = path.join(repo,file); fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p,s);};
  const oldTimeout = globalThis.setTimeout, oldRoot = process.env.CLAUDE_PLUGIN_DATA, oldSession = process.env.MUTAGATE_HOOK_SESSION;
  process.env.CLAUDE_PLUGIN_DATA = env.CLAUDE_PLUGIN_DATA;
  process.env.MUTAGATE_HOOK_SESSION = native ? payload.sessionId : payload.session_id;
  globalThis.setTimeout = (fn,ms,...a) => oldTimeout(fn,ms <= 6000 ? 0 : ms,...a);
  try {
    put('build.gradle',"plugins { id 'java' }"); put(source,'package acme; class Foo { int price() { return 1; } }');
    put('.mutagate/config.json','{"gateBudgetSec":0}');
    cp.execFileSync('git',['init','-q',repo]);
    const c = m.context({harness},payload,env), key = m.hash(target), trace = [];
    const baseFile = path.join(c.data,'base',c.session+'.json'), offFile = path.join(c.data,'base',c.session+'.off');
    const state = () => m.state(c).targets[key];
    const result = () => m.situation(c,key)?.result;
    const write = {cwd:repo,session_id:c.sid,tool_use_id:'readme',tool_name:'Write',tool_input:{file_path:path.join(repo,'README.md')}};
    const nativeWrite = native && {...recorded('postToolUse-create.json'),toolCallId:'native-test',toolArgs:{path:path.join(repo,test),file_text:testText+' // native edit'}};
    let shown = 0, knownGap = false, previousBlocked = false, limit;
    m.runners().pit = async () => ({raw:[javaSurvivor]});

    function measured(r, subject) {
      if (!subject) return r;
      trace.push({commits:r.commits,locks:r.locks});
      if (!cut) {
        let at = -1;
        for (const point of boundaries[name]) {
          at = r.commits.indexOf(point, at+1);
          assert.notEqual(at,-1,name+' missed ordered boundary '+point+' in '+r.commits);
        }
      }
      return r;
    }
    async function call(event, subject = false) {
      const fault = subject ? cut : null, spawned = [], before = state();
      const probe = intercept(c,fault,spawned,name === 'base-rename');
      let code, answer = {};
      try {
        if (event === 'check') {
          const log = console.log;
          try {
            console.log = text => { answer = JSON.parse(text); };
            code = await m.main(['check','--repo',repo,'--wait','0','--json']);
          } finally { console.log = log; }
          if (!fault) { assert.equal(code,1); assert.match(answer.report,/acme\.Foo results pending/); }
          assert.equal(spawned.length,0);
        } else {
          const post = event === 'PostToolUse' || event === 'handler';
          const p = post ? nativeWrite || write : native && event === 'Stop' ? {...recorded('agentStop-main.json'),stop_hook_active:previousBlocked} : payload;
          const argv = ['hook',post ? 'PostToolUse' : event,'--harness',harness,...(event === 'handler' ? ['--mutate'] : []),...(native && event === 'Stop' ? ['--timeout','600'] : [])];
          const response = await m.runHook(argv,JSON.stringify(p),env);
          if (!probe.killed && event === 'Stop') {
            answer = JSON.parse(response.stdout || '{}');
            previousBlocked = answer.decision === 'block';
            assert.equal(response.code,previousBlocked && !native ? 2 : 0);
            shown += Number(previousBlocked);
          }
        }
        verifyCut(probe,fault);
        // Only a kill after the persistent claim can cost the harness a block.
        if (event === 'Stop' && probe.killed && probe.commits.includes('claimBlock')) knownGap = true;
        const t = state();
        if (event === 'Stop' && !fault && t) {
          const owed = result() ? (before?.blocks || 0) < c.config.maxRounds : !before?.pendingBlocked;
          assert.equal(previousBlocked,owed,'the first pending Stop and each available below round block');
        }
        assert.equal((t?.blocks || 0) + Number(!!t?.pendingBlocked),shown + Number(knownGap),'block claims vs visible answers');
        return measured({commits:probe.commits,locks:probe.locks,answer,spawned},subject);
      } finally { probe.restore(); }
    }
    function worker(child, subject = false) {
      const fault = subject ? cut : null;
      assert.deepEqual(child.argv,['worker','--repo',c.repo,'--session',c.sid,'--key',key,...(native ? [] : ['--found'])]);
      assert.equal(child.env.MUTAGATE_HOOK_SESSION,c.sid);
      assert.equal(child.env.MUTAGATE_HARNESS,harness);
      const p = cp.spawnSync(process.execPath,[path.join(import.meta.dirname,'worker.mjs'),child.engine,...child.argv],{
        cwd:repo,env:child.env,encoding:'utf8',timeout:15000,input:JSON.stringify({cut:fault,during:subject && name === 'worker-during'})});
      assert.equal(p.status,0,String(p.error || p.stderr));
      return measured(JSON.parse(p.stdout),subject);
    }
    function registration(present, marked = true) {
      assert.deepEqual(Object.keys(m.state(c).targets),present ? [key] : []);
      if (present) {
        const t = state();
        assert.deepEqual([t.target,t.tests,t.generation],[target,[test],1]);
        assert.equal(!!t.found,marked,marked ? 'missing found mark' : 'found mark was not cleared');
      }
    }
    function reason(r) { return r.answer.reason || r.answer.systemMessage || r.answer.message || ''; }
    function pending(r, marked = true) {
      registration(true,marked);
      assert.match(reason(r),/acme\.Foo results pending/);
      assert.equal(r.spawned.length,Number(native || marked),'one scheduled worker per eligible pending Target');
      return r.spawned[0];
    }
    async function finish() {
      const stop = await call('Stop');
      assert.match(reason(stop),/acme\.Foo score 0\.00/);
      assert.deepEqual([state().generation,state().resultGeneration,result()?.status],[1,1,'below']);
      assert.equal(stop.spawned.length,0);
    }
    if (name.startsWith('base-')) {
      const late = name === 'base-late', timeout = name === 'base-timeout';
      if (late) put(test,testText);
      const start = () => call(late ? 'Stop' : 'SessionStart',true);
      const first = timeout ? await timeoutOnce(base,start) : await start();
      const installed = first.commits.some(p => ['link:base','rename:base'].includes(p));
      const disabled = first.commits.includes('base-off');
      assert.equal(fs.existsSync(baseFile),installed);
      assert.equal(fs.existsSync(offFile),disabled);
      if (first.commits.includes('repo-path')) assert.equal(fs.readFileSync(path.join(c.data,'repo-path'),'utf8'),repo);
      if (!late) put(test,testText);
      const usable = installed && !late;
      const next = await call('Stop');
      registration(usable);
      if (usable) pending(next);
      else {
        assert.equal(reason(next),''); assert.equal(next.spawned.length,0);
        limit = disabled ? 'base-off' : 'L1 late base';
      }
      const baseline = base.load(baseFile);
      if (disabled) assert.equal(baseline,null,'Stop recorded a Session base after the timeout marker');
      else assert.deepEqual(Object.keys(baseline.dirty),usable ? [] : [test]);
      put(test,testText+' // next change');
      const changed = await call('Stop');
      if (disabled) { registration(false); assert.equal(reason(changed),''); assert.equal(changed.spawned.length,0); }
      else { assert.equal(worker(pending(changed)).runs,1); await finish(); }
      assert.deepEqual(base.load(baseFile),baseline,'the first durable base survives later Stops');
    } else {
      await call('SessionStart');
      assert.deepEqual(Object.keys(base.load(baseFile).dirty),[]);
      put(test,testText);
      if (name.includes('discover')) {
        const first = await call(name === 'discover-check' ? 'check' : 'Stop',true);
        const registered = first.commits.includes('register');
        registration(registered);
        if (!cut && name !== 'discover-check') pending(first);
        const recovery = await call('Stop');
        assert.equal(recovery.commits.includes('register'),!registered,'rediscover exactly the lost Registration');
        assert.equal(worker(pending(recovery)).runs,1);
      } else {
        const child = pending(await call('Stop'));
        if (name === 'copilot-register') {
          // A native synchronous write leaves the mark in recordWrite. Its ordinary test Registration clears it.
          put(test,nativeWrite.toolArgs.file_text);
          const edited = await call('PostToolUse',true);
          registration(true,!edited.commits.includes('register'));
          assert.equal(worker(child).runs,1,'the native worker runs without a mark requirement');
        } else if (name === 'worker-clear') {
          put('README.md','outside the Fingerprint');
          const edited = await call('PostToolUse',true), cleared = edited.commits.includes('recordWrite');
          registration(true,!cleared);
          assert.equal(m.state(c).events.includes('readme'),cleared);
          assert.equal(worker(child).runs,Number(!cleared),'a marked worker checks the mark on waking');
          assert.equal(!!result(),!cleared);
        } else {
          const w = worker(child,true), cleared = w.commits.includes('recordWrite');
          registration(true,!cleared);
          if (cleared) {
            assert.equal(w.runs,1,'no retry after the write');
            assert.equal(fs.existsSync(path.join(c.data,'results',c.session,key+'.json')),false,'no publication after the write');
          } else if (name === 'worker-publish') {
            assert.equal(!!result(),w.commits.includes('publish'),'Result usable only after the state commit');
          }
        }
        if (!result()) {
          const recovery = pending(await call('Stop'),!!state().found);
          if (recovery) assert.equal(worker(recovery).runs,1);
          else await call('handler');
        }
      }
      await finish();
    }
    assert.equal(trace.length,1,'each scenario must exercise its selected call');
    return {trace,knownGap,limit};
  } finally {
    globalThis.setTimeout = oldTimeout;
    for (const [k,v] of [['CLAUDE_PLUGIN_DATA',oldRoot],['MUTAGATE_HOOK_SESSION',oldSession]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
