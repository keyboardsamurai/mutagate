// Replays model paths on the real lock and updateState of scripts/mutagate.mjs. Run: node --test repro.mjs (check.mjs runs it).
// Each process is a child that stops before each syscall of the lock and the state file; the test lets one child take one step at a time.
// "holds" tests must pass. "finding" tests assert a bug as it is today: when one fails, the finding may be fixed (SKILL.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const SELF = fileURLToPath(import.meta.url), MUTAGATE = path.resolve(path.dirname(SELF), '../../../scripts/mutagate.mjs');

if (process.argv[2] === 'child') { // one process that calls updateState once
  const [id, stateFile] = process.argv.slice(3), lockFile = stateFile + '.lock', real = { ...fs }, fds = new Map(), byte = Buffer.alloc(1);
  // 0 for the lock file, 1 for .break, 2 for .break.break; -1 for another path
  const level = p => typeof p === 'string' && p.startsWith(lockFile) && /^(\.break)*$/.test(p.slice(lockFile.length)) ? (p.length - lockFile.length) / 6 : -1;
  let skew = 0, inside = false; // inside: fs calls fs, one stop per call of mutagate.mjs
  const clock = performance.now.bind(performance);
  performance.now = () => clock() + skew; // "T" from the test: 20 s of monotonic time pass (the wait at mutagate.mjs:140)
  const stop = (op, call) => {
    if (inside || op === null) return call();
    real.writeSync(1, op + '\n');
    for (;;) try { if (!real.readSync(0, byte, 0, 1)) process.exit(9); break; } catch (e) { if (e.code !== 'EAGAIN') throw e; }
    if (byte[0] === 84) skew += 20000;
    inside = true; try { return call(); } finally { inside = false; }
  };
  const lockOp = (name, p) => level(p) < 0 ? null : `${name} ${level(p)}`;
  fs.openSync = (p, flags, ...a) => { const fd = stop(flags === 'wx' ? lockOp('open', p) : null, () => real.openSync(p, flags, ...a)); if (flags === 'wx' && level(p) >= 0) fds.set(fd, level(p)); return fd; }; // 128
  fs.writeFileSync = (f, ...a) => stop(fds.has(f) ? `write ${fds.get(f)}` : null, () => { fds.delete(f); return real.writeFileSync(f, ...a); }); // 129
  fs.existsSync = p => stop(p === stateFile ? 'read' : lockOp('owner', p), () => real.existsSync(p)); // owner 120 and state 154: exists, then the read with no stop
  fs.statSync = (p, ...a) => stop(lockOp('stat', p), () => real.statSync(p, ...a)); // 138, 121
  fs.rmSync = (p, ...a) => stop(lockOp('rm', p), () => real.rmSync(p, ...a)); // 141
  fs.unlinkSync = p => stop(lockOp('unlink', p), () => real.unlinkSync(p)); // 132
  fs.renameSync = (a, b) => stop(b === stateFile ? 'put' : null, () => real.renameSync(a, b)); // atomic 37
  const m = await import(MUTAGATE);
  try { await m.updateState({ stateFile }, s => { s.events.push(id); }); real.writeSync(1, 'done\n'); } catch (e) { real.writeSync(1, `threw ${e.message}\n`); }
  process.exit(0);
}

