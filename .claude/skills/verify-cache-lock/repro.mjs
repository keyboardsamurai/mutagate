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
  // 0 for the lock file, 1 for .break, 2 for .break.break; 'mine' for the private file of a lock call (<lock>.<token>); -1 for another path
  const level = p => { const rest = typeof p === 'string' && p.startsWith(lockFile) ? p.slice(lockFile.length) : '?'; return /^(\.break)*$/.test(rest) ? rest.length / 6 : /^\.[\w-]+$/.test(rest) ? 'mine' : -1; };
  let skew = 0, wall = 0, inside = false; // inside: fs calls fs, one stop per call of mutagate.mjs
  const clock = performance.now.bind(performance), date = Date.now;
  performance.now = () => clock() + skew; // the monotonic clock of the wait at mutagate.mjs#lock:"Math.min(now - seen.at, 1000)"
  Date.now = () => date() + wall; // the wall clock of abandoned (mutagate.mjs#abandoned:"Date.now() - st.mtimeMs > 60000") and of the budget (mutagate.mjs#lock:"Date.now() >= end")
  const LATER = { u: [1000, 0], t: [3000, 0], M: [120000, 0], S: [120000, 120000] }; // the bytes of step(): monotonic and wall ms
  const stop = (op, call) => {
    if (inside || op === null) return call();
    real.writeSync(1, op + '\n');
    for (;;) try { if (!real.readSync(0, byte, 0, 1)) process.exit(9); break; } catch (e) { if (e.code !== 'EAGAIN') throw e; }
    const [mono, w] = LATER[String.fromCharCode(byte[0])] ?? [0, 0]; skew += mono; wall += w;
    inside = true; try { return call(); } finally { inside = false; }
  };
  const lockOp = (name, p) => level(p) >= 0 ? `${name} ${level(p)}` : null, mineOp = (name, p) => level(p) === 'mine' ? name : null;
  fs.writeFileSync = (f, ...a) => stop(fds.has(f) ? `write ${fds.get(f)}` : mineOp('mine', f), () => { fds.delete(f); return real.writeFileSync(f, ...a); }); // the private file (mutagate.mjs#lock:"fs.writeFileSync(mine"); with no hard links the lock file (mutagate.mjs#create:"fs.writeFileSync(fd, body)")
  fs.utimesSync = (p, ...a) => stop(mineOp('touch', p), () => real.utimesSync(p, ...a)); // mutagate.mjs#lock:"fs.utimesSync(mine"; the heartbeat (mutagate.mjs#lock:"const beat = setInterval") does not fire in a replay
  // create (mutagate.mjs#create:"fs.linkSync(mine, p)"); NOLINK: a filesystem with no hard links, so create goes on to 'wx' and the write (mutagate.mjs#create:"fs.writeFileSync(fd, body)")
  fs.linkSync = (a, b) => { if (process.env.NOLINK) throw Object.assign(Error('no hard links'), { code: 'ENOTSUP' }); return stop(lockOp('link', b), () => real.linkSync(a, b)); };
  fs.openSync = (p, flags, ...a) => { const fd = stop(flags === 'wx' ? lockOp('open', p) : null, () => real.openSync(p, flags, ...a)); if (flags === 'wx' && level(p) >= 0) fds.set(fd, level(p)); return fd; }; // mutagate.mjs#create:"fs.openSync(p, 'wx', 0o600)"
  fs.readFileSync = (p, ...a) => stop(lockOp('owner', p), () => real.readFileSync(p, ...a)); // owner (mutagate.mjs#owner:"JSON.parse(read(p))"): one open
  fs.existsSync = p => stop(p === stateFile ? 'read' : null, () => real.existsSync(p)); // state (mutagate.mjs#updateState:"state(c)"): exists, then the read with no stop
  fs.statSync = (p, ...a) => stop(lockOp('stat', p), () => real.statSync(p, ...a)); // mutagate.mjs#lock:"fs.statSync(p, { throwIfNoEntry: false })", and in abandoned mutagate.mjs#abandoned:"fs.statSync(p, { throwIfNoEntry: false })"
  fs.rmSync = (p, ...a) => stop(lockOp('rm', p) ?? mineOp('sweep', p), () => real.rmSync(p, ...a)); // mutagate.mjs#lock:"fs.rmSync(p, { force: true })", mutagate.mjs#breakLock:"fs.rmSync(b, { force: true })"; sweep: the private file of a dead holder (mutagate.mjs#lock:"fs.rmSync(`${p}.${n.token}`")
  fs.unlinkSync = p => stop(lockOp('unlink', p) ?? mineOp('unmine', p), () => real.unlinkSync(p)); // mutagate.mjs#lock:"fs.unlinkSync(p)", mutagate.mjs#breakLock:"fs.unlinkSync(b)"; unmine: its own private file (mutagate.mjs#lock:"fs.unlinkSync(mine)")
  fs.renameSync = (a, b) => stop(b === stateFile ? 'put' : null, () => real.renameSync(a, b)); // atomic 37
  Atomics.wait = () => 'timed-out'; // pause (mutagate.mjs#pause:"Atomics.wait(new Int32Array"): a release that finds .break taken tries again at once
  // ALIVE: also stop before process.kill(pid, 0), the step between a read of an owner and the answer of dead (mutagate.mjs#dead:"!!o?.pid && !alive(o.pid)")
  if (process.env.ALIVE) { const signal = process.kill.bind(process); process.kill = (pid, sig) => stop(sig === 0 ? 'alive' : null, () => signal(pid, sig)); }
  const m = await import(MUTAGATE);
  try { await m.updateState({ stateFile }, s => { s.events.push(id); }); real.writeSync(1, 'done\n'); } catch (e) { real.writeSync(1, `threw ${e.message}\n`); }
  process.exit(0);
}

