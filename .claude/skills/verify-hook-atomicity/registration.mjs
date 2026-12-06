// Compare a lost first Registration with the same write and Stop in a fresh, uncut repo.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withWriteRepo } from './rows.mjs';

export const noEarlyBase = 'lost-Registration-without-early-base';
const cuts = {
  busy: {kind:'busy',label:'register'},
  event: {kind:'kill',label:'recordWrite'},
  edited: {kind:'kill',label:'noteEdited'},
  marker: {kind:'kill',label:'repo-path'},
};
export const registrationRows = [];
for (const harness of ['claude','copilot']) for (const point of Object.keys(cuts)) for (const base of ['early','late']) {
  registrationRows.push({name:`b3-${harness}-${point}-${base}`,harness,point,base});
}
for (const base of ['early','late']) {
  registrationRows.push({name:'b3-claude-edited-twin-'+base,harness:'claude',point:'edited',base,twinFirst:true});
}
for (const event of ['SubagentStop','TaskCompleted','agentStop-subagent']) {
  const harness = event === 'agentStop-subagent' ? 'copilot' : 'claude';
  registrationRows.push({name:'b3-'+event,harness,point:'busy',base:'early',event});
}
registrationRows.push({name:'b3-restored-test',harness:'claude',point:'busy',base:'early',restored:true});

const silence = {code:0,stdout:'',stderr:''};
export const rootRecovers = row => row.base === 'early' && !row.twinFirst && !row.restored;
export const recoveryAssertion = 'root Stop did not register the lost Target';

async function writeAndStop(m, tmp, row, faulted, control) {
  const {harness,point,base,restored,twinFirst,event} = row;
  const native = harness === 'copilot', inline = point === 'edited';
  return withWriteRepo(m,tmp,{native,inline,git:true,commit:true},async f => {
    const {c,repo,file,target} = f, state = () => m.state(c);
    const basePath = path.join(c.data,'base',c.session+'.json'), marker = path.join(c.data,'repo-path');
    const readBase = () => JSON.parse(fs.readFileSync(basePath,'utf8'));
    const original = fs.readFileSync(path.join(repo,file),'utf8');
    if (restored) f.put(file,original+' // user edit');
    if (base === 'early') {
      // A completed SessionStart has already written repo-path. Cut after the base link to reach the write-hook rename.
      const cutStart = faulted && point === 'marker';
      await f.hook('SessionStart',undefined,cutStart ? {kind:'kill',label:'link:base'} : null);
      const saved = readBase();
      assert.ok(saved.head);
      assert.deepEqual(Object.keys(saved.dirty),restored ? [file] : []);
      assert.equal(fs.existsSync(marker),!cutStart);
    } else assert.equal(fs.existsSync(basePath),false);
    if (inline) f.addInline(); else f.put(file,restored ? original : original+' // agent edit');

    const input = f.post(file,'write'), rawInput = JSON.stringify(input);
    const write = await f.hook('PostToolUse',input,faulted ? cuts[point] : null);
    const key = m.hash(target), targets = () => Object.keys(state().targets);
    assert.deepEqual(targets(),faulted ? [] : [key],'Registration immediately after the write');
    assert.equal(state().events.length,Number(!faulted || !inline),'committed write event');
    assert.deepEqual(state().edited || [],inline ? [file] : []);
    if (point === 'marker') assert.equal(fs.readFileSync(marker,'utf8'),repo);
    assert.equal(write.spawned.length,Number(native && !faulted),'native handler starts per write');

    // With no event token, a Claude twin that reaches the Rust test first can register it on either base.
    const beforeStop = native || !inline || twinFirst;
    let delivery = '';
    if (native) {
      for (const child of write.spawned) {
        assert.deepEqual(child.argv,f.handler);
        assert.equal(child.input,rawInput);
        await f.invoke(child.argv,child.input);
      }
      const bash = await f.hook('PostToolUse',{...f.recorded('postToolUse-bash.json'),sessionId:c.sid});
      delivery = bash.answer.additionalContext || '';
      assert.equal(state().outbox?.length || 0,0);
    } else if (beforeStop) {
      const twin = await f.invoke(f.handler,rawInput);
      delivery = twin.raw.stderr.trim();
      assert.equal(twin.raw.code,delivery ? 2 : 0);
    }
    assert.deepEqual(targets(),!faulted || twinFirst ? [key] : [],'Registration before root Stop');

    let claims = 1; // The root Stop claims one block for this below-threshold Result.
    if (event) {
      const sub = native ? await f.hook('Stop',{...f.recorded('agentStop-subagent.json'),parentAgentId:c.sid}) : await f.hook(event);
      if (faulted || native) assert.deepEqual(sub.raw,silence);
      else {
        assert.equal(sub.raw.code,2);
        assert.equal(sub.answer.decision,'block');
        claims++;
      }
      assert.deepEqual(targets(),faulted ? [] : [key]);
    }
    const stop = await f.hook('Stop');
    if (faulted && !rootRecovers(row) && !twinFirst) {
      assert.deepEqual(stop.raw,silence);
      assert.deepEqual((await f.hook('Stop')).raw,silence);
      assert.deepEqual(targets(),[]);
      assert.equal(f.runs(),0);
      assert.equal(delivery,'');
      assert.ok(Object.hasOwn(readBase().dirty,file));

      const log = console.log, oldSession = process.env.MUTAGATE_SESSION;
      let result;
      try {
        process.env.MUTAGATE_SESSION = c.sid;
        console.log = text => { result = JSON.parse(text); };
        const code = await m.main(['run',file,'--sync','--json','--repo',repo]);
        assert.equal(code,1);
      } finally {
        console.log = log;
        if (oldSession === undefined) delete process.env.MUTAGATE_SESSION; else process.env.MUTAGATE_SESSION = oldSession;
      }
      assert.equal(result.status,'below');
      assert.deepEqual(state().targets[key]?.tests,[file],'explicit run registers the test in this session');
      return 'KNOWN GAP '+(restored ? 'dirty-test-restored-to-HEAD' : noEarlyBase);
    }

    const registrations = stop.commits.filter(p=>p === 'register').length;
    if (faulted && !twinFirst) assert.equal(registrations,1,recoveryAssertion);
    else assert.equal(registrations,0,'root Stop registered an existing Target again');
    assert.deepEqual(targets(),[key]);
    const t = state().targets[key];
    assert.deepEqual([t.target,t.tests,t.generation,t.resultGeneration,t.blocks,!!t.found],
      [target,[file],1,1,claims,faulted && !twinFirst]);
    assert.equal(f.runs(),1);
    assert.equal(stop.answer.decision,'block');
    assert.match(stop.answer.reason,/score 0\.00/);
    if (faulted) assert.deepEqual(stop.raw,control,'root Stop block differs from the uncut control');
    assert.equal(delivery,beforeStop && (!faulted || twinFirst) ? stop.answer.reason : '');
    if (!faulted) return stop.raw;
    return event ? 'SCOPE '+event+' skips discovery, subsequent root Stop HOLDS' : 'HOLDS';
  });
}

export async function replayRegistration(m, tmp, row) {
  const control = await writeAndStop(m,tmp,row,false);
  return writeAndStop(m,tmp,row,true,control);
}
