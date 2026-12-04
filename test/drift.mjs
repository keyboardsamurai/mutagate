import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {cacheRoot} from '../scripts/mutagate.mjs';
// Drift check (L7, #47): the hook payloads that live eval runs record (MUTAGATE_RECORD=1, <cacheRoot>/recorded/<harness>/) against test/payloads/<harness>/schema-keys.json.
// One baseline form for the five harnesses: per event {required, optional, tool_input}, and tool_input per tool {required, optional}, or "string" (the tool input is a string).
// A recording without a required key fails; an optional key can be absent. tool_input is checked only for the tools of that event in the baseline: the forwarded tools that a
// recorded payload shows. Not checked: forwarded tools without a recorded payload (OpenCode patch and apply_patch, Codex Edit and Write, Copilot str_replace_editor and
// powershell) and the tools of old OpenCode and Pi adapter builds (bash, read). The OpenCode and Copilot PreToolUse list no tool: they carry
// the raw model arguments before the harness validates them (OpenCode: 6 of 2,272 Write and Edit calls with empty args; Copilot: 9 of 415 edit and create calls without path).
// The OpenCode and Pi adapters send no SubagentStop and no stop_hook_active; the engine reads stop_hook_active only from Copilot. unseen lists the baseline events, tools and
// keys that no recording has, so a baseline cannot go stale without notice; unseen does not fail. The event comes from the file name (<internal event>-<uuid>.json, the event of
// the hook command), so a missing or changed hook_event_name fails. Copilot (#35): Stop is agentStop and the tool input is toolArgs. No Copilot recordings before the first live
// Copilot eval: skipped, not failed.
export function drift(recorded, payloads = path.join(import.meta.dirname, 'payloads')) {
 const failures = [], unseen = [], skipped = []; let compared = 0;
 for (const h of ['claude', 'codex', 'opencode', 'pi', 'copilot']) {
  const dir = path.join(recorded, h), copilot = h === 'copilot', args = copilot ? 'toolArgs' : 'tool_input', seen = {};
  if (!fs.existsSync(dir)) { if (copilot) skipped.push('copilot: no recordings yet (run the live Copilot eval)'); else failures.push(`${h}: missing recordings`); continue; }
  const baseline = JSON.parse(fs.readFileSync(path.join(payloads, h, 'schema-keys.json')));
  for (const file of fs.readdirSync(dir)) {
   const p = JSON.parse(fs.readFileSync(path.join(dir, file))), internal = file.split('-')[0];
   const event = !copilot ? internal : internal === 'Stop' ? 'agentStop' : internal[0].toLowerCase() + internal.slice(1), tool = copilot ? p.toolName : p.tool_name, input = p[args], b = baseline[event];
   if (!b) continue;
   compared++;
   const s = seen[event] ??= {keys: new Set(), tools: {}};
   for (const k of Object.keys(p)) s.keys.add(k);
   for (const k of b.required) if (!(k in p)) failures.push(`${h}/${event}: missing ${k}`);
   if (!copilot && 'hook_event_name' in p && p.hook_event_name !== event) failures.push(`${h}/${event}: hook_event_name is ${JSON.stringify(p.hook_event_name)}`);
   const t = b.tool_input?.[tool];
   if (!t) continue;
   const keys = s.tools[tool] ??= new Set();
   if (t === 'string') { if (typeof input !== 'string') failures.push(`${h}/${event} ${tool}: ${args} is not a string`); continue; }
   if (!input || typeof input !== 'object') { failures.push(`${h}/${event} ${tool}: ${args} is not an object`); continue; }
   for (const k of Object.keys(input)) keys.add(k);
   for (const k of t.required) if (!(k in input)) failures.push(`${h}/${event} ${tool}: missing ${args}.${k}`);
  }
  for (const [event, b] of Object.entries(baseline)) {
   const s = seen[event];
   if (!s) { unseen.push(`${h}/${event}: no recording`); continue; }
   for (const k of [...b.required, ...b.optional]) if (!s.keys.has(k)) unseen.push(`${h}/${event}: no recording has ${k}`);
   for (const [tool, t] of Object.entries(b.tool_input || {})) {
    const keys = s.tools[tool];
    if (!keys) unseen.push(`${h}/${event} ${tool}: no recording`);
    else if (t !== 'string') for (const k of [...t.required, ...t.optional]) if (!keys.has(k)) unseen.push(`${h}/${event} ${tool}: no recording has ${args}.${k}`);
   }
  }
 }
 return {compared, failures: [...new Set(failures)], unseen, skipped};
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
 const recorded = path.join(cacheRoot(), 'recorded');
 if (!fs.existsSync(recorded)) throw Error('No live recordings available; drift is unverified. Run the live suite with MUTAGATE_RECORD=1.');
 const r = drift(recorded);
 console.log(JSON.stringify(r, null, 2));
 if (r.failures.length || !r.compared) process.exitCode = 1;
}
