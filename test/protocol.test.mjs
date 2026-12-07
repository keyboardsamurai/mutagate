import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import * as m from '../scripts/mutagate.mjs';
import outcome from '../scripts/outcome.cjs';
import {scrubEnv,recordedPayload,rmTree} from './scratch.mjs';
const root=path.resolve(import.meta.dirname,'..'),CLOUD=path.join(root,'test/payloads/copilot/cloud'),CLOUD_ENV=Object.fromEntries(JSON.parse(fs.readFileSync(path.join(CLOUD,'env.json'),'utf8')).names.filter(k=>k.startsWith('COPILOT_AGENT_')).map(k=>[k,'1']));// the cloud hook env names of spike S16
for(const executable of ['mutagate.mjs','mutagate-hook.cjs'])for(const harness of ['claude','codex','opencode','pi'])test(executable+' '+harness+' golden hook corpus',async t=>{
 const repo=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-protocol-')));t.after(()=>fs.rmSync(repo,{recursive:true,force:true,maxRetries:5,retryDelay:50}));// SessionStart starts a detached prune
 const cache=path.join(repo,'.cache');
 const invoke=(event,p,input)=>spawnSync(process.execPath,[path.join(root,'scripts',executable),'hook',event,...(event==='SessionStart'?['--installed',m.VERSION]:[])],{input:input??JSON.stringify({cwd:repo,session_id:'sess_fixture',harness,...p}),env:{...process.env,CLAUDE_PLUGIN_DATA:cache,MUTAGATE_HARNESS:harness,MUTAGATE_TRACE:'1'},encoding:'utf8'});
 const corpus=path.join(root,'test/payloads',harness);
 for(const file of fs.readdirSync(corpus).filter(f=>f.endsWith('.json')&&!f.endsWith('.expected.json')&&f!=='schema-keys.json')){
  const payload=JSON.parse(fs.readFileSync(path.join(corpus,file))),expected=JSON.parse(fs.readFileSync(path.join(corpus,file.replace('.json','.expected.json'))));
  const actual=invoke(payload.hook_event_name,{...payload,cwd:repo});assert.equal(actual.status,expected.exit_code,file);assert.equal(actual.stdout,expected.stdout,file);assert.ok(actual.stderr.includes(expected.stderr_contains));
 }
 const start=invoke('SessionStart',{});assert.equal(start.status,0);assert.match(start.stdout,/mutagate/);
 const deny=invoke('PreToolUse',{tool_name:harness==='codex'?'apply_patch':'Write',tool_input:harness==='codex'?{command:'*** Update File: .mutagate/waivers.json'}:{file_path:'.mutagate/waivers.json'}});assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision,harness==='claude'?'ask':'deny');
 for(const event of ['Stop','SubagentStop','TaskCompleted','Unknown']){const r=invoke(event,{});assert.equal(r.status,0);assert.equal(r.stdout,'');}
 assert.equal(invoke('Stop',{},'{').status,0);
 const trace=fs.readFileSync(path.join(cache,'repos',m.hash(repo),'trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.ok(trace.every(r=>r.harness===harness));
});
for(const executable of ['mutagate.mjs','mutagate-hook.cjs'])test(executable+' Copilot CLI payloads of the Claude project hooks are inert; one notice without a native Copilot file',t=>{
 const repo=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-copilot-')));t.after(()=>fs.rmSync(repo,{recursive:true,force:true}));
 const cache=path.join(repo,'.cache'),home=path.join(repo,'.home'),data=path.join(cache,'repos',m.hash(repo)),corpus=path.join(root,'test/payloads/copilot/cli'),put=(f,s='')=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s);};
 put(path.join(repo,'src/calc.js'),'export const add = (a, b) => a + b;\n');put(path.join(repo,'test/calc.test.js'),"import test from 'node:test';\n");
 const base=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(CLAUDE|COPILOT|CODEX|MUTAGATE)_/.test(k)));
 const invoke=(file,extra=[],env={},edit=p=>p)=>{const p=edit(recordedPayload(path.resolve(corpus,file),repo));return spawnSync(process.execPath,[path.join(root,'scripts',executable),'hook',p.hook_event_name,...extra],{input:JSON.stringify(p),env:{...base,HOME:home,USERPROFILE:home,CLAUDE_PLUGIN_DATA:cache,MUTAGATE_TRACE:'1',MUTAGATE_RECORD:'1',...env},encoding:'utf8'});};
 const notice=JSON.stringify({additionalContext:`mutagate inactive under Copilot: this repo has only the Claude Code install; run \`${m.cliName({repo})} install --agent copilot\`.`})+'\n';let calls=0;
 for(const env of [{},{CLAUDE_PROJECT_DIR:repo,CLAUDE_PLUGIN_ROOT:root}])for(const file of fs.readdirSync(corpus).filter(f=>f.endsWith('.json')&&f!=='schema-keys.json').sort())for(const extra of file.startsWith('PostToolUse')?[[],['--mutate']]:file.startsWith('SessionStart')?[['--installed',m.VERSION]]:[[]]){
  const r=invoke(file,extra,env);calls++;assert.equal(r.status,0,file);assert.equal(r.stdout,file.startsWith('SessionStart')?notice:'',file);assert.deepEqual(fs.readdirSync(data),['trace.jsonl'],file+': no state, lock, result or worker');
 }
 // The cloud agent runs the Claude project hooks too (S16): no notice, unless the repo opts in with copilotCloud (ADR-0021).
 const cloud={CLAUDE_PROJECT_DIR:repo,COPILOT_CLI:'1',...CLOUD_ENV},cloudFiles=fs.readdirSync(CLOUD).filter(f=>f.includes('-claude')).sort();
 assert.equal(cloudFiles.length,4);for(const file of cloudFiles){const r=invoke(path.join(CLOUD,file),[],cloud);calls++;assert.equal(r.status,0,file);assert.equal(r.stdout,'',file);assert.deepEqual(fs.readdirSync(data),['trace.jsonl'],file);}
 put(path.join(repo,'.mutagate/config.json'),'{"copilotCloud":true}');assert.equal(invoke(path.join(CLOUD,'SessionStart-claude.json'),[],cloud).stdout,notice,'copilotCloud: true');calls++;fs.rmSync(path.join(repo,'.mutagate'),{recursive:true});
 const rows=fs.readFileSync(path.join(data,'trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows.length,calls);assert.ok(rows.every(r=>r.decision==='inherited'&&r.harness==='copilot'),'CLAUDE_* env never makes them claude');
 for(const [dir,env] of [[path.join(repo,'.github'),{}],[path.join(home,'.copilot'),{}],[path.join(repo,'.copilot-home'),{COPILOT_HOME:path.join(repo,'.copilot-home')}]]){put(path.join(dir,'hooks/mutagate.json'),'{}');const r=invoke('SessionStart-new.json',[],env);assert.equal(r.status,0);assert.equal(r.stdout,'',dir);fs.rmSync(dir,{recursive:true});}
 assert.deepEqual(fs.readdirSync(path.join(cache,'repos')),[m.hash(repo)]);assert.deepEqual(fs.readdirSync(data),['trace.jsonl']);assert.ok(!fs.existsSync(path.join(cache,'recorded')),'MUTAGATE_RECORD=1 records no inherited payload');
 // A target with pending results (gateBudgetSec 0) blocks a Claude Stop; inherited Stop and SubagentStop leave its state, `blocks` included, unchanged.
 put(path.join(repo,'.mutagate/config.json'),'{"gateBudgetSec":0}');const key=m.hash('src/calc.js'),seed=JSON.stringify({schema:1,targets:{[key]:{target:'src/calc.js',file:'src/calc.js',language:'typescript',tests:['test/calc.test.js'],testNames:[],blocks:0}},choices:{},warnings:[],events:[],notified:[]});
 const seeded=['Stop-main.json','Stop-subagent.json','SubagentStop-subagent.json'].map(file=>{const p=JSON.parse(fs.readFileSync(path.join(corpus,file),'utf8'));const f=path.join(data,'state',m.hash(p.agent_id||p.session_id)+'.json');put(f,seed);return [file,f];});
 for(const [file,f] of seeded)for(const env of [{},{CLAUDE_PROJECT_DIR:repo}]){const r=invoke(file,[],env);assert.equal(r.status,0,file);assert.equal(r.stdout,'',file);assert.equal(fs.readFileSync(f,'utf8'),seed,file+': state and blocks unchanged');}
 const claude=invoke('Stop-main.json',[],{CLAUDE_PROJECT_DIR:repo},({timestamp,...p})=>p);assert.equal(claude.status,2,'the seeded target blocks a Claude Stop');const after=JSON.parse(fs.readFileSync(seeded[0][1],'utf8')).targets[key];assert.deepEqual([after.pendingBlocked,after.blocks],[true,0],'the pending block uses no round');
 const last=fs.readFileSync(path.join(data,'trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse).at(-1);assert.deepEqual([last.event,last.harness,last.decision,last.exit],['Stop','claude','block',2],'a Claude block traces block, exit 2 (D27)');
});
test('VS Code Claude session target payloads stay claude, not inherited',t=>{const repo=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-vscode-claude-'))),old=process.env.CLAUDE_PROJECT_DIR,dir=path.join(root,'test/payloads/copilot/vscode-claude');t.after(()=>{fs.rmSync(repo,{recursive:true,force:true});if(old===undefined)delete process.env.CLAUDE_PROJECT_DIR;else process.env.CLAUDE_PROJECT_DIR=old;});process.env.CLAUDE_PROJECT_DIR=repo;const files=fs.readdirSync(dir).filter(f=>f.endsWith('.json'));assert.equal(files.length,6);for(const f of files){const c=m.context({repo},JSON.parse(fs.readFileSync(path.join(dir,f),'utf8')));assert.deepEqual([c.profile.inert,c.harness],[false,'claude'],f);}});
for(const executable of ['mutagate.mjs','mutagate-hook.cjs'])test(executable+' Copilot native hook calls: Local and cloud stay inert, no sessionId exits 0, subagent writes register in the root session, raw payloads are recorded',t=>{
 const repo=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-native-')));t.after(()=>rmTree(repo));// detached --mutate handlers still write in it, and their git ls-files runs in it
 const cache=path.join(repo,'.cache'),data=path.join(cache,'repos',m.hash(repo)),corpus=path.join(root,'test/payloads/copilot/cli-native'),put=(f,s='')=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s);},rootId='b738a909-8f72-41f4-8cc6-7e07895006a8';
 put(path.join(repo,'src/calc.js'),'export const add = (a, b) => a + b;\n');put(path.join(repo,'test/calc.test.js'),"import test from 'node:test';\n");
 const base=scrubEnv(),cloud=CLOUD_ENV;
 const invoke=(event,file,{env={},extra=[],edit=p=>p}={})=>spawnSync(process.execPath,[path.join(root,'scripts',executable),'hook',event,'--harness','copilot',...extra],{input:JSON.stringify(edit(recordedPayload(path.join(corpus,file),repo))),env:{...base,CLAUDE_PLUGIN_DATA:cache,CLAUDE_PROJECT_DIR:repo,COPILOT_CLI:'1',MUTAGATE_TRACE:'1',MUTAGATE_RECORD:'1',...env},encoding:'utf8'});
 const write=p=>({...p,toolArgs:{...p.toolArgs,path:path.join(repo,'test/calc.test.js')}}),quiet=r=>{assert.equal(r.status,0,r.stderr);assert.equal(r.stdout+r.stderr,'');},files=id=>Object.values(JSON.parse(fs.readFileSync(path.join(data,'state',m.hash(id)+'.json'),'utf8')).targets).map(t=>t.file);
 quiet(invoke('PostToolUse','postToolUse-create-nested.json',{edit:p=>({...write(p),hook_event_name:'PostToolUse'})}));quiet(invoke('PostToolUse','postToolUse-create-nested.json',{edit:write,env:cloud}));assert.equal(fs.existsSync(cache),false,'VS Code Local (D21) and cloud (D22): no state, trace or recording');
 quiet(invoke('PostToolUse','postToolUse-create.json',{edit:({sessionId,...p})=>write(p)}));assert.equal(fs.existsSync(path.join(data,'state')),false,'no sessionId: no ppid- state');
 quiet(invoke('SubagentStart','subagentStart-custom.json'));quiet(invoke('PostToolUse','postToolUse-create-nested.json',{edit:write}));assert.deepEqual(files(rootId),['src/calc.js'],'depth 2 registers in the root session');
 quiet(invoke('PostToolUse','postToolUse-create.json',{extra:['--mutate'],edit:p=>({...p,toolArgs:{path:path.join(repo,'notes.txt')}})}));
 quiet(invoke('PostToolUse','postToolUse-create.json',{edit:write,env:cloud}));// an inert cloud call adds no trace row or recording to an existing data dir (D22)
 put(path.join(repo,'.mutagate/config.json'),'{"copilotCloud":true}');quiet(invoke('PostToolUse','postToolUse-create.json',{edit:write,env:cloud}));assert.deepEqual(files(JSON.parse(fs.readFileSync(path.join(corpus,'postToolUse-create.json'))).sessionId),['src/calc.js'],'cloud with copilotCloud: true runs as local');
 quiet(invoke('PostToolUse','postToolUse-create-subagent.json',{edit:({parentAgentId,...p})=>write(p)}));
 const rows=fs.readFileSync(path.join(data,'trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.deepEqual(rows.map(r=>[r.event,r.harness,r.decision,r.session]),[['PostToolUse','copilot','error',null],['SubagentStart','copilot','allow',rootId],['PostToolUse','copilot','allow',rootId],['PostToolUse','copilot','allow','cd7224a0-0295-47fa-a7c8-5c2b4ca69873'],['PostToolUse','copilot','allow','cd7224a0-0295-47fa-a7c8-5c2b4ca69873'],['PostToolUse','copilot','allow','361ceb94-8b5e-4393-8450-b0a8b70b3bbb']],'CLAUDE_PROJECT_DIR never makes a tagged call claude');assert.deepEqual(rows.map(r=>r.chain),[undefined,undefined,undefined,undefined,undefined,'unresolved'],'a subagent call without parentAgentId keeps its own session, traced');assert.deepEqual(rows.map(r=>r.agent),[undefined,'76bf5d09-c554-4518-9e0b-46d000a7dc39','20a9a7dc-e1a7-45df-9825-9aa7200a3195',undefined,undefined,'361ceb94-8b5e-4393-8450-b0a8b70b3bbb'],'subagent calls name their agent: the eval tells a subagent agentStop from the root one');
 const recorded=path.join(cache,'recorded','copilot'),raw=fs.readdirSync(recorded).sort().map(f=>[f.split('-')[0],JSON.parse(fs.readFileSync(path.join(recorded,f),'utf8'))]);assert.deepEqual(raw.map(([e])=>e).sort(),['PostToolUse','PostToolUse','PostToolUse','PostToolUse','SubagentStart'],'one raw payload per call, none from the --mutate handler');assert.ok(raw.every(([,p])=>!('session_id' in p)&&!('tool_input' in p)),'raw, not normalized');
});
test('every result-affecting helper is hashed into fingerprint',()=>{
 const list=JSON.parse(fs.readFileSync(path.join(root,'scripts/mutagate.mjs'),'utf8').match(/const helpers = (\[[^\]]*\])/)[1].replaceAll("'",'"'));
 assert.ok(list.includes('scope.cjs'), 'Score scope affects Results (ADR-0033)');
 for(const f of fs.readdirSync(path.join(root,'scripts')).filter(f=>f.endsWith('.cjs')&&!['install.cjs','doctor.cjs','prune.cjs','copilot.cjs','harness.cjs','base.cjs','mutagate-hook.cjs'].includes(f)))assert.ok(list.includes(f),f);
});
test('size limits and Kotlin labeled-corpus precision',()=>{
 assert.ok(fs.readFileSync(path.join(root,'scripts/mutagate.mjs'),'utf8').split('\n').length<1400);
 const arch=fs.readFileSync(path.join(root,'AGENTS.md'),'utf8').split('\n## Architecture\n')[1].split('\n## ')[0];assert.ok(arch.split(/\s+/).filter(Boolean).length<1100,'AGENTS.md Architecture is a code map; ADR text lives in docs/adr/');
 const base=path.join(root,'test/fixtures/kotlin-gradle');
 const rules=JSON.parse(fs.readFileSync(path.join(root,'references/kotlin-junk.yaml'))),data=JSON.parse(fs.readFileSync(path.join(base,'labeled-mutants.json'))),corpus=data.mutants;
 const classify=x=>outcome.junkRule(x,rules,fs.readFileSync(path.join(base,'src/main/kotlin/acme',x.file),'utf8'));
 const flagged=corpus.filter(classify),real=corpus.filter(x=>x.label==='real');
 assert.ok(corpus.length>=100);assert.ok(flagged.length>=30);assert.ok(real.length>=25);
 for(const pattern of ['data-class','default-argument','when-mapping','coroutine','inline','lateinit','source-logic'])assert.ok(corpus.some(x=>x.pattern===pattern),pattern);
 assert.ok(flagged.filter(x=>x.label==='junk').length/flagged.length>=.95);
 assert.ok(real.filter(classify).length/real.length<=.02);
 const raw=m.runners().parsePitXML(fs.readFileSync(path.join(root,'test/corpus/kotlin-unfiltered.xml'),'utf8'));
 assert.deepEqual(corpus.map(({label,pattern,rationale,...x})=>x),raw);
 for(const method of ['equals','hashCode','toString'])assert.ok(real.some(x=>x.class==='acme.OverrideProfile'&&x.method===method&&!classify(x)));

});
test('shipped version metadata matches CI pins',()=>{const versions=JSON.parse(fs.readFileSync(path.join(root,'references/versions.json')));for(const name of ['gomutants','gremlins'])assert.equal(m.runners().TOOLS[name].split('@v')[1],versions[name]);for(const name of ['dotnet-stryker','cargo-mutants'])assert.equal(m.runners().TOOLS[name],versions[name],name);const jars=JSON.parse(fs.readFileSync(path.join(root,'references/jars.json')));for(const name of ['pitest','pitest-command-line','pitest-entry'])assert.equal(jars.find(x=>x.artifact===name).version,versions.pitest,name);assert.equal(jars.find(x=>x.artifact==='pitest-junit5-plugin').version,versions['pitest-junit5-plugin']);assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'references/versions.json'))),JSON.parse(fs.readFileSync(path.join(root,'test/harness-versions.json'))));});
test('package.json version is the engine VERSION',()=>{assert.equal(JSON.parse(fs.readFileSync(path.join(root,'package.json'))).version,m.VERSION);});
test('README harness table names the project config of each installable harness',async()=>{const {configFile}=(await import('../scripts/install.cjs')).default,table=fs.readFileSync(path.join(root,'README.md'),'utf8').split('### Harnesses\n\n')[1].split('\n\n')[0];for(const a of ['claude','codex','opencode','pi','copilot'])assert.ok(table.includes('`'+path.relative('/r',configFile(a,'project',{repo:'/r'})).replaceAll(path.sep,'/')+'`'),a);});
// AGENTS.md points to ADR-0022 for the profile names, methods and fields: its three lists are exactly what harness.cjs and copilot.cjs define.
test('ADR-0022 lists exactly the harness profiles, the profile methods and the data fields of the code',()=>{const adr=fs.readFileSync(path.join(root,'docs/adr/0022-harness-profiles.md'),'utf8'),ps=m.harness().profiles;
 const list=re=>{const s=adr.match(re)?.[1];assert.ok(s,`ADR-0022 has no sentence ${re}`);return [...s.matchAll(/`(\w+)`/g)].map(x=>x[1]).sort();},keys=fn=>[...new Set(Object.values(ps).flatMap(p=>Object.keys(p).filter(k=>(typeof p[k]==='function')===fn)))].sort();
 assert.deepEqual(list(/uses one harness profile: (.*?)\. /),Object.keys(ps).sort());assert.deepEqual([...list(/the methods that differ: (.*?)\. /),...list(/The small hooks are (.*?)\. /)].sort(),keys(true));assert.deepEqual(list(/The data fields are (.*?)\. /),keys(false));});
