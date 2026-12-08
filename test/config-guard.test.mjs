import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import * as m from '../scripts/mutagate.mjs';
import {scrubEnv,rmTree} from './scratch.mjs';

function fixture(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-policy-'))),repo=path.join(dir,'repo'),root=path.join(dir,'cache');
  t.after(()=>rmTree(dir));fs.mkdirSync(repo);fs.mkdirSync(root);
  const put=(f,s)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s);};
  const env={...scrubEnv(),CLAUDE_PLUGIN_DATA:root,MUTAGATE_HOOK_SESSION:'policy',COPILOT_HOME:path.join(dir,'copilot')};
  return {dir,repo,root,env,put,project:path.join(repo,'.mutagate/config.json'),user:path.join(root,'config.json')};
}

function hookEnv(t,f) {
  const before={...process.env},env=f.env,keys=new Set([...Object.keys(before).filter(k=>!(k in scrubEnv(before))),...Object.keys(env).filter(k=>env[k]!==before[k])]);
  for(const k of keys)if(env[k]===undefined)delete process.env[k];else process.env[k]=env[k];
  t.after(()=>{for(const k of keys)if(before[k]===undefined)delete process.env[k];else process.env[k]=before[k];});
}
const patch=h=>`*** Begin Patch\n${h}\n+{}\n*** End Patch\n`;
// Every write tool in the native matchers and the adapters' TOOLS, using their forwarded envelopes.
const tools={
  claude:f=>({Write:{tool_name:'Write',tool_input:{file_path:f,content:'{}'}},Edit:{tool_name:'Edit',tool_input:{file_path:f,new_string:'{}'}}}),
  codex:(f,h)=>({...tools.claude(f),apply_patch:{tool_name:'apply_patch',tool_input:{command:patch(h)}}}),
  opencode:(f,h)=>({write:{tool_name:'Write',tool_input:{filePath:f,file_path:f,content:'{}'}},edit:{tool_name:'Edit',tool_input:{filePath:f,file_path:f,newString:'{}'}},apply_patch:{tool_name:'apply_patch',tool_input:{patchText:patch(h)}},patch:{tool_name:'patch',tool_input:{patchText:patch(h)}}}),
  pi:f=>({write:{tool_name:'Write',tool_input:{path:f,file_path:f,content:'{}'}},edit:{tool_name:'Edit',tool_input:{path:f,file_path:f,newText:'{}'}}}),
  copilot:(f,h)=>({create:{toolName:'create',toolArgs:{path:f,file_text:'{}'}},edit:{toolName:'edit',toolArgs:{path:f,new_str:'{}'}},str_replace_editor:{toolName:'str_replace_editor',toolArgs:JSON.stringify({command:'str_replace',path:f,new_str:'{}'})},apply_patch:{toolName:'apply_patch',toolArgs:patch(h)}})
};
async function guard(f,harness,p) {
  const r=await m.runHook(['hook','PreToolUse','--harness',harness],JSON.stringify({cwd:f.repo,session_id:'policy',sessionId:'policy',...p}));
  assert.deepEqual([r.code,r.stderr],[0,'']);const o=JSON.parse(r.stdout||'{}');return o.hookSpecificOutput??o;
}
async function check(f,paths,headers=[],denied=true) {
  for(const harness of Object.keys(tools)) {
    const want=denied?harness==='claude'?'ask':'deny':undefined;
    const cases=paths.flatMap(file=>Object.entries(tools[harness](file,`*** Add File: ${file}`)).map(([tool,p])=>[`${tool} ${file}`,p]));
    cases.push(...headers.flatMap(h=>Object.entries(tools[harness]('ordinary.json',h)).filter(([tool])=>/patch/.test(tool)).map(([tool,p])=>[`${tool} ${JSON.stringify(h)}`,p])));
    for(const [label,p] of cases) {
      const out=await guard(f,harness,p);assert.equal(out.permissionDecision,want,`${harness}: ${label}`);
      if(denied){assert.match(out.permissionDecisionReason,/only the user changes the mutagate config/i);assert.match(out.permissionDecisionReason,/improve the tests/i);assert.match(out.permissionDecisionReason,/do not change it with a tool or a shell command/);}
    }
  }
}

