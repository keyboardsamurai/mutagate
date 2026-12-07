// The stable surface from 1.0 (ADR-0028). Each list below is literal, never derived from the code. A failure means the surface changed:
// edit the list only on purpose, with a CHANGELOG entry, and in a major version unless ADR-0028 allows the change in a minor one.
// The scans find a command only as `cmd === 'x'` after the one `cmd = args._[0] || 'help'`, and a flag only as `args.x` in the engine and each scripts/*.cjs;
// the commands test fails on another form.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import * as m from '../scripts/mutagate.mjs';
import outcome from '../scripts/outcome.cjs';
const norm = (raw, c, t, meta = {}) => m.normalize(outcome.classify({ raw, kotlinTier: meta.kotlinTier }, t, c.repo).raw, c, t, meta);
import doctor from '../scripts/doctor.cjs';
import {rmTree,scrubEnv} from './scratch.mjs';
const root=path.resolve(import.meta.dirname,'..'),posix=process.platform!=='win32',read=f=>fs.readFileSync(path.join(root,f),'utf8');
// key, default (its JSON type is the type of the key), flag, environment variable, another valid value (null: none)
const CONFIG=[
 ['schema',1,'--schema','MUTAGATE_SCHEMA',null],
 ['mode','gate','--mode','MUTAGATE_MODE','advise'],
 ['threshold',0.8,'--threshold','MUTAGATE_THRESHOLD',0.5],
 ['maxSurvivors',10,'--max-survivors','MUTAGATE_MAX_SURVIVORS',3],
 ['maxRounds',2,'--max-rounds','MUTAGATE_MAX_ROUNDS',0],
 ['runBudgetSec',300,'--run-budget-sec','MUTAGATE_RUN_BUDGET_SEC',600],
 ['gateBudgetSec',120,'--gate-budget-sec','MUTAGATE_GATE_BUDGET_SEC',30],
 ['gateWaitSec',60,'--gate-wait-sec','MUTAGATE_GATE_WAIT_SEC',5],
 ['countNoCoverage',true,'--count-no-coverage','MUTAGATE_COUNT_NO_COVERAGE',false],
 ['gateSecondaries',false,'--gate-secondaries','MUTAGATE_GATE_SECONDARIES',true],
 ['languages',['java','kotlin','python','typescript','go','csharp'],'--languages','MUTAGATE_LANGUAGES',['java','rust']],
 ['testGlobs',[],'--test-globs','MUTAGATE_TEST_GLOBS',['**/*Spec.java']],
 ['mainRoots',[],'--main-roots','MUTAGATE_MAIN_ROOTS',['app/src']],
 ['exclude',['**/generated/**','**/build/**'],'--exclude','MUTAGATE_EXCLUDE',['out/**']],
 ['kotlinTier','auto','--kotlin-tier','MUTAGATE_KOTLIN_TIER','B'],
 ['goRunner','auto','--go-runner','MUTAGATE_GO_RUNNER','gremlins'],
 ['goTags','','--go-tags','MUTAGATE_GO_TAGS','integration'],
 ['allowAgentWaivers',false,'--allow-agent-waivers','MUTAGATE_ALLOW_AGENT_WAIVERS',true],
 ['copilotCloud',false,'--copilot-cloud','MUTAGATE_COPILOT_CLOUD',true],
 ['scoreScope','target','--score-scope','MUTAGATE_SCORE_SCOPE','diff'],
];
const PROSE={languages:'all except Rust'},OUTSIDE=['copilotCloud'],VALUES={scoreScope:['target','diff'],mode:['gate','advise'],kotlinTier:['auto','A','B'],goRunner:['auto','gomutants','gremlins']}; // OUTSIDE: experimental (D8)
const USAGE={ // command: its `--help` line
 run:'mutagate: run <test> [--target <target>] [--sync] [--json]',
 check:'mutagate: check [--wait seconds] [--json]',
 status:'mutagate: status [--json]',
 detect:'mutagate: detect',
 doctor:'mutagate: doctor [--json]',
 waive:'mutagate: waive <id> --reason <reason> [--apply (human only)]',
 install:'mutagate: install|uninstall --agent auto|claude|codex|opencode|pi|copilot [--scope project|user]',
 uninstall:'mutagate: install|uninstall --agent auto|claude|codex|opencode|pi|copilot [--scope project|user]',
 version:'mutagate: version',
};
const INTERNAL=['help','hook','worker','prune'],FLAGS=['agent','apply','help','json','reason','repo','scope','sync','target','version','wait'],
 INTERNAL_FLAGS=['found','harness','installed','key','mutate','record','timeout'],BOOLEAN=['apply','found','json','mutate','record','sync','version']; // BOOLEAN: never takes the next word
