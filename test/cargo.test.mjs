// The Rust Runner (cargo-mutants, issue #64) without cargo: the parser on recorded real output (test/recorded/cargo-mutants, only
// outcomes.json and mutants.json of the spike runs), the exit-code table and the paths through fake tools, the tool path, the
// SIGTERM-first kill of `command`, the cargo-mutants mutator names, the Rust public rule and the 0-mutant decision (cargoNoMutants)
// on in-memory lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as m from '../scripts/mutagate.mjs';
import outcome from '../scripts/outcome.cjs';
const norm = (raw, c, t, meta = {}) => m.normalize(outcome.classify({ raw, kotlinTier: meta.kotlinTier }, t, c.repo).raw, c, t, meta);
import { inputFiles } from '../scripts/inputs.cjs';
import { agentCause } from '../scripts/errors.cjs';

const RECORDED = path.join(import.meta.dirname, 'recorded/cargo-mutants'), posix = process.platform !== 'win32';
const recorded = (run, f) => { const p = path.join(RECORDED, run, f + '.json'); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fixture(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-cargo-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const root = path.join(repo, '.cache'), data = path.join(root, 'repos', m.hash(repo));
  const c = { repo, root, data, config: { ...structuredClone(m.DEFAULTS), languages: [...m.DEFAULTS.languages, 'rust'] }, stateFile: path.join(data, 'state.json') };
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text); };
  return { c, put };
}
// A fake cargo (locate-project names <repo>/<ws>/Cargo.toml) and a fake cargo-mutants in the tools dir. Every call, a list too, records its argv, cwd and
// env; a run copies the outcome files of a recorded run into <output>/mutants.out, prints the given lines and exits with the given code;
// `hang` waits for SIGTERM and exits 1 ("ERROR interrupted"), as cargo-mutants does; `hang: 'deaf'` ignores it. --list prints `list`,
// --list-files the workspace-relative paths `files` (`all` with --no-config), --list with --no-config prints `listAll`.
function fakeCargo(t, { ws = '', run, code = 0, stdout = '', stderr = '', list = [], listAll = list, files = ['src/lib.rs'], all = files, hang = false } = {}) {
  const f = fixture(t), { c, put } = f, bin = path.join(c.repo, 'fake-bin'), record = path.join(c.repo, 'calls.jsonl');
  put(path.join(ws, 'Cargo.toml'), ws ? '[workspace]\n' : '[package]\nname = "x"\n\n[workspace]\n'); put('src/lib.rs', 'pub fn a() {}\n');
  put('fake-bin/cargo', `#!${process.execPath}\nconsole.log(${JSON.stringify(path.join(c.repo, ws, 'Cargo.toml'))});`);
  const exe = path.join(c.root, 'tools', `cargo-mutants@${m.runners().TOOLS['cargo-mutants']}`, 'bin', 'cargo-mutants');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path'),a=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(record)},JSON.stringify({argv:a,cwd:process.cwd(),TMPDIR:process.env.TMPDIR,target:process.env.CARGO_TARGET_DIR??null})+'\\n');
if(a.includes('--list-files')){console.log(JSON.stringify((a.includes('--no-config')?${JSON.stringify(all)}:${JSON.stringify(files)}).map(p=>({package:'x',path:p}))));return;}
if(a.includes('--list')){console.log(a.includes('--no-config')?${JSON.stringify(JSON.stringify(listAll))}:${JSON.stringify(JSON.stringify(list))});return;} // return, not exit: a list longer than the pipe buffer flushes first
const out=path.join(a[a.indexOf('--output')+1],'mutants.out');fs.mkdirSync(out,{recursive:true});
for(const f of ['outcomes','mutants']){const p=path.join(${JSON.stringify(RECORDED)},${JSON.stringify(run || '')},f+'.json');if(${JSON.stringify(!!run)}&&fs.existsSync(p))fs.copyFileSync(p,path.join(out,f+'.json'));}
process.stdout.write(${JSON.stringify(stdout)});process.stderr.write(${JSON.stringify(stderr)});
if(${!!hang}){process.on('SIGTERM',()=>{if(${hang === 'deaf'})return;process.stderr.write('ERROR interrupted\\n');process.exit(1);});setInterval(()=>{},1000);}else process.exitCode=${code};`); // exitCode, not exit: a large write to a pipe flushes first
  for (const p of [exe, path.join(bin, 'cargo')]) fs.chmodSync(p, 0o755);
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, CARGO: path.join(bin, 'cargo'), CARGO_TARGET_DIR: path.join(c.repo, 'shared-target') };
  const calls = () => fs.readFileSync(record, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const go = async (tt, extra = {}) => { const dir = path.join(c.data, 'reports', String(Math.random())), log = path.join(c.repo, 'runner.log'); fs.mkdirSync(dir, { recursive: true });
    return { dir, log, result: await m.runners().cargoRunner(c, tt, dir, { cwd: c.repo, env, log, deadline: Date.now() + 60000, ...extra }) }; };
  return { ...f, env, calls, go };
}
// cargoNoMutants on in-memory lists with the defaults of fakeCargo: `list` for --list, `listAll` for --list --no-config, the workspace-relative
// paths `files` for --list-files and `all` for --list-files --no-config. A string is printed as it is. `asked` has each list call in order.
async function decide(t, { src = '', list = [], listAll = list, files = ['src/lib.rs'], all = files, ws = '/r', file = t.file } = {}) {
  const paths = x => typeof x === 'string' ? x : x.map(p => ({ package: 'x', path: p })), asked = [];
  const out = { '--list': list, '--list --no-config': listAll, '--list-files': paths(files), '--list-files --no-config': paths(all) };
  const decision = await m.runners().cargoNoMutants(t, { src, file, repo: '/r', ws, list: async (...arg) => { asked.push(arg.join(' ')); const v = out[arg.join(' ')]; return typeof v === 'string' ? v : JSON.stringify(v); } });
  return { decision, asked };
}
const inline = { file: 'src/lib.rs', target: 'src/lib.rs', language: 'rust', module: '', tests: ['src/lib.rs'], testNames: ['src/lib.rs'] };

test('parseCargo reads a recorded run: one raw mutant per outcome, statuses, operator mutators and the function start line', () => {
  const raw = m.runners().parseCargo(recorded('rust-inline-weak', 'outcomes'), recorded('rust-inline-weak', 'mutants'), '/r', '/r');
  assert.equal(raw.length, 17);
  assert.deepEqual([raw.filter(x => x.status === 'KILLED').length, raw.filter(x => x.status === 'SURVIVED').length], [4, 13]);
  const boundary = raw.find(x => x.description === 'replace >= with < in discount');
  assert.deepEqual({ ...boundary }, { file: 'src/lib.rs', line: 2, end_line: 2, method: 'discount', mutator: 'cargo-mutants:BinaryOperator(>=)', description: 'replace >= with < in discount', mutation_key: '14:BinaryOperator:<', fn_line: 1, status: 'SURVIVED' });
  assert.equal(raw.find(x => x.description === 'replace discount -> u32 with 0').mutator, 'cargo-mutants:FnValue');
  assert.equal(raw.find(x => x.description === 'delete match arm 0 in label').mutator, 'cargo-mutants:MatchArm');
  assert.equal(new Set(raw.map(x => `${x.line}:${x.mutation_key}`)).size, 17, 'mutation keys tell the mutants apart');
  const other = m.runners().parseCargo(recorded('outcomes-unviable-timeout', 'outcomes'), recorded('outcomes-unviable-timeout', 'mutants'), '/r', '/r');
  assert.deepEqual(['UNVIABLE', 'TIMED_OUT', 'KILLED'].map(s => other.filter(x => x.status === s).length), [1, 1, 8]);
  // A mutant of mutants.json without an outcome (a run cut short) is PENDING; Baseline is no mutant.
  const cut = m.runners().parseCargo(recorded('kill-sigterm-mid-test', 'outcomes'), recorded('kill-sigterm-mid-test', 'mutants'), '/r', '/r');
  assert.deepEqual(cut.map(x => x.status), ['PENDING']);
  assert.throws(() => m.runners().parseCargo({}, [], '/r', '/r'), /invalid cargo-mutants outcomes\.json/);
});

test('parseCargo maps workspace-relative files to repo-relative ones: a workspace below the repo and a repo inside a workspace', () => {
  const p = (repo, ws) => [...new Set(m.runners().parseCargo(recorded('q6-ws-from-member', 'outcomes'), [], repo, ws).map(x => x.file))];
  assert.deepEqual(p('/r', '/r/rust'), ['rust/a/src/lib.rs']);
  assert.deepEqual(p('/w/a', '/w'), ['src/lib.rs']);
  assert.deepEqual(p('/r', '/r'), ['a/src/lib.rs']);
});

test('normalize scores cargo-mutants raw mutants: unviable is an error mutant, timeout counts as killed, survivors read plainly', t => {
  const { c, put } = fixture(t);
  put('src/lib.rs', 'pub fn discount(count: u32) -> u32 {\n    if count >= 10 { 20 } else { 0 }\n}\n');
  const r = norm(m.runners().parseCargo(recorded('rust-inline-weak', 'outcomes'), recorded('rust-inline-weak', 'mutants'), c.repo, c.repo), c, inline);
  assert.equal(r.runner, 'cargo-mutants'); assert.equal(r.killed, 4); assert.equal(r.survived, 13); assert.equal(r.status, 'below');
  assert.deepEqual([r.survivors[0].short, r.survivors[0].plain], ['boundary', '>= became < and no test noticed']);
  assert.ok(r.survivors.some(s => s.short === 'conditional' && s.plain === 'match arm 1 deleted and no test noticed'));
  const o = norm(m.runners().parseCargo(recorded('outcomes-unviable-timeout', 'outcomes'), [], c.repo, c.repo), c, inline);
  assert.deepEqual([o.score, o.killed, o.timed_out, o.error_mutants], [1, 9, 1, 1]);
});

test('cargo-mutants mutator names sort into the shared categories and plain texts', t => {
  const { c } = fixture(t), cases = [
    ['BinaryOperator(<=)', 'replace <= with > in f', 'boundary', '<= became > and no test noticed'],
    ['BinaryOperator(>)', 'replace > with == in <impl Ord for T>::cmp', 'boundary', '> became == and no test noticed'],
    ['BinaryOperator(==)', 'replace == with != in f', 'conditional', '== became != and no test noticed'],
    ['BinaryOperator(&&)', 'replace && with || in f', 'conditional', '&& became || and no test noticed'],
    ['UnaryOperator(!)', 'delete ! in f', 'conditional', '! deleted and no test noticed'],
    ['MatchArmGuard', 'replace match guard n > 1 with true in f', 'conditional', 'match guard n > 1 became true and no test noticed'],
    ['FnValue', 'replace label -> &\'static str with "xyzzy"', 'return', 'label returned "xyzzy" and no test noticed'],
    ['FnValue', 'replace <impl std::fmt::Display for T>::fmt -> std::fmt::Result with Ok(Default::default())', 'return', '<impl std::fmt::Display for T>::fmt returned Ok(Default::default()) and no test noticed'],
    ['BinaryOperator(<<)', 'replace << with >> in f', 'math', '<< became >> and no test noticed'],
    ['BinaryOperator(+=)', 'replace += with *= in f', 'math', '+= became *= and no test noticed'],
    ['UnaryOperator(-)', 'delete - in f', 'negation', '- deleted and no test noticed'],
    ['StructField', 'delete field x from struct P expression', 'mutation', 'field x from struct P expression deleted and no test noticed']];
  const r = norm(cases.map(([mutator, description], line) => ({ file: 'src/lib.rs', line: line + 1, method: 'f', mutator: 'cargo-mutants:' + mutator, description, mutation_key: String(line), status: 'SURVIVED' })), c, inline);
  for (const [mutator, , short, plain] of cases) { const s = r.survivors.find(x => x.mutator === 'cargo-mutants:' + mutator && x.plain === plain); assert.ok(s, `${mutator}: ${plain}`); assert.equal(s.short, short, mutator); }
});

test('a Rust survivor is public when its fn line has pub (not pub(crate)), in a trait impl, or on a pub const line', t => {
  const { c, put } = fixture(t);
  put('src/lib.rs', ['/// A doc line that says fn.', '#[inline]', 'pub fn a(x: u32) -> bool {', '    x > 3', '}', 'pub(crate) fn b(x: u32) -> u32 { x + 1 }', 'fn p(x: u32) -> u32 {', '    x - 2', '}',
    'impl T {', '    /// doc', '    pub fn m(&self, x: u32) -> u32 { x * 2 }', '}', 'impl Ord for T { fn cmp(&self, o: &T) -> Ordering { self.0.cmp(&o.0) } }', 'pub const X: u32 = 3 + 4;', 'const Y: u32 = 3 + 4;'].join('\n'));
  const mu = (line, fn_line, method) => ({ file: 'src/lib.rs', line, method, mutator: 'cargo-mutants:FnValue', description: 'x', mutation_key: `${line}:${method}`, status: 'SURVIVED', ...fn_line ? { fn_line } : {} });
  const r = norm([mu(4, 1, 'a'), mu(6, 6, 'b'), mu(8, 7, 'p'), mu(12, 11, 'T::m'), mu(14, 14, '<impl Ord for T>::cmp'), mu(15, 0, ''), mu(16, 0, '')], c, inline);
  assert.deepEqual(Object.fromEntries(r.survivors.map(s => [`${s.line}`, s.public])), { 4: true, 6: false, 8: false, 12: true, 14: true, 15: true, 16: false });
});

test('cargoRunner runs in the module root with --file relative to the workspace root, its own TMPDIR and no shared target dir', { skip: !posix }, async t => {
  const f = fakeCargo(t, { ws: 'rust', run: 'q6-ws-from-member', code: 0 });
  f.put('rust/a/Cargo.toml', '[package]\nname = "a"\n'); f.put('rust/a/src/lib.rs', 'pub fn a() {}\n');
  const { dir, result } = await f.go({ ...inline, file: 'rust/a/src/lib.rs', target: 'rust/a/src/lib.rs', module: 'rust/a' });
  assert.deepEqual([...new Set(result.raw.map(x => x.file))], ['rust/a/src/lib.rs']); assert.equal(result.raw.length, 10);
  const [call] = f.calls();
  assert.equal(call.cwd, path.join(f.c.repo, 'rust/a'));
  assert.deepEqual(call.argv, ['mutants', '--file=a/src/lib.rs', '--output', dir, '--jobs', String(m.runners().cargoJobs()), '--colors', 'never']);
  // A member directory that starts with a dash stays the value of --file, not a flag.
  f.put('rust/-dash/src/lib.rs', 'pub fn d() {}\n'); f.put('rust/-dash/Cargo.toml', '[package]\nname = "d"\n');
  await f.go({ ...inline, file: 'rust/-dash/src/lib.rs', target: 'rust/-dash/src/lib.rs', module: 'rust/-dash' });
  assert.equal(f.calls().at(-1).argv[1], '--file=-dash/src/lib.rs');
  assert.equal(call.TMPDIR, path.join(dir, 'tmp')); assert.equal(call.target, null);
  assert.ok(!call.argv.includes('--in-place'));
});

test('cargoRunner exit codes: 2 and 3 are results, 4 is a red baseline or a build failure, 1 and 70 are infrastructure errors', { skip: !posix }, async t => {
  for (const [run, code] of [['rust-inline-weak', 2], ['outcomes-unviable-timeout', 3]]) assert.ok((await fakeCargo(t, { run, code }).go(inline)).result.raw.length > 9, run);
  const red = fakeCargo(t, { run: 'baseline-red', code: 4, stderr: 'ERROR cargo test failed in an unmutated tree, so no mutants were tested\n',
    stdout: 'FAILED   Unmutated baseline in 0s build + 0s test\ntest tests::labels ... ok\ntest tests::discount_at_the_edges ... FAILED\n---- tests::discount_at_the_edges stdout ----\n' });
  const e = await red.go(inline).catch(e => e);
  assert.equal(e.message, 'cargo-mutants failed (4): cargo test failed in an unmutated tree, so no mutants were tested');
  // The red baseline is agent-caused, and the failing test is named.
  assert.equal(agentCause(e.message, [], path.join(red.c.repo, 'runner.log'), undefined, e), 'test tests::discount_at_the_edges ... FAILED');
  // A build failure of the unmutated tree is agent-caused only when a compiler line names a session file.
  const build = fakeCargo(t, { run: 'baseline-build-error', code: 4, stderr: 'ERROR cargo build failed in an unmutated tree, so no mutants were tested\n', stdout: 'error[E0308]: mismatched types\n --> src/lib.rs:3:9\n' });
  const b = await build.go(inline).catch(e => e), log = path.join(build.c.repo, 'runner.log');
  assert.equal(b.message, 'cargo-mutants failed (4): cargo build failed in an unmutated tree, so no mutants were tested');
  assert.equal(agentCause(b.message, ['src/lib.rs'], log, undefined, b), '--> src/lib.rs:3'); assert.equal(agentCause(b.message, ['src/other.rs'], log, undefined, b), '');
  // rustc names files relative to the workspace root; below the repo root the cause is their repo-relative form.
  const sub = fakeCargo(t, { ws: 'rust', code: 4, stderr: 'ERROR cargo build failed in an unmutated tree, so no mutants were tested\n', stdout: 'error[E0308]: mismatched types\n --> a/src/lib.rs:3:9\n --> /home/x/.cargo/registry/dep/src/lib.rs:1:1\n' });
  sub.put('rust/a/Cargo.toml', '[package]\nname = "a"\n'); sub.put('rust/a/src/lib.rs', 'pub fn a() {}\n');
  const w = await sub.go({ ...inline, file: 'rust/a/src/lib.rs', target: 'rust/a/src/lib.rs', module: 'rust/a' }).catch(e => e);
  assert.equal(agentCause(w.message, ['rust/a/src/lib.rs'], path.join(sub.c.repo, 'runner.log'), undefined, w), '--> rust/a/src/lib.rs:3');
  // Exit 4 with no outcome files is no pass either.
  await assert.rejects(fakeCargo(t, { code: 4, stderr: 'ERROR cargo build failed in an unmutated tree, so no mutants were tested\n' }).go(inline), /^Error: cargo-mutants failed \(4\): cargo build failed/);
  // The outcome files decide: a failed baseline in outcomes.json is no score, whatever the exit code.
  await assert.rejects(fakeCargo(t, { run: 'baseline-red', code: 2 }).go(inline), /cargo-mutants failed \(2\): the unmutated tree failed/);
  for (const [code, stderr, message] of [[1, "error: unexpected argument '--no-such-flag' found\n", "cargo-mutants failed (1): unexpected argument '--no-such-flag' found"], [70, 'ERROR internal\n', 'cargo-mutants failed (70): internal']]) {
    const x = fakeCargo(t, { run: 'rust-inline-weak', code, stderr }), err = await x.go(inline).catch(e => e);
    assert.equal(err.message, message); assert.equal(agentCause(err.message, ['src/lib.rs'], path.join(x.c.repo, 'runner.log')), '', `exit ${code} fails open`);
  }
  // The cause search is linear: with ^\s* and the m flag each of 150,000 blank lines with no ERROR line rescanned the rest (10 s).
  const start = performance.now(), blank = await fakeCargo(t, { code: 70, stderr: '\n'.repeat(150000) }).go(inline).catch(e => e);
  assert.deepEqual([blank.message, performance.now() - start < 3000], ['cargo-mutants failed (70)', true]);
});

test('cargoRunner exit 4 on the real output: the cause is a failing test or a compiler error location, never a cargo Running or Compiling line', { skip: !posix }, async t => {
  const real = (run, f) => fs.readFileSync(path.join(RECORDED, run, f + '.txt'), 'utf8'), go = async (run, opts = {}) => {
    const f = fakeCargo(t, { run, code: 4, stdout: real(run, 'stdout'), stderr: real(run, 'stderr'), ...opts }), e = await f.go(inline).catch(e => e);
    return (files, isTest) => agentCause(e.message, files, path.join(f.c.repo, 'runner.log'), isTest, e); };
  const red = await go('baseline-red');
  assert.equal(red([]), 'test tests::discount_at_the_edges ... FAILED');
  const build = await go('baseline-build-error');
  assert.equal(build(['src/lib.rs']), '--> src/lib.rs:3', 'not the "Running `rustc ... src/lib.rs`" line above it');
  assert.equal(build(['src/other.rs']), '');
  assert.equal(build([], f => f === 'src/lib.rs'), '--> src/lib.rs:3', 'a test-glob match counts');
  // A build failure that the agent did not cause (a failing build.rs; a dependency whose path ends in src/lib.rs): no cause, also when a
  // warning in a session file comes before it.
  const foreign = await go('baseline-build-error', { stdout: ['   Compiling dep v0.1.0 (/r/dep)', '     Running `rustc --crate-name dep --edition=2021 dep/src/lib.rs --crate-type lib`',
    'warning: unused variable: `x`', ' --> src/lib.rs:2:9', '', 'error: failed to run custom build command for `rs6 v0.1.0 (/r)`', '  --- stderr', '  libfoo was not found on this host', ''].join('\n') });
  assert.equal(foreign(['src/lib.rs']), '');
  assert.equal(foreign(['dep/src/lib.rs']), '', 'a Running line names no cause, also for an exact path');
  // A compiler error in a path dependency in the repo: its path ends with a session file, but only the exact path counts.
  const dep = await go('baseline-build-error', { stdout: 'error[E0425]: cannot find value `y` in this scope\n --> dep/src/lib.rs:2:5\n' });
  assert.deepEqual([dep(['src/lib.rs']), dep(['dep/src/lib.rs'])], ['', '--> dep/src/lib.rs:2']);
});

// runTarget on src/lib.rs, its own test and a session file, with the fake tool.
async function runOwn(t, opts) {
  const f = fakeCargo(t, opts);
  Object.assign(f.c, { session: 'test', sid: 'test', harness: 'claude', profile: m.harness().profiles.claude, args: {}, errors: [] });
  f.c.config.exclude.push('calls.jsonl'); // the fake tool writes it into the repo: no input change during the run
  f.put('src/lib.rs', 'pub fn a() -> u32 {\n    1\n}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\n');
  const [target] = (await m.register(f.c, 'src/lib.rs')).targets;
  return m.runTarget(f.c, m.targetKey(target), (cc, tt, dir, o) => m.runners().cargoRunner(cc, tt, dir, { ...o, env: f.env }));
}
test('cargoLocated keeps every FAILED line of a red baseline: 250,000 lines (a spread of them throws RangeError)', () => {
  const located = m.runners().cargoLocated('test a::b ... FAILED\n'.repeat(250000), 'cargo test failed in an unmutated tree', true, '/r', '/r');
  assert.deepEqual([located.length, located[0], located.at(-1)], [250001, { line: 'test a::b ... FAILED' }, { line: 'cargo test failed in an unmutated tree' }]);
});

test('runTarget: cargo-mutants exit 1 or 70 is no agent-caused error, also when its output has a MISSED line that names the Target', { skip: !posix }, async t => {
  for (const code of [1, 70]) {
    const r = await runOwn(t, { run: 'rust-inline-weak', code, stdout: 'MISSED   src/lib.rs:2:5: replace a -> u32 with 0 in 0s build + 0s test\n', stderr: 'ERROR internal\n' });
    assert.deepEqual([r.status, r.agent_caused, r.error.split(';')[0]], ['error', false, `cargo-mutants failed (${code}): internal`], r.error);
  }
});

test('runTarget: a run that stops before its end (end_time null) is an infrastructure error with exit 0, 2 or 3, also with a MISSED line that names the Target', { skip: !posix }, async t => {
  for (const code of [0, 2, 3]) {
    const r = await runOwn(t, { run: 'kill-sigterm-mid-test', code, stdout: 'MISSED   src/lib.rs:2:5: replace a -> u32 with 0 in 0s build + 0s test\n' });
    assert.deepEqual([r.status, r.agent_caused, r.error.split(';')[0]], ['error', false, `cargo-mutants stopped before its end (${code})`], r.error);
  }
});

test('runTarget: on exit 4 a build failure blocks only for a compiler error in a session file, not for a dependency path in a Running line', { skip: !posix }, async t => {
  const stderr = 'ERROR cargo build failed in an unmutated tree, so no mutants were tested\n', running = '     Running `rustc --crate-name dep --edition=2021 dep/src/lib.rs --crate-type lib`\n';
  const foreign = await runOwn(t, { run: 'baseline-build-error', code: 4, stderr, stdout: running + 'error: failed to run custom build command for `x v0.1.0 (/r)`\n' });
  assert.deepEqual([foreign.status, foreign.agent_caused], ['error', false], foreign.error);
  const own = await runOwn(t, { run: 'baseline-build-error', code: 4, stderr, stdout: running + 'error[E0308]: mismatched types\n --> src/lib.rs:2:5\n' });
  assert.deepEqual([own.agent_caused, own.error.split('; ').at(-2)], [true, '--> src/lib.rs:2'], own.error);
});

test('runTarget gives the Runner the --target choice of each test of its Target as data (choices), only for tests that still exist', async t => {
  const { c, put } = fixture(t);
  Object.assign(c, { session: 'test', sid: 'test', harness: 'claude', profile: m.harness().profiles.claude, args: {}, errors: [] });
  put('Cargo.toml', '[package]\nname = "x"\n'); put('src/lib.rs', 'pub const A: u32 = 1;\n'); put('tests/calc.rs', '#[test]\nfn t() {}\n'); put('tests/lib.rs', '#[test]\nfn t() {}\n');
  await m.register(c, 'tests/calc.rs', 'src/lib.rs');
  const [target] = (await m.register(c, 'tests/lib.rs')).targets;
  await m.updateState(c, s => { s.choices['tests/other.rs'] = 'src/other.rs'; });
  const seen = [], run = async (cc, tt) => { seen.push(tt.choices); return { raw: [] }; };
  await m.runTarget(c, m.targetKey(target), run);
  assert.deepEqual(seen[0], { 'tests/calc.rs': 'src/lib.rs' });
  fs.rmSync(path.join(c.repo, 'tests/calc.rs'));
  await m.runTarget(c, m.targetKey(target), run);
  assert.deepEqual(seen.at(-1), {});
});

test('cargoRunner: exit 0 without outcomes.json is no mutants only when cargo-mutants lists none in the Target', { skip: !posix }, async t => {
  const tested = { ...inline, tests: ['tests/lib.rs'], testNames: ['tests/lib.rs'] };
  const first = fakeCargo(t, { run: 'file-no-match', list: [{ file: 'src/other.rs' }] });
  assert.deepEqual((await first.go(tested)).result, { raw: [] });
  const calls = first.calls();
  assert.deepEqual(calls.map(x => x.argv.filter(y => y.startsWith('--') && !['--output', '--jobs'].includes(y)).join(' ')), ['--file=src/lib.rs --colors', '--list --json --colors', '--list-files --json --colors'], 'the run, then --list, then --list-files');
  assert.deepEqual(calls.map(x => [x.argv[0], x.cwd]), calls.map(() => ['mutants', first.c.repo]), 'each in the module root');
  const plain = await fakeCargo(t, { run: 'file-no-match', list: recorded('rust-inline-weak', 'mutants') }).go(tested).catch(e => e);
  assert.deepEqual([plain.message, plain.kind, plain.noMutants], ['cargo-mutants tested no mutant for --file src/lib.rs but lists 17 in src/lib.rs', undefined, undefined], 'a plain error: no flag');
  // A file that is its own test and has no mutant: its tests check other files, so the weak test is no pass but unscored.
  const own = await fakeCargo(t, { run: 'file-no-match', list: [{ file: 'src/other.rs' }] }).go(inline).catch(e => e);
  assert.deepEqual([own.message, own.kind, own.noMutants], ['cargo-mutants finds no mutant in src/lib.rs, so its own tests check the code of other files; name one with mutagate run src/lib.rs --target <file>', 'unscored', true], 'noMutants: after --target, verdict passes it');
  // A stored Target whose file now holds only test code: no pass for the tests of another file either.
  const only = fakeCargo(t, { run: 'file-no-match' }); only.put('src/checks.rs', 'use crate::a;\n\n#[test]\nfn t() {\n    a();\n}\n');
  const checks = await only.go({ ...tested, file: 'src/checks.rs', target: 'src/checks.rs', tests: ['tests/checks.rs'] }).catch(e => e);
  assert.deepEqual([checks.message, checks.kind], ['src/checks.rs holds only test code, so it is no Target; name one with mutagate run tests/checks.rs --target <file>', 'unscored']);
  // A Target in another package than the run (an explicit --target across crates): --file and --list see nothing of it, so no pass.
  const ws = fakeCargo(t, { run: 'file-no-match' });
  for (const f of ['crates/core/Cargo.toml', 'crates/itests/Cargo.toml', 'crates/core/src/calc.rs', 'crates/itests/src/a/b.rs']) ws.put(f, '[package]\n');
  const other = await ws.go({ ...tested, file: 'crates/core/src/calc.rs', target: 'crates/core/src/calc.rs', module: 'crates/itests', tests: ['crates/itests/tests/calc.rs'] }).catch(e => e);
  assert.deepEqual([other.message, other.kind], ['cargo-mutants tests the package in crates/itests, and crates/core/src/calc.rs is in another package; put the test in the package of its Target', 'unscored'], 'unscored: no pass, and no build advice');
  assert.ok(!fs.existsSync(path.join(ws.c.repo, 'calls.jsonl')), 'checked before the run');
  const below = fakeCargo(t, { run: 'file-no-match', files: ['crates/itests/src/a/b.rs'] });
  for (const f of ['crates/itests/Cargo.toml', 'crates/itests/src/a/b.rs']) below.put(f, '[package]\n');
  assert.deepEqual((await below.go({ ...tested, file: 'crates/itests/src/a/b.rs', target: 'crates/itests/src/a/b.rs', module: 'crates/itests', tests: ['crates/itests/tests/b.rs'] })).result, { raw: [] }, 'a file below its own crate');
  // A run that ends with no end time before its deadline did not finish: an error, not a partial score.
  await assert.rejects(fakeCargo(t, { run: 'kill-sigterm-mid-test', code: 0 }).go(inline), /stopped before its end/);
});

test('cargoRunner reads the whole --list output: 10,000 mutants (7.7 MB, more than the 4 MB tail of command) give no mutants to test; a list that is no JSON array is an infrastructure error', { skip: !posix }, async t => {
  const tested = { ...inline, tests: ['tests/lib.rs'], testNames: ['tests/lib.rs'] }, filler = 'x'.repeat(700);
  const list = Array.from({ length: 10000 }, (_, i) => ({ file: 'src/other.rs', name: `src/other.rs:${i}:1: replace other -> i32 with 0 ${filler}` }));
  const big = await fakeCargo(t, { run: 'file-no-match', list }).go(tested);
  assert.deepEqual(big.result, { raw: [] });
  assert.ok(fs.statSync(big.log).size < 100000, `the runner log keeps the head of each list: ${fs.statSync(big.log).size} B`);
  const bad = await fakeCargo(t, { run: 'file-no-match', list: 'no list' }).go(tested).catch(e => e);
  assert.deepEqual([bad.message, bad.kind], ['cargo-mutants mutants --list --json printed no JSON list; see the runner log', 'infra']);
});

test('cargoRunner on 0 mutants: a --no-config list comes third, after --list and --list-files, and the choices of the Target reach cargoNoMutants', { skip: !posix }, async t => {
  const lists = f => f.calls().slice(1).map(x => x.argv);
  const ex = fakeCargo(t, { run: 'file-no-match', files: [], all: ['src/lib.rs'] });
  assert.deepEqual((await ex.go(inline)).result, { raw: [] });
  assert.deepEqual(lists(ex), [['mutants', '--list', '--json', '--colors', 'never'], ['mutants', '--list-files', '--json', '--colors', 'never'], ['mutants', '--list-files', '--no-config', '--json', '--colors', 'never']]);
  const lib = { ...inline, tests: ['tests/calc.rs'], testNames: ['tests/calc.rs'] }, re = fakeCargo(t, { run: 'file-no-match', listAll: [{ file: 'src/lib.rs' }] });
  re.put('src/lib.rs', 'pub fn f() -> u32 {\n    1\n}\n');
  const e = await re.go(lib).catch(e => e);
  assert.deepEqual([e.message, e.kind, e.noMutants], ['src/lib.rs has no mutant that .cargo/mutants.toml leaves to test, and tests/calc.rs matches it only as the one source file of its crate; name the file that the tests check with mutagate run tests/calc.rs --target <file>', 'unscored', true]);
  assert.deepEqual(lists(re), [['mutants', '--list', '--json', '--colors', 'never'], ['mutants', '--list-files', '--json', '--colors', 'never'], ['mutants', '--list', '--no-config', '--json', '--colors', 'never']]);
  assert.deepEqual((await re.go({ ...lib, choices: { 'tests/calc.rs': 'src/lib.rs' } })).result, { raw: [] }, 'the choice on the Target reaches the decision');
});

test('G1: cargoNoMutants: 0 mutants is No mutants to test only for a file that cargo-mutants visits (--list-files) and that holds no tests', async () => {
  const tested = { ...inline, tests: ['tests/k.rs'], testNames: ['tests/k.rs'] }, k = { ...tested, file: 'src/k.rs', target: 'src/k.rs' };
  const go = async (src, files, all = files) => (await decide(k, { src, files, all })).decision, U = text => ({ kind: 'unscored', text }), pass = { kind: 'pass' };
  const consts = 'pub const LIMIT: u32 = 18;\npub struct P;\n';
  assert.deepEqual(await go(consts, ['src/lib.rs', 'src/k.rs']), pass, 'listed, no tests, no code to mutate: the honest pass');
  const unvisited = 'cargo-mutants does not mutate src/k.rs: no mod declaration reaches it, only one under #[cfg(test)], or a macro declares its mod; name the file that the tests check with mutagate run tests/k.rs --target <file>';
  assert.deepEqual(await go(consts, ['src/lib.rs']), U(unvisited), 'no mod, or only #[cfg(test)] mod k;, reaches it');
  assert.deepEqual(await go(consts, ['src/lib.rs'], ['src/lib.rs', 'src/k.rs']), pass, 'excluded by .cargo/mutants.toml (listed with --no-config): a pass like #[mutants::skip]');
  assert.deepEqual(await go('fn seed() -> i32 {\n    18\n}\n#[test]\nfn weak() {\n    let _ = seed();\n}\n', ['src/lib.rs']), U(unvisited), 'a helper and a test under #[cfg(test)] mod k;');
  assert.deepEqual(await go(consts + '#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\n', ['src/lib.rs', 'src/k.rs']),
    U('cargo-mutants finds no mutant in src/k.rs, so its own tests check the code of other files; name one with mutagate run tests/k.rs --target <file>'), 'listed, with inline tests');
  // A4: the user excluded the file on purpose; its inline tests do not make the opt-out a mod problem.
  const inlineK = consts + '#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\n';
  assert.deepEqual(await go(inlineK, ['src/lib.rs'], ['src/lib.rs', 'src/k.rs']), pass, 'excluded by .cargo/mutants.toml, with inline tests');
  assert.deepEqual((await decide(inline, { src: 'pub fn a() {}\n', files: [], all: ['src/lib.rs'] })).decision, pass, 'excluded, its own test');
  const only = U('src/k.rs holds only test code, so it is no Target; name one with mutagate run tests/k.rs --target <file>');
  assert.deepEqual(await go('#![cfg(test)]\n\nconst LIMIT: i32 = 18;\n\n#[test]\nfn weak2() {}\n', ['src/lib.rs', 'src/k.rs']), only, '#![cfg(test)] (listed by cargo-mutants)');
  assert.deepEqual(await go('use crate::calc::{\n    double,\n};\n\n#[test]\nfn weak4() {}\n', ['src/lib.rs']), only, 'a use over several lines');
});

test('B1: cargoNoMutants: 0 mutants is no pass for a Target that no test names: the one source file of the crate, src/tests.rs to the crate root; a --target choice and an excluded file pass', async () => {
  const lib = { ...inline, tests: ['tests/calc.rs'], testNames: ['tests/calc.rs'] }, of = tests => ({ ...lib, tests, testNames: tests }), pass = { kind: 'pass' };
  const go = async (tt, { files = ['src/lib.rs'], all = files, choice } = {}) => (await decide(choice ? { ...tt, choices: { [tt.tests[0]]: choice } } : tt, { src: 'pub const A: u32 = 1;\n', files, all })).decision; // no mod x; (B2)
  const unnamed = (test, how) => ({ kind: 'unscored', text: `src/lib.rs has no code that cargo-mutants can mutate, and ${test} matches it only as ${how}; name the file that the tests check with mutagate run ${test} --target <file>` });
  assert.deepEqual(await go(lib), unnamed('tests/calc.rs', 'the one source file of its crate'), 'src/calc.rs dropped: the fallback Target');
  assert.deepEqual(await go(of(['src/tests.rs'])), unnamed('src/tests.rs', 'its crate root'));
  // A stored choice of another file (the old Target keeps the test): no rule is certain, so the text names none.
  assert.deepEqual(await go(lib, { choice: 'src/calc.rs' }), { kind: 'unscored', text: 'src/lib.rs has no code that cargo-mutants can mutate, and no test names it or chose it with --target; name the file that the tests check with mutagate run tests/calc.rs --target <file>' }, 'a choice of another file');
  assert.deepEqual(await go(of(['tests/calc.rs', 'src/tests.rs']), { choice: 'src/calc.rs' }), unnamed('src/tests.rs', 'its crate root'), 'the test with no choice names the rule');
  assert.deepEqual(await go(lib, { choice: 'src/lib.rs' }), pass, 'chosen with --target');
  assert.deepEqual(await go(of(['tests/lib.rs'])), pass, 'named by its stem: a constants-only Target');
  assert.deepEqual(await go(of(['tests/calc.rs', 'tests/lib_edges.rs'])), pass, 'one of its tests names it (prefix)');
  assert.deepEqual(await go(lib, { files: [], all: ['src/lib.rs'] }), pass, 'excluded by .cargo/mutants.toml');
  // H8: exclude_re drops the mutants of a file that cargo-mutants still visits: the fallback Target stays unscored, and the text names the config.
  assert.deepEqual((await decide(lib, { src: 'pub fn f() -> u32 {\n    1\n}\n', listAll: [{ file: 'src/lib.rs' }] })).decision,
    { kind: 'unscored', text: 'src/lib.rs has no mutant that .cargo/mutants.toml leaves to test, and tests/calc.rs matches it only as the one source file of its crate; name the file that the tests check with mutagate run tests/calc.rs --target <file>' });
});

test('B2: cargoNoMutants: 0 mutants is no pass for a named Target that only declares modules: the files of its module directory hold the code', async () => {
  const go = async (file, tests, files, { all = files, choice, text = 'mod ops;\npub use ops::*;\n' } = {}) =>
    (await decide({ ...inline, file, target: file, tests, testNames: tests, ...choice ? { choices: { [tests[0]]: choice } } : {} }, { src: text, files, all })).decision, pass = { kind: 'pass' };
  const facade = (file, test, kids) => ({ kind: 'unscored', text: `${file} has no code that cargo-mutants can mutate, and its modules ${kids} hold the code; name the file that the tests check with mutagate run ${test} --target <file>` });
  assert.deepEqual(await go('src/calc/mod.rs', ['tests/calc.rs'], ['src/lib.rs', 'src/calc/mod.rs', 'src/calc/ops.rs']), facade('src/calc/mod.rs', 'tests/calc.rs', 'src/calc/ops.rs'), 'mod.rs');
  assert.deepEqual(await go('src/calc.rs', ['tests/calc.rs'], ['src/lib.rs', 'src/calc.rs', 'src/calc/ops.rs']), facade('src/calc.rs', 'tests/calc.rs', 'src/calc/ops.rs'), 'calc.rs with src/calc/');
  assert.deepEqual(await go('src/lib.rs', ['tests/lib.rs'], ['src/lib.rs', 'src/calc.rs']), facade('src/lib.rs', 'tests/lib.rs', 'src/calc.rs'), 'a lib.rs facade');
  assert.deepEqual(await go('src/lib.rs', ['tests/lib.rs'], ['src/lib.rs', 'src/calc.rs'], { choice: 'src/lib.rs' }), facade('src/lib.rs', 'tests/lib.rs', 'src/calc.rs'), 'chosen with --target');
  assert.deepEqual(await go('src/calc/mod.rs', ['tests/calc.rs'], ['src/lib.rs', 'src/calc/mod.rs', 'src/calc/a.rs', 'src/calc/b.rs', 'src/calc/c.rs', 'src/calc/d.rs']),
    facade('src/calc/mod.rs', 'tests/calc.rs', 'src/calc/a.rs, src/calc/b.rs, src/calc/c.rs, ...'), 'more than 3 module files: the text names 3 and "..."');
  assert.deepEqual(await go('lib.rs', ['tests/lib.rs'], ['lib.rs', 'main.rs', 'bin/x.rs'], { text: 'pub const A: u32 = 1;\n' }), pass, 'a crate root at the module root: main.rs and bin/ are no modules');
  assert.deepEqual(await go('lib.rs', ['tests/lib.rs'], ['lib.rs', 'calc.rs', 'main.rs', 'bin/x.rs']), facade('lib.rs', 'tests/lib.rs', 'calc.rs'), 'a crate root at the module root: the other crate roots and bin/ are no modules');
  const consts = { text: 'pub const A: u32 = 1;\n' };
  assert.deepEqual(await go('src/lib.rs', ['tests/lib.rs'], ['src/lib.rs', 'src/main.rs', 'src/bin/x.rs'], consts), pass, 'other crate roots are no modules');
  assert.deepEqual(await go('src/calc.rs', ['tests/calc.rs'], ['src/lib.rs', 'src/calc.rs', 'src/calculus.rs'], consts), pass, 'a sibling with the same prefix is no module');
  // H6: a mod x; declaration outside test code, in any directory (#[path]): the module file holds the code.
  const real = { text: '#[path = "imp/real.rs"]\npub mod real;\npub use real::*;\n' };
  assert.deepEqual(await go('src/api.rs', ['tests/api.rs'], ['src/lib.rs', 'src/api.rs', 'src/imp/real.rs'], real), facade('src/api.rs', 'tests/api.rs', 'mod real'), '#[path] module in another directory');
  assert.deepEqual(await go('src/lib.rs', ['tests/lib.rs'], ['src/lib.rs', 'core/calc.rs'], { text: '#[path = "../core/calc.rs"]\npub(crate) mod calc;\n' }), facade('src/lib.rs', 'tests/lib.rs', 'mod calc'), '#[path] module outside src/');
  // A raw identifier, and a declaration over more than one line.
  for (const text of ['#[path = "imp/real.rs"]\npub mod r#real;\npub use r#real::*;\n', '#[path = "imp/real.rs"]\npub mod\n    real;\npub use real::*;\n', '#[path = "imp/real.rs"]\npub mod // the code\n\n    real\n    ;\n'])
    assert.deepEqual(await go('src/api.rs', ['tests/api.rs'], ['src/lib.rs', 'src/api.rs', 'src/imp/real.rs'], { text }), facade('src/api.rs', 'tests/api.rs', 'mod real'), JSON.stringify(text));
  for (const text of ['pub const A: u32 = 1;\n#[cfg(test)]\nmod tests;\n', 'pub const A: u32 = 1;\npub mod inner {\n}\n// mod ops;\n', 'pub const A: u32 = 1;\npub mod inner\n{\n}\n'])
    assert.deepEqual(await go('src/api.rs', ['tests/api.rs'], ['src/lib.rs', 'src/api.rs'], { text }), pass, `no module file: ${JSON.stringify(text)}`);
  assert.deepEqual(await go('src/api.rs', ['tests/api.rs'], ['src/lib.rs', 'src/imp/real.rs'], { ...real, all: ['src/lib.rs', 'src/api.rs', 'src/imp/real.rs'] }), pass, 'excluded by .cargo/mutants.toml');
  assert.deepEqual(await go('src/calc/mod.rs', ['tests/calc.rs'], ['src/lib.rs', 'src/calc/ops.rs'], { all: ['src/lib.rs', 'src/calc/mod.rs', 'src/calc/ops.rs'] }), pass, 'excluded by .cargo/mutants.toml');
  // The module file of mod x; is excluded by .cargo/mutants.toml (exclude_globs): the user dropped that code, so 0 mutants passes.
  const gen = { text: 'mod gen;\npub use gen::*;\n' }, api = ['src/lib.rs', 'src/api.rs'];
  for (const kid of ['src/api/gen.rs', 'src/api/gen/mod.rs']) assert.deepEqual(await go('src/api.rs', ['tests/api.rs'], api, { ...gen, all: [...api, kid] }), pass, `${kid} excluded`);
  assert.deepEqual(await go('src/lib.rs', ['tests/lib.rs'], ['src/lib.rs'], { ...gen, all: ['src/lib.rs', 'src/gen.rs'] }), pass, 'src/gen.rs of a crate root excluded');
  assert.deepEqual(await go('src/api.rs', ['tests/api.rs'], api, { ...gen, all: [...api, 'src/gen.rs', 'src/api/other.rs'] }), facade('src/api.rs', 'tests/api.rs', 'mod gen'), 'another excluded file');
  assert.deepEqual(await go('src/api.rs', ['tests/api.rs'], [...api, 'src/imp/real.rs'], { ...real, all: [...api, 'src/imp/real.rs', 'src/api/other.rs'] }), facade('src/api.rs', 'tests/api.rs', 'mod real'), 'a #[path] module with another excluded file');
});

test('cargoNoMutants: --list decides first: mutants listed in the Target file are an error that names the --file path (list paths read from the workspace root); its own test or a file with only test code is unscored', async () => {
  const tested = { ...inline, tests: ['tests/lib.rs'], testNames: ['tests/lib.rs'] };
  assert.deepEqual((await decide(tested, { list: recorded('rust-inline-weak', 'mutants') })).decision, { kind: 'error', text: 'cargo-mutants tested no mutant for --file src/lib.rs but lists 17 in src/lib.rs' });
  const below = { ...tested, file: 'rust/a/src/lib.rs', target: 'rust/a/src/lib.rs', module: 'rust/a', tests: ['rust/a/tests/lib.rs'] };
  assert.deepEqual((await decide(below, { ws: '/r/rust', file: 'a/src/lib.rs', list: [{ file: 'a/src/lib.rs' }, { file: 'a/src/lib.rs' }, { file: 'a/src/other.rs' }] })).decision,
    { kind: 'error', text: 'cargo-mutants tested no mutant for --file a/src/lib.rs but lists 2 in rust/a/src/lib.rs' }, 'a workspace below the repo');
  assert.deepEqual((await decide(inline, { src: 'pub fn a() {}\n', list: [{ file: 'src/other.rs' }] })).decision,
    { kind: 'unscored', text: 'cargo-mutants finds no mutant in src/lib.rs, so its own tests check the code of other files; name one with mutagate run src/lib.rs --target <file>' });
  assert.deepEqual((await decide({ ...tested, file: 'src/checks.rs', target: 'src/checks.rs', tests: ['tests/checks.rs'] }, { src: 'use crate::a;\n\n#[test]\nfn t() {\n    a();\n}\n' })).decision,
    { kind: 'unscored', text: 'src/checks.rs holds only test code, so it is no Target; name one with mutagate run tests/checks.rs --target <file>' });
});

test('cargoNoMutants: a list that is no JSON array is an infrastructure error that names its arguments; an error of a list call passes through unchanged', async () => {
  const tested = { ...inline, tests: ['tests/lib.rs'], testNames: ['tests/lib.rs'] }, k = { ...inline, file: 'src/k.rs', target: 'src/k.rs', tests: ['tests/k.rs'], testNames: ['tests/k.rs'] };
  const bad = arg => ({ kind: 'error', text: `cargo-mutants mutants ${arg} --json printed no JSON list; see the runner log`, infra: true });
  assert.deepEqual((await decide(tested, { list: 'no list' })).decision, bad('--list'));
  assert.deepEqual((await decide(tested, { list: '{}' })).decision, bad('--list'), 'JSON, but no array');
  assert.deepEqual((await decide(tested, { files: 'oops' })).decision, bad('--list-files'));
  assert.deepEqual((await decide(k, { src: 'pub const A: u32 = 1;\n', files: ['src/lib.rs'], all: 'oops' })).decision, bad('--list-files --no-config'));
  const boom = Error('budget exceeded waiting x');
  await assert.rejects(m.runners().cargoNoMutants(tested, { src: '', file: 'src/lib.rs', repo: '/r', ws: '/r', list: async () => { throw boom; } }), e => e === boom);
});

test('cargoNoMutants asks for a list only where D6 needs it: --list, then --list-files, then at most one --no-config list', async () => {
  const k = { ...inline, file: 'src/k.rs', target: 'src/k.rs', tests: ['tests/k.rs'], testNames: ['tests/k.rs'] }, lib = { ...inline, tests: ['tests/calc.rs'], testNames: ['tests/calc.rs'] }, consts = 'pub const A: u32 = 1;\n';
  const seen = async (t, o) => { const { decision, asked } = await decide(t, o); return [decision.kind, asked]; };
  assert.deepEqual(await seen({ ...lib, tests: ['tests/lib.rs'] }, { list: [{ file: 'src/lib.rs' }] }), ['error', ['--list']], 'lists a mutant in the file');
  assert.deepEqual(await seen({ ...k, file: 'src/checks.rs', target: 'src/checks.rs' }, { src: 'use crate::a;\n\n#[test]\nfn t() {\n    a();\n}\n' }), ['unscored', ['--list']], 'only test code');
  assert.deepEqual(await seen(k, { src: consts, files: ['src/lib.rs'] }), ['unscored', ['--list', '--list-files', '--list-files --no-config']], 'not visited');
  assert.deepEqual(await seen(k, { src: consts, files: ['src/lib.rs'], all: ['src/lib.rs', 'src/k.rs'] }), ['pass', ['--list', '--list-files', '--list-files --no-config']], 'excluded by config');
  assert.deepEqual(await seen(inline, { src: 'pub fn a() {}\n' }), ['unscored', ['--list', '--list-files']], 'its own test');
  assert.deepEqual(await seen(lib, { src: consts }), ['unscored', ['--list', '--list-files', '--list --no-config']], 'unnamed fallback');
  assert.deepEqual(await seen({ ...lib, tests: ['tests/lib.rs'] }, { src: consts }), ['pass', ['--list', '--list-files']], 'named, no module');
  assert.deepEqual(await seen({ ...lib, file: 'src/calc/mod.rs', target: 'src/calc/mod.rs' }, { src: 'mod ops;\n', files: ['src/lib.rs', 'src/calc/mod.rs', 'src/calc/ops.rs'] }), ['unscored', ['--list', '--list-files']], 'module directory files');
  assert.deepEqual(await seen({ ...lib, file: 'src/api.rs', target: 'src/api.rs', tests: ['tests/api.rs'] }, { src: 'mod gen;\npub use gen::*;\n', files: ['src/lib.rs', 'src/api.rs'] }),
    ['unscored', ['--list', '--list-files', '--list-files --no-config']], 'mod gen; with no module directory files');
});

test('G2: a module root whose Cargo.toml has no [package] is unscored before the run: cargo-mutants would test every member', { skip: !posix }, async t => {
  const f = fakeCargo(t, { ws: 'ws', run: 'q6-ws-from-member', code: 0 });
  for (const [p, s] of [['ws/a/Cargo.toml', '[package]\nname = "a"\n'], ['ws/a/src/lib.rs', 'pub fn a() {}\n'], ['ws/tests/calc.rs', '#[test]\nfn t() { assert!(false); }\n']]) f.put(p, s);
  const e = await f.go({ ...inline, file: 'ws/a/src/lib.rs', target: 'ws/a/src/lib.rs', module: 'ws', tests: ['ws/tests/calc.rs'] }).catch(e => e);
  assert.deepEqual([e.message, e.kind], ['cargo-mutants tests the package in ws, and ws/a/src/lib.rs is in another package; put the test in the package of its Target', 'unscored']);
  f.put('ws/src/x.rs', 'pub fn x() {}\n');
  const v = await f.go({ ...inline, file: 'ws/src/x.rs', target: 'ws/src/x.rs', module: 'ws', tests: ['ws/tests/calc.rs'] }).catch(e => e);
  assert.deepEqual([v.message, v.kind], ['ws/Cargo.toml has no [package], so cargo builds no test there; put the test in the package of its Target', 'unscored']);
  assert.ok(!fs.existsSync(path.join(f.c.repo, 'calls.jsonl')), 'no run');
  const {cargoPackage} = m.runners(), yes = ['[package]', '\n\n  [ package ]\t\n', '\uFEFF[package]', '[workspace]\r\n\r\n[package]\r\n'], no = ['[workspace]\n', '# [package]\n', '[package.metadata]\n', 'x = 1 [package]\n', '\n\n'];
  assert.deepEqual([yes.map(cargoPackage), no.map(cargoPackage)], [yes.map(() => true), no.map(() => false)]);
});

test('G4: a failed install of cargo-mutants is an infrastructure error, also when its log names a session file', { skip: !posix }, async t => {
  const { c, put } = fixture(t), bin = path.join(c.repo, 'fake-bin'), old = process.env.PATH, offline = process.env.MUTAGATE_OFFLINE;
  t.after(() => { process.env.PATH = old; if (offline === undefined) delete process.env.MUTAGATE_OFFLINE; else process.env.MUTAGATE_OFFLINE = offline; });
  process.env.PATH = bin + path.delimiter + path.dirname(process.execPath); delete process.env.MUTAGATE_OFFLINE; // no cargo-mutants on PATH: the install runs
  put('fake-bin/cargo', `#!${process.execPath}\nconsole.log('error[E0658]: use of unstable library feature');console.log('  --> /home/u/.cargo/registry/src/x/cargo-mutants-27.1.0/src/main.rs:12:5');process.exit(101);`);
  fs.chmodSync(path.join(bin, 'cargo'), 0o755);
  Object.assign(c, { session: 'test', sid: 'test', harness: 'claude', profile: m.harness().profiles.claude, args: {}, errors: [] });
  put('Cargo.toml', '[package]\nname = "x"\n'); put('src/main.rs', 'fn main() {}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\n');
  const [target] = (await m.register(c, 'src/main.rs')).targets;
  await m.noteEdited(c, ['src/main.rs']);
  const r = await m.runTarget(c, m.targetKey(target), (cc, tt, dir, o) => m.runners().cargoRunner(cc, tt, dir, o));
  assert.deepEqual([r.status, r.agent_caused], ['error', false], r.error);
  assert.match(r.error, /^cargo failed \(101\)/);
});