// A session state file and three processes A, B, C (start makes one more). Each one prints its next step and waits.
function setup(t, env = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-lock-'))), stateFile = path.join(dir, 'state/s.json'), lock = stateFile + '.lock';
  const procs = [];
  t.after(() => { for (const p of procs) p.child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  const start = id => {
    const child = spawn(process.execPath, [SELF, 'child', id, stateFile], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } }), lines = [], waiting = [];
    const push = l => waiting.length ? waiting.shift()(l) : lines.push(l);
    let text = '';
    child.stdout.on('data', d => { text += d; for (let i; (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) push(text.slice(0, i)); });
    const exited = new Promise(r => child.on('exit', () => { push('exit'); r(); }));
    const p = { id, child, exited, at: null, next: () => lines.length ? Promise.resolve(lines.shift()) : new Promise(r => waiting.push(r)) };
    procs.push(p);
    return p;
  };
  // The process takes these steps in this order. "stat 0 +1s": 1 s of monotonic time passes before it; "+3s": 3 s; "+120s": 120 s
  // (a system sleep that the monotonic clock counts, macOS); "+sleep": 120 s of the monotonic and the wall clock. The code must be at each step named.
  const step = async (p, ...ops) => {
    for (const op of ops) {
      const [name, later] = op.split(' +');
      p.at ??= await p.next();
      assert.equal(p.at, name, `process ${p.id} is at another step than the model path`);
      p.child.stdin.write({ '1s': 'u', '3s': 't', '120s': 'M', sleep: 'S' }[later] ?? 'g');
      p.at = await p.next();
    }
  };
  const ends = async (p, how = 'done') => { p.at ??= await p.next(); assert.equal(p.at, how, `process ${p.id}`); await p.exited; };
  const kill = async p => { p.child.kill('SIGKILL'); await p.exited; };
  const mtime = ago => (...levels) => { for (const k of levels) { const f = lock + '.break'.repeat(k), d = new Date(Date.now() - ago); if (fs.existsSync(f)) fs.utimesSync(f, d, d); } };
  // age: over 60 s of wall clock pass for these lock files with no touch (mutagate.mjs#abandoned). beat: the heartbeat of a holder that runs again (mutagate.mjs#lock:"const beat = setInterval").
  const age = mtime(61000), beat = mtime(0);
  const events = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).events;
  return { A: start('A'), B: start('B'), C: start('C'), start, step, ends, kill, age, beat, events };
}
// updateState under the lock, then the release under .break. NOLINKS: the same with no hard links.
const UPDATE = ['read', 'put', 'link 1', 'owner 0', 'unlink 0', 'unlink 1', 'unmine'], UPDATE_NOLINKS = ['read', 'put', 'open 1', 'write 1', 'owner 0', 'unlink 0', 'unlink 1', 'unmine'];
// After the stat that judged the lock abandoned: take .break, read and stat again, remove the lock (DEAD: and the private file of its dead holder), then back to create.
const BREAK = ['link 1', 'owner 0', 'stat 0', 'rm 0', 'unlink 1', 'touch'], BREAK_DEAD = ['link 1', 'owner 0', 'stat 0', 'rm 0', 'sweep', 'unlink 1', 'touch'];
const BREAK_NOLINKS = ['open 1', 'write 1', 'owner 0', 'stat 0', 'rm 0', 'unlink 1', 'touch'];
// After its first stat of a lock: 15 more polls of 1 s each that see the mtime unchanged, so the wait for a live pid ends at the last stat (mutagate.mjs#lock:"seen.sum += Math.min(now - seen.at, 1000)").
const WATCH = (create = 'link 0') => Array.from({ length: 15 }, () => ['touch', create, 'owner 0', 'stat 0 +1s']).flat();

