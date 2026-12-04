// The stable surface from 1.0 (ADR-0028). Each list below is literal, never derived from the code. A failure means the surface changed:
// edit the list only on purpose, with a CHANGELOG entry, and in a major version unless ADR-0028 allows the change in a minor one.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import * as m from '../scripts/mutagate.mjs';
import {scrubEnv} from './scratch.mjs';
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
];
const OUTSIDE=['copilotCloud'],VALUES={mode:['gate','advise'],kotlinTier:['auto','A','B'],goRunner:['auto','gomutants','gremlins']}; // OUTSIDE: experimental (D8)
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
 INTERNAL_FLAGS=['harness','installed','key','mutate','record','timeout'],BOOLEAN=['apply','json','mutate','record','sync','version']; // BOOLEAN: never takes the next word
// args → exit code of the CLI in an empty repo with no session targets
const EXITS=[[['version'],0],[['help'],0],[[],0],[['run','-h'],0],[['nosuch'],2],[['run'],2],[['waive'],2],[['check','--wait','-1'],2],[['install','--agent','auto'],2],[['install','--agent','nosuch'],2],[['uninstall','--agent','claude','--scope','x'],2],[['check'],1],[['status'],0],[['detect'],0],[['doctor'],3]];
// Result → verdict code: pass 0, below 1, pending 1, unscored 1 (0 with no mutants to test), error 3
const VERDICTS=[[{status:'pass'},0],[{status:'below'},1],[null,1],[{status:'unscored',error:'no mutants to test in Foo.java'},0],[{status:'unscored',error:'budget exceeded'},1],[{status:'error',attempts:2},3],[{status:'error',attempts:2,agent_caused:true},3]];
const INSTALL={ // harness: [project file, user file, user file under its env var]
 claude:['.claude/settings.json','.claude/settings.json'],
 codex:['.codex/hooks.json','.codex/hooks.json',['CODEX_HOME','hooks.json']],
 copilot:['.github/hooks/mutagate.json','.copilot/hooks/mutagate.json',['COPILOT_HOME','hooks/mutagate.json']],
 opencode:['.opencode/plugins/mutagate.js','.config/opencode/plugins/mutagate.js',['XDG_CONFIG_HOME','opencode/plugins/mutagate.js']],
 pi:['.pi/extensions/mutagate.ts','.pi/agent/extensions/mutagate.ts'],
};
const ENTRY_POINTS=['scripts/mutagate','scripts/hook','scripts/mutagate-hook.cjs'];
const RESULT={schema:1,title:'mutagate result v1',
 required:['schema','target','language','runner','tests','started_at','duration_ms','score','threshold','status','error','survivors','filtered','killed','survived','timed_out','no_coverage','filtered_junk','waived','error_mutants'],
 survivor:['id','file','line','method','mutator','plain','severity','in_diff','waived'],status:['below','pass','error','unscored'],
 language:['java','kotlin','python','typescript','go','csharp','rust'],runner:['pitest','mutmut','stryker','gomutants','gremlins','stryker-net','cargo-mutants']};

const tmp=t=>{const d=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-surface-')));t.after(()=>fs.rmSync(d,{recursive:true,force:true,maxRetries:5,retryDelay:50}));return d;};
const put=(f,s)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s);};
const baseEnv=(dir,extra={})=>{const e={...scrubEnv(),HOME:path.join(dir,'home'),USERPROFILE:path.join(dir,'home'),CLAUDE_PLUGIN_DATA:path.join(dir,'cache'),MUTAGATE_SESSION:'surface'};delete e.XDG_CONFIG_HOME;return {...e,...extra};};
const cli=(dir,args,env={},input='')=>spawnSync(process.execPath,[path.join(root,'scripts/mutagate-hook.cjs'),...args],{cwd:path.join(dir,'repo'),input,encoding:'utf8',env:baseEnv(dir,env),timeout:60000});
const repoDir=t=>{const d=tmp(t);fs.mkdirSync(path.join(d,'repo'));fs.mkdirSync(path.join(d,'home'));return d;};
const walk=d=>fs.existsSync(d)?fs.readdirSync(d,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>path.relative(d,path.join(e.parentPath,e.name)).split(path.sep).join('/')).sort():[];

