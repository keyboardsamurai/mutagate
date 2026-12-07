// Diagnostic preload, used only in the second performance pass. It never writes engine source.
// Times are inclusive: e.g. updateState includes lock and atomic, so they must not be added.
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const cp = require('node:child_process'), original = Module._extensions['.js'];
const started = performance.now(), values = {}, counts = {}, events = [];
global.__mutagatePerfLabel = (name, args) => name === 'atomic' && path.basename(path.dirname(args[0])) === 'state' ? 'state_write' : name;
global.__mutagatePerfTime = (name, fn) => {
  const at = performance.now(), done = () => {
    const ms = performance.now() - at;
    values[name] = (values[name] || 0) + ms; counts[name] = (counts[name] || 0) + 1;
    events.push({name, start_ms: performance.timeOrigin + at, duration_ms: ms});
  };
  try { const r = fn(); if (r?.then) return r.finally(done); done(); return r; } catch (e) { done(); throw e; }
};
const timed = global.__mutagatePerfTime, spawnSync = cp.spawnSync, spawn = cp.spawn;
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
      s += '\nfunction ' + name + '(...args) { return __mutagatePerfTime(__mutagatePerfLabel(' + JSON.stringify(name) + ', args), () => __perf_original_' + name + '(...args)); }\n';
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
    kind: process.argv.includes('--mutate') ? 'handler' : process.argv.includes('hook') ? 'hook' : 'other',
    start_ms: performance.timeOrigin + started, duration_ms: performance.now() - started,
    cpu_ms: {user: cpu.user / 1000, system: cpu.system / 1000}, resource_usage: process.resourceUsage(), values, counts, events
  };
  fs.writeFileSync(path.join(process.env.MUTAGATE_PERF_TRACE, process.pid + '.json'), JSON.stringify(record));
});
