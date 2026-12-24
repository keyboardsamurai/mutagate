import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as m from '../../scripts/mutagate.mjs';
import {fixture,latch,until,sleep} from './wake-fixture.mjs';
const raw=(cls='Foo',status='SURVIVED',line=1)=>({raw:[{file:cls+'.java',class:'acme.'+cls,line,method:'price',mutator:'CONDITIONALS_BOUNDARY',description:'changed conditional boundary',status}]});
async function seed(f,status='KILLED',id='s') { const c=f.context(id);await m.register(c,'src/test/java/acme/FooTest.java');await m.runTarget(c,m.hash('acme.Foo'),async()=>raw('Foo',status)); }
for(const name of ['pi','opencode']) {
  test(`${name} #79 idle wake gives context then one real Stop block and one round`,async t=>{
    const f=await fixture(t,name);await f.write();await until(()=>f.turns().length===1);await f.drain();
    assert.equal(f.stops().length,1);assert.equal(f.blocks(),1);assert.equal(f.reports().length,1);
    assert.ok(f.messages.indexOf(f.reports()[0])<f.messages.indexOf(f.turns()[0]));
    assert.equal(f.turns()[0].text,JSON.parse(f.stops()[0].answer.stdout).reason);
  });
  test(`${name} #79 a harness Stop waits for a wake gate: one block and one round`,async t=>{
    const f=await fixture(t,name),held=latch();f.cleanup.push(held.release);
    f.after=async e=>{if(e.event==='Stop'&&f.stops().length===1)await held.promise;};
    await f.write();await until(()=>f.stops()[0]?.answer);
    let ended=false;const stop=f.stop().then(()=>{ended=true;});await sleep(20);
    assert.equal(f.stops().length,1);assert.equal(ended,false);
    held.release();await stop;await f.drain();assert.equal(f.blocks(),1);assert.equal(f.turns().length,1);assert.equal(f.stops().length,1);
  });
  test(`${name} #79 a report during an allowed Stop reruns the same Stop path once`,async t=>{
    const f=await fixture(t,name),held=latch();f.cleanup.push(held.release);await seed(f);
    f.after=async e=>{if(e.event==='Stop'&&f.stops().length===1)await held.promise;};
    const stop=f.stop();await until(()=>f.stops()[0]?.answer);
    f.put('src/main/java/acme/Foo.java','package acme; public class Foo { int changed; }');
    await f.write();await until(()=>f.reports().length===1);assert.equal(f.turns().length,0);
    held.release();await stop;await f.drain();assert.equal(f.stops().length,2);assert.equal(f.turns().length,1);assert.equal(f.blocks(),1);
  });
  test(`${name} #79 run ends while Stop waits: the held wake adds no round (B1)`,async t=>{
    const f=await fixture(t,name);
    for(let n=1;n<=2;n++){
      await f.start();await f.status('s','idle');
      const run=latch();f.cleanup.push(run.release);let started=false;
      f.runner=async()=>{started=true;await run.promise;return raw('Foo','SURVIVED',n);};
      f.put('src/test/java/acme/FooTest.java',`package acme; public class FooTest { /* ${n} */ }`);
      await f.write();await until(()=>started);const stop=f.stop();await until(()=>f.stops().length===n);await sleep(30);run.release();await stop;await f.drain();
      assert.equal(f.stops().length,n);assert.equal(f.blocks(),n);assert.equal(f.turns().length,n);
    }
  });
  test(`${name} #79 two Targets in one handler, Stop between their runs: one round each (B3)`,async t=>{
    const f=await fixture(t,name);
    for(let n=1;n<=2;n++){
      await f.start();await f.status('s','idle');
      const older=latch(),bar=latch();f.cleanup.push(older.release,bar.release);let runningBar=false;
      f.before=async e=>{if(e.mutate&&e.p.tool_input.file_path.includes('FooTest'))await older.promise;};
      f.runner=async(c,target)=>{if(target.target==='acme.Bar'){runningBar=true;await bar.promise;}return raw(target.target.split('.').at(-1),'SURVIVED',n);};
      for(const cls of ['Foo','Bar'])f.put(`src/test/java/acme/${cls}Test.java`,`package acme; public class ${cls}Test { /* ${n} */ }`);
      await f.write('s','Foo');await f.write('s','Bar');await until(()=>runningBar);
      assert.equal(f.blocks('s','Foo'),n-1);const stop=f.stop();await until(()=>f.blocks('s','Foo')===n);bar.release();await stop;older.release();await f.drain();
      assert.equal(f.stops().length,n);assert.equal(f.blocks('s','Bar'),n);assert.equal(f.turns().length,n);assert.match(f.turns().at(-1).text,/Foo\.java/);
    }
  });
  test(`${name} #79 cap and advise let an idle report through without starting a turn`,async t=>{
    for(const mode of ['cap','advise'])await t.test(mode,async t=>{
      const f=await fixture(t,name,mode==='cap'?{maxRounds:1}:{mode:'advise'});
      if(mode==='cap'){await seed(f,'SURVIVED');await m.gate(f.context('s'),{hook:true});f.put('src/main/java/acme/Foo.java','package acme; public class Foo { int changed; }');}
      f.runner=async()=>raw('Foo','SURVIVED',2);await f.write();await until(()=>f.stops().length===1);await f.drain();
      assert.equal(f.turns().length,0);assert.equal(f.blocks(),mode==='cap'?1:0);assert.ok(f.reports().length>=1);
    });
  });
  test(`${name} #79 an agent-caused error uses the gate's one-time block and no low-score round`,async t=>{
    const f=await fixture(t,name);f.runner=async()=>{throw Error('pitest failed (1): 1 tests did not pass without mutation when calculating line coverage.');};
    await f.write();await until(()=>f.turns().length===1);await f.drain();assert.equal(f.blocks(),0);
    await f.start();await f.status('s','idle');await f.stop();assert.equal(f.stops().length,2);assert.equal(f.turns().length,1);assert.equal(m.state(f.context('s')).targets[m.hash('acme.Foo')].errorBlocked,true);
  });
  test(`${name} #79 busy and retry sessions get context; the end of the turn blocks once`,async t=>{
    const f=await fixture(t,name);await f.status('s',name==='pi'?'busy':'retry');await f.write();await until(()=>f.reports().length===1);await f.drain();
    assert.equal(f.stops().length,0);assert.equal(f.blocks(),0);assert.equal(f.turns().length,0);
    await f.status('s','idle');await f.stop();assert.equal(f.stops().length,1);assert.equal(f.blocks(),1);assert.equal(f.turns().length,1);
  });
  for(const block of [false,true])test(`${name} #79 two overlapping Stops and a hint ${block?'share one block':'share one follow-up gate'}`,async t=>{
    const f=await fixture(t,name),held=latch();f.cleanup.push(held.release);await seed(f,block?'SURVIVED':'KILLED');
    f.before=async e=>{if(e.event==='Stop'&&f.stops().length>1)await held.promise;};
    f.after=async e=>{if(e.event==='Stop'&&f.stops().length===1)await held.promise;};
    const first=f.stop();await until(()=>f.stops()[0]?.answer);const second=f.stop();
    f.put('src/main/java/acme/Foo.java','package acme; public class Foo { int changed; }');f.runner=async()=>raw('Foo','SURVIVED',2);
    await f.write();await until(()=>f.reports().length);assert.equal(f.stops().length,1);held.release();await Promise.all([first,second]);await f.drain();
    assert.equal(f.stops().length,block?1:2);assert.equal(f.blocks(),1);assert.equal(f.turns().length,1);
  });
  test(`${name} #79 a Stop in one session does not suppress another session's wake`,async t=>{
    const f=await fixture(t,name),held=latch();f.cleanup.push(held.release);await seed(f,'KILLED','other');
    f.after=async e=>{if(e.event==='Stop'&&e.p.session_id==='other')await held.promise;};
    const other=f.stop('other');await until(()=>f.stops('other')[0]?.answer);await f.write();await until(()=>f.blocks()===1);
    held.release();await other;await f.drain();assert.equal(f.stops().length,1);assert.equal(f.stops('other').length,1);assert.equal(f.blocks('other'),0);
  });
}
for(const idleFirst of [true,false])test(`OpenCode #79 the block turn's Stop blocks again when idle arrives ${idleFirst?'before':'after'} prompt returns`,async t=>{
  const f=await fixture(t,'opencode');await seed(f,'SURVIVED');let next;
  // The event subscriber does not hold up the prompt response; only delivery precedes it.
  f.onPrompt=async p=>{if(!p.body.noReply&&f.turns().length===1){await f.start();if(idleFirst)next=f.stop();}};
  await f.stop();
  if(!idleFirst)next=f.stop();
  await next;await f.drain();
  assert.equal(f.stops().length,2);assert.equal(f.blocks(),2);assert.equal(f.turns().length,2);
  assert.equal(f.turns()[1].text,JSON.parse(f.stops()[1].answer.stdout).reason);
});
test('OpenCode #79 a Stop before the block is sent shares that block, including model lookup',async t=>{
  const f=await fixture(t,'opencode'),held=latch();f.cleanup.push(held.release);await seed(f,'SURVIVED');let entered=false;
  f.model=async()=>{entered=true;await held.promise;return {data:[]};};
  const first=f.stop();await until(()=>entered);const second=f.stop();held.release();await Promise.all([first,second]);await f.drain();
  assert.equal(f.stops().length,1);assert.equal(f.blocks(),1);assert.equal(f.turns().length,1);
});
for(const endTurn of [false,true])test(`OpenCode #79 a wake after the block is sent ${endTurn?'keeps the block turn Stops in one follow-up gate':'is dropped without a Stop'}`,async t=>{
  const f=await fixture(t,'opencode'),held=latch();f.cleanup.push(held.release);await seed(f,'SURVIVED');
  f.onPrompt=async p=>{if(!p.body.noReply&&f.turns().length===1)await held.promise;};
  const first=f.stop();await until(()=>f.turns().length===1);
  // No busy event yet: the delivery record itself must keep this wake from spending a round.
  await f.write('s','Bar');await until(()=>f.reports().length===1);await f.drain();
  assert.equal(f.stops().length,1);assert.equal(f.blocks(),1);assert.equal(f.blocks('s','Bar'),0);
  const waiting=[];if(endTurn){await f.start();waiting.push(f.stop(),f.stop());}
  held.release();await Promise.all([first,...waiting]);await f.drain();
  assert.equal(f.stops().length,endTurn?2:1);assert.equal(f.blocks(),endTurn?2:1);assert.equal(f.blocks('s','Bar'),endTurn?1:0);assert.equal(f.turns().length,endTurn?2:1);
});
test('Pi #79 agent_end immediately after the block turn starts runs the gate again',async t=>{
  const f=await fixture(t,'pi');await seed(f,'SURVIVED');await f.stop();
  assert.equal(f.blocks(),1);assert.equal(f.turns().length,1);
  await f.start();await f.stop();await f.drain();
  assert.equal(f.stops().length,2);assert.equal(f.blocks(),2);assert.equal(f.turns().length,2);
  assert.equal(f.turns()[1].text,JSON.parse(f.stops()[1].answer.stdout).reason);
});
test('Pi #79 a report in prompt setup after a block cannot spend a second round before agent_start',async t=>{
  const f=await fixture(t,'pi');await f.write();await until(()=>f.turns().length===1);await f.drain();
  // Pi still reports idle through input handlers, compaction and before_agent_start.
  await f.write('s','Bar');await until(()=>f.reports().length===2);await f.drain();
  assert.equal(f.stops().length,1);assert.equal(f.blocks(),1);assert.equal(f.blocks('s','Bar'),0);assert.equal(f.turns().length,1);
  await f.start();await f.status('s','idle');await f.stop();
  assert.equal(f.stops().length,2);assert.equal(f.blocks(),2);assert.equal(f.blocks('s','Bar'),1);assert.equal(f.turns().length,2);
});
test('OpenCode #79 the Stop of the reply turn runs at once, also when the block prompt never ends',async t=>{
  const f=await fixture(t,'opencode'),held=latch();f.cleanup.push(held.release);await seed(f,'SURVIVED');let n=0;
  f.onPrompt=async p=>{if(!p.body.noReply&&++n===1)await held.promise;};
  const first=f.stop();await until(()=>n===1);await f.start();
  await Promise.race([f.stop(),sleep(5000).then(()=>{throw Error('the Stop waited for the block prompt');})]);
  assert.equal(f.stops().length,2);assert.equal(f.blocks(),2);held.release();await first;await f.drain();
});
test('Pi #79 the Stop of a turn that started during a wake gate reaches the gate',async t=>{
  const f=await fixture(t,'pi'),held=latch();f.cleanup.push(held.release);
  f.after=async e=>{if(e.event==='Stop'&&f.stops().length===1)await held.promise;};
  await f.write();await until(()=>f.stops()[0]?.answer);
  // The turn starts before the block of the wake gate is out; Pi queues the block into it as a follow-up, with no second agent_start.
  await f.start();held.release();await f.drain();
  assert.equal(f.turns().length,1);assert.equal(f.blocks(),1);
  await f.stop();await f.drain();
  assert.equal(f.stops().length,2);assert.equal(f.blocks(),2);
});
test('Pi #79 #118 a late report sends no context and starts no Stop after a session switch',async t=>{
  const f=await fixture(t,'pi'),held=latch();f.cleanup.push(held.release);let session='s';f.sessionId=()=>session;
  f.after=async e=>{if(e.mutate)await held.promise;};await f.write();await until(()=>f.calls.some(c=>c.mutate&&c.answer));
  session='other';await f.start(session);await f.status(session,'idle');held.release();await f.drain();
  assert.equal(f.reports('other').length,0);assert.equal(f.stops('s').length,0);assert.equal(f.stops('other').length,0);
});
test('Pi #79 a wake held by an allowed Stop stays in its session after a switch',async t=>{
  const f=await fixture(t,'pi'),held=latch();f.cleanup.push(held.release);let session='s';f.sessionId=()=>session;await seed(f);
  f.after=async e=>{if(e.event==='Stop')await held.promise;};const stop=f.stop();await until(()=>f.stops()[0]?.answer);
  f.put('src/main/java/acme/Foo.java','package acme; public class Foo { int changed; }');await f.write();await until(()=>f.reports().length);
  session='other';held.release();await stop;await f.drain();assert.equal(f.stops('s').length,1);assert.equal(f.stops('other').length,0);assert.equal(f.blocks(),0);
});
test('OpenCode #79 child and unknown sessions receive context only; session.created avoids a lookup',async t=>{
  for(const kind of ['created-child','created-root','lookup-child','unknown'])await t.test(kind,async t=>{
    const f=await fixture(t,'opencode');let gets=0;f.lookup=async()=>{gets++;return kind==='lookup-child'?{data:{id:'s',parentID:'parent'}}:{};};
    if(kind.startsWith('created'))await f.event('session.created',{info:{id:'s',...(kind==='created-child'?{parentID:'parent'}:{})}});
    await f.write();await until(()=>f.reports().length);await f.drain();assert.equal(f.stops().length,kind==='created-root'?1:0);assert.equal(gets,kind.startsWith('created')?0:1);
  });
});
test('OpenCode #79 a hanging parent lookup takes at most two seconds, is cached, and never holds the handler',async t=>{
  const f=await fixture(t,'opencode');let gets=0;f.lookup=()=>{gets++;return new Promise(()=>{});};
  const start=Date.now();await f.write();await until(()=>f.reports().length);assert.ok(Date.now()-start<1800);await sleep(2150);
  f.put('src/main/java/acme/Foo.java','package acme; public class Foo { int changed; }');f.runner=async()=>raw('Foo','SURVIVED',2);await f.write();await until(()=>f.reports().length===2);await f.drain();
  assert.equal(gets,1);assert.equal(f.stops().length,0);assert.equal(f.blocks(),0);
});
test('OpenCode #79 session.deleted removes the cached parent status',async t=>{
  const f=await fixture(t,'opencode');let gets=0;f.lookup=async()=>({data:{id:'s',...(++gets===1?{}:{parentID:'parent'})}});
  await f.write();await until(()=>f.turns().length===1);await f.drain();
  await f.event('session.deleted',{info:{id:'s'}});await f.write('s','Bar');await until(()=>f.reports().length===2);await f.drain();
  assert.equal(gets,2);assert.equal(f.stops().length,1);assert.equal(f.turns().length,1);
});
for(const stage of ['lookup','context'])test(`OpenCode #79 a Stop during ${stage} waits for the wake's block`,async t=>{
  const f=await fixture(t,'opencode'),held=latch();f.cleanup.push(held.release);let entered=false;
  if(stage==='lookup')f.lookup=async()=>{entered=true;await held.promise;return {data:{id:'s'}};};
  else f.onPrompt=async p=>{if(p.body.noReply){entered=true;await held.promise;}};
  await f.write();await until(()=>entered);const stop=f.stop();await sleep(20);assert.equal(f.stops().length,0);held.release();await stop;await f.drain();
  assert.equal(f.stops().length,1);assert.equal(f.blocks(),1);assert.equal(f.turns().length,1);
});
