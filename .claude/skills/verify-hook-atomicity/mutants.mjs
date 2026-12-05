const record = '      if (!seen) seen = await recordWrite(c, token, paths.filter(f => !own.includes(f)));', registration = 'const r = seen ? resolveTargets(c, file) : await register(c, file, undefined, delivery.take);';
const recovery = "if (!seen && !c.args.mutate && c.harness === 'copilot' && e.message === 'session state busy') pf.rerun(c, keys, raw, false);";
const reached = '    if (r) await reached(c, key, r, sent && text, !hook);';
export const mutants = [
  {id:'M1',name:'claude-new-weak',i:0,kind:'kill',label:'recordWrite',why:'weak Stop lacked below Result: {}',edits:[
    [record,''],['    // Both calls register','      seen = await recordWrite(c, token, paths);\n    // Both calls register']]},
  {id:'M2',name:'claude-new-weak',i:0,kind:'busy',label:'register',why:'weak Stop lacked below Result: {}',edits:[
    [registration,'const r = c.args.mutate ? resolveTargets(c, file) : await register(c, file);']]},
  {id:'M3',name:'copilot-new-weak',i:0,kind:'busy',label:'register',why:'weak Stop lacked below Result: {}',edits:[
    [recovery,'']]},
  {id:'M4',name:'claude-new-weak',i:3,kind:'busy',label:'reached',why:'claimed 2, showed 1',edits:[
    [reached,''],['    if (blocked) blocks.push(text);',reached+'\n    if (blocked) blocks.push(text);']]},
  {id:'M5',name:'claude-test-edit-weak',i:1,kind:'kill',label:'publish',why:'weak Stop lacked below Result: {}',edits:[
    ['return updateState(c, s => {\n    const latest = s.targets[key];\n    if (!(latest','const ok = await updateState(c, s => {\n    const latest = s.targets[key];\n    if (!(latest'],
    ['    atomic(resultFile(c, key), result);',''],['  });\n}\n// Run identity','  });\n  if (ok) atomic(resultFile(c, key), result);\n  return ok;\n}\n// Run identity']]}
];