// args → exit code of the CLI in an empty repo with no session targets
const EXITS=[[['version'],0],[['help'],0],[[],0],[['run','-h'],0],[['nosuch'],2],[['run'],2],[['waive'],2],[['check','--wait','-1'],2],[['install','--agent','auto'],2],[['install','--agent','nosuch'],2],[['uninstall','--agent','claude','--scope','x'],2],[['check'],1],[['status'],0],[['detect'],0],[['doctor'],3]];
// args → exit code of run in that repo with test_probe.py, a Python test with no production file: a disabled language 0, no single Target 1
const LONE=[[['run','test_probe.py','--languages','["java"]'],0],[['run','test_probe.py','--sync','--languages','["java"]'],0],[['run','test_probe.py'],1],[['run','test_probe.py','--sync'],1]];
// args → exit code of the CLI in the Java repo of `java` after a below Result with one Survivor (ID) for TEST; src/test/java/FooTest.java fits three Targets
const TEST='src/test/java/acme/FooTest.java',SCORED=[[['run',TEST],0],[['run',TEST,'--sync'],1],[['run','src/test/java/FooTest.java'],1],[['waive','ID','--reason','equivalent'],0],[['check'],1],[['status'],0]];
// Result → verdict code: pass 0, below 1, pending 1, unscored 1 (0 with no mutants to test or known empty diff scope), error 3
const VERDICTS=[[{status:'pass'},0],[{status:'below'},1],[null,1],[{status:'unscored',error:'no mutants to test in Foo.java'},0],[{status:'unscored',scope:'diff',scope_empty:true,scope_fallback:null,error:'no mutants on lines changed since the Session base in Foo.java'},0],[{status:'unscored',error:'budget exceeded'},1],[{status:'error',attempts:2},3],[{status:'error',attempts:2,agent_caused:true},3]];
const INSTALL={ // harness: [project file, user file, user file under its env var]
 claude:['.claude/settings.json','.claude/settings.json'],
 codex:['.codex/hooks.json','.codex/hooks.json',['CODEX_HOME','hooks.json']],
 copilot:['.github/hooks/mutagate.json','.copilot/hooks/mutagate.json',['COPILOT_HOME','hooks/mutagate.json']],
 opencode:['.opencode/plugins/mutagate.js','.config/opencode/plugins/mutagate.js',['XDG_CONFIG_HOME','opencode/plugins/mutagate.js']],
 pi:['.pi/extensions/mutagate.ts','.pi/agent/extensions/mutagate.ts'],
};
const ENTRY_POINTS=['scripts/mutagate','scripts/hook','scripts/mutagate-hook.cjs'];
// environment variables that the scripts name, besides those of CONFIG: stable (D1, D2), and internal or free in a minor version (D2, D7)
const ENV=['MUTAGATE_CONFIG','MUTAGATE_NODE','MUTAGATE_OFFLINE','MUTAGATE_SESSION'],INTERNAL_ENV=['MUTAGATE_DEBUG','MUTAGATE_HARNESS','MUTAGATE_HOOK_SESSION','MUTAGATE_RECORD','MUTAGATE_TRACE'];
const RESULT={schema:1,title:'mutagate result v1',
 required:['schema','target','language','runner','tests','started_at','duration_ms','score','threshold','status','error','survivors','filtered','killed','survived','timed_out','no_coverage','filtered_junk','waived','error_mutants'],
 survivor:['id','file','line','method','mutator','plain','severity','in_diff','waived'],status:['below','pass','error','unscored'],
 language:['java','kotlin','python','typescript','go','csharp','rust'],runner:['pitest','mutmut','stryker','gomutants','gremlins','stryker-net','cargo-mutants']};