test('config guard protects whole project and user files on every write tool, including the #96 patch aliases (#124)',async t=>{
  const f=fixture(t);hookEnv(t,f);
  await check(f,['.mutagate/config.json',f.project,f.user]); // missing paths
  f.put(f.project,'{"threshold":0.8}');f.put(f.user,'{}');
  await check(f,['.mutagate/config.json',f.project,f.user]);
  const blanks='\t\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
  for(const file of ['.mutagate/config.json',f.user]) {
    await check(f,[],[`  *** Add File: ${file}\u0085`,`\t*** Update File: ${file}`,` *** Delete File: ${file}`,`*** Update File: old.json\n  *** Move to: ${file}`,`*** Update File:${file}`,
      ...[...blanks].flatMap(b=>[`${b}*** Add File: ${file}`,`*** Add File: ${file}${b}`])]);
    await check(f,[],[`*** Add File: ${file}\u180e`,`*** Add File: ${file}\u200b`],false);
  }
  for(const policy of [{threshold:.1},{mode:'advise'},{maxRounds:0},{languages:[]},{exclude:['**']},{countNoCoverage:false},{allowAgentWaivers:true}]) {
    f.put(f.project,JSON.stringify(policy));await check(f,[f.project,f.user]);
  }
  for(const harness of Object.keys(tools))assert.equal((await guard(f,harness,Object.values(tools[harness]('.mutagate/waivers.json','*** Add File: .mutagate/waivers.json'))[0])).permissionDecision,undefined,'allowAgentWaivers still allows Waivers');
  await check(f,[],['*** Update File: .mutagate/waivers.json\n*** Update File: .mutagate/config.json']);
  await check(f,['.mutagate/config.json.bak','.mutagate/configuration.json','config.json',path.join(f.dir,'other-cache/config.json'),'.claude/settings.json','.codex/hooks.json'],[],false);
  assert.equal((await guard(f,'claude',{tool_name:'Bash',tool_input:{command:'echo {} > .mutagate/config.json'}})).permissionDecision,undefined,'shell writes stay outside this guard');
});

test('config guard resolves file and directory aliases, including user config outside the repo (#124)',async t=>{
  const f=fixture(t);hookEnv(t,f);
  for(const outside of [false,true]) {
    const dir=path.join(outside?f.dir:f.repo,'policy'),projectDir=path.join(f.repo,'.mutagate');
    fs.mkdirSync(dir);fs.symlinkSync(dir,projectDir,'junction');
    const file=path.join(dir,'config.json');
    await check(f,['.mutagate/config.json',file]); // missing file under a symlinked directory
    f.put(file,'{}');const alias=path.join(f.repo,'policy-alias.json');fs.symlinkSync(file,alias);
    await check(f,['.mutagate/config.json',file,alias]);fs.unlinkSync(alias);fs.unlinkSync(projectDir);
  }
  const actual=path.join(f.dir,'user-policy.json');f.put(actual,'{}');fs.symlinkSync(actual,f.user);
  await check(f,[f.user,actual]);fs.unlinkSync(f.user);
  const root=path.join(f.dir,'actual-cache');fs.renameSync(f.root,root);fs.symlinkSync(root,f.root,'junction');
  await check(f,[f.user,path.join(root,'config.json')]);f.put(f.user,'{}');await check(f,[f.user,path.join(root,'config.json')]);
});

test('config guard protects scoreScope in the project and user policy files (#124, #30)',async t=>{
  const f=fixture(t);hookEnv(t,f);const before='{"scoreScope":"diff"}',content='{"scoreScope":"target"}';
  f.put(f.project,before);f.put(f.user,before);
  assert.equal(m.configFor(f.repo,f.root).config.scoreScope,'diff');
  for(const file of [f.project,f.user])for(const harness of Object.keys(tools)) {
    const p=harness==='copilot'?{toolName:'create',toolArgs:{path:file,file_text:content}}:{tool_name:'Write',tool_input:{file_path:file,content}};
    const out=await guard(f,harness,p);
    assert.equal(out.permissionDecision,harness==='claude'?'ask':'deny');
    assert.match(out.permissionDecisionReason,/Only the user changes the mutagate config file/);
    assert.equal(fs.readFileSync(file,'utf8'),before);
  }
});

test('config guard uses the project file selected by MUTAGATE_CONFIG, relative or absolute (#124)',async t=>{
  const f=fixture(t);f.env.MUTAGATE_CONFIG='policy.json';hookEnv(t,f);
  for(const selected of ['policy.json',path.join(f.dir,'external-policy.json')]) {
    process.env.MUTAGATE_CONFIG=selected;const file=path.resolve(f.repo,selected);
    await check(f,[selected,file,f.user]);f.put(file,'{"threshold":0.65}');
    assert.equal(m.configFor(f.repo,f.root).config.threshold,.65);await check(f,[selected,file,f.user]);
    await check(f,['.mutagate/config.json'],[],false); // replaced, not read by configFor
  }
});

test('config guard folds case on darwin and win32 as the Waiver guard does (#124)',async t=>{
  const f=fixture(t);hookEnv(t,f);const platform=Object.getOwnPropertyDescriptor(process,'platform');
  try {for(const value of ['darwin','win32','linux']) {
    Object.defineProperty(process,'platform',{...platform,value});
    await check(f,['.MUTAGATE/CONFIG.JSON','.mutagate/config.jſon',path.join(f.root,'CONFIG.JSON')],[],value!=='linux');
  }} finally {Object.defineProperty(process,'platform',platform);}
});

