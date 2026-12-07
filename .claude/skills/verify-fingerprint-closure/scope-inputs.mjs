// Private cache inputs cannot be tested by blanking source files outside inputFiles.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {cases,fixture,git,start,run} from '../../../test/diff-integration.mjs';
import {prepareDiff} from '../verify-run-history/tools.mjs';
export const scopeRows = ['base-head','score-scope','commit-only'].map(name=>({id:'diff/'+name,fixture:'java-maven'}));
export const scopeMutants = [
  {id:'M7 omit base.head',rows:['diff/base-head'],edits:[['head: scope.base?.head ?? null, ', '']]},
  {id:'M8 omit score scope',rows:['diff/score-scope'],edits:[['scoreConfig(c.config), files.map','(({scoreScope, ...cfg}) => cfg)(c.config), files.map'],['...scope ? [{ head: scope.base?.head ?? null, early: scope.base?.early ?? null, off: scope.disabled }] : []','...[]']]}
];
export function mutateScope(root,skill,mutant) {
  for(const dir of ['scripts','references'])fs.cpSync(path.join(root,dir),path.join(skill,dir),{recursive:true});
  const file=path.join(skill,'scripts/mutagate.mjs');let text=fs.readFileSync(file,'utf8');
  for(const [from,to] of mutant.edits) {assert.equal(text.split(from).length,2,'STALE MUTANT '+mutant.id);text=text.replace(from,to);}
  fs.writeFileSync(file,text);
}
export async function compareScope(row,skill) {
  const m=await import(pathToFileURL(path.join(skill,'scripts/mutagate.mjs'))),s=prepareDiff(fixture(cases[0],skill),row),id='closure';
  // These mutants change the ESM Fingerprint; do not silently run the unmodified CJS build.
  const cli=s.cli;s.cli=(args,opts={})=>cli(args,{...opts,entry:'mutagate.mjs'});
  try {
    start(s,id);const baseFile=s.baseFile(id),base=JSON.parse(fs.readFileSync(baseFile));
    git(s,'commit','--allow-empty','-qm','same tree, another commit');const other=git(s,'rev-parse','HEAD');
    fs.writeFileSync(path.join(s.repo,s.row.file),s.changed);
    const {r:initial}=run(s,id);assert.ok(initial.survived>0&&initial.scope==='diff','initial selected Survivors');
    const data=path.join(s.env.CLAUDE_PLUGIN_DATA,'repos',m.hash(s.repo)),session=m.hash(id);
    const c={repo:s.repo,root:s.env.CLAUDE_PLUGIN_DATA,data,session,sid:id,args:{},errors:[],harness:'claude',profile:m.harness().profiles.claude,
      config:m.configFor(s.repo,s.env.CLAUDE_PLUGIN_DATA,{},s.env).config,stateFile:path.join(data,'state',session+'.json')};
    const key=m.hash(initial.target),target=m.state(c).targets[key],before=m.fingerprint(c,target);
    assert.ok(m.loadResult(c,key,target),'initial Result must be fresh');
    if(row.id==='diff/base-head') {
      const descriptor=m.scoreDescriptor(c,target);
      fs.writeFileSync(baseFile,JSON.stringify({...base,head:other}));
      assert.deepEqual({...m.scoreDescriptor(c,target),head:base.head},descriptor,'only the base identity changes');
    } else if(row.id==='diff/score-scope') c.config.scoreScope='target';
    else {git(s,'add',s.row.file);git(s,'commit','-qm','commit without changing bytes');}
    const after=m.fingerprint(c,target),fresh=m.loadResult(c,key,target),stable=row.id==='diff/commit-only';
    const holds=stable?after===before&&fresh?.started_at===initial.started_at:after!==before&&fresh===null;
    if(stable)assert.equal(run(s,id).r.started_at,initial.started_at,'CLI must reuse the same Result after commit');
    return {state:holds?'CLOSED':'OPEN',detail:`Fingerprint ${after===before?'equal':'changed'}, Result ${fresh?'fresh':'stale'}`};
  }finally{s.rm();}
}