test('holds (P1, P2, kill): a waiter that saw the lock of a killed holder does not remove the lock of the next holder', async t => {
  const { A, B, C, step, ends, kill, events } = setup(t);
  await step(A, 'mine', 'link 0', 'read'); await kill(A);          // A holds the state lock and is killed in updateState
  await step(B, 'mine', 'link 0', 'owner 0', 'stat 0');            // B and C both see the lock of the dead pid
  await step(C, 'mine', 'link 0', 'owner 0', 'stat 0');
  await step(B, ...BREAK_DEAD, 'link 0');                          // B breaks it under .break and takes the lock
  await step(C, 'link 1', 'owner 0', 'unlink 1', 'touch', 'link 0', 'owner 0', 'stat 0'); // C: the token is not the one it saw; no rm
  await step(B, ...UPDATE); await ends(B);
  await step(C, 'touch', 'link 0', ...UPDATE); await ends(C);
  assert.deepEqual(events(), ['B', 'C']);
});

// F1 before the fix, first root: a breaker took two {} reads of two lock files (empty or missing) for the same token.
test('holds (P1, P2, kill and sleep; F1 empty lock file before the fix): a lock file is never empty, and after a system sleep a breaker keeps the new lock of a running process', async t => {
  const { A, B, C, step, ends, kill, age, events } = setup(t);
  await step(A, 'mine', 'link 0'); await kill(A);                  // A is killed as soon as its lock file is there: the file holds the pid and token of A
  age(0);
  for (const p of [B, C]) await step(p, 'mine', 'link 0', 'owner 0', 'stat 0'); // B and C see the dead pid: no wait
  await step(B, ...BREAK_DEAD, 'link 0');                          // B breaks it under .break and makes its own lock, which holds its token at once
  await step(C, 'link 1', 'owner 0');                              // C reads again: the token of B, not the one it saw
  age(0, 1);                                                       // the system sleeps for over 60 s
  await step(C, 'unlink 1', 'touch', 'link 0', 'owner 0', 'stat 0'); // no rm. The lock of B looks old, but C did not see it unchanged for the wait
  await step(B, ...UPDATE); await ends(B);
  await step(C, 'touch', 'link 0', ...UPDATE); await ends(C);
  assert.deepEqual(events(), ['B', 'C']);
});