test('cargoRunner: a run cut at its deadline gets SIGTERM, stops, and reads as a killed run', { skip: !posix }, async t => {
  const f = fakeCargo(t, { run: 'kill-sigterm-mid-test', hang: true }), start = Date.now();
  await assert.rejects(f.go(inline, { deadline: Date.now() + 5600 }), /mutation run budget exceeded/);
  assert.ok(Date.now() - start < 3000, 'SIGTERM 5 s before the deadline, not SIGKILL at it');
  assert.match(fs.readFileSync(path.join(f.c.repo, 'runner.log'), 'utf8').trim().split('\n').at(-1), /"code":1,"signal":null,.*ERROR interrupted/, 'the tool ended on SIGTERM');
  // A tool that does not end on SIGTERM dies at the deadline; finished outcomes in its output are still no score.
  await assert.rejects(fakeCargo(t, { run: 'rust-inline-weak', hang: 'deaf' }).go(inline, { deadline: Date.now() + 5400 }), /mutation run budget exceeded/);
});

test('cargo-mutants lives in <tools>/cargo-mutants@<pin>/bin and is installed with cargo install --locked --root', { skip: !posix }, async t => {
  const { c, put } = fixture(t), r = m.runners(), dir = path.join(c.root, 'tools', 'cargo-mutants@27.1.0'), bin = path.join(c.repo, 'fake-bin'), old = process.env.PATH;
  t.after(() => { process.env.PATH = old; }); process.env.PATH = bin;
  assert.equal(r.TOOLS['cargo-mutants'], '27.1.0');
  assert.deepEqual(r.toolInstall(c, 'cargo-mutants'), { exe: 'cargo', args: ['install', '--locked', 'cargo-mutants', '--version', '27.1.0', '--root', dir], env: {}, hint: `cargo install --locked cargo-mutants --version 27.1.0 --root "${dir}"` });
  // On PATH it counts only at the pinned version (probe: cargo-mutants mutants --version); else mutagate installs its own.
  const onPath = version => { put('fake-bin/cargo-mutants', `#!${process.execPath}\nif(process.argv[2]!=='mutants')process.exit(1);console.log('cargo-mutants ${version}');`); fs.chmodSync(path.join(bin, 'cargo-mutants'), 0o755); };
  const install = { exe: process.execPath, args: ['-e', `const fs=require('node:fs');fs.mkdirSync(${JSON.stringify(path.join(dir, 'bin'))},{recursive:true});fs.writeFileSync(${JSON.stringify(path.join(dir, 'bin/cargo-mutants'))},'x');`] };
  onPath('27.1.0'); assert.equal(await r.tool(c, 'cargo-mutants', install), 'cargo-mutants');
  onPath('27.0.0'); assert.equal(await r.tool(c, 'cargo-mutants', install), path.join(dir, 'bin', 'cargo-mutants'));
  assert.equal(await r.tool(c, 'cargo-mutants', null), path.join(dir, 'bin', 'cargo-mutants'));
});