test('config: the keys, their defaults and types are the pinned ones; the README table lists each key with its default',()=>{
 assert.deepStrictEqual({...m.DEFAULTS},Object.fromEntries(CONFIG.map(([k,d])=>[k,d])),'a new, removed or changed config key or default is a change of the stable surface');
 const section=read('README.md').split('\n## Configuration\n')[1].split('\n## ')[0],rows=[...section.matchAll(/^\| `(\w+)` \| (.+?) \| (.+) \|$/gm)];
 assert.deepEqual(rows.map(r=>r[1]).sort(),CONFIG.map(([k])=>k).sort(),'README Configuration table');
 for(const [,k,cell,text] of rows){const d=CONFIG.find(x=>x[0]===k)[1];if(/^`.*`$/.test(cell))assert.deepEqual(JSON.parse(cell.slice(1,-1)),d,`README default of ${k}`);assert.equal(/outside the stable surface/.test(text)&&!/\brust\b/.test(text),OUTSIDE.includes(k),`README marks ${k}`);}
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
test('commands: the dispatched commands, their --help lines, the flags the engine reads and the boolean flags are the pinned ones',async()=>{
 const src=read('scripts/mutagate.mjs');
 assert.deepEqual([...new Set([...src.matchAll(/\bcmd === '(\w+)'/g)].map(x=>x[1]))].sort(),[...Object.keys(USAGE),...INTERNAL].sort(),'a new or removed command');
 const read_=['scripts/mutagate.mjs','scripts/harness.cjs','scripts/copilot.cjs'].flatMap(f=>[...read(f).matchAll(/\bargs\??\.([a-z]\w*)/g)].map(x=>x[1])).filter(x=>x!=='length');
 assert.deepEqual([...new Set(read_)].sort(),[...FLAGS,...INTERNAL_FLAGS].sort(),'a new or removed flag');
 for(const f of [...FLAGS,...INTERNAL_FLAGS])assert.deepEqual(m.parseArgs([`--${f}`,'x']),BOOLEAN.includes(f)?{_:['x'],[f]:true}:{_:[],[f]:'x'},`--${f}`);
 const log=console.log,out=[];console.log=s=>out.push(s);
 try{for(const [cmd,line] of Object.entries(USAGE)){out.length=0;assert.equal(await m.main([cmd,'--help']),0);assert.deepEqual(out,[line],cmd);}}finally{console.log=log;}
});
test('exit codes: the CLI, the Target verdicts and their fold are the pinned ones',t=>{
 const d=repoDir(t);
 for(const [args,code] of EXITS){const r=cli(d,[...args,'--repo',path.join(d,'repo')],{PATH:path.dirname(process.execPath)});assert.equal(r.status,code,`${args.join(' ')||'(none)'}: ${r.stderr}`);}
 const c={data:path.join(d,'none')};
 for(const [r,code] of VERDICTS)assert.equal(m.verdict(c,'k',{},r).code,code,JSON.stringify(r));
 assert.equal(m.exitCode(3,{kind:'below',code:1}),1,'a below target gives 1');assert.equal(m.exitCode(1,{kind:'error',code:3}),1,'else the first nonzero code holds');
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
test('result format: schema 1 with the pinned required fields and enums',()=>{
 const s=JSON.parse(read('references/result-schema.json')),p=s.properties;
 assert.deepEqual({schema:p.schema.const,title:s.title,required:s.required,survivor:p.survivors.items.required,status:p.status.enum,language:p.language.enum,runner:p.runner.enum},RESULT);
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
test('unknown config key: check and doctor name it with the exit code they give without it; hooks say nothing',t=>{
 const d=repoDir(t),repo=path.join(d,'repo'),file=path.join(repo,'.mutagate/config.json'),line=`unknown config key: treshold in ${file}`,env={PATH:path.dirname(process.execPath)};
 const runs=()=>({check:cli(d,['check','--repo',repo],env),json:cli(d,['check','--json','--repo',repo],env),doctor:cli(d,['doctor','--json','--repo',repo],env),
  start:spawnSync('sh',[path.join(root,'scripts/hook'),'SessionStart'],{input:JSON.stringify({cwd:repo,session_id:'s',hook_event_name:'SessionStart'}),encoding:'utf8',env:baseEnv(d)})});
 const before=runs();put(file,'{"treshold":0.5}');const after=runs();
 for(const k of ['check','json','doctor','start'])assert.equal(after[k].status,before[k].status,`${k} exit code`);
 assert.equal(after.check.stdout,`mutagate: ${line}\n${before.check.stdout}`);
 assert.deepEqual(JSON.parse(after.json.stdout).warnings,[`mutagate: ${line}`]);
 const checks=JSON.parse(after.doctor.stdout).checks.filter(x=>x.name==='configuration');
 assert.deepEqual(checks,[{name:'configuration',pass:true},{name:'configuration',pass:true,warn:true,note:line}]);
 if(posix){assert.equal(after.start.status,0);assert.doesNotMatch(after.start.stdout+after.start.stderr,/unknown config key/);assert.match(after.start.stdout,/threshold 0\.80/);}
});