test('holds (P3, kill, sleep and freeze; F1 missing file before the fix): a breaker that read no .break file breaks nothing; a .break of a dead pid goes under .break.break, an old one of a running pid stays', async t => {
  const { A, B, C, step, ends, kill, age, beat, events } = setup(t);
  await step(A, 'mine', 'link 0', 'read');                         // A holds the lock and is frozen for over 60 s
  age(0);
  for (const p of [B, C]) await step(p, 'mine', 'link 0', 'owner 0', 'stat 0', ...WATCH()); // B and C saw no touch
  await step(B, 'link 1', 'owner 0');                              // B holds .break and reads the lock of A again
  beat(0); await step(A, 'put');                                   // A continues: its heartbeat, its update, and its release is next
  await step(B, 'stat 0');                                         // B: the lock of A is not abandoned any more
  await step(C, 'link 1');                                         // C finds the .break of B
  await step(B, 'unlink 1');                                       // B removes its .break and keeps the lock of A
  await step(C, 'owner 1');                                        // C reads the owner of .break: no file. Before the fix this {} equalled a later {}
  await step(A, 'link 1'); await kill(A);                          // A takes .break for its release and is killed: its lock and its .break stay
  await step(B, 'touch', 'link 0', 'owner 0', 'stat 0', 'link 1', 'owner 1', 'link 2', 'owner 1', 'rm 1', 'unlink 2', 'link 1', 'owner 0'); // B breaks the .break of the dead A under .break.break and takes .break
  age(0, 1);                                                       // the system sleeps for over 60 s
  await step(C, 'touch', 'link 0', 'owner 0', 'stat 0', 'link 1', 'owner 1'); // C polled again: the .break of B is old and its pid runs, so C does not break it
  await step(B, 'stat 0', 'rm 0', 'sweep', 'unlink 1', 'touch', 'link 0', ...UPDATE); await ends(B); // B removes the lock of A and takes the lock
  await step(C, 'touch', 'link 0', ...UPDATE); await ends(C);
  assert.deepEqual(events(), ['A', 'B', 'C']);
});

test('holds (P1, P2, kill and sleep; F1 break lock before the fix): after a system sleep a second waiter does not take the .break of a running breaker', async t => {
  const { A, B, C, step, ends, kill, age, events } = setup(t);
  await step(A, 'mine', 'link 0', 'read'); await kill(A);
  await step(B, 'mine', 'link 0', 'owner 0', 'stat 0', 'link 1', 'owner 0', 'stat 0'); // B holds .break and is about to remove the lock of A
  await step(C, 'mine', 'link 0', 'owner 0', 'stat 0', 'link 1', 'owner 1');           // C finds .break taken: its pid runs
  age(0, 1);                                                       // the system sleeps for over 60 s
  await step(C, 'touch', 'link 0', 'owner 0', 'stat 0', 'link 1', 'owner 1'); // .break is over 60 s old and its pid runs: C does not break it
  await step(B, 'rm 0', 'sweep', 'unlink 1', 'touch', 'link 0');   // B removes the lock of A and takes the lock
  await step(C, 'touch', 'link 0', 'owner 0', 'stat 0');           // C finds the lock of B and waits
  await step(B, ...UPDATE); await ends(B);
  await step(C, 'touch', 'link 0', ...UPDATE); await ends(C);
  assert.deepEqual(events(), ['B', 'C']);
});

