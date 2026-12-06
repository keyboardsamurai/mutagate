#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { report } from '../verify-stop-gate/anchors.mjs';
import { drive, orders, scenarios, wakeRows, replayWake } from './rows.mjs';
import { discoveryRows, replayDiscovery } from './discovery.mjs';
import { noEarlyBase, registrationRows, replayRegistration } from './registration.mjs';
import { mutants } from './mutants.mjs';
import { scrubEnv } from '../../../test/scratch.mjs';

const root = path.resolve(import.meta.dirname,'../../..'), here = path.relative(root,import.meta.dirname);
const SYNC = '1753716', FLOOR = 28, covered = ['mutagate.mjs','harness.cjs','copilot.cjs','base.cjs'];
const git = spawnSync('git',['--version']).status === 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'mg-hook-atomicity-')), started = Date.now();
Error.stackTraceLimit = 40;
let failed = 0, skipped = 0;
function points(trace) {
  return trace.flatMap(({commits,locks},i) => [
    ...['start',...commits].map((label,n)=>({i,kind:'kill',n,label})),
    ...locks.map((label,j)=>({i,kind:'busy',n:j+1,label}))
  ]);
}
// Before the first Registration a native write can die without a handler. Claude has a twin,
// but the twin skips Registration once recordWrite has committed the shared event.
function registrationGap(name, cut, commits) {
  if (cut.i !== 0 || !['claude-new-weak','claude-new-strong','copilot-new-weak','copilot-inline-weak'].includes(name)) return;
  const native = name.startsWith('copilot');
  if (cut.kind !== 'kill') {
    return cut.label === 'register' || native && ['noteEdited','recordWrite'].includes(cut.label);
  }
  if (!cut.n) return;
  const prefix = commits.slice(0,cut.n);
  if (prefix.includes('register')) return;
  return native || prefix.includes('recordWrite');
}
function lost(r, name) {
  return r.missing && r.failures.length && r.failures.every(f => f === (name.endsWith('strong') ? 'strong test lost its pass' : 'weak Stop lacked below Result: {}'));
}
function engine(id, edits = [], target = 'mutagate.mjs') {
  let dir = path.join(root,'scripts');
  if (edits.length) {
    const dest = path.join(tmp,id,'scripts');
    fs.cpSync(path.join(root,'references'),path.join(tmp,id,'references'),{recursive:true});
    fs.cpSync(dir,dest,{recursive:true,dereference:true}); // Mutant edits must stay in the copy even if scripts is linked.
    dir=dest;
    const file = path.join(dir,target); let text=fs.readFileSync(file,'utf8');
    for (const [before,after] of edits) {
      if (text.split(before).length !== 2) throw Error('STALE MUTANT '+id+': '+before);
      text=text.replace(before,()=>after);
    }
    fs.writeFileSync(file,text);
  }
  return pathToFileURL(path.join(dir,'mutagate.mjs'));
}
async function replayMutant(entry, name, cut) {
  const registration = registrationRows.find(row=>row.name === name);
  try {
    if (wakeRows.includes(name)) { await replayWake(await import(entry),tmp,name); return {failures:[]}; }
    if (registration) { await replayRegistration(await import(entry),tmp,registration); return {failures:[]}; }
    if (discoveryRows.includes(name)) return {...await replayDiscovery(entry,tmp,name,cut), failures:[]};
    return await drive(await import(entry),tmp,name,orders(name)[0],cut);
  }
  catch (e) {
    if (e.code !== 'ERR_ASSERTION') throw e;
    return {failures:[e.message.split('\n')[0]]}; // Node appends the value diff after the assertion text.
  }
}
async function main() {
  const args=process.argv.slice(2), pos=args.indexOf('--only');
  const selected=pos < 0 ? null : args.splice(pos,2)[1]?.split(',');
  if (pos>=0 && (!selected || selected.some(n=>![...scenarios,...wakeRows,...discoveryRows,...registrationRows.map(row=>row.name),'b3-real-busy'].includes(n))) ||
      args.length>1 || args.some(a=>!['--mutants','--anchors'].includes(a))) throw Error('expected [--mutants|--anchors] [--only scenario,...]');
  failed+=report(root,[path.join(here,'SKILL.md')],FLOOR);
  if (args.includes('--anchors')) {
    if (git) {
      const diff=spawnSync('git',['diff','--stat',SYNC,'--',...covered.map(f=>'scripts/'+f)],{cwd:root,encoding:'utf8'});
      if (diff.status) throw Error(diff.stderr);
      console.log(diff.stdout.trim() || 'covered files unchanged since '+SYNC);
    } else {
      console.log('SKIPPED sync diff: git unavailable');
      skipped++;
    }
    return;
  }
  const wants = n => !selected || selected.includes(n);
  const clean = scrubEnv();
  for (const k of Object.keys(process.env)) if (!(k in clean)) delete process.env[k];
  if (args.includes('--mutants')) {
    const selectedMutants = mutants.map(row=>({row,names:(row.names || [row.name]).filter(wants)})).filter(r=>r.names.length);
    if (!selectedMutants.length) throw Error('no mutants selected');
    let caught = 0;
    for (const {row,names} of selectedMutants) {
      const mutant=engine(row.id,row.edits,row.file);
      let witnesses = 0;
      for (const name of names) {
        if (!git && (name.startsWith('copilot') || name.startsWith('b3-') || discoveryRows.includes(name))) {
          console.log(row.id,name,'SKIPPED: git unavailable'); skipped++; continue;
        }
        let r=await replayMutant(mutant,name), cut='uncut';
        if (row.kind) {
          if (r.failures.length) throw Error(row.id+' uncut control: '+r.failures);
          cut=points(r.trace).find(p=>p.i===row.i && p.kind===row.kind && p.label===row.label);
          if (!cut) throw Error('STALE MUTANT '+row.id+': missing cut '+JSON.stringify(points(r.trace)));
          r=await replayMutant(mutant,name,cut);
        }
        if (r.failures.includes(row.why)) {
          witnesses++;
          console.log(row.id,'mutant caught',name,row.names ? 'write cut' : JSON.stringify(cut),row.why);
        } else { failed++; console.error(row.id,name,'FAIL expected',row.why,'got',r.failures); }
      }
      if (witnesses === names.length) caught++;
    }
    console.log(caught,'of',selectedMutants.length,'mutants caught on all named rows');
    return;
  }
  const entry=engine(), m=await import(entry);
  for (const name of scenarios.filter(wants)) for (const order of orders(name)) {
    if (!git && name.startsWith('copilot')) { console.log(name,'SKIPPED: git unavailable'); skipped++; continue; }
    const probe=await drive(m,tmp,name,order);
    if (probe.failures.length) throw Error(name+' uncut control: '+probe.failures);
    let pass=0, scope=0, bad=0; const gaps=new Map();
    const cuts=points(probe.trace);
    if (name==='copilot-inline-weak') for (const point of ['noteEdited','recordWrite','temp:repo-path','repo-path','register']) {
      if (!probe.trace[0].commits.includes(point)) throw Error('missing native inline write cut: '+point);
    }
    for (const cut of cuts) {
      const r=await drive(m,tmp,name,order,cut);
      const gap=registrationGap(name,cut,probe.trace[cut.i].commits);
      if (gap && lost(r,name)) gaps.set(noEarlyBase,(gaps.get(noEarlyBase)||0)+1);
      else if (gap || r.failures.length) { bad++; console.error('FAIL',name,order.slice(0,2).join(','),JSON.stringify(cut),r.failures.join(' | ')); }
      else if (r.knownGap) gaps.set('kill-after-claimBlock',(gaps.get('kill-after-claimBlock')||0)+1);
      else if (r.scope) scope++;
      else pass++;
    }
    console.log(name,order.slice(0,2).join(','),cuts.length,'rows,',pass,'pass,',bad,'FAIL,',[...gaps].map(([gap,n])=>'KNOWN GAP '+gap+'='+n).join(', ')+',',scope,'SCOPE');
    failed+=bad;
  }
  for (const name of wakeRows.filter(wants)) {
    try { console.log(name,await replayWake(m,tmp,name)); }
    catch (e) { failed++; console.error('FAIL',name,e); }
  }
  for (const name of discoveryRows.filter(wants)) {
    if (!git) { console.log(name,'SKIPPED: git unavailable'); skipped++; continue; }
    const probe = await replayDiscovery(entry,tmp,name);
    const cuts = points(probe.trace);
    let pass=0, claims=0;
    const limits = new Map();
    for (const cut of cuts) try {
      const r = await replayDiscovery(entry,tmp,name,cut);
      if (r.knownGap) claims++;
      else if (r.limit) limits.set(r.limit,(limits.get(r.limit)||0)+1);
      else pass++;
    } catch (e) { failed++; console.error('FAIL',name,JSON.stringify(cut),e); }
    console.log(name,cuts.length,'rows,',pass,'pass,',claims,'KNOWN GAP kill-after-claimBlock,',
      [...limits].map(([label,n])=>n+' '+label).join(', ') || '0 limits');
  }
  for (const row of registrationRows.filter(row=>wants(row.name))) {
    if (!git) { console.log(row.name,'SKIPPED: git unavailable'); skipped++; continue; }
    try { console.log(row.name,await replayRegistration(m,tmp,row)); }
    catch (e) { failed++; console.error('FAIL',row.name,e); }
  }
  if (wants('b3-real-busy')) {
    const r=await drive(m,tmp,'claude-new-weak',orders('claude-new-weak')[0],{i:0,n:2,kind:'contention'});
    if (lost(r,'claude-new-weak')) console.log('b3-real-busy KNOWN GAP',noEarlyBase);
    else { failed++; console.error('b3-real-busy expected lost Registration',r.failures); }
  }
}
try { await main(); } catch(e) { console.error(e); failed++; }
finally { fs.rmSync(tmp,{recursive:true,force:true}); console.log(`${failed} failed, ${skipped} SKIPPED, ${((Date.now()-started)/1000).toFixed(1)} s`); }
process.exitCode=failed ? 1:0;
