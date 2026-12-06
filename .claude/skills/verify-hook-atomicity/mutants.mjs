import { recoveryAssertion, registrationRows, rootRecovers } from './registration.mjs';
const reached = '    if (r) await reached(c, key, r, sent && text, !hook);';
export const mutants = [
  // The shipped pre-fix B3 order and missing native busy recovery are now explicit gap witnesses (formerly M1, M3).
  {id:'M2',name:'claude-new-weak',i:0,kind:'kill',label:'lock:recordWrite',why:'weak Stop lacked below Result: {}',edits:[
    ['if (!seen) r = await register(c, file);','if (!seen && !c.args.mutate) r = await register(c, file);']]},
  {id:'M4',name:'claude-new-weak',i:3,kind:'busy',label:'reached',why:'claimed 2, showed 1',edits:[
    [reached,''],['    if (blocked) out.block = text;',reached+'\n    if (blocked) out.block = text;']]},
  {id:'M5',name:'claude-test-edit-weak',i:1,kind:'kill',label:'publish',why:'weak Stop lacked below Result: {}',edits:[
    ['return updateState(c, s => {\n    const latest = s.targets[key];\n    if (!(latest','const ok = await updateState(c, s => {\n    const latest = s.targets[key];\n    if (!(latest'],
    ['    atomic(resultFile(c, key), result);',''],['  });\n}\n// Run identity','  });\n  if (ok) atomic(resultFile(c, key), result);\n  return ok;\n}\n// Run identity']]},
  // drain disconnected: the twin's new entry would hide it from the Stop rows.
  {id:'M6',name:'copilot-redelivery',file:'copilot.cjs',why:'native write kept the stale outbox entry',edits:[['deliveries: cp.drain,','deliveries: async () => [],']]},
  {id:'M7',name:'worker-during',why:'no publication after the write',edits:[[' && (!c.marked || latest.found)','']]},
  {id:'M8',name:'discover-stop',why:'missing found mark',edits:[['register(c, f, undefined, all, true)','register(c, f, undefined, all)']]},
  {id:'M9',name:'worker-clear',why:'found mark was not cleared',edits:[['delete t.found','void t.found']]},
  {id:'M10',name:'copilot-register',why:'found mark was not cleared',edits:[['found: found || undefined','found: found || old?.found']]},
  {id:'M11',name:'base-timeout',why:'Stop recorded a Session base after the timeout marker',edits:[['if (exists(baseOff(c))) return null;','']]},
  {id:'M12',names:registrationRows.filter(rootRecovers).map(row=>row.name),why:recoveryAssertion,
    edits:[['more = await discover(c)','more = []']]},
  {id:'M13',names:['pi-test-edit-weak','opencode-test-edit-weak'],file:'harness.cjs',why:'showed more blocks than claimed',edits:[['await claimBlock(c, key, v.once, undefined, true)','true']]},
  {id:'M14',names:['pi-wake-during-stop','opencode-wake-during-stop'],why:'dropped wake claim',edits:[
    ["    if (t && typeof wake === 'number' && t.woke >= wake && (!once || once === 'errorBlocked')) { delete t.woke; return true; }",'']]},
  {id:'M15',names:['pi-error-wake-during-stop','opencode-error-wake-during-stop'],why:'waiting Stop must take over the held wake',edits:[
    ["(!once || once === 'errorBlocked')","!once"]]},
];