test('cargoJobs: a quarter of the CPUs, at least 1 and at most 4; cargoGlob escapes glob characters', () => {
  const { cargoJobs, cargoGlob } = m.runners();
  assert.deepEqual([1, 4, 7, 8, 16, 64].map(cargoJobs), [1, 1, 1, 2, 4, 4]);
  assert.equal(cargoGlob('src/we[i]rd/{a}*?.rs'), 'src/we[[]i[]]rd/[{]a[}][*][?].rs');
});

// A child in its own process group (as cargo-mutants starts cargo) dies only when its parent ends it on SIGTERM.
const parentScript = (pidFile, onTerm) => `const {spawn}=require('node:child_process'),fs=require('node:fs');const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pidFile)},String(g.pid));process.on('SIGTERM',()=>{${onTerm}});setInterval(()=>{},1000);`;
test('command with term: SIGTERM before the deadline lets a tool end its own process groups; SIGKILL at the deadline; a cut run reads SIGKILL', { skip: !posix }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-term-')), { command } = m.runners();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = async (name, onTerm, term, ms) => { const pidFile = path.join(dir, name), start = Date.now();
    const r = await command(process.execPath, ['-e', parentScript(pidFile, onTerm)], { deadline: Date.now() + ms, term, allowFailure: true });
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8')); t.after(() => { try { process.kill(-grandchild, 'SIGKILL'); } catch {} });
    await sleep(200); return { ...r, ms: Date.now() - start, grandchild: alive(grandchild) }; };
  const cleanup = `try{process.kill(-Number(fs.readFileSync(${JSON.stringify(path.join(dir, 'a'))},'utf8')),'SIGKILL');}catch{}process.exit(1);`;
  const soft = await run('a', cleanup, 1000, 2000);
  assert.deepEqual([soft.signal, soft.code, soft.grandchild], ['SIGKILL', 1, false]); assert.ok(soft.ms < 1800, `SIGTERM at the deadline minus term (${soft.ms} ms)`);
  const hard = await run('b', '', 0, 800);
  assert.deepEqual([hard.signal, hard.grandchild], ['SIGKILL', true], 'without term the SIGKILL of the group leaves the other group running');
  const deaf = await run('c', '', 300, 1200); // ignores SIGTERM: SIGKILL at the deadline
  assert.equal(deaf.signal, 'SIGKILL'); assert.ok(deaf.ms >= 1100, `SIGKILL waits for the deadline (${deaf.ms} ms)`);
});

