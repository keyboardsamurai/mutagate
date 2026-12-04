import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {drift} from './drift.mjs';
import {scrubEnv} from './scratch.mjs';
const payloads=path.join(import.meta.dirname,'payloads'),native=path.join(payloads,'copilot/cli-native');
// A canned cache root: recorded/ has the golden corpus of the four Claude-shaped harnesses and the Copilot native corpus of the events that install wires,
// under the file names of the recorder (<internal event>-<id>.json; agentStop is Stop).
function canned(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-drift-')),recorded=path.join(root,'recorded');t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 for(const h of ['claude','codex','opencode','pi']){fs.mkdirSync(path.join(recorded,h),{recursive:true});for(const f of fs.readdirSync(path.join(payloads,h)).filter(f=>/^[A-Z]\w+\.json$/.test(f)))fs.copyFileSync(path.join(payloads,h,f),path.join(recorded,h,f.replace('.json','-canned.json')));}
 fs.mkdirSync(path.join(recorded,'copilot'));
 for(const f of fs.readdirSync(native).filter(f=>/^(sessionStart|preToolUse|postToolUse|subagentStart|agentStop)-/.test(f))){const [event,...rest]=f.split('-');fs.copyFileSync(path.join(native,f),path.join(recorded,'copilot',[event==='agentStop'?'Stop':event[0].toUpperCase()+event.slice(1),...rest].join('-')));}
 return {root,recorded};
}
const edit=(recorded,file,change)=>{const f=path.join(recorded,file),p=JSON.parse(fs.readFileSync(f,'utf8'));change(p);fs.writeFileSync(f,JSON.stringify(p));};
const cli=root=>{const r=spawnSync(process.execPath,[path.join(import.meta.dirname,'drift.mjs')],{env:{...scrubEnv(),CLAUDE_PLUGIN_DATA:root},encoding:'utf8'});return {status:r.status,...JSON.parse(r.stdout)};};
test('drift: the canned corpus passes the five baselines; unseen lists each baseline event, tool and key that no recording has; missing Copilot recordings are skipped',t=>{
 const {root,recorded}=canned(t),r=cli(root);
 assert.deepEqual(r.failures,[]);assert.equal(r.status,0);assert.equal(r.compared,48);assert.deepEqual(r.skipped,[]);
 assert.deepEqual(r.unseen,['claude/PreToolUse Edit: no recording','claude/PostToolUse Edit: no recording','opencode/PostToolUse Edit: no recording','pi/PreToolUse Edit: no recording','pi/PostToolUse Edit: no recording']);
 fs.rmSync(path.join(recorded,'claude/TaskCompleted-canned.json'));edit(recorded,'copilot/PostToolUse-bash-still-running.json',p=>{delete p.toolArgs.mode;});edit(recorded,'copilot/SubagentStart-custom.json',p=>{delete p.agentDisplayName;});
 const stale=drift(recorded);assert.deepEqual(stale.failures,[]);
 assert.deepEqual(stale.unseen.filter(u=>!u.endsWith('Edit: no recording')),['claude/TaskCompleted: no recording','copilot/postToolUse bash: no recording has toolArgs.mode','copilot/subagentStart: no recording has agentDisplayName']);
 fs.rmSync(path.join(recorded,'copilot'),{recursive:true});fs.rmSync(path.join(recorded,'pi'),{recursive:true});
 const gone=drift(recorded);assert.deepEqual(gone.failures,['pi: missing recordings']);assert.deepEqual(gone.skipped,['copilot: no recordings yet (run the live Copilot eval)']);
});
test('drift: a missing required key fails, a changed hook_event_name fails, a missing optional key passes, and tool_input counts only for the tools that the baseline lists for the event',t=>{
 const {root,recorded}=canned(t);
 // Each passes: PreToolUse has no tool_response; OpenCode and Copilot PreToolUse carry raw model arguments; optional keys; a bash call from an old OpenCode adapter build.
 for(const h of ['claude','codex'])edit(recorded,`${h}/PreToolUse-canned.json`,p=>{delete p.tool_response;});
 edit(recorded,'opencode/PreToolUse-canned.json',p=>{p.tool_input={};});edit(recorded,'copilot/PreToolUse-edit.json',p=>{delete p.toolArgs.path;});
 edit(recorded,'copilot/PostToolUse-bash.json',p=>{delete p.toolArgs.description;});edit(recorded,'copilot/PostToolUse-create-subagent.json',p=>{delete p.agentId;delete p.agentType;delete p.parentAgentId;});
 fs.writeFileSync(path.join(recorded,'opencode/PostToolUse-bash.json'),JSON.stringify({cwd:'/abs/repo',session_id:'sess_fixture',harness:'opencode',hook_event_name:'PostToolUse',tool_name:'bash',tool_input:{command:'ls'}}));
 assert.deepEqual(drift(recorded).failures,[]);
 // Each fails: a required top-level key, hook_event_name too (the event comes from the file name), a changed hook_event_name, a required tool_input key, a tool input of the wrong type.
 edit(recorded,'opencode/Stop-canned.json',p=>{delete p.session_id;});edit(recorded,'claude/Stop-canned.json',p=>{delete p.hook_event_name;});edit(recorded,'codex/SessionStart-canned.json',p=>{p.hook_event_name='session_start';});edit(recorded,'claude/PostToolUse-canned.json',p=>{delete p.tool_input.file_path;});
 edit(recorded,'copilot/PostToolUse-edit.json',p=>{delete p.toolArgs.path;});edit(recorded,'copilot/PostToolUse-apply-patch.json',p=>{p.toolArgs={};});edit(recorded,'codex/PostToolUse-canned.json',p=>{p.tool_input='*** Begin Patch';});
 const r=cli(root);
 assert.deepEqual(r.failures.toSorted(),['claude/PostToolUse Write: missing tool_input.file_path','claude/Stop: missing hook_event_name','codex/PostToolUse apply_patch: tool_input is not an object','codex/SessionStart: hook_event_name is "session_start"','copilot/postToolUse apply_patch: toolArgs is not a string','copilot/postToolUse edit: missing toolArgs.path','opencode/Stop: missing session_id']);
 assert.equal(r.status,1);assert.equal(r.compared,49);
});