test('install and uninstall still write harness config and leave mutagate policy unchanged (#124)',t=>{
  const f=fixture(t);f.put(f.project,'{"threshold":0.65}');f.put(f.user,'{"maxRounds":3}');
  for(const agent of Object.keys(tools))for(const cmd of ['install','uninstall']) {
    const r=spawnSync(process.execPath,[path.resolve(import.meta.dirname,'../scripts/mutagate.mjs'),cmd,'--agent',agent],{cwd:f.repo,env:f.env,encoding:'utf8',timeout:30000});
    assert.equal(r.status,0,r.stderr);assert.equal(fs.readFileSync(f.project,'utf8'),'{"threshold":0.65}');assert.equal(fs.readFileSync(f.user,'utf8'),'{"maxRounds":3}');
  }
});

// Exercise the actual CLI and Stop with a tool stand-in that emits the same five mutants on each invocation.
test('a threshold flag or environment override on run cannot clear Stop under the project config (#124)',async t=>{
  for(const entry of ['mutagate.mjs','mutagate-hook.cjs'])for(const override of ['flag','env'])for(const sync of [true,false])await t.test(`${entry}: ${override}, ${sync?'sync':'worker'}`,async()=>{
    const f=fixture(t),put=(name,s)=>f.put(path.join(f.repo,name),s);
    put('pricing.ts','export function price(n: number) { return n >= 5 ? 10 : 20; }');
    put('pricing.test.ts',"import {price} from './pricing'; price(5);");
    put('package.json',JSON.stringify({devDependencies:{vitest:'1'}}));
    put('node_modules/@stryker-mutator/core/package.json',JSON.stringify({name:'@stryker-mutator/core',bin:'bin.js'}));
    put('node_modules/@stryker-mutator/core/bin.js',`const fs=require('node:fs'),c=JSON.parse(fs.readFileSync(process.argv[3]));
      const mutants=Array.from({length:5},(_,i)=>({id:String(i),mutatorName:'EqualityOperator',status:i?'Survived':'Killed',replacement:String(i),location:{start:{line:1,column:40},end:{line:1,column:46}}}));
      fs.writeFileSync(c.jsonReporter.fileName,JSON.stringify({files:{'pricing.ts':{mutants}}}));`);
    f.put(f.project,'{"threshold":0.8}');
    const cli=(args,env=f.env,input)=>spawnSync(process.execPath,[path.resolve(import.meta.dirname,'../scripts',entry),...args],{cwd:f.repo,env,input,encoding:'utf8',timeout:30000});
    const args=['run','pricing.test.ts','--sync','--json'];
    const before=cli(args);assert.equal(before.status,1,before.stderr);assert.equal(JSON.parse(before.stdout).score,.2);
    const lowArgs=sync?args:args.filter(a=>a!=='--sync'),lowCli=a=>override==='flag'?cli([...a,'--threshold','0.1']):cli(a,{...f.env,MUTAGATE_THRESHOLD:'0.1'}),low=lowCli(lowArgs);
    assert.equal(low.status,0,low.stderr);
    if(sync)assert.equal(JSON.parse(low.stdout).score,.2);
    else {
      assert.equal(JSON.parse(low.stdout).status,'scheduled');
      for(const end=Date.now()+15000;;) {
        const status=lowCli(['status','--json']);assert.equal(status.status,0,status.stderr);const current=JSON.parse(status.stdout)[0];
        if(!current.stale&&!current.in_flight){assert.deepEqual([current.result.status,current.result.score,current.result.threshold],['pass',.2,.1]);break;}
        assert.ok(Date.now()<end,'Worker did not publish its low-threshold Result');await new Promise(r=>setTimeout(r,100));
      }
    }
    const stale=cli(['status','--json']);assert.equal(stale.status,0,stale.stderr);assert.equal(JSON.parse(stale.stdout)[0].stale,true);
    const stop=cli(['hook','Stop'],f.env,JSON.stringify({cwd:f.repo,session_id:'policy',harness:'claude'}));
    assert.equal(stop.status,2,stop.stdout+stop.stderr);assert.equal(JSON.parse(stop.stdout).decision,'block');assert.match(stop.stdout,/score 0.20.*threshold 0.80/);
    const final=cli(['status','--json']),result=JSON.parse(final.stdout)[0].result;
    assert.deepEqual([result.status,result.score,result.threshold],['below',.2,.8]);
    assert.equal(fs.readFileSync(f.project,'utf8'),'{"threshold":0.8}');assert.equal(fs.existsSync(f.user),false);
  });
});