test('a signal to mutagate sends SIGTERM to a term group and waits for it to close before it exits 128+signo', { skip: !posix }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-signal-')), marker = path.join(dir, 'closed'), ready = path.join(dir, 'ready');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tool = `require('node:fs').writeFileSync(${JSON.stringify(ready)},'');process.on('SIGTERM',()=>setTimeout(()=>{require('node:fs').writeFileSync(${JSON.stringify(marker)},'');process.exit(1);},300));setInterval(()=>{},1000);`;
  const code = `import { runners } from ${JSON.stringify(new URL('../scripts/mutagate.mjs', import.meta.url).href)}; await runners().command(process.execPath, ['-e', ${JSON.stringify(tool)}], { term: 5000, timeout: 60000, allowFailure: true });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
  const exit = new Promise(r => child.on('close', (status, signal) => r({ status, signal })));
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await sleep(50);
  child.kill('SIGTERM');
  assert.deepEqual(await exit, { status: 143, signal: null });
  assert.ok(fs.existsSync(marker), 'the tool closed before mutagate exited');
});

test('while mutagate waits on a signal, the cut command does not settle and no new command starts', { skip: !posix }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-signal-')), ready = path.join(dir, 'ready'), settled = path.join(dir, 'settled'), started = path.join(dir, 'started');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tool = `require('node:fs').writeFileSync(${JSON.stringify(ready)},'');process.on('SIGTERM',()=>setTimeout(()=>{process.stderr.write('ERROR interrupted\\n');process.exit(1);},300));setInterval(()=>{},1000);`;
  const late = `require('node:fs').writeFileSync(${JSON.stringify(started)},'')`;
  const code = `import fs from 'node:fs'; import { runners } from ${JSON.stringify(new URL('../scripts/mutagate.mjs', import.meta.url).href)}; const { command } = runners();
const mark = () => fs.writeFileSync(${JSON.stringify(settled)}, '');
const cut = command(process.execPath, ['-e', ${JSON.stringify(tool)}], { term: 5000, timeout: 60000, allowFailure: true });
process.on('SIGTERM', () => command(process.execPath, ['-e', ${JSON.stringify(late)}], { allowFailure: true }).then(mark, mark));
await cut.then(mark, mark);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
  const exit = new Promise(r => child.on('close', (status, signal) => r({ status, signal })));
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await sleep(50);
  child.kill('SIGTERM');
  assert.deepEqual(await exit, { status: 143, signal: null });
  await sleep(300);
  assert.deepEqual([fs.existsSync(settled), fs.existsSync(started)], [false, false], 'no settle (no Result), no new tool');
});