// A session state file and three processes A, B, C. Each one prints its next step and waits.
function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-lock-'))), stateFile = path.join(dir, 'state/s.json'), lock = stateFile + '.lock';
  const procs = [];
  t.after(() => { for (const p of procs) p.child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  const start = id => {
    const child = spawn(process.execPath, [SELF, 'child', id, stateFile], { stdio: ['pipe', 'pipe', 'inherit'] }), lines = [], waiting = [];
    const push = l => waiting.length ? waiting.shift()(l) : lines.push(l);
    let text = '';
    child.stdout.on('data', d => { text += d; for (let i; (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) push(text.slice(0, i)); });
    const exited = new Promise(r => child.on('exit', () => { push('exit'); r(); }));
    const p = { id, child, exited, at: null, next: () => lines.length ? Promise.resolve(lines.shift()) : new Promise(r => waiting.push(r)) };
    procs.push(p);
    return p;
  };
  // The process takes these steps in this order. "stat 0 +20s": 20 s of monotonic time pass before it. The code must be at each step named.
  const step = async (p, ...ops) => {
    for (const op of ops) {
      const [name, later] = op.split(' +');
      p.at ??= await p.next();
      assert.equal(p.at, name, `process ${p.id} is at another step than the model path`);
      p.child.stdin.write(later ? 'T' : 'g');
      p.at = await p.next();
    }
  };
  const ends = async (p, how = 'done') => { p.at ??= await p.next(); assert.equal(p.at, how, `process ${p.id}`); await p.exited; };
  const kill = async p => { p.child.kill('SIGKILL'); await p.exited; };
  // Over 60 s of wall clock pass for these lock files with no touch (mutagate.mjs:121).
  const age = (...levels) => { for (const k of levels) { const f = lock + '.break'.repeat(k), old = new Date(Date.now() - 61000); if (fs.existsSync(f)) fs.utimesSync(f, old, old); } };
  const events = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).events;
  return { A: start('A'), B: start('B'), C: start('C'), step, ends, kill, age, events };
}
const UPDATE = ['read', 'put', 'owner 0', 'unlink 0'], BREAK = ['open 1', 'write 1', 'owner 0', 'stat 0', 'rm 0', 'owner 1', 'unlink 1'];

test('holds (P1, P2, kill): a waiter that saw the lock of a killed holder does not remove the lock of the next holder', async t => {
  const { A, B, C, step, ends, kill, events } = setup(t);
  await step(A, 'open 0', 'write 0', 'read'); await kill(A);      // A holds the state lock and is killed in updateState
  await step(B, 'open 0', 'owner 0', 'stat 0');                    // B and C both see the lock of the dead pid
  await step(C, 'open 0', 'owner 0', 'stat 0');
  await step(B, ...BREAK, 'open 0', 'write 0');                    // B breaks it under .break and takes the lock
  await step(C, 'open 1', 'write 1', 'owner 0', 'owner 1', 'unlink 1', 'open 0', 'owner 0', 'stat 0'); // C: the token is not the one it saw; no rm
  await step(B, ...UPDATE); await ends(B);
  await step(C, 'open 0', 'write 0', ...UPDATE); await ends(C);
  assert.deepEqual(events(), ['B', 'C']);
});

// A is killed between openSync and writeFileSync: the lock file is empty. B and C wait until it is abandoned; B breaks it and makes its own, still empty.
async function emptyLock({ A, B, C, step, kill, age }) {
  await step(A, 'open 0'); await kill(A);
  age(0);
  for (const p of [B, C]) await step(p, 'open 0', 'owner 0', 'stat 0', 'open 0', 'owner 0', 'stat 0 +20s');
  await step(B, ...BREAK, 'open 0');
}

test('holds (P1, P2, kill): a breaker does not remove a new lock file that is still empty', async t => {
  const s = setup(t), { B, C, step, ends, events } = s;
  await emptyLock(s);
  await step(C, 'open 1', 'write 1', 'owner 0', 'stat 0', 'owner 1', 'unlink 1', 'open 0', 'owner 0', 'stat 0'); // both reads were {}, but the new file is not old: no rm
  await step(B, 'write 0', ...UPDATE); await ends(B);
  await step(C, 'open 0', 'write 0', ...UPDATE); await ends(C);
  assert.deepEqual(events(), ['B', 'C']);
});

// Both B and C are in updateState; C read the state before B wrote it.
async function bothUpdate({ B, C, step, ends }, lockIs) {
  await step(B, 'read'); await step(C, 'read'); await step(B, 'put'); await step(C, 'put');
  await step(B, 'owner 0', ...(lockIs === B ? ['unlink 0'] : [])); await ends(B);
  await step(C, 'owner 0', ...(lockIs === C ? ['unlink 0'] : [])); await ends(C);
}

test('finding F1, empty lock file: after a system sleep a breaker removes the new, still empty lock of a running process; an update is lost', async t => {
  const s = setup(t), { B, C, step, age, events } = s;
  await emptyLock(s);
  await step(C, 'open 1', 'write 1', 'owner 0');                   // C reads {} again: the same as the {} it saw
  age(0, 1);                                                       // the system sleeps for over 60 s
  await step(C, 'stat 0', 'rm 0', 'owner 1', 'unlink 1', 'open 0', 'write 0'); // the lock of B looks old: C removes it and takes the lock
  await step(B, 'write 0');                                        // B writes into its removed file and has the lock too
  await bothUpdate(s, C);
  assert.deepEqual(events(), ['C']);                               // updateState returned in B, and its update is gone
});

test('finding F1, break lock: after a system sleep a second breaker takes the .break of a running breaker; an update is lost', async t => {
  const s = setup(t), { A, B, C, step, kill, age, events } = s;
  await step(A, 'open 0', 'write 0', 'read'); await kill(A);
  await step(B, 'open 0', 'owner 0', 'stat 0', 'open 1', 'write 1', 'owner 0', 'stat 0'); // B holds .break and is about to remove the lock of A
  await step(C, 'open 0', 'owner 0', 'stat 0', 'open 1', 'owner 1');
  age(0, 1);                                                       // the system sleeps for over 60 s
  await step(C, 'stat 1', 'open 2', 'write 2', 'owner 1', 'stat 1', 'rm 1', 'owner 2', 'unlink 2', 'open 1', 'write 1', 'owner 0', 'stat 0'); // budget 0: no wait; C breaks .break
  await step(B, 'rm 0', 'owner 1', 'open 0');                      // B removes the lock of A and makes its own
  await step(C, 'rm 0', 'owner 1', 'unlink 1', 'open 0', 'write 0'); // C removes the lock of B
  await step(B, 'write 0');
  await bothUpdate(s, C);
  assert.deepEqual(events(), ['C']);
});

test('finding F2: a frozen holder releases while a breaker is between its check and its rm; two other processes get the lock; an update is lost', async t => {
  const s = setup(t), { A, B, C, step, ends, age, events } = s;
  await step(A, 'open 0', 'write 0', 'read', 'put', 'owner 0');     // A is frozen for over 60 s before its unlink
  age(0);
  await step(B, 'open 0', 'owner 0', 'stat 0', 'open 0', 'owner 0', 'stat 0 +20s', 'open 1', 'write 1', 'owner 0', 'stat 0'); // B saw no touch: about to remove
  await step(A, 'unlink 0'); await ends(A);                         // A continues and releases its own lock
  await step(C, 'open 0');                                         // C makes a new lock
  await step(B, 'rm 0', 'owner 1', 'unlink 1', 'open 0', 'write 0'); // B removes the lock of C and takes the lock
  await step(C, 'write 0');
  await bothUpdate(s, B);
  assert.deepEqual(events(), ['A', 'C']);                          // B and C were never frozen; the update of B is gone
});