// sha256 of references/result-schema.json with LF line ends: update it only on purpose, with a CHANGELOG entry (D4, D7).
const RESULT_SHA256='a01620e3d7b37c07b1a81b823bc04131e2fd0ea06d0712c834bcff0c59fbff27';

const tmp=t=>{const d=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-surface-')));t.after(()=>rmTree(d));return d;};
const put=(f,s)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s);};
const baseEnv=(dir,extra={})=>{const e={...scrubEnv(),HOME:path.join(dir,'home'),USERPROFILE:path.join(dir,'home'),CLAUDE_PLUGIN_DATA:path.join(dir,'cache'),MUTAGATE_SESSION:'surface'};delete e.XDG_CONFIG_HOME;return {...e,...extra};};
const cli=(dir,args,env={},input='',engine='scripts/mutagate-hook.cjs')=>spawnSync(process.execPath,[path.join(root,engine),...args],{cwd:path.join(dir,'repo'),input,encoding:'utf8',env:baseEnv(dir,env),timeout:60000});
const repoDir=t=>{const d=tmp(t);fs.mkdirSync(path.join(d,'repo'));fs.mkdirSync(path.join(d,'home'));return d;};
// doctor --json through main, with the doctor.cjs code of the configuration checks only: the other checks need a project and a toolchain.
const doctorRun=(dir,env)=>spawnSync(process.execPath,['--input-type=module','-e',`import d from ${JSON.stringify(new URL('../scripts/doctor.cjs',import.meta.url).href)};const code=d.code;
 d.code=x=>code({checks:x.checks.filter(c=>c.name==='configuration')});const {main}=await import(${JSON.stringify(new URL('../scripts/mutagate.mjs',import.meta.url).href)});
 process.exitCode=await main(['doctor','--json','--repo',${JSON.stringify(path.join(dir,'repo'))}]);`],{cwd:path.join(dir,'repo'),encoding:'utf8',env:baseEnv(dir,env),timeout:60000});
// A Java repo and the context of the CLI in it (session MUTAGATE_SESSION of baseEnv), so the CLI reads a Result that runTarget writes here.
const java=t=>{const d=repoDir(t),repo=path.join(d,'repo'),root=path.join(d,'cache'),data=path.join(root,'repos',m.hash(repo)),session=m.hash('surface');
 for(const [f,s] of Object.entries({'build.gradle':"plugins { id 'java' }",'src/main/java/acme/Foo.java':'package acme; public class Foo { public int price(int n) { return n >= 5 ? 10 : 20; }}',[TEST]:'package acme; public class FooTest {}',
  'src/main/java/one/Foo.java':'package one; public class Foo {}','src/main/java/two/Foo.java':'package two; public class Foo {}','src/test/java/FooTest.java':'public class FooTest {}'}))put(path.join(repo,f),s);
 return {d,repo,c:{repo,root,data,session,sid:'surface',harness:'claude',profile:m.harness().profiles.claude,args:{},config:structuredClone(m.DEFAULTS),errors:[],unknown:[],stateFile:path.join(data,'state',session+'.json')}};};
const RAW=[{file:'Foo.java',class:'acme.Foo',line:1,method:'price',mutator:'CONDITIONALS_BOUNDARY',description:'changed conditional boundary',status:'SURVIVED'}];
const ID='96b48d27bd5ec44683849f58ed912c846045ac09',ID_KEY='bcf90259e8c19326e8456550c94bdb8f502b1d01'; // the Survivor ids of RAW without and with mutation_key 'k'
const walk=d=>fs.existsSync(d)?fs.readdirSync(d,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>path.relative(d,path.join(e.parentPath,e.name)).split(path.sep).join('/')).sort():[];

