// Diagnostic preload, used only in the second performance pass. It never writes engine source.
// Times are inclusive: e.g. updateState includes lock and atomic, so they must not be added.
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const cp = require('node:child_process'), original = Module._extensions['.js'];
const started = performance.now(), values = {}, counts = {}, events = [], stateFrames=[], stateWrites=[], directoryIO=[], replaces=[];
global.__mutagatePerfLabel = (name, args) => name === 'atomic' && path.basename(path.dirname(args[0])) === 'state' ? 'state_write' : name;
global.__mutagatePerfTime = (name, fn) => {
  const at = performance.now(), done = () => {
    const ms = performance.now() - at;
    values[name] = (values[name] || 0) + ms; counts[name] = (counts[name] || 0) + 1;
    events.push({name, start_ms: performance.timeOrigin + at, duration_ms: ms, write_id:stateFrames.at(-1)?.id});
  };
  try { const r = fn(); if (r?.then) return r.finally(done); done(); return r; } catch (e) { done(); throw e; }
};
const timed = global.__mutagatePerfTime, spawnSync = cp.spawnSync, spawn = cp.spawn;
// Node's UTF-8 string fast path hides open/write/close in one native binding. Only this profile
// pass uses its Buffer path (same bytes and filesystem operations), so public fs calls can be timed.
let stateDepth=0;
const cache=path.resolve(process.env.CLAUDE_PLUGIN_DATA);
let ancestor=cache;while(!fs.existsSync(ancestor))ancestor=path.dirname(ancestor);
const realCache=path.join(fs.realpathSync(ancestor),path.relative(ancestor,cache));
const relative=file=>path.relative(realCache,path.resolve(file)).split(path.sep).join('/');
global.__mutagatePerfState=(file,fn)=>{
  if(path.basename(path.dirname(file))!=='state')return fn();
  const at=performance.now(),frame={id:process.pid+':'+stateWrites.length,directory:relative(path.dirname(file)),target:relative(file),start_ms:performance.timeOrigin+at};
  stateWrites.push(frame);stateFrames.push(frame);stateDepth++;
  try{return fn();}finally{frame.duration_ms=performance.now()-at;stateDepth--;stateFrames.pop();}
};
for(const name of ['mkdir','open','writeFile','write','close','rename','readFile','read','fsync.file','fsync.directory','fdatasync']){values['state_io.'+name]=0;counts['state_io.'+name]=0;}
const fstat=fs.fstatSync,fds=new Map();
for(const [method,label] of [['mkdirSync','mkdir'],['openSync','open'],['writeFileSync','writeFile'],['writeSync','write'],['closeSync','close'],['renameSync','rename'],['readFileSync','readFile'],['readSync','read'],['fsyncSync','fsync'],['fdatasyncSync','fdatasync'],['linkSync','link'],['unlinkSync','unlink'],['rmSync','remove'],['utimesSync','touch']]){
  const fn=fs[method];
  fs[method]=(...args)=>{
    const file=typeof args[0]==='string'?args[0]:fds.get(args[0]),dir=file&&(path.basename(file)==='state'?file:path.dirname(file)),inState=dir&&path.basename(dir)==='state';
    const at=performance.now();
    if(stateDepth&&method==='writeFileSync'){
      if(typeof args[1]==='string')args[1]=Buffer.from(args[1],'utf8');
      const frame=stateFrames.at(-1);frame.bytes=args[1].byteLength;frame.temp=relative(args[0]);frame.same_directory=relative(path.dirname(args[0]))===frame.directory;
    }
    const name=label==='fsync'?'fsync.'+(fstat(args[0]).isDirectory()?'directory':'file'):label;
    try{
      const result=stateDepth?timed('state_io.'+name,()=>fn(...args)):fn(...args);
      // Count successful publications, not rename attempts (Windows may retry). Outbox entries
      // live in the session state. Include Results even if a future hook writes one directly.
      if(method==='renameSync'){
        const target=relative(args[1]);
        if(/^repos\/[^/]+\/(?:state\/[^/]+\.json|results\/[^/]+\/[^/]+\.json)$/.test(target))replaces.push({target,start_ms:performance.timeOrigin+at,duration_ms:performance.now()-at});
      }
      if(method==='openSync'&&inState)fds.set(result,file);
      return result;
    }finally{
      if(inState&&!['readFile','read'].includes(label))directoryIO.push({operation:label,file:relative(file),directory:relative(dir),start_ms:performance.timeOrigin+at,duration_ms:performance.now()-at,write_id:stateFrames.at(-1)?.id});
      if(method==='closeSync')fds.delete(args[0]);
    }
  };
}
cp.spawnSync = (exe, args, ...rest) => timed(exe === 'git' ? 'git_' + (args.includes('diff') ? 'diff' : args.includes('ls-files') ? 'files' : 'other') : 'spawnSync', () => spawnSync(exe, args, ...rest));
cp.spawn = (...args) => timed('spawn', () => spawn(...args));
Module._extensions['.cjs'] = function(module, filename) {
  if (path.basename(filename) === 'mutagate-hook.cjs') {
    let s = fs.readFileSync(filename, 'utf8');
    for (const name of ['context', 'register', 'recordWrite', 'resolveTargets', 'lock', 'updateState', 'atomic', 'fingerprint', 'loadResult', 'detached', 'handleHook']) {
      const decl = new RegExp('((?:async )?function )' + name + '\\(');
      if (decl.test(s)) s = s.replace(decl, '$1__perf_original_' + name + '(');
      else if (s.includes('const ' + name + ' =')) s = s.replace('const ' + name + ' =', 'const __perf_original_' + name + ' =');
      else throw Error('performance profile anchor missing: ' + name);
      const call='__perf_original_'+name+'(...args)',body=name==='atomic'?'__mutagatePerfState(args[0], () => '+call+')':call;
      s += '\nfunction ' + name + '(...args) { return __mutagatePerfTime(__mutagatePerfLabel(' + JSON.stringify(name) + ', args), () => '+body+'); }\n';
    }
    for (const [anchor, replacement] of [
      ['await sleep(wait);', "await __mutagatePerfTime('lock_wait', () => sleep(wait));"],
      ['if (require.main === module) main()', 'global.__mutagatePerfLoaded(); if (require.main === module) main()']
    ]) {
      if (!s.includes(anchor)) throw Error('performance profile anchor missing: ' + anchor);
      s = s.replace(anchor, replacement);
    }
    const at = performance.now();
    global.__mutagatePerfLoaded = () => { values.engine_load = performance.now() - at; counts.engine_load = 1; };
    return module._compile(s, filename);
  }
  const result = timed('load_' + path.basename(filename), () => original(module, filename));
  if (path.basename(filename) === 'copilot.cjs') {
    const factory = module.exports;
    module.exports = (...args) => {
      const c = factory(...args);
      for (const key of ['normalize', 'session', 'drain']) { const fn = c[key]; c[key] = (...a) => timed('copilot_' + key, () => fn(...a)); }
      return c;
    };
    Object.assign(module.exports, factory);
  }
  return result;
};
process.on('exit', () => {
  const cpu = process.cpuUsage(), record = {
    sample: process.env.MUTAGATE_PERF_SAMPLE, pid: process.pid, ppid: process.ppid,
    kind: process.argv.includes('--mutate') ? 'handler' : process.argv.includes('hook') ? 'hook' : process.argv.includes('worker') ? 'worker' : 'other',
    start_ms: performance.timeOrigin + started, duration_ms: performance.now() - started,
    cpu_ms: {user: cpu.user / 1000, system: cpu.system / 1000}, resource_usage: process.resourceUsage(), values, counts, events, state_writes:stateWrites, directory_io:directoryIO, replaces
  };
  fs.writeFileSync(path.join(process.env.MUTAGATE_PERF_TRACE, process.pid + '.json'), JSON.stringify(record));
});
