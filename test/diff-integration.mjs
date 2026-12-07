// Real-tool helpers shared by diff integration and cache-history verification.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {root,scratch,BUILD} from './scratch.mjs';
import {hash} from '../scripts/mutagate.mjs';
export const cases = [
  {fixture:'java-maven',file:'src/main/java/acme/UserService.java',from:'age >= 18',to:'age >= 19'},
  {fixture:'kotlin-gradle',file:'src/main/kotlin/acme/UserService.kt',from:'age >= 18',to:'age >= 19'},
  {fixture:'ts-vitest',file:'pricing.ts',from:'count >= 10',to:'count >= 11'},
  {fixture:'python-uv',file:'pricing.py',from:'count >= 10',to:'count >= 11'},
  {fixture:'python-pip',file:'pricing.py',from:'count >= 10',to:'count >= 11'},
  {fixture:'go-module',file:'mod/pricing/pricing.go',from:'count >= 10',to:'count >= 11'},
  {fixture:'dotnet-xunit',file:'Acme/Pricing.cs',from:'count >= 10',to:'count >= 11'},
  {fixture:'rust-inline',file:'src/lib.rs',from:'count >= 10',to:'count >= 11'}
];
export const counters = ['killed','survived','timed_out','no_coverage','filtered_junk','waived','error_mutants'];
export const counts = r => Object.fromEntries(counters.map(k=>[k,r[k]]));
export const ids = xs => xs.map(x=>x.id).sort();
export const git = (s,...args) => {
  const p=spawnSync('git',['-c','user.name=fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',...args],{cwd:s.repo,env:s.env,encoding:'utf8'});
  assert.equal(p.status,0,p.stderr);return p.stdout.trim();
};
export function fixture(row,skill=root) {
  const src=path.join(root,'test/fixtures',row.fixture),expected=JSON.parse(fs.readFileSync(path.join(src,'expected.json')));
  const s=scratch(src,{skill,env:{MUTAGATE_RUN_BUDGET_SEC:'540',MUTAGATE_GO_RUNNER:'gomutants'}});
  s.expected=expected;s.row=row;s.swap(expected.test,'weak');
  if(row.fixture==='kotlin-gradle')s.env.MUTAGATE_KOTLIN_TIER='B';
  fs.rmSync(path.join(s.repo,'variants'),{recursive:true,force:true});
  if(row.fixture.startsWith('ts-'))fs.cpSync(fs.realpathSync(path.join(src,'node_modules')),path.join(s.repo,'node_modules'),{recursive:true,verbatimSymlinks:true});
  if(row.fixture.startsWith('python-')) {
    const py=path.join(root,'test/.cache',row.fixture==='python-pip'?'py2':'py3');
    if(fs.existsSync(py))s.env.VIRTUAL_ENV=py;
    if(fs.existsSync(path.join(src,'.venv')))s.env.UV_PROJECT_ENVIRONMENT=path.join(src,'.venv');
  }
  s.source=fs.readFileSync(path.join(s.repo,row.file),'utf8');
  assert.equal(s.source.split(row.from).length,2,'production edit marker');
  s.changed=s.source.replace(row.from,row.to);s.line=s.source.slice(0,s.source.indexOf(row.from)).split('\n').length;
  // Keep dependency trees and build output out of the committed fixture.
  fs.writeFileSync(path.join(s.repo,'.gitignore'),[...BUILD,'.cache'].join('/\n')+'/\n');
  git(s,'init','-q');git(s,'config','core.autocrlf','false');git(s,'add','.');git(s,'commit','-qm','source and weak tests');
  s.baseFile=id=>path.join(s.env.CLAUDE_PLUGIN_DATA,'repos',hash(s.repo),'base',hash(id)+'.json');
  return s;
}
export function start(s,id,scope='diff') {
  Object.assign(s.env,{MUTAGATE_HOOK_SESSION:id,MUTAGATE_SCORE_SCOPE:scope});
  const p=s.cli(['hook','SessionStart','--harness','claude'],{input:JSON.stringify({session_id:id,cwd:s.repo,source:'startup'})});
  assert.equal(p.status,0,p.stderr);
  if(scope==='diff')assert.equal(JSON.parse(fs.readFileSync(s.baseFile(id))).early,true,'early Session base');
}
export function run(s,id,scope='diff',target) {
  Object.assign(s.env,{MUTAGATE_HOOK_SESSION:id,MUTAGATE_SCORE_SCOPE:scope});
  const p=s.cli(['run',s.expected.test,...target?['--target',target]:[],'--sync','--json']);
  assert.ok(p.stdout,'no Result: '+(p.error||p.stderr));
  const all=[JSON.parse(p.stdout)].flat(),r=target?all.find(r=>r.target===target):all[0];
  assert.ok(r?.started_at&&Array.isArray(r.survivors),'no complete Result: '+p.stdout.slice(0,1200));
  assert.ok([0,1].includes(p.status),'run failed: '+p.stdout.slice(0,1200));
  return {r,code:p.status};
}
export function snapshot(repo,dir='') {
  const files={};
  for(const e of fs.readdirSync(path.join(repo,dir),{withFileTypes:true})) {
    if(BUILD.has(e.name)||e.name==='.git')continue;
    const file=path.join(dir,e.name);
    if(e.isDirectory())Object.assign(files,snapshot(repo,file));
    else if(e.isFile())files[file]=fs.readFileSync(path.join(repo,file),'base64');
  }
  return files;
}
export const covers = (m,line) => m.line <= line && line <= (Number.isSafeInteger(m.end_line) && m.end_line >= m.line ? m.end_line : m.line);
// Independent count oracle: no scope.cjs or normalize call. Real Runner categories and junk rules are inputs.
export function selected(raw,line) {
  const c=Object.fromEntries(counters.map(k=>[k,0]));
  for(const m of raw.filter(m=>covers(m,line)&&!m.ignored)) {
    if(m.rule){c.filtered_junk++;continue;}
    if(!['KILLED','TIMED_OUT','SURVIVED','NO_COVERAGE'].includes(m.status)){c.error_mutants++;continue;}
    if(m.status==='NO_COVERAGE')c.no_coverage++;
    if(m.status==='TIMED_OUT')c.timed_out++;
    if(['KILLED','TIMED_OUT'].includes(m.status))c.killed++;else c.survived++;
  }
  return c;
}

export function testOnly(s,text=fs.readFileSync(path.join(s.repo,s.expected.test),'utf8')) {
  if(s.row.fixture==='rust-inline') {
    assert.equal(text.split('total(5, 2);').length,2,'inline test edit marker');
    return text.replace('total(5, 2);','let _ = total(5, 2);');
  }
  return text+'\n'+(s.row.fixture.startsWith('python')?'#':'//')+' test-only edit\n';
}