test('config: the keys, their defaults and types are the pinned ones; the README table lists each key with its default',()=>{
 assert.deepStrictEqual({...m.DEFAULTS},Object.fromEntries(CONFIG.map(([k,d])=>[k,d])),'a new, removed or changed config key or default is a change of the stable surface');
 const section=read('README.md').split('\n## Configuration\n')[1].split('\n## ')[0],rows=[...section.matchAll(/^\| `(\w+)` \| (.+?) \| (.+) \|$/gm)];
 assert.deepEqual(rows.map(r=>r[1]).sort(),CONFIG.map(([k])=>k).sort(),'README Configuration table');
 for(const [,k,cell,text] of rows){const d=CONFIG.find(x=>x[0]===k)[1];if(/^`.*`$/.test(cell))assert.deepEqual(JSON.parse(cell.slice(1,-1)),d,`README default of ${k}`);else assert.equal(cell,PROSE[k],`README default of ${k}`);assert.equal(/outside the stable surface/.test(text)&&!/\brust\b/.test(text),OUTSIDE.includes(k),`README marks ${k}`);}
});
test('config: each key is a flag, an environment variable and a file key of its type; the pinned values stay valid',t=>{
 const d=repoDir(t),repo=path.join(d,'repo'),cache=path.join(d,'cache'),file=path.join(repo,'.mutagate/config.json'),raw=v=>typeof v==='string'?v:JSON.stringify(v);
 for(const [k,,flag,env,v] of CONFIG.filter(x=>x[4]!==null)){
  fs.rmSync(file,{force:true});
  for(const [args,vars] of [[{[flag.slice(2)]:raw(v)},{}],[{},{[env]:raw(v)}]]){const r=m.configFor(repo,cache,args,vars);assert.deepEqual([r.errors,r.config[k]],[[],v],`${k} through ${Object.keys(args)[0]||Object.keys(vars)[0]}`);}
  put(file,JSON.stringify({[k]:v}));assert.deepEqual(m.configFor(repo,cache,{},{}).config[k],v,`${k} in the project file`);
  const wrong=typeof v==='string'?1:typeof v==='number'?'1':typeof v==='boolean'?'true':'x';put(file,JSON.stringify({[k]:wrong}));
  assert.ok(m.configFor(repo,cache,{},{}).errors.includes(`invalid ${k}`),`${k} rejects a value of another type`);}
 for(const [k,values] of Object.entries(VALUES))for(const v of values){put(file,JSON.stringify({[k]:v}));assert.deepEqual(m.configFor(repo,cache,{},{}).errors,[],`${k}: ${v}`);}
 put(file,'{"schema":2}');assert.equal(m.configFor(repo,cache,{},{}).errors.length,1,'schema: only 1');
});
test('config: MUTAGATE_CONFIG names the project file in place of .mutagate/config.json; the project file wins over the user file',t=>{
 const d=repoDir(t),repo=path.join(d,'repo'),cache=path.join(d,'cache'),alt=path.join(repo,'cfg/alt.json');
 put(path.join(repo,'.mutagate/config.json'),'{"threshold":0.7}');put(alt,'{"threshold":0.6,"treshold":1}');put(path.join(cache,'config.json'),'{"threshold":0.5,"mode":"advise"}');
 const r=m.configFor(repo,cache,{},{MUTAGATE_CONFIG:'cfg/alt.json'});
 assert.deepEqual([r.errors,r.unknown,r.config.threshold,r.config.mode],[[],[`unknown config key: treshold in ${alt}`],0.6,'advise']);
 assert.equal(m.configFor(repo,cache,{},{}).config.threshold,0.7,'.mutagate/config.json without MUTAGATE_CONFIG');
});
test('commands: the dispatched commands, their --help lines, the flags the engine reads, the boolean flags and the environment variables the scripts name are the pinned ones',async()=>{
 const src=read('scripts/mutagate.mjs');
 assert.deepEqual(src.match(/\bcmd =[^=].*/g),["cmd = args._[0] || 'help',"],'the command is the first word, with no alias');
 assert.deepEqual([...new Set([...src.matchAll(/\bcmd === '(\w+)'/g)].map(x=>x[1]))].sort(),[...Object.keys(USAGE),...INTERNAL].sort(),'a new or removed command');
 const code=['scripts/mutagate.mjs',...fs.readdirSync(path.join(root,'scripts')).filter(f=>f.endsWith('.cjs')).map(f=>'scripts/'+f)];
 const read_=code.flatMap(f=>[...read(f).matchAll(/\bargs\??\.([a-z]\w*)/g)].map(x=>x[1])).filter(x=>!['length','map','push'].includes(x)); // an array named args (the argv length; runners.cjs: a tool command). A literal list: a flag named as another array method stays visible
 for(const f of code)assert.doesNotMatch(read(f),/\]\.includes\(cmd\)|switch ?\(cmd\)|\} ?= ?args\b|\bargs\??\.?\[['"`]/,`${f}: a command other than cmd === 'x' or a flag other than args.x`);
 assert.deepEqual([...new Set(read_)].sort(),[...FLAGS,...INTERNAL_FLAGS].sort(),'a new or removed flag');
 const scripts=['hook','mutagate',...fs.readdirSync(path.join(root,'scripts')).filter(f=>/\.[mc]js$/.test(f)),...fs.readdirSync(path.join(root,'scripts/adapters')).map(f=>'adapters/'+f)];
 const named=new Set(scripts.flatMap(f=>read('scripts/'+f).match(/\bMUTAGATE_[A-Z][A-Z_]*\b/g)??[]).filter(x=>x!=='MUTAGATE_CP'&&!CONFIG.some(k=>k[3]===x))); // MUTAGATE_CP: a Gradle output marker
 assert.deepEqual([...named].sort(),[...ENV,...INTERNAL_ENV].sort(),'a new or removed environment variable');
 for(const f of [...FLAGS,...INTERNAL_FLAGS])assert.deepEqual(m.parseArgs([`--${f}`,'x']),BOOLEAN.includes(f)?{_:['x'],[f]:true}:{_:[],[f]:'x'},`--${f}`);
 const log=console.log,out=[];console.log=s=>out.push(s);
 try{for(const [cmd,line] of Object.entries(USAGE)){out.length=0;assert.equal(await m.main([cmd,'--help']),0);assert.deepEqual(out,[line],cmd);}}finally{console.log=log;}
});
test('exit codes: the CLI, the Target verdicts and their fold are the pinned ones',t=>{
 const d=repoDir(t);
 for(const [args,code] of EXITS){const r=cli(d,[...args,'--repo',path.join(d,'repo')],{PATH:path.dirname(process.execPath)});assert.equal(r.status,code,`${args.join(' ')||'(none)'}: ${r.stderr}`);}
 put(path.join(d,'repo/test_probe.py'),'def test_x():\n    pass\n');
 for(const [args,code] of LONE){const r=cli(d,[...args,'--repo',path.join(d,'repo')],{PATH:path.dirname(process.execPath)});assert.equal(r.status,code,`${args.join(' ')}: ${r.stdout}${r.stderr}`);}
 put(path.join(d,'repo/.claude/settings.json'),'{');assert.equal(cli(d,['install','--agent','claude','--repo',path.join(d,'repo')]).status,3,'an infrastructure error: a hook file that is not JSON');
 const c={data:path.join(d,'none')};
 for(const [r,code] of VERDICTS)assert.equal(m.verdict(c,'k',{},r).code,code,JSON.stringify(r));
 assert.equal(m.exitCode(3,{kind:'below',code:1}),1,'a below target gives 1');assert.equal(m.exitCode(1,{kind:'error',code:3}),1,'else the first nonzero code holds');
 assert.deepEqual([doctor.code({checks:[{pass:true},{pass:true,warn:true}]}),doctor.code({checks:[{pass:true},{pass:false}]})],[0,3],'doctor: 0 when each check passes, else 3');
});
test('exit codes: run, waive, check and status with a Result, and run with a test that fits more than one Target; status --json with no fresh Result; waive --apply',async t=>{
 const {d,repo,c}=java(t),reg=await m.register(c,TEST),id=(await m.runTarget(c,m.targetKey(reg.targets[0]),async()=>({raw:RAW}))).survivors[0].id;
 const run=a=>cli(d,[...a,'--repo',path.join(d,'repo')],{PATH:path.dirname(process.execPath)},'','scripts/mutagate.mjs');
 for(const [args,code] of SCORED){const a=args.map(x=>x==='ID'?id:x),r=run(a);assert.equal(r.status,code,`${a.join(' ')}: ${r.stdout}${r.stderr}`);}
 const [s]=JSON.parse(run(['status','--json']).stdout),w=JSON.parse(run(['waive',id,'--reason','equivalent']).stdout);
 assert.deepEqual([JSON.parse(run(['run',TEST,'--sync','--json']).stdout).schema,['target','file','tests','result'].filter(k=>!(k in s)),s.result?.schema,Object.keys(w)],[1,[],1,['id','target','reason','by','at']],'the Result in run --sync --json and status --json; the waiver of waive');
 await m.register(c,'src/test/java/FooTest.java','one.Foo'); // a Target with no fresh Result; registered here, so no worker runs it
 assert.equal(JSON.parse(run(['status','--json']).stdout).find(x=>x.target==='one.Foo').result,null,'status --json: result null with no fresh Result');
 const applied=JSON.parse(run(['waive',id,'--reason','equivalent','--apply']).stdout);
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo,'.mutagate/waivers.json'),'utf8')),{schema:1,waivers:[applied]},'waive --apply writes the waiver file');
});
test('exit codes: a signal after a tool started exits 128+signo',{skip:!posix},async t=>{
 const d=tmp(t),ready=path.join(d,'ready'),tool=`require('node:fs').writeFileSync(${JSON.stringify(ready)},'');setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['--input-type=module','-e',`import {runners} from ${JSON.stringify(new URL('../scripts/mutagate.mjs',import.meta.url).href)};await runners().command(process.execPath,['-e',${JSON.stringify(tool)}],{timeout:60000});`],{stdio:'ignore'});
 const exit=new Promise(r=>child.on('close',(status,signal)=>r({status,signal})));
 for(let i=0;i<200&&!fs.existsSync(ready);i++)await new Promise(r=>setTimeout(r,25));
 child.kill('SIGINT');assert.deepEqual(await exit,{status:130,signal:null});
});
test('hooks fail open: a malformed payload and an unknown event exit 0 through the hook entry point',{skip:!posix},t=>{
 const d=repoDir(t);for(const f of ENTRY_POINTS)assert.ok(fs.existsSync(path.join(root,f)),f);
 for(const [event,input] of [['Stop','{'],['Unknown',JSON.stringify({cwd:path.join(d,'repo'),session_id:'s'})]]){const r=spawnSync('sh',[path.join(root,'scripts/hook'),event],{input,encoding:'utf8',env:baseEnv(d)});assert.equal(r.status,0,event);}
 const r=spawnSync('sh',[path.join(root,'scripts/mutagate'),'version'],{encoding:'utf8',env:baseEnv(d)});assert.deepEqual([r.status,r.stdout],[0,`mutagate ${m.VERSION}\n`]);
});
test('environment: the cache root and MUTAGATE_NODE for the entry points',{skip:!posix},t=>{
 const d=repoDir(t),a=path.join(d,'a'),b=path.join(d,'b'),user=path.join(d,'home/.cache/mutagate/config.json'),fake=path.join(d,'node');
 assert.deepEqual([m.cacheRoot({CLAUDE_PLUGIN_DATA:a,XDG_CACHE_HOME:b}),m.cacheRoot({XDG_CACHE_HOME:b})],[a,path.join(b,'mutagate')]);
 put(user,'{"treshold":1}');const r=cli(d,['check','--repo',path.join(d,'repo')],{CLAUDE_PLUGIN_DATA:undefined,XDG_CACHE_HOME:undefined});
 assert.ok(r.stdout.startsWith(`mutagate: unknown config key: treshold in ${user}\n`),'the user file under ~/.cache/mutagate: '+r.stdout+r.stderr);
 fs.writeFileSync(fake,'#!/bin/sh\necho fake "$@"\n',{mode:0o755});
 for(const [f,args,out] of [['scripts/mutagate',['version'],'version'],['scripts/hook',['Stop'],'hook Stop']]){const x=spawnSync('sh',[path.join(root,f),...args],{encoding:'utf8',env:baseEnv(d,{MUTAGATE_NODE:fake})});assert.equal(x.stdout,`fake ${path.join(root,'scripts/mutagate-hook.cjs')} ${out}\n`,f);}
});
test('environment: ARCMUTATE_LICENCE or arcmutate-licence.txt in the repo root make kotlinTier auto use Tier A',t=>{
 const d=repoDir(t),repo=path.join(d,'repo'),tier=env=>JSON.parse(cli(d,['detect','--repo',repo],env,'','scripts/mutagate.mjs').stdout).kotlinTier,none={ARCMUTATE_LICENCE:undefined};
 put(path.join(repo,'build.gradle.kts'),'');put(path.join(repo,'src/main/kotlin/Foo.kt'),'class Foo\n');
 assert.deepEqual([tier(none),tier({ARCMUTATE_LICENCE:'key'})],['B','A']);
 put(path.join(repo,'arcmutate-licence.txt'),'key');assert.equal(tier(none),'A');
 assert.match(read('scripts/runners.cjs'),/'arcmutate-licence\.txt'\)\) \|\| process\.env\.ARCMUTATE_LICENCE\b/,'the runner decides Tier A by the same two names');
});
test('result format: schema 1 with the pinned required fields and enums',()=>{
 const s=JSON.parse(read('references/result-schema.json')),p=s.properties;
 assert.deepEqual({schema:p.schema.const,title:s.title,required:s.required,survivor:p.survivors.items.required,status:p.status.enum,language:p.language.enum,runner:p.runner.enum},RESULT);
 assert.equal(crypto.createHash('sha256').update(read('references/result-schema.json').replaceAll('\r\n','\n')).digest('hex'),RESULT_SHA256,'a change of the result schema');
});
test('result format: normalize gives schema 1, the pinned fields and Survivor ids; a waiver applies only with its id, its target and a reason',t=>{
 const {repo,c}=java(t),target=m.resolveTargets(c,TEST).targets[0],r=norm(RAW,c,target);
 assert.deepEqual([r.schema,RESULT.required.filter(k=>!(k in r)),RESULT.survivor.filter(k=>!(k in r.survivors[0])),RESULT.status.includes(r.status),RESULT.language.includes(r.language),RESULT.runner.includes(r.runner)],[1,[],[],true,true,true]);
 assert.deepEqual([r.survivors[0].id,norm([{...RAW[0],mutation_key:'k'}],c,target).survivors[0].id],[ID,ID_KEY],'a Survivor id: file, line, mutator, method and mutation key');
 const waived=w=>{put(path.join(repo,'.mutagate/waivers.json'),JSON.stringify({schema:1,waivers:[{id:ID,target:'acme.Foo',reason:'equivalent',by:'me',at:'2026-12-04T00:00:00.000Z',...w}]}));return norm(RAW,c,target).waived;};
 assert.deepEqual([waived({}),waived({target:'one.Foo'}),waived({reason:' '}),waived({id:ID_KEY})],[1,0,0,0]);
});
test('install writes the pinned file for each harness and scope, and nothing else in the repo or the home dir',t=>{
 for(const [agent,[project,user,envHome]] of Object.entries(INSTALL)){
  for(const [scope,where,file,env] of [['project','repo',project,{}],['user','home',user,{}],...envHome?[['user','alt',envHome[1],{[envHome[0]]:'ALT'}]]:[]]){
   const d=repoDir(t),alt=path.join(d,'alt'),vars=Object.fromEntries(Object.entries(env).map(([k])=>[k,alt]));
   const r=cli(d,['install','--agent',agent,'--scope',scope,'--repo',path.join(d,'repo')],vars);assert.equal(r.status,0,`${agent} ${scope}: ${r.stderr}`);
   const got=Object.fromEntries(['repo','home','alt'].map(w=>[w,walk(path.join(d,w))]));
   assert.deepEqual(got,{repo:[],home:[],alt:[],[where]:[file]},`${agent} ${scope}${envHome&&where==='alt'?' '+envHome[0]:''}`);}
 }
});
test('unknown config key: reported for the project and the user file, ignored, and the rest of the config applies',t=>{
 const d=repoDir(t),repo=path.join(d,'repo'),cache=path.join(d,'cache'),project=path.join(repo,'.mutagate/config.json'),user=path.join(cache,'config.json');
 put(project,'{"schema":1,"treshold":0.5,"threshold":0.6}');put(user,'{"maxRound":3,"mode":"advise"}');
 const r=m.configFor(repo,cache,{},{});
 assert.deepEqual([r.errors,r.unknown,r.config.threshold,r.config.mode,'treshold' in r.config],[[],[`unknown config key: maxRound in ${user}`,`unknown config key: treshold in ${project}`],0.6,'advise',false]);
});
test('config: a config file whose JSON is not an object is invalid, as one that does not parse',t=>{
 const d=repoDir(t),repo=path.join(d,'repo'),file=path.join(repo,'.mutagate/config.json');
 for(const s of ['{','[1,2]','"abc"','5','true','null']){put(file,s);const r=m.configFor(repo,path.join(d,'cache'),{threshold:'0.5'},{});assert.deepEqual([r.errors,r.unknown,r.config],[[`invalid config: ${file}`],[],{...m.DEFAULTS}],s);}
});
test('invalid config: check names the file before its report, with the exit code it gives without it',t=>{
 const d=repoDir(t),repo=path.join(d,'repo'),file=path.join(repo,'.mutagate/config.json'),env={PATH:path.dirname(process.execPath)},run=()=>cli(d,['check','--repo',repo],env);
 const before=run();put(file,'[]');const after=run();
 assert.deepEqual([after.status,after.stdout],[before.status,`mutagate: invalid config: ${file}\n${before.stdout}`]);
});
test('unknown config key: check and doctor name it with the exit code they give without it; hooks say nothing',t=>{
 const d=repoDir(t),repo=path.join(d,'repo'),file=path.join(repo,'.mutagate/config.json'),line=`unknown config key: treshold in ${file}`,env={PATH:path.dirname(process.execPath)};
 const runs=()=>({check:cli(d,['check','--repo',repo],env),json:cli(d,['check','--json','--repo',repo],env),doctor:doctorRun(d,env),
  start:spawnSync('sh',[path.join(root,'scripts/hook'),'SessionStart'],{input:JSON.stringify({cwd:repo,session_id:'s',hook_event_name:'SessionStart'}),encoding:'utf8',env:baseEnv(d)})});
 const before=runs();put(file,'{"treshold":0.5}');const after=runs();
 assert.equal(before.doctor.status,0,'doctor with only the configuration checks: '+before.doctor.stderr);
 for(const k of ['check','json','doctor','start'])assert.equal(after[k].status,before[k].status,`${k} exit code`);
 assert.equal(after.check.stdout,`mutagate: ${line}\n${before.check.stdout}`);
 assert.deepEqual(JSON.parse(after.json.stdout).warnings,[`mutagate: ${line}`]);
 const checks=JSON.parse(after.doctor.stdout).checks.filter(x=>x.name==='configuration');
 assert.deepEqual(checks,[{name:'configuration',pass:true},{name:'configuration',pass:true,warn:true,note:line}]);
 if(posix){assert.equal(after.start.status,0);assert.doesNotMatch(after.start.stdout+after.start.stderr,/unknown config key/);assert.match(after.start.stdout,/threshold 0\.80/);}
});

test('result format: diff scope adds only the pinned optional shapes to schema 1', t => {
 const p=JSON.parse(read('references/result-schema.json')).properties,fields=['score','status','error','threshold','killed','survived','timed_out','no_coverage','filtered_junk','waived','error_mutants'];
 assert.deepEqual(p.scope_empty,{type:'boolean'});assert.deepEqual(p.scope,{enum:['diff']});assert.deepEqual(p.scope_fallback,{type:['string','null']});
 assert.deepEqual(p.outside_scope_survivors,{type:'array',items:{$ref:'#/properties/survivors/items'}});
 assert.deepEqual(p.whole_target,{type:'object',required:fields,properties:Object.fromEntries(fields.map(k=>[k,p[k]]))});
 assert.ok(['scope','whole_target','outside_scope_survivors','scope_fallback','scope_empty'].every(k=>!RESULT.required.includes(k)));
 const {c}=java(t),target=m.resolveTargets(c,TEST).targets[0],raw=outcome.classify({raw:RAW},target,c.repo).raw;
 const r=m.normalize(raw,{...c,config:{...c.config,scoreScope:'diff'}},target,{},false,{kind:'lines',file:target.file,head:'a'.repeat(40),lines:[]});
 assert.deepEqual(Object.keys(r.whole_target).sort(),[...fields].sort());assert.deepEqual([r.scope,r.scope_fallback,r.outside_scope_survivors[0].id,r.score,r.whole_target.score],['diff',null,ID,null,0]);
 assert.deepEqual(RESULT.survivor.filter(k=>!(k in r.outside_scope_survivors[0])),[]);
});