test('holds (P3, freeze; F2 before the fix): a frozen holder cannot release while a breaker is between its check and its rm, so the breaker removes the file that it checked', async t => {
  const { A, B, C, step, ends, age, events } = setup(t);
  await step(A, 'mine', 'link 0', 'read', 'put');                  // A is frozen for over 60 s before its release
  age(0);
  await step(B, 'mine', 'link 0', 'owner 0', 'stat 0', ...WATCH(), 'link 1', 'owner 0', 'stat 0'); // B saw no touch: it holds .break, about to remove
  await step(A, 'link 1', 'owner 1');                              // A continues: its release finds .break taken by a pid that runs, and tries again
  await step(C, 'mine', 'link 0', 'owner 0', 'stat 0');            // C cannot make a new lock: the lock of A is still there
  await step(B, ...BREAK.slice(3), 'link 0');                      // B removes the lock of A, the file that it checked, and takes the lock
  await step(A, 'link 1', 'owner 0', 'unlink 1', 'unmine'); await ends(A); // A gets .break: the lock is not its own, so it removes nothing
  await step(B, ...UPDATE); await ends(B);
  await step(C, 'touch', 'link 0', ...UPDATE); await ends(C);
  assert.deepEqual(events(), ['A', 'B', 'C']);                     // B and C were never frozen, and no update is gone
});

test('holds (P1, P2, kill, four processes): a breaker removes a .break only when it still holds the token of the owner that it judged dead', async t => {
  const { A, B, C, start, step, ends, kill, events } = setup(t, { ALIVE: '1' }), D = start('D');
  await step(A, 'mine', 'link 0', 'read', 'put', 'link 1'); await kill(A); // A is killed in its release: its lock and its .break stay
  await step(B, 'mine', 'link 0', 'owner 0', 'stat 0', 'alive', 'alive', 'link 1', 'owner 1', 'alive', 'link 2', 'owner 1', 'alive'); // B holds .break.break, about to remove the .break of A
  await step(C, 'mine', 'link 0', 'owner 0', 'stat 0', 'alive', 'alive', 'link 1', 'owner 1'); // C read the owner of .break too: A
  await step(D, 'mine', 'link 0');
  await step(B, 'rm 1', 'unlink 2', 'link 1');                     // B removes the .break of A and takes .break
  await step(C, 'alive', 'link 2', 'owner 1');                     // C: A is dead. Under .break.break it reads .break again: the token of B, so no rm, whatever happens to B
  await step(B, 'owner 0', 'stat 0', 'alive', 'rm 0', 'alive', 'sweep', 'unlink 1', 'touch', 'link 0'); await kill(B); // B removes its .break, takes the lock and is killed
  await step(D, 'owner 0', 'stat 0', 'alive', 'alive', 'link 1');  // D sees the lock of the dead B and takes .break
  await step(C, 'unlink 2', 'link 1', 'owner 1', 'alive');         // before the token compare (mutagate.mjs#breakLock:"n.token === o.token"), C took the dead B for the owner of this .break and removed it
  await step(D, 'owner 0', 'stat 0', 'alive', 'rm 0', 'alive', 'sweep', 'unlink 1', 'touch', 'link 0', ...UPDATE); await ends(D);
  await step(C, 'touch', 'link 0', ...UPDATE); await ends(C);
  assert.deepEqual(events(), ['A', 'D', 'C']);
});

// No hard links: A is killed between openSync and writeFileSync, so its lock file is empty. B and C wait until it is abandoned; B breaks it and makes its own, still empty.
async function emptyLock({ A, B, C, step, kill, age }) {
  await step(A, 'mine', 'open 0'); await kill(A);
  age(0);
  for (const p of [B, C]) await step(p, 'mine', 'open 0', 'owner 0', 'stat 0', ...WATCH('open 0'));
  await step(B, ...BREAK_NOLINKS, 'open 0');
}

test('holds (P1, P2, kill, no hard links): a breaker does not remove a new lock file that is still empty', async t => {
  const s = setup(t, { NOLINK: '1' }), { B, C, step, ends, events } = s;
  await emptyLock(s);
  await step(C, 'open 1', 'write 1', 'owner 0', 'stat 0', 'unlink 1', 'touch', 'open 0', 'owner 0', 'stat 0'); // both reads were {}, but the new file is not old: no rm
  await step(B, 'write 0', ...UPDATE_NOLINKS); await ends(B);
  await step(C, 'touch', 'open 0', 'write 0', ...UPDATE_NOLINKS); await ends(C);
  assert.deepEqual(events(), ['B', 'C']);
});