test('only the Target lifecycle section writes the session state and reads its lifecycle fields, apart from the Copilot outbox and stopStreak (ADR-0031)',()=>{
 const src=fs.readFileSync(path.join(root,'scripts/mutagate.mjs'),'utf8').split('\n'),a=src.findIndex(l=>l.startsWith('// Target lifecycle (ADR-0031)')),b=src.findIndex(l=>l.startsWith('// End of the Target lifecycle (ADR-0031).'));
 const body=s=>{const i=src.findIndex(l=>l.startsWith(s));return [i,src.indexOf('}',i)];},skip=[[a,b],body('export function state('),body('export async function updateState(')];// the section, and the state read and the transaction under it
 assert.ok(skip.every(([i,j])=>i>=0&&j>i),'both markers in order, state and updateState');
 // A line scan: the fields no query gives in any form (dot, bracket, destructuring), the state only as .targets or .warnings (no alias), the
 // fields of situation and sessionFacts only from them, no bracket access and no destructuring of the state or of a record of it.
 const foundField=/(?<!\.)\.\s*found\b|\[\s*(['"`])found\1\s*\]|(?:\{|,)\s*found\s*(?::\s*\w+)?\s*(?:[,=][^{};]*)?\}\s*(?:=|\)\s*(?:=>|\{)|of\b)/;
 const workerOption='const key = args.key, marked = args.found;',worker=src.findIndex(l=>l.trim()==="if (cmd === 'worker') {"),workerEnd=src.indexOf('    }',worker);
 assert.ok(worker>=0&&workerEnd>worker);
 assert.equal(src.slice(a,b).join('\n').match(/\bupdateState\(/g)?.length,12,'lifecycle transactions');
 const rules=[/\bupdateState\(/,/\b(generation|resultGeneration|pendingBlocked|errorBlocked|mutantsDropped|belowMutants|reported|configWarned|rerun_[r]equested)\b|\.fingerprint\b/,/\bstate\((?!c\)\.(targets|warnings)\b)/,/(?<!\bv|\.)\.(lastRunMs|blocks|changedAt)\b/,/(?<!sessionFacts\(c\))\.(edited|editedAt|choices)\b/,/\bs\.(targets|choices|edited|config|events|notified)\b/,
  /\[\s*(['"`])(lastRunMs|blocks|changedAt|edited|editedAt|choices|fingerprint)\1\s*\]/,/\}\s*(=\s*|\]?\s*\bof\b.*)\bstate\(|\bstate\(\w*\)\.targets\)\.\w+\(\s*\(\s*(\{|\[[^\]]*\{)/],flag=(l,inWorker=false)=>[...rules,foundField].filter(r=>r.test(inWorker&&l.trim()===workerOption?l.replace('args.found','true'):l)),bad=[];
 assert.deepEqual(flag(workerOption,true),[]);assert.ok(flag(workerOption).length);
 for(const l of ['const {pendingBlocked} = state(c).targets[key]','t["generation"]','const s = state(c);','t.found',"t['found']",'const {found: mark}=t','args.found = true'])assert.ok(flag(l).length,`the scan misses ${l}`);
 src.forEach((l,i)=>{if(skip.some(([x,y])=>i>=x&&i<=y)||/^\s*\/\//.test(l))return;for(const r of flag(l,i>worker&&i<workerEnd))bad.push(`${i+1}: ${r}: ${l.trim().slice(0,100)}`);});
 assert.deepEqual(bad,[]);
 // The helpers: only copilot.cjs calls state or updateState (its 3 writes: the outbox and stopStreak), so no other helper reaches a session field;
 // none reads a lifecycle field of a record. t.choices in runners.cjs, the Runner input of execute, is the one .choices a helper may read.
 const own=/\.(generation|resultGeneration|changedAt|pendingBlocked|errorBlocked|mutantsDropped|belowMutants|lastRunMs|blocks|fingerprint|edited|editedAt|reported|configWarned)\b|(?<!\bt)\.choices\b|\[\s*(['"`])(generation|resultGeneration|changedAt|pendingBlocked|errorBlocked|mutantsDropped|belowMutants|lastRunMs|blocks|fingerprint|edited|editedAt|reported|configWarned|choices)\2\s*\]|[{,]\s*(generation|resultGeneration|changedAt|pendingBlocked|errorBlocked|mutantsDropped|belowMutants|lastRunMs|blocks|reported|configWarned)\s*[,}=]/;
 for(const f of fs.readdirSync(path.join(root,'scripts')).filter(f=>f.endsWith('.cjs')&&f!=='mutagate-hook.cjs')){// the generated runtime is mutagate.mjs, scanned above
  const code=fs.readFileSync(path.join(root,'scripts',f),'utf8').split('\n').filter(l=>!/^\s*\/\//.test(l)),n=re=>code.join('\n').match(re)?.length??0;
  assert.equal(n(f==='copilot.cjs'?/\bupdateState\(/g:/\bupdateState\b/g),f==='copilot.cjs'?3:0,f);if(f!=='copilot.cjs')assert.equal(n(/\bstate\(/g),0,f);
  // doctor destructures its harness install list. Keep the exception on that exact parameter.
  const installList=l=>f==='doctor.cjs'&&l==='function copilotChecks(c, { inst, cp, found, detected, cli }) {';
  assert.deepEqual(code.filter(l=>own.test(l)||foundField.test(l)&&!installList(l)),[],f);
 }
});