test('Rust inputs follow local paths in the workspace and in each selected crate', t => {
  const { c, put } = fixture(t);
  put('Cargo.toml', '[workspace.dependencies]\nrates = { path = "rates" }');
  put('app/Cargo.toml', '[dependencies]\nrates.workspace = true'); put('app/src/lib.rs','');
  put('rates/Cargo.toml', "[dependencies]\nbase = { path = '../base' }"); put('rates/src/lib.rs','');
  put('base/Cargo.toml',''); put('base/src/lib.rs','');
  const files = inputFiles(c,{ language:'rust', file:'app/src/lib.rs' });
  for (const f of ['rates/src/lib.rs','base/src/lib.rs']) assert.ok(files.includes(f),f);
});

test('Rust inputs: the module and the workspace manifests, Cargo.lock, .cargo config and toolchain files; no mutants.out', t => {
  const { c, put } = fixture(t);
  for (const f of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', '.cargo/config.toml', 'crates/a/Cargo.toml', 'crates/a/src/lib.rs', 'crates/a/.cargo/mutants.toml', 'crates/a/mutants.out/outcomes.json', 'crates/a/mutants.out.old/outcomes.json', 'crates/b/Cargo.toml', 'crates/b/src/lib.rs']) put(f, 'x');
  const member = inputFiles(c, { ...inline, file: 'crates/a/src/lib.rs', module: 'crates/a', tests: ['crates/a/src/lib.rs'] });
  assert.deepEqual(member, ['.cargo/config.toml', 'Cargo.lock', 'Cargo.toml', 'crates/a/.cargo/mutants.toml', 'crates/a/Cargo.toml', 'crates/a/src/lib.rs', 'rust-toolchain.toml']);
  // A root crate selects the repo; the member crates are other packages, no inputs.
  const root = inputFiles(c, { ...inline, file: 'src/lib.rs', module: '' });
  assert.ok(['Cargo.toml', 'Cargo.lock', '.cargo/config.toml', 'rust-toolchain.toml'].every(f => root.includes(f)), root.join());
  assert.ok(!root.some(f => f.startsWith('crates/')), root.join());
  assert.ok(!m.files(c.repo).some(f => f.includes('mutants.out')));
});

test('Cargo files count only for a Rust Target: a Python Target keeps a fixture crate and skips the root Cargo files', t => {
  const { c, put } = fixture(t);
  const py = ['py/pyproject.toml', 'py/calc.py', 'py/tests/test_calc.py', 'py/tests/fixtures/crate/Cargo.toml', 'py/tests/fixtures/crate/src/lib.rs'];
  for (const f of [...py, 'py/tests/fixtures/crate/.cargo/config.toml', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml']) put(f, 'x');
  assert.deepEqual(inputFiles(c, { file: 'py/calc.py', tests: ['py/tests/test_calc.py'], language: 'python', module: '' }), [...py].sort());
});