test('finding F1 with no hard links (accepted, ADR-0023): after a system sleep a breaker removes the new, still empty lock of a running process; an update is lost', async t => {
  const s = setup(t, { NOLINK: '1' }), { B, C, step, ends, age, events } = s;
  await emptyLock(s);
  await step(C, 'open 1', 'write 1', 'owner 0');                   // C reads {} again: the same as the {} it saw
  age(0, 1);                                                       // the system sleeps for over 60 s
  await step(C, 'stat 0', 'rm 0', 'unlink 1', 'touch', 'open 0', 'write 0'); // the lock of B looks old: C removes it and takes the lock
  await step(B, 'write 0');                                        // B writes into its removed file and has the lock too
  await step(B, 'read'); await step(C, 'read'); await step(B, 'put'); await step(C, 'put'); // C read the state before B wrote it
  await step(B, 'open 1', 'write 1', 'owner 0', 'unlink 1', 'unmine'); await ends(B); // the lock is not the one of B
  await step(C, 'open 1', 'write 1', 'owner 0', 'unlink 0', 'unlink 1', 'unmine'); await ends(C);
  assert.deepEqual(events(), ['C']);                               // updateState returned in B, and its update is gone
});

test('holds (P1, P2, sleep, short wait; F3 before the fix): after a system sleep a waiter that saw the old lock of a running holder unchanged for 3 s does not break it', async t => {
  const { A, B, step, ends, age, events } = setup(t);
  await step(A, 'mine', 'link 0', 'read');                         // A holds the lock and read the state; the system sleeps for over 60 s
  age(0);
  await step(B, 'mine', 'link 0', 'owner 0', 'stat 0', 'touch', 'link 0', 'owner 0', 'stat 0 +3s'); // B saw no touch for 3 s: the heartbeat of A can come 10 s late
  await step(A, ...UPDATE.slice(1)); await ends(A);                // A runs: its update and its release
  await step(B, 'touch', 'link 0', ...UPDATE); await ends(B);
  assert.deepEqual(events(), ['A', 'B']);
});

// F4 before the fix: the wait was now - seen.at on performance.now, which counts a system sleep on macOS, so the first stat after the wake broke the lock.
test('holds (P1, P2, sleep that the monotonic clock counts; F4 before the fix): a waiter with budget left counts at most 1 s of a jump of its monotonic clock, and waits for the running holder', async t => {
  const { A, B, step, ends, age, events } = setup(t);
  await step(A, 'mine', 'link 0', 'read');                         // A holds the lock and read the state
  age(0);                                                          // after a system sleep the heartbeat of A is late: its lock looks old
  await step(B, 'mine', 'link 0', 'owner 0', 'stat 0', 'touch', 'link 0', 'owner 0'); // B watches the old mtime of the lock of A
  await step(B, 'stat 0 +120s', 'touch', 'link 0', 'owner 0', 'stat 0'); // a second sleep: the monotonic clock of B counts it, its budget is left (a target lock). Before the fix B took .break here
  await step(A, ...UPDATE.slice(1)); await ends(A);                // A runs: its update and its release
  await step(B, 'touch', 'link 0', ...UPDATE); await ends(B);
  assert.deepEqual(events(), ['A', 'B']);
});

test('holds (P1, P2, sleep of both clocks; F4 before the fix): a waiter whose budget ended in a system sleep breaks nothing and gets no lock', async t => {
  const { A, B, step, ends, events } = setup(t);
  await step(A, 'mine', 'link 0', 'read');
  await step(B, 'mine', 'link 0', 'owner 0', 'stat 0', 'touch', 'link 0', 'owner 0');
  await step(B, 'stat 0 +sleep', 'unmine'); await ends(B, 'threw session state busy'); // the wall clock and the monotonic clock of B jump by 120 s. Before the fix B took .break here
  await step(A, ...UPDATE.slice(1)); await ends(A);
  assert.deepEqual(events(), ['A']);
});
