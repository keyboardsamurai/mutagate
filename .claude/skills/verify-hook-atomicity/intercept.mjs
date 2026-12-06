import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

// Copilot captures spawn when the profile loads. Install one dispatcher before that first lookup.
let capture;
cp.spawn = (...args) => { assert.ok(capture,'unexpected child process'); return capture(...args); };
syncBuiltinESMExports();
const label = () => new Error().stack.match(/\bat (?:async )?(?:Object\.)?(recordWrite|register|noteEdited|publish|claimBlock|reached|deliverReport|drain|survivor|agentStop)\b/)?.[1] || 'state';

// Keep the files written before a cut. Lock release can finish:
// dead-owner recovery belongs to verify-cache-lock. Do not expose output or a spawn after the cut.
export function intercept(c, fault, spawned, noBaseLinks = false) {
  const { writeFileSync, appendFileSync, openSync, closeSync, renameSync, linkSync, rmSync } = fs;
  const commits = [], locks = [], handles = new Map();
  let killed = fault?.kind === 'kill' && fault.n === 0, hit = killed, linkCount = 0;
  // The exhaustive sweep uses ordinals. A named replay selects the first matching boundary.
  const at = (kind, points) => !hit && fault?.kind === kind &&
    (fault.n === undefined ? points.at(-1) === fault.label : points.length === fault.n);
  const baseFile = path.join(c.data, 'base', c.session + '.json');
  const baseTemp = file => typeof file === 'string' && file.startsWith(baseFile + '.') && /^\d+\.[a-f0-9]{8}$/.test(file.slice(baseFile.length + 1));
  function checkAlive() { if (killed) throw Error('hook cut'); }
  const name = file => {
    if (baseTemp(file)) return 'temp:base';
    if (file === baseFile) return 'rename:base';
    if (file === path.join(c.data, 'base', c.session + '.off')) return 'base-off';
    if (file === c.stateFile) return locks.at(-1);
    const rel = path.relative(c.data, file).split(path.sep).join('/');
    if (rel.startsWith('../') || path.isAbsolute(rel)) return;
    if (/\.\d+\.[\w-]+\.tmp$/.test(rel)) return 'temp:' + name(file.replace(/\.\d+\.[\w-]+\.tmp$/, ''));
    if (rel.includes('.lock.')) return 'lock:' + label();
    return rel.replace(/^results\/.+$/, 'result').replace(/^logs\/.+$/, 'log').replace(/\.probe-\d+$/, '.probe');
  };
  function committed(file, point = name(file)) {
    if (!point) return;
    commits.push(point);
    if (at('kill',commits)) { killed = hit = true; checkAlive(); }
  }
  fs.openSync = (file, ...args) => { const fd = openSync(file, ...args); handles.set(fd,file); return fd; };
  fs.closeSync = fd => { handles.delete(fd); return closeSync(fd); };
  fs.writeFileSync = (file, ...args) => {
    checkAlive();
    const dest = handles.get(file) ?? file;
    if (String(dest).startsWith(c.stateFile + '.lock.')) {
      locks.push(label());
      if (at('busy',locks)) { hit = true; throw Error('session state busy'); }
    }
    writeFileSync(file, ...args);
    committed(dest);
  };
  fs.appendFileSync = (file, ...args) => {
    checkAlive();
    const count = commits.length;
    appendFileSync(file, ...args);
    if (commits.length === count) committed(handles.get(file) ?? file); // some Node versions delegate to writeFileSync
  };
  fs.renameSync = (from, to) => { checkAlive(); renameSync(from,to); committed(to); };
  fs.rmSync = (file, ...args) => { if (baseTemp(file)) checkAlive(); return rmSync(file, ...args); };
  fs.linkSync = (from, to) => {
    if (to === baseFile) {
      checkAlive();
      if (noBaseLinks) throw Object.assign(Error('no hard links'), {code:'ENOTSUP'});
      linkSync(from, to);
      committed(to, 'link:base');
      return;
    }
    if (fault?.kind === 'contention' && to === c.stateFile + '.lock' && ++linkCount >= 2) { hit = true; throw Object.assign(Error('held'), {code:'EEXIST'}); }
    return linkSync(from, to);
  };
  capture = (_exe, argv, options) => {
    const child = {engine:argv[0], argv:argv.slice(1), env:options.env};
    if (!killed) spawned.push(child);
    return {on(){return this;}, unref(){}, stdin:{on(){return this;}, end(input){child.input=input;}}};
  };
  return { commits, locks, get killed(){return killed;}, get hit(){return hit;},
    restore(){ Object.assign(fs, {writeFileSync, appendFileSync, openSync, closeSync, renameSync, linkSync, rmSync}); capture = null; } };
}

export function verifyCut(probe, cut) {
  assert.ok(!cut || probe.hit, 'fault point disappeared: ' + JSON.stringify(cut));
  if (cut?.label && cut.n) {
    const points = cut.kind === 'kill' ? probe.commits : probe.locks;
    assert.equal(points[cut.n-1], cut.label, 'cut differs from the uncut trace');
  }
}
