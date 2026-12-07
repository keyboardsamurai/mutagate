#!/usr/bin/env node

import fs from 'node:fs';
import { glob } from './glob.cjs';
export { glob } from './glob.cjs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const runtimeRequire = createRequire(import.meta.url);
const languages = runtimeRequire('./languages.cjs'); // Language profiles; loads on every call, no I/O at load
const ENGINE = fileURLToPath(import.meta.url), HERE = path.dirname(ENGINE), // the file that runs: mutagate-hook.cjs in the package (ADR-0027)
  ROOT = path.dirname(HERE);
export const VERSION = '0.9.5';
export const DEFAULTS = {
  schema: 1, mode: 'gate', threshold: .8, maxSurvivors: 10, maxRounds: 2, runBudgetSec: 300, gateBudgetSec: 120, gateWaitSec: 60,
  countNoCoverage: true, gateSecondaries: false, languages: languages.DEFAULT_LANGUAGES, testGlobs: [], mainRoots: [],
  exclude: [ '**/generated/**', '**/build/**' ], kotlinTier: 'auto', goRunner: 'auto', goTags: '', allowAgentWaivers: false, copilotCloud: false, scoreScope: 'target'
};
export const hash = (s) => crypto.createHash('sha1').update(s).digest('hex');
const read = (p) => fs.readFileSync(p, 'utf8');
const exists = (p) => fs.existsSync(p);
const json = (p, fallback = {}) => exists(p) ? JSON.parse(read(p)) : fallback;
// atomic() does not fsync, so a crash can leave cache JSON torn; torn cache JSON reads as the fallback (missing), after calling torn() if given.
const cacheJson = (p, fallback = null, torn) => { try { return json(p, fallback); } catch (e) { if (!(e instanceof SyntaxError)) throw e; torn?.(); return fallback; } };
const mkdir = (p) => fs.mkdirSync(p, { recursive: true });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const slash = (s) => s.split(path.sep).join('/');
const clean = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f]/g, ' ');
const usageError = (m) => Object.assign(Error(m), { usage: true }); // main exits 2 and does not trace it
export function atomic(p, data) {
  mkdir(path.dirname(p));
  const tmp = `${p}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  for (let i = 0; ; i++) try { return fs.renameSync(tmp, p); } catch (e) { if (process.platform !== 'win32' || i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; pause(25); } // Windows refuses a rename onto a file that another process holds open (a reader, a virus scanner): 20 more tries, 25 ms apart
}
// Real path of the deepest existing ancestor plus the missing rest, so an alias (macOS /tmp, /var) resolves; null for a Windows unmapped drive or share root.
const realPath = (p, a = p) => { // one realpath when p exists (the hook path), else walk up
  for (;;) try { return path.join(fs.realpathSync(a), path.relative(a, p)); } catch { if (a === path.dirname(a)) return null; a = path.dirname(a); }
};
export function safePath(repo, input) {
  if (typeof input !== 'string' || !input || input.includes('\0')) return null;
  // repo is a realpath: resolve the input the same way before the containment check.
  const real = realPath(path.resolve(repo, input));
  if (!real) return null;
  const rel = path.relative(repo, real);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) ? null : real;
}
export function parseArgs(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) out._.push(a);
    else {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      out[k] = v ?? (args[i + 1] && !args[i + 1].startsWith('--') && !['sync', 'json', 'apply', 'mutate', 'record', 'version', 'found'].includes(k) ? args[++i] : true);
    }
  }
  return out;
}
export function cacheRoot(env = process.env) {
  const root = path.resolve(env.CLAUDE_PLUGIN_DATA || (process.platform === 'win32' ? path.join(env.LOCALAPPDATA || os.homedir(),
    'mutagate') : path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'mutagate')));
  return realPath(root) || root; // tools (Jest, Vitest) get real data-dir paths, not a symlinked alias
}
// unknown: a key of a config file that DEFAULTS does not have; it is reported (doctor, check) and ignored, the rest applies (ADR-0028). A file that is not a JSON object is invalid.
export function configFor(repo, root, args = {}, env = process.env) {
  const errors = [], unknown = [],
    cfg = { ...DEFAULTS };
  for (const p of [path.join(root, 'config.json'), env.MUTAGATE_CONFIG ? path.resolve(repo, env.MUTAGATE_CONFIG) : path.join(repo, '.mutagate/config.json')]) { try { const o = json(p); if (!o || typeof o !== 'object' || Array.isArray(o)) throw Error('not an object'); for (const [k, v] of Object.entries(o)) if (Object.hasOwn(DEFAULTS, k)) cfg[k] = v; else unknown.push(`unknown config key: ${clean(k)} in ${p}`); } catch { errors.push(`invalid config: ${p}`); } }
  for (const k of Object.keys(DEFAULTS)) {
    const ek = 'MUTAGATE_' + k.replace(/[A-Z]/g, m => '_' + m).toUpperCase(),
      fk = k.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
    const v = args[fk] ?? env[ek];
    if (v !== undefined) {
      try {
        cfg[k] = typeof DEFAULTS[k] ===
          'string' ? String(v) : JSON.parse(String(v));
      } catch { errors.push(`invalid ${k}`); }
    }
  }
  for (const [k, d] of Object.entries(DEFAULTS))
    if (Array.isArray(d) ? !Array.isArray(cfg[k]) || cfg[k].some(x => typeof x !== 'string') : typeof cfg[k] !== typeof d) errors.push(`invalid ${k}`);
  for (const k of ['maxSurvivors', 'maxRounds', 'runBudgetSec', 'gateBudgetSec', 'gateWaitSec'])
    if (!Number.isFinite(cfg[k]) || cfg[k] < 0 || !Number.isInteger(cfg[k])) errors.push(`invalid ${k}`);
  if (!(cfg.threshold >= 0 && cfg.threshold <= 1) || cfg.schema !== 1 || !['target', 'diff'].includes(cfg.scoreScope) || !['gate', 'advise'].includes(cfg.mode) || !['auto', 'A', 'B'].includes(cfg.kotlinTier) || !['auto', 'gomutants', 'gremlins'].includes(cfg.goRunner)) errors.push('invalid configuration value');
  for (const key of ['testGlobs', 'exclude']) for (const pattern of Array.isArray(cfg[key]) ? cfg[key] : []) { try { glob(pattern); } catch { errors.push(`invalid ${key} glob: ${pattern}`); } }
  return { config: errors.length ? structuredClone(DEFAULTS) : cfg, errors: [...new Set(errors)], unknown };
}
const HARNESSES = ['claude', 'codex', 'opencode', 'pi', 'copilot']; // installable harnesses: context() keeps them, doctor and the no-harness hint list them
const SESSION_CMDS = ['run', 'check', 'status', 'waive']; // CLI commands on the session state
export function context(args = {}, payload = {}, env = process.env) { // env: for pick only (runHook)
  const real = p => fs.realpathSync(path.resolve(p));
  let repo;
  // A deleted hook cwd (cd build/x, then a clean) must not skip every hook, Stop included.
  try { repo = real(args.repo || payload.cwd || process.cwd()); } catch (e) { if (args.repo || !payload.cwd || e.code !== 'ENOENT') throw e; repo = real(process.env.CLAUDE_PROJECT_DIR || process.cwd()); }
  // Claude cwd follows `cd`; project dir stays fixed. place.top: the Git top of cwd, so native Copilot calls and its root agent shell share a data dir (ADR-0020).
  const e = process.env, envId = e.MUTAGATE_HOOK_SESSION || e.CODEX_THREAD_ID || e.CLAUDE_CODE_SESSION_ID, h = harness(),
    name = h.pick(args, payload, env), profile = h.profiles[name], // the harness profile (harness.cjs, ADR-0022)
    place = profile.place(args, payload, h.shell(args, payload, e)), top = place.top && copilot().top(repo); // shell: process env, whatever its CLAUDE_*
  if (top) repo = top; else if (!args.repo && payload.cwd && process.env.CLAUDE_PROJECT_DIR) try { const p = fs.realpathSync(process.env.CLAUDE_PROJECT_DIR); if (safePath(p, repo)) repo = p; } catch {}
  const root = cacheRoot(), data = path.join(root, 'repos', hash(repo));
  // Session id precedence: README Sessions, ADR-0009. ponytail: subagent Bash env carries the parent id, so subagent CLI runs gate at the parent's Stop.
  // A Copilot subagent call joins its root session (copilot.cjs). COPILOT_CLI alone also marks an agent session (ADR-0007).
  const agentId = place.id(data) || envId ||
    e.COPILOT_AGENT_SESSION_ID, sid = String(agentId || e.MUTAGATE_SESSION || `ppid-${process.ppid}-${Math.floor(Date.now()/43200000)}`);
  const session = hash(sid);
  const { config, errors, unknown } = configFor(repo, root, args);
  return { repo, root, data, session, sid, agentSession: !!agentId || !!e.COPILOT_CLI, config, errors, unknown, harness: profile.harness || name, profile, args,
    stateFile: path.join(data, 'state', session + '.json') };
}
let noted; // one note per corrupt state file
export function state(c) {
  return cacheJson(c.stateFile, blankState(), () => { if (noted !== c.stateFile && !c.profile?.quiet) { noted = c.stateFile; process.stderr.write(`mutagate: session state ${c.stateFile} is not valid JSON; it starts blank, so earlier test registrations are lost\n`); } });
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// Holders touch the lock every 10 s; a lock is abandoned when that heartbeat is over 60 s old or its pid is dead.
// owner: the pid and token of a lock file; {} for a file with none; null for no file, and a read of no file never breaks a lock.
const owner = p => { try { return Object(JSON.parse(read(p))); } catch (e) { return e.code === 'ENOENT' ? null : {}; } }, dead = o => !!o?.pid && !alive(o.pid);
const abandoned = (p, o = owner(p), st = fs.statSync(p, { throwIfNoEntry: false })) => !!st && (Date.now() - st.mtimeMs > 60000 || dead(o));
// A lock file appears with its pid and token in one step, as a hard link to the private file of the lock call: no reader sees it empty.
// ponytail: with no hard links (FAT, some network shares) it is 'wx', then the write, and the file is empty between the two (ADR-0023).
// Ceiling: a kill, a sleep or a stop between the two can give two holders. No upgrade path known: such a filesystem has no atomic exclusive create with content.
const create = (p, mine, body) => { try { fs.linkSync(mine, p); return true; } catch (e) { if (e.code === 'EEXIST') return false; }
  try { const fd = fs.openSync(p, 'wx', 0o600); try { fs.writeFileSync(fd, body); } finally { fs.closeSync(fd); } return true; } catch (e) { if (e.code !== 'EEXIST') throw e; return false; } };
// A break lock is abandoned only when its pid is dead, never by its age: its holder can stop for any time and is still the only one
// that removes p. A break lock with no pid (an empty file, so no hard links) is abandoned when it is over 60 s old.
const abandonedBreak = (b, o) => dead(o) || !!o && !o.pid && abandoned(b, o);
const pause = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }; // a sleep with no await
// Takes <p>.break with no wait: gives the function that removes it, or null. Only its holder removes p, a breaker and a release
// alike, so p does not change between the read and the remove of its holder. An abandoned break lock goes the same way, under its own break lock.
function breakLock(p, mine, body) {
  const b = p + '.break';
  while (true) {
    if (create(b, mine, body)) return () => { try { fs.unlinkSync(b); } catch {} };
    const o = owner(b), un = abandonedBreak(b, o) && breakLock(b, mine, body);
    if (!un) return null;
    try { const n = owner(b); if (n && n.token === o.token && abandonedBreak(b, n)) fs.rmSync(b, { force: true }); } finally { un(); } // the token: the file that was judged before
  }
}
async function lock(p, budget = 5000) {
  mkdir(path.dirname(p));
  const end = Date.now() + budget, token = crypto.randomUUID(), mine = `${p}.${token}`, body = JSON.stringify({ pid: process.pid, token });
  const drop = () => { try { fs.unlinkSync(mine); } catch {} };
  // seen: the mtime that this waiter watches (NaN: none yet), its last poll (at) and the watched time (sum).
  let seen = { m: NaN }, wait = 1; // retry after 1, 2, 4, ... 25 ms: the state lock is held for about 1 ms (on Windows up to 0.6 s when atomic tries a refused rename again), a target lock for a whole run
  try {
    for (let first = true; ; first = false) {
      // The lock file gets the mtime of the private file: write that file, later touch it, right before each try.
      if (first) fs.writeFileSync(mine, body, { mode: 0o600 }); else fs.utimesSync(mine, new Date(), new Date());
      if (create(p, mine, body)) {
        const beat = setInterval(() => { try { fs.utimesSync(p, new Date(), new Date()); } catch {} }, 10000); beat.unref();
        // Release removes the lock under <p>.break, and only while it holds its own token. A release or a breaker before this one
        // holds .break for a few syscalls: try for 1 s, then leave the lock file (abandoned when this process ends, else after 60 s).
        return () => {
          clearInterval(beat);
          try {
            let un; for (let tries = 500; !(un = breakLock(p, mine, body)) && tries--;) pause(2);
            if (un) try { if (owner(p)?.token === token) fs.unlinkSync(p); } finally { un(); }
          } catch {}
          drop();
        };
      }
      // Only the holder of <p>.break removes an abandoned lock, and only while the lock still holds the token this waiter saw.
      // A live pid's lock goes only after 15 s of watched time with its mtime unchanged. Each poll adds the time since the last
      // one, at most 1 s, so a system sleep or a stop of this waiter adds at most 1 s, whether the clock counts sleep (macOS) or
      // not (Linux). A live holder touches the lock at most 10 s of run time after a wake (ADR-0023). After its budget a waiter
      // breaks nothing; only its first try breaks the lock of a dead pid (the prune: budget 0). A shorter budget gets no lock.
      const o = owner(p), st = fs.statSync(p, { throwIfNoEntry: false }), now = performance.now(), late = Date.now() >= end;
      if (st?.mtimeMs !== seen.m) seen = { m: st?.mtimeMs, sum: 0 }; else seen.sum += Math.min(now - seen.at, 1000);
      seen.at = now;
      const unbreak = (first || !late) && !!o && abandoned(p, o, st) && (dead(o) || seen.sum >= 15000) && breakLock(p, mine, body);
      if (unbreak) {
        try {
          const n = owner(p);
          if (n && n.token === o.token && abandoned(p, n)) { fs.rmSync(p, { force: true }); if (dead(n) && /^[\w-]+$/.test(n.token)) fs.rmSync(`${p}.${n.token}`, { force: true }); } // and the private file of a dead holder
        } finally { unbreak(); }
        continue;
      }
      if (late) { drop(); return null; }
      await sleep(wait);
      wait = Math.min(25, wait * 2);
    }
  } catch (e) { drop(); throw e; }
}
export async function updateState(c, fn) {
  const release = await lock(c.stateFile + '.lock');
  if (!release) throw Error('session state busy');
  try {
    const s =
      state(c);
    const result = fn(s);
    s.updated_at = Date.now();
    atomic(c.stateFile, s);
    return result;
  } finally { release(); }
}
export function trace(c, event, fields = {}) {
  if (process.env.MUTAGATE_TRACE !== '1') return;
  try { mkdir(c.data);
    fs.appendFileSync(path.join(c.data, 'trace.jsonl'), JSON.stringify({ ts: new Date().toISOString(), harness: c.harness, event, session: c.sid, ...fields }) +
      '\n'); } catch {}
}

export function isTest(file, cfg = DEFAULTS) { return languages.isTest(slash(file), cfg.testGlobs); }
export const files = (repo, cfg = DEFAULTS) => runtimeRequire('./inputs.cjs').files(repo, cfg.exclude);
export const language = languages.language; // undefined when no Language profile owns the extension
const named = (c, f) => !languages.byId(language(f))?.optIn || c.config.languages.includes(language(f)); // an opt-in language counts once config.languages names it
export const RUNNER = languages.RUNNER;
export function moduleRoot(repo, file) {
  let d = path.dirname(path.resolve(repo, file)); const id = language(file);
  while (d !== repo) {
    if (languages.isModule(d, id)) return d;
    const next = path.dirname(d);
    if (next === d) break;
    d = next;
  }
  return repo;
}
export function resolveTargets(c, test, explicit, all) { // all: the Repo file list, when the caller has it
  const abs = safePath(c.repo, test);
  if (!abs || !fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) throw usageError('test file is missing, not a file or outside repository');
  test = slash(path.relative(c.repo, abs));
  if (!language(test)) throw usageError(`${test} has no supported language; mutagate supports ${Object.keys(languages.PROFILES).join(', ')}`);
  const src = read(abs); // a file with inline tests (profile hook inline) is its own test
  if (!isTestFile(c, test, src) || languages.matches(test, 'support')) throw usageError(`${test} is not a test file; run it on the test, and name the production target with --target`);
  const chosen = explicit || sessionFacts(c).choices[test], opts = { test, files: all ?? files(c.repo, c.config), config: c.config,
    read: f => f === test ? src : readOrEmpty(path.join(c.repo, f)), module: slash(path.relative(c.repo, moduleRoot(c.repo, test))), exclude: languages.profile(test).inTestProject?.(c.repo) }, r = languages.resolve({ ...opts, chosen });
  const inPackage = `the mutation tool runs a test only against the package of its directory`;
  if (r.unmatched) throw usageError(r.inPackage ? `--target ${chosen} is not in the directory of ${test}: ${inPackage}, so write the test in the directory of its target` : `no production file matches --target ${chosen}; use a repo-relative path or one of the listed candidates`);
  if (r.candidates) return { test, ambiguous: true, candidates: r.candidates,
    message: `mutagate: target unresolved for ${test}. Candidates: ${r.candidates.join(', ') || 'none'}. ${r.inPackage && !r.candidates.length ? `Write the test in the directory of the code that it tests: ${inPackage}` : `Select with ${cliName(c)} run ${test} --target <target>`}.` };
  // D2: a file with tests of its own that chose another Target stays its own Target too (alsoOwn); register decides which stay (ownStays).
  // Resolve without a choice for a file outside the production roots. If unresolved, choose the file itself.
  const own = alsoOwn(c, test, src, chosen, r.targets) ? languages.resolve(opts).targets ?? languages.resolve({ ...opts, chosen: test }).targets ?? [] : [];
  return { test, targets: r.targets, own };
}
// apply_patch file headers; copilot.cjs resolves them against cwd. OpenCode needs no space after the colon and trims the path (#81): group 1 takes the
// blanks, so the path starts with a non-blank; it ends at \n, and trim drops a CR. Codex and Copilot also take blanks before "***" (Codex: also U+0085),
// group 1 too; only the waiver guard (loose) reads such a header, as for Registration it is a context line of a hunk (#96). The blanks before "***" stop
// at a line end, and no quantifier is nested: linear (H10).
export const PATCH_HEADER = /^((?:[^\S\n\r\u2028\u2029]|\u0085)*\*\*\* (?:Add File|Update File|Delete File|Move to):[^\S\n]*)(\S[^\n]*)/gm;
// Guard trim covers Rust White_Space (Codex) and JS whitespace (OpenCode/Copilot): JS trim plus U+0085. A loop, not a regex with $: linear.
const trimRust = s => { let e = s.length; while (e && /[\s\u0085]/.test(s[e - 1])) e--; return s.slice(0, e).trim(); };
export function extractPaths(p, loose = false) {
  const input = p.tool_input || {},
    out = [input.file_path, input.filePath, input.path].filter(x => typeof x === 'string');
  if (p.tool_name === 'apply_patch' || p.tool_name === 'patch') // OpenCode sends the patch of apply_patch and patch in patchText (#81); both, as the adapter forwards all keys
    for (const m of [input.command, input.patchText].filter(x => typeof x === 'string').join('\n').matchAll(PATCH_HEADER)) if (loose) out.push(trimRust(m[2])); else if (m[1][0] === '*') out.push(m[2].trim());
  return [...new Set(out)];
}
const helpers = ['languages.cjs', 'inputs.cjs', 'kotlin-source.cjs', 'glob.cjs', 'mutmut-bridge.cjs', 'errors.cjs', 'outcome.cjs', 'dotnet.cjs', 'runners.cjs', 'scope.cjs', 'base.cjs'], implementation = [ENGINE, ...helpers.map(f => path.join(HERE, f))], references = ['kotlin-junk.yaml', 'jars.json'].map(f => path.join(ROOT, 'references', f)); // ENGINE: the file that runs, not its source (ADR-0027)
const scoreConfig = cfg => { const out = { ...cfg }; if (out.scoreScope === 'target') delete out.scoreScope; return out; };
export function fingerprint(c, t, files = runtimeRequire('./inputs.cjs').inputFiles(c, t), scope = scoreDescriptor(c, t)) { const { fileDigest } = runtimeRequire('./inputs.cjs');
  return hash(JSON.stringify([implementation.map(fileDigest), ...references.map(fileDigest), t.tests, t.testNames, scoreConfig(c.config), files.map(f => [f, fileDigest(path.join(c.repo,f))]), ...scope ? [scope] : []])); }
// The stat keys of every file that fingerprint hashes (inputs.cjs stamp); only runTarget takes them, never a plain hook call.
const stamp = (c, files) => runtimeRequire('./inputs.cjs').stamp([...implementation, ...references, ...files.map(f => path.join(c.repo, f)), ...c.config.scoreScope === 'diff' ? [baseFile(c), baseOff(c)] : []]);
export const targetKey = t => hash([t.module, t.target].filter(Boolean).join(':'));
// Find repo builds by their launcher command line. No cargo case: cargo-mutants builds in its own copy of the workspace (issue #64).
// ponytail: POSIX ps only; misses Windows, mvnd and a system gradle without the wrapper.
export function buildRunning(c) {
  if (process.platform === 'win32') return false;
  const ps = spawnSync('ps', ['-Aww', '-o', 'args='], { encoding: 'utf8', timeout: 2000 }).stdout || '';
  return ps.split('\n').some(l => [c.repo + '/', c.repo + ' '].some(p => (l + ' ').includes(p)) && /plexus\.classworlds\.launcher\.Launcher|gradle-wrapper\.jar/.test(l));
}
// Drop unresolved warnings for deleted tests.
const unresolved = w => w.match(/^mutagate: target unresolved for (.+?)\. Candidates:/)?.[1], liveWarnings = c => state(c).warnings.filter(w => { const f = unresolved(w); return !f || exists(path.join(c.repo, f)); });
// Edited files without targets: hints, not obligations.
// A file with only test code (src/foo_test.rs), or that a Target has as its test, is no production file without a test.
const untargeted = c => { const targets = Object.values(state(c).targets), l = sessionFacts(c).edited.filter(f => !languages.matches(f, 'config') && !languages.profile(f)?.inTestProject?.(c.repo)(f) && !targets.some(t => t.file === f || t.tests.includes(f)) && exists(path.join(c.repo, f)) &&
    !onlyTestCode(c, f));
  return l.length ? `mutagate: not mutation-tested, no test targets them: ${l.slice(0, 8).join(', ')}${l.length > 8 ? ` (+${l.length - 8} more)` : ''}. Write tests for them to gate them.` : ''; };
const foreign = t => !languages.byId(t.language), gone = (c, t) => foreign(t) || !exists(path.join(c.repo, t.file)); // foreign: a stored Target whose language has no Language profile, of a newer mutagate in the same session state (ADR-0025)
export function status(c, json) {
  const targets = Object.entries(state(c).targets).filter(([, t]) => !gone(c, t)).map(([key]) => situation(c, key)).filter(Boolean).map(({ t, result, running, blocks }) => ({
    target: t.target, file: t.file, tests: t.tests, secondary: t.secondary, blocks, stale: !result, in_flight: running,
    result
  }));
  if (json) return JSON.stringify(targets);
  // List survivors, waiver ids and unresolved tests.
  return [...targets.flatMap(({ target, result: r, stale, in_flight }) => {
    const flags = `${stale?' stale':''}${in_flight?' running':''}`;
    if (!r) return [`${target}: unscored${flags}`];
    if (r.scope === 'diff') return [runtimeRequire('./scope.cjs').report(r, c.config, { ids: true, flags })];
    if (r.status === 'unscored' && r.error) return [`${target}: unscored${flags}: ${r.error}`];
    if (r.status === 'error') return [`${target}: error${flags}: ${r.error}`];
    return [`${target}: score ${r.score===null?'unscored':r.score.toFixed(2)} (${r.killed}/${r.killed+r.survived}), ${r.status}${flags}`,
      ...r.survivors.map(m => `  ${m.file}:${m.line} ${m.method}: ${m.plain} [${m.short}] id ${m.id}`), ...(r.warnings || []).map(w => `  ${w}`)];
  }), ...liveWarnings(c), untargeted(c)].filter(Boolean).join('\n') || 'mutagate: no targets touched this session.';
}
// prune.cjs removes a data dir whose marked repo path is gone.
const markRepo = c => { const f = path.join(c.data, 'repo-path'); if (!exists(f)) atomic(f, c.repo); };
// The Session base (ADR-0029, base.cjs). carries: a file that can carry tests; the language first, as the globs of 15k files cost 90 ms. sessionRef: R, else 'HEAD' (no base, an error).
// baseOff: the marker of a Git call of the base with no answer in 3 s; the session then has no base, so a hung Git costs it once (baseError).
const baseFile = c => path.join(c.data, 'base', c.session + '.json'), baseOff = c => path.join(c.data, 'base', c.session + '.off'), carries = c => f => !!language(f) && (isTest(f, c.config) || !!languages.profile(f).inline);
const baseError = (c, e) => { trace(c, 'base', { decision: 'error', error: clean(e.message) }); if (e.code === 'ETIMEDOUT') try { atomic(baseOff(c), e.message); } catch {} };
const sessionRef = c => { try { const b = runtimeRequire('./base.cjs'), base = !exists(baseOff(c)) && b.load(baseFile(c)); return base ? b.reference(c.repo, base) : 'HEAD'; } catch (e) { baseError(c, e); return 'HEAD'; } };
// A scoring descriptor is prepared before locks; its stat witness detects writes during preparation or a lock wait.
const runningScopes = new WeakMap(), scopeStamps = new WeakMap(), scopeStamp = (c, t) => runtimeRequire('./inputs.cjs').stamp([baseFile(c), baseOff(c), path.join(c.repo, t.file)]);
export function scoreDescriptor(c, t) {
  if (c.config.scoreScope !== 'diff' || !t) return undefined;
  const prepared = runningScopes.get(c); if (prepared?.file === t.file) return prepared; // Runner build reuse uses this run's descriptor.
  const before = scopeStamp(c, t), disabled = exists(baseOff(c)); let base;
  try { base = runtimeRequire('./base.cjs').load(baseFile(c)); } catch { base = {}; }
  const d = runtimeRequire('./scope.cjs').descriptor(c.repo, t.file, base, { disabled }); scopeStamps.set(d, before); return d;
}
const scopeUnwritten = (c, t, d) => !d || d.file === t.file && scopeStamps.get(d) === scopeStamp(c, t);
// Writes the base once and gives {base, created}; null outside Git, after a marker, and on an error, which is traced (fails open).
function sessionBase(c, early = false) {
  if (exists(baseOff(c))) return null;
  try { const r = runtimeRequire('./base.cjs').record(c.repo, baseFile(c), carries(c), c.config.scoreScope === 'diff' ? { early } : {}); if (r?.created) markRepo(c); return r; } catch (e) { baseError(c, e); return null; }
}
// The root Stop and check register each test changed in the session that no hook saw, as a PostToolUse write does (ADR-0029 D4 to D6),
// at most 20 a call. With no base yet, the call records it and registers nothing. Gives the hint lines for the gate output; fails open.
const fold = f => /^(darwin|win32)$/.test(process.platform) ? f.toLowerCase() : f;
async function discover(c) {
  const r = sessionBase(c), out = [];
  if (!r || r.created) { if (r) trace(c, 'base', { decision: 'recorded' }); return out; }
  try {
    // all: the Repo file list, once for the look-up and each Registration in it; a file that it drops (exclude, node_modules, a hidden dir) does not count.
    // real: the path that register stores (a symlink: its target), null outside the repo. A test with the unresolved hint is tried again, after the others,
    // first the one whose hint is oldest (register moves a hint to the end), so that over 20 each one gets its turn.
    const { ref, files: changed, unsure } = runtimeRequire('./base.cjs').changed(c.repo, r.base, carries(c)), { known, warned } = sessionFacts(c, true), on = f => c.config.languages.includes(language(f)),
      real = f => { const a = safePath(c.repo, f); return a && slash(path.relative(c.repo, a)); }, ok = f => on(f) && (isTest(f, c.config) ? !languages.matches(f, 'support') : !!languages.profile(f).inline);
    let all, set; const inList = f => (set ??= new Set(all = files(c.repo, c.config))).has(f);
    const cand = [...new Set(changed.filter(ok).map(real))].filter(f => f && !known.has(fold(f)) && ok(f) && isTestFile(c, f) && inList(f)),
      pre = manyHunks(c, cand.filter(f => !isTest(f, c.config)), ref), // one git diff for the files with inline tests, not one each
      found = cand.filter(f => isTest(f, c.config) || ownWrite(c, f, ref, pre.get(f))).sort((a, b) => (warned.get(a) ?? -1) - (warned.get(b) ?? -1)),
      doubt = unsure.filter(f => on(f) && carries(c)(f) && inList(f));
    if (doubt.length) trace(c, 'base', { decision: 'unsure', file: doubt.slice(0, 20), count: doubt.length }); // dirty at the base, not kept (scope): no Registration
    for (const f of found.slice(0, 20)) try { const x = await register(c, f, undefined, all, true); trace(c, 'base', { decision: x.ambiguous ? 'unresolved' : 'registered', file: f }); if (x.ambiguous) out.push(x.message); }
    catch (e) { trace(c, 'base', { decision: 'error', file: f, error: clean(e.message) }); }
    const rest = found.slice(20).filter(f => !warned.has(f)); // a test with the hint has its line
    if (rest.length) out.push(`mutagate: ${rest.length} more test files changed in this session have no Registration yet: ${rest.slice(0, 8).join(', ')}${rest.length > 8 ? ', ...' : ''}. The next Stop or check registers them, or run ${cliName(c)} run <test>.`);
  } catch (e) { baseError(c, e); }
  return out;
}
// The gate of the root Stop, the Copilot agentStop and check: discover first; a hook gate gets its budget less the look-up (ADR-0029 D7) and
// starts a worker for a pending Target that discover registered (found), as no --mutate handler runs it, and the worker stops when a hooked write clears the mark;
// the Copilot agentStop for each one. The gate output
// gets each hint line of discover that it does not have (the cap; an unresolved test at the no-targets exit of check).
export async function rootGate(c, o = {}) {
  const start = Date.now(), more = await discover(c), g = await gate(c, o.hook ? { ...o, schedulePending: o.schedulePending || 'found', budget: (o.budget ?? c.config.gateBudgetSec) - (Date.now() - start) / 1000 } : o),
    add = text => [text, ...more.filter(l => !text.includes(l))].filter(Boolean);
  return more.length ? { ...g, reason: joinReports(add(g.reason), 1800), report: add(g.report).join('\n'), warnings: [...g.warnings, ...more.filter(l => !g.warnings.includes(l))] } : g;
}
// Own Registration (ADR-0026 D1, D2): the rules for a file with inline tests, each written once here; resolveTargets, register, untargeted,
// runTarget and PostToolUse call them. ownStays, unregisterSelf and elsewhere, the D2 rules over stored Targets, are in the Target lifecycle section. inlineOf: the answer of the profile hook inline for a repo file ({ ranges, own, only, modules }),
// null when its profile has no hook (then no read); text: the file text when the caller has it.
const inlineOf = (c, f, text) => languages.inline(f, () => text ?? readOrEmpty(path.join(c.repo, f)));
// D1: a test file for run: a test-glob path, or a file with tests of its own.
const isTestFile = (c, f, text) => isTest(f, c.config) || !!inlineOf(c, f, text)?.own;
// D1: a file with only test code (src/foo_test.rs) is no production file without a test.
const onlyTestCode = (c, f) => !!inlineOf(c, f)?.only;
// D2: a registered test whose inline tests are gone is a deleted test; a test-glob path and a file of a profile with no hook stay.
const testsGone = (c, f) => !isTest(f, c.config) && inlineOf(c, f)?.own === false;
// D2: a written path that can carry its own tests: no test-glob path, its language in config.languages, a profile with the hook inline.
const canOwn = (c, f) => !isTest(f, c.config) && c.config.languages.includes(language(f)) && !!languages.profile(f).inline;
const diffHead = (c, file, ref = 'HEAD') => spawnSync('git', ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-color', '--no-textconv', '--inter-hunk-context=0', ref, '--unified=0', '--', file], { cwd: c.repo, encoding: 'utf8', timeout: 2000 }); // plain, unfused hunks, also with diff.external, color.ui=always or diff.interHunkContext
// [start, count] of each hunk of a --unified=0 diff, on the new side; count 0: lines were removed after line start (0: at the top).
const hunks = diff => [...diff.matchAll(/^@@ .* \+(\d+)(?:,(\d+))? @@/gm)].map(m => [Number(m[1]), Number(m[2] ?? 1)]);
// The look-up at Stop (ADR-0029 D6): the hunks of many files in one git diff, as a Map of file to hunks; null (counts as changed) for an untracked
// file. A file that the diff does not name as expected (a quoted path) is not in it, nor is any file when the diff fails: testsChanged runs its diff.
const manyHunks = (c, files, ref, m = new Map()) => { const git = a => spawnSync('git', a, { cwd: c.repo, encoding: 'utf8', timeout: 2000, maxBuffer: 2 ** 28 });
  if (!files.length) return m;
  const d = git(['--no-optional-locks', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-color', '--no-textconv', '--inter-hunk-context=0', '--no-renames', '--relative', '--src-prefix=a/', '--dst-prefix=b/', ref, '--unified=0', '--', ...files]);
  if (d.status !== 0) return m;
  const by = new Map(files.map(f => [`diff --git a/${f} b/${f}`, f]));
  for (const part of d.stdout.split(/^(?=diff --git )/m)) { const f = by.get(part.slice(0, part.indexOf('\n'))); if (f) m.set(f, hunks(part)); }
  const rest = files.filter(f => !m.has(f)), tracked = rest.length ? git(['ls-files', '-z', '--', ...rest]) : null, known = new Set(tracked?.stdout?.split('\0'));
  if (tracked?.status === 0) for (const f of rest) if (!known.has(f)) m.set(f, null);
  return m; };
// True when a write changed the test code (line ranges of the profile hook inline) of a file that is not yet a Target: a hunk
// against ref meets a range, or removed lines between two of its lines. An untracked file, no commit or no Git count as changed.
// ref: R of the Session base (ADR-0029 D8), else HEAD; h: the hunks of manyHunks, null for an untracked file. ponytail: a test change made before the session counts (#30).
const testsChanged = (c, file, ranges, ref = sessionRef(c), h = (d => d.status === 0 ? hunks(d.stdout) : null)(diffHead(c, file, ref))) => {
  if (!h) return true;
  if (!h.length) return spawnSync('git', ['ls-files', '--error-unmatch', '--', file], { cwd: c.repo, stdio: 'ignore', timeout: 2000 }).status !== 0; // untracked: the diff is empty
  return h.some(([start, count]) => ranges.some(([a, b]) => count ? start <= b && start + count - 1 >= a : a <= start && start < b)); };
// D2: a write made a file that is not yet a Target its own test: it has tests of its own (a bare mod x; or use under #[cfg(test)] is none)
// and the write changed its test code. A missing file reads as '' and has none.
const ownWrite = (c, f, ref, h) => { const x = inlineOf(c, f); return !!x?.own && testsChanged(c, f, x.ranges, ref, h); };
// D1, D2: a file with tests of its own whose choice (explicit or stored) names another Target is also its own Target, when it is its own
// Target with no choice (languages.ownTarget). resolveTargets gives these own Targets apart (own); register keeps the ones that stay (ownStays).
const alsoOwn = (c, test, src, chosen, targets) => !!chosen && !targets.some(t => t.file === test) && languages.ownTarget(test, () => src, c.config.testGlobs);
// Target lifecycle (ADR-0031): the one owner of the session state. blankState and newTarget declare its shape; only the
// transitions below write it (updateState), apart from the Copilot outbox and stopStreak (copilot.cjs, ADR-0018, ADR-0019);
// the queries below read it. Others state what happened (a transition) or ask (a query).
// The session state (ADR-0031). undefined: absent until its first write; JSON leaves it out, so the file keeps the 0.9 shape.
// edited: Edited files (last 200); editedAt: time of the newest write event; config: config of the newest Registration;
// configWarned: config errors shown once; stopStreak, outbox: Copilot (ADR-0018, ADR-0019); updated_at: time of the last write.
const blankState = () => ({ schema: 1, targets: {}, choices: {}, warnings: [], events: [], notified: [],
  edited: undefined, editedAt: undefined, config: undefined, configWarned: undefined, stopStreak: undefined, outbox: undefined, updated_at: undefined });
// One Target record: the Registration r and each lifecycle field at its initial value (undefined: not written yet). generation: bump;
// changedAt: time of the last bump; blocks: claimBlock; pendingBlocked, errorBlocked: one-time blocks (claimBlock);
// resultGeneration, fingerprint, lastRunMs: publish (resultGeneration null and lastRunMs also invalidate); reported: deliver; found: register for discover, cleared by register and recordWrite (ADR-0029).
// mutantsDropped: the last below Result's total, only after a drop; 0 after its one-time block. belowMutants: that total while an error or
// another unscored Result replaces the below Result, until the next pass or below Result. A session with neither writes no new fact.
export const newTarget = r => ({ target: r.target, file: r.file, language: r.language, module: r.module, tests: r.tests, testNames: r.testNames, secondary: r.secondary,
  generation: 0, changedAt: undefined, blocks: 0, pendingBlocked: undefined, errorBlocked: undefined, mutantsDropped: undefined, belowMutants: undefined, resultGeneration: undefined, fingerprint: undefined, lastRunMs: undefined, reported: undefined, found: undefined });
// The one generation bump: the Target is Stale until a run of the new generation publishes.
const bump = t => { t.generation = (t.generation || 0) + 1; t.changedAt = Date.now(); };
const resultFile = (c, key) => path.join(c.data, 'results', c.session, key + '.json');
const targetLock = (c, key) => path.join(c.data, 'locks', key + '.lock');
function inFlight(c, key) { const p = targetLock(c, key); return exists(p) && !abandoned(p); }
// D2: the own Targets that stay: added when new, kept as they are when registered with the file; gone when --target removed that Registration.
const ownStays = (s, r) => r.own.filter(t => !s.targets[targetKey(t)] || s.targets[targetKey(t)].tests.includes(r.test));
// D2: --target removes the Registration of a file with itself only when its own Target has other tests and a usable Result with no mutant;
// the other tests keep the Target. Else it stays, and verdict passes its fresh Result with no mutant (elsewhere), so an edit runs it again.
// Reads the Results now, before the state lock, and gives the step that register runs in updateState.
const unregisterSelf = (c, r) => {
  const empty = new Map(Object.entries(state(c).targets).filter(([, o]) => o.file === r.test).map(([k, o]) => [k, (x => x?.status === 'unscored' && !x.tests_deleted && (x.no_mutants || x.error?.startsWith(NO_MUTANTS)))(loadResult(c, k, o)) && o.generation]));
  return s => { for (const [k, o] of Object.entries(s.targets)) if (o.file === r.test && o.tests.includes(r.test) && !r.targets.some(t => targetKey(t) === k) && o.tests.length > 1 && empty.get(k) === o.generation) {
    o.tests = o.tests.filter(x => x !== r.test); o.testNames = o.testNames.filter(x => x !== r.test);
    if (o.tests.length) bump(o); else delete s.targets[k];
  } };
};
// D2: the choice that verdict names when it passes a usable 0-mutant Result r of Target t: t's only test is its file, which chose another
// Target with --target (its tests check that Target); else false.
const elsewhere = (c, t, r) => { if (!(r?.status === 'unscored' && r.no_mutants && !r.error?.startsWith(NO_MUTANTS)) || !t.tests.every(x => x === t.file)) return false;
  const ch = state(c).choices[t.file]; return !!ch && ch !== t.file && ch !== t.target && ch; };
export async function register(c, test, explicit, all, found) {
  const r = resolveTargets(c, test, explicit, all);
  const id = language(test);
  if (!c.config.languages.includes(id)) return { test, targets: [], disabled: true, message: 'mutagate: language disabled by configuration' + (languages.byId(id).optIn ? `; ${id} is opt-in: add "${id}" to languages in .mutagate/config.json` : '') };
  // Keep unresolved warnings per test for the gate.
  const others = s => s.warnings.filter(w => !w.startsWith(`mutagate: target unresolved for ${test}.`));
  if (r.ambiguous) { await updateState(c, s => { s.warnings = [...others(s), r.message]; }); return r; }
  markRepo(c);
  const unself = explicit && unregisterSelf(c, r); // D2: reads the Results before the state lock
  let targets;
  await updateState(c, s => {
    s.config = scoreConfig(c.config);
    s.warnings = others(s);
    const rechosen = explicit && s.choices[r.test] !== explicit; if (explicit) s.choices[r.test] = explicit; // rechosen: a Target of a Runner that reads the choice (readsChoice) runs again
    if (unself) unself(s);
    const own = ownStays(s, r);
    targets = [...r.targets, ...own];
    for (const t of targets) {
      const key = targetKey(t), old = s.targets[key];
      if (old && own.includes(t)) continue; // an own Target registered with the file stays as it is
      const tests = [...new Set([...(old?.tests || []), ...t.tests])], testNames = [...new Set([...(old?.testNames || []), ...t.testNames])],
        // Same tests keep fresh results; fingerprints cover contents.
        same = old && JSON.stringify([old.tests, old.testNames]) === JSON.stringify([tests, testNames]) && !(rechosen && languages.byId(t.language)?.readsChoice);
      const rec = s.targets[key] = { ...newTarget(t), ...old, ...t, tests, testNames, secondary: old ? old.secondary && t.secondary : t.secondary, blocks: old?.blocks || 0, found: found || undefined };
      if (!same) bump(rec);
    }
  });
  return { test: r.test, targets };
}
// Edited files (ADR-0002, ADR-0026): the production files of a write, once each, the last 200.
export const noteEdited = (c, files) => files.length ? updateState(c, s => { s.edited = [...new Set([...(s.edited || []), ...files])].slice(-200); }) : undefined;
// A write event with token over paths. seen: the session had it; else it is the newest event and each Target whose file is
// in paths is Stale (bump). known: the file of each Target to its key.
export const recordWrite = (c, token, paths) => updateState(c, s => {
  const seen = s.events.includes(token), known = new Map(Object.entries(s.targets).map(([k, t]) => [t.file, k]));
  // The write's handler takes over every pending Target. Copilot clears marks in its spawned handler. A profile with no handler (unknown) keeps the mark and its worker.
  if (c.args?.mutate || !seen && c.profile?.rerun === harness().base.rerun) for (const t of Object.values(s.targets)) delete t.found;
  if (!seen) { s.events = [...s.events.slice(-99), token]; s.editedAt = Date.now(); for (const t of Object.values(s.targets)) if (paths.includes(t.file)) bump(t); }
  return { seen, known };
});
// true the first time the session gets message (the last 50 stay).
export const announce = (c, message) => updateState(c, s => { s.notified ??= []; if (s.notified.includes(message)) return false; s.notified = [...s.notified.slice(-49), message]; return true; });
// The config errors, once per session; [] after, and with no errors (then no state write).
export const configDiagnostics = c => c.errors.length ? updateState(c, s => { if (s.configWarned) return []; s.configWarned = true; return c.errors; }) : [];
// Removes Target key when, under the state lock, it is still gone and not foreign (a foreign Target stays for its newer mutagate).
export const removeGone = (c, key) => updateState(c, s => { if (s.targets[key] && !foreign(s.targets[key]) && gone(c, s.targets[key])) delete s.targets[key]; });
// The run of Target key (ADR-0023). The target lock is the run claim. A usable cached Result returns with no run. Each attempt takes
// the stat keys, then the Fingerprint, runs execute, then invalidates a Clipped run or checks the publish. null: no Result (the lock
// is busy, the Target is gone, a Clipped run, settle said no, Stale in both attempts); no caller acts on which.
export async function runTarget(c, key, runner) {
  let scope = scoreDescriptor(c, state(c).targets[key]);
  const take = () => lock(targetLock(c, key), Math.max(1, (c.budgetSec ?? c.config.runBudgetSec) * 1000));
  let release = await take();
  if (!release) return null;
  try {
    const current = state(c).targets[key]; if (!current || gone(c, current)) return null;
    const cached = loadResult(c, key, current, undefined, true, scope);
    if (cached && !runner && !retryable(cached)) return cached;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt && c.settle && !await c.settle()) return null; // retry after edits; async settle waits for edits/builds
      const { targets, choices } = state(c), t = targets[key];
      if (!t || gone(c, t)) return null;
      if (scope && attempt) { release?.(); release = null; scope = scoreDescriptor(c, t); release = await take(); if (!release) return null; }
      if (!scopeUnwritten(c, t, scope)) continue;
      const prior = scope && statKeyOrEmpty(resultFile(c, key));
      const start = Date.now(), files = runtimeRequire('./inputs.cjs').inputFiles(c, t), seen = stamp(c, files), // the stat keys first, then the fingerprint
        fp = fingerprint(c, t, files, scope), attempts = cached?.status === 'error' && current.fingerprint === fp ? (cached.attempts ?? 1) + 1 : 1; // ADR-0003
      const { result, clipped } = await execute(c, key, t, choices, start, attempts, runner, scope);
      if (clipped) { await invalidate(c, key, start); trace(c, 'Result', { target: t.target, decision: 'killed', error: clipped.message }); return null; }
      if (scope) { release(); release = null; } // Recompute the descriptor without a Target lock, before the state lock.
      const published = await publish(c, key, t, result, fp, seen, prior);
      trace(c, 'Result', { target: t.target, score: result.score, decision: published ? result.status : 'stale', duration_ms: result.duration_ms, error: result.error });
      if (published) return identify(dropResult(c, state(c).targets[key], result), t.generation);
    }
    return null;
  } finally { release?.(); }
}
// A Clipped run (ADR-0005): no usable Result, and the longest run time stays for the budget fit.
const invalidate = (c, key, start) => updateState(c, s => { const t = s.targets[key]; if (t) { t.resultGeneration = null; t.lastRunMs = Math.max(Date.now() - start, t.lastRunMs || 0); } });
// The publish check (ADR-0023): the Fingerprint, then the stat keys, again, outside the state lock (hooks wait at most 5 s for it).
// A write during the run stops the publish also when it restores the bytes; one generation keeps its tests. true: result is published.
async function publish(c, key, t, result, fp, seen, prior) {
  const after = runtimeRequire('./inputs.cjs').inputFiles(c, t), scope = scoreDescriptor(c, t), now = fingerprint(c, t, after, scope), unwritten = stamp(c, after) === seen && scopeUnwritten(c, t, scope);
  return updateState(c, s => {
    const latest = s.targets[key];
    if (!(latest && latest.generation === t.generation && now === fp && unwritten && (!c.marked || latest.found))) return false;
    if (scope && statKeyOrEmpty(resultFile(c, key)) !== prior) return false; // Another run published while the descriptor was checked.
    // A reused timestamp must not make an older queued report current again.
    if (s.outbox?.some(e => e.key === key && e.run === result.started_at)) s.outbox = s.outbox.filter(e => e.key !== key);
    if (latest.mutantsDropped === undefined) { // compare with the last below Result of the session, also across error and other unscored Results
      const before = cacheJson(resultFile(c, key)), last = before?.status === 'below' ? mutantCount(before) : latest.belowMutants, pass = passes(c, latest, result);
      if (pass && last > mutantCount(result)) latest.mutantsDropped = last;
      const kept = pass || result.status === 'below' ? undefined : last;
      if (latest.mutantsDropped !== undefined || kept !== latest.belowMutants) { latest.belowMutants = kept; atomic(c.stateFile, s); } // Keep the facts if this process dies after replacing the Result.
    }
    atomic(resultFile(c, key), result);
    latest.lastRunMs = Math.max(result.duration_ms, latest.lastRunMs || 0);
    latest.fingerprint = fp;
    latest.resultGeneration = t.generation;
    if (result.status === 'pass') deliver(s, key, null); // a later regression goes out again (ADR-0019)
    return true;
  });
}
// Run identity under the session lock, without enumerating project inputs.
const runGeneration = new WeakMap(); // publishing generation of the returned Result; never serialized
const identify = (r, generation) => { runGeneration.set(r, generation); return r; };
const sameRun = (a, b) => a.started_at === b.started_at && runGeneration.get(a) === runGeneration.get(b);
const outboxGeneration = t => t?.resultGeneration;
const publishedRun = (c, key, t) => t && t.resultGeneration === t.generation && cacheJson(resultFile(c, key))?.started_at;
const currentRun = (c, key, t, r) => t && t.generation === runGeneration.get(r) && publishedRun(c, key, t) === r.started_at;
// Retry errors once (e.g. concurrent builds).
const retryable = r => r?.status === 'error' && (r.attempts ?? 1) < 2;
// Count every mutant normalize accepts, including Waivers, junk, no coverage and errors; ignored tool entries are not mutants.
const mutantCount = r => r.raw ? r.raw.filter(m => !m.ignored).length : r.killed + r.survived + r.waived + r.filtered_junk + r.error_mutants;
// A complete, known empty diff has no obligation; it is not the no-mutants fact used by Rust own-Target removal.
const scopeEmpty = r => r?.scope === 'diff' && r.scope_empty === true && r.status === 'unscored' && !r.scope_fallback && !r.tests_deleted;
const passes = (c, t, r) => r && !r.tests_deleted && (r.status === 'pass' || r.status === 'unscored' && (r.error?.startsWith(NO_MUTANTS) || scopeEmpty(r) || elsewhere(c, t, r)));
// A lifecycle view, never stored over the Runner Result: the next Stop consumes it, and every reader then sees the original Result.
const droppedResults = new WeakSet();
const dropResult = (c, t, r, total = r && mutantCount(r)) => { if (!(t?.mutantsDropped > 0 && passes(c, t, r) && total < t.mutantsDropped)) return r;
  const view = { ...r, status: 'unscored', score: null, error: `the mutants of ${t.target} went from ${t.mutantsDropped} to ${total} in this session; the passing score has fewer mutants. If the code is gone, stop again; if an exclusion is right, a person records it with mutagate waive` }; droppedResults.add(view); return view; };
const normalized = new Map(), statKeyOrEmpty = p => { try { return runtimeRequire('./inputs.cjs').statKey(p); } catch { return ''; } };
export function loadResult(c, key, t, expectedFingerprint, diff = true, scope) {
  const prepared = scope; scope ??= scoreDescriptor(c, t);
  const currentFingerprint = scope && !prepared ? fingerprint(c, t, undefined, scope) : expectedFingerprint;
  // Normalize once per process and diff mode while the Result, Fingerprint, scoring descriptor, config and waivers are unchanged. diff=false skips only target-mode presentation.
  const file = resultFile(c, key), memoKey = [statKeyOrEmpty(file), t?.fingerprint, t?.generation, statKeyOrEmpty(path.join(c.repo, '.mutagate/waivers.json')), diff, JSON.stringify([scoreConfig(c.config), scope])].join('|'), r = cacheJson(file);
  if (!t || !r || t.resultGeneration !== t.generation || t.fingerprint !==
    (currentFingerprint ?? fingerprint(c, t, undefined, scope)) || expectedFingerprint && expectedFingerprint !== currentFingerprint || !scopeUnwritten(c, t, scope)) return null;
  if (!r.raw) return identify(dropResult(c, t, r), t.generation);
  if (normalized.get(file)?.memoKey !== memoKey) normalized.set(file, { memoKey, r: normalize(r.raw, c, t, { started_at: r.started_at, duration_ms: r.duration_ms, kotlinTier: r.kotlinTier, runner: r.runner }, diff, scope) });
  return identify(dropResult(c, t, normalized.get(file).r, mutantCount(r)), t.generation);
}
// The Target verdict, the one place for these rules. kind: pending (no usable Result; running while a run holds the target lock), retry (an error
// Result with a second attempt left) or the final Result status. obligation: block (once names its one-time flag), warn or none. code: see exitCode.
export function verdict(c, key, t, r = loadResult(c, key, t)) {
  const dropped = droppedResults.has(r), away = !dropped && elsewhere(c, t, r); // its text names the choice, with no advice
  const [code, obligation, once] = !r || r.tests_deleted ? [1, 'block', 'pendingBlocked'] : dropped ? [1, 'block', 'mutantsDropped'] : r.status === 'unscored' ? r.error?.startsWith(NO_MUTANTS) || scopeEmpty(r) || away ? [0, 'none'] : [1, 'warn'] :
    r.status === 'error' ? r.agent_caused ? [3, 'block', 'errorBlocked'] : [3, 'warn'] : r.status === 'below' ? [1, 'block'] : [0, 'none'];
  return { kind: !r ? 'pending' : retryable(r) ? 'retry' : r.status, running: inFlight(c, key), result: away ? identify({ ...r, error: `${NO_MUTANTS} in ${t.file}; its tests check ${away}` }, runGeneration.get(r)) : r, code, obligation, once, ...dropped ? { attention: true } : {} };
}
// The situation of Target key (ADR-0031), the one answer for the run policies of the gate, the async hook, the worker and status:
// null for no Target; else its Target verdict (verdict), open (pending or retry: a run can change it), t (the record), lastRunMs,
// changedAt, blocks and discovered (the found mark). r: the Result to judge (null: none); undefined: loadResult, with fp when the caller took the Fingerprint once.
export function situation(c, key, { r, fp } = {}) {
  const t = state(c).targets[key]; if (!t) return null;
  const v = verdict(c, key, t, r !== undefined ? r : loadResult(c, key, t, fp));
  return { ...v, open: v.kind === 'pending' || v.kind === 'retry', t, lastRunMs: t.lastRunMs, changedAt: t.changedAt, blocks: t.blocks, discovered: !!t.found };
}
// The session facts outside one Target: edited (the Edited files), lastEvent and editedAt (the newest write event and its time: the
// quiet wait of the async hook), choices (the --target choice of each test), config (of the newest Registration: the worker).
// forDiscovery: known (the registered tests, case-folded) and warned (the order of the unresolved warnings), one read for discover.
export function sessionFacts(c, forDiscovery = false) {
  const s = state(c);
  if (forDiscovery) return { known: new Set(Object.values(s.targets).flatMap(t => t.tests.map(fold))), warned: new Map(s.warnings.map((w, i) => [unresolved(w), i])) };
  return { edited: s.edited || [], lastEvent: s.events.at(-1), editedAt: s.editedAt || 0, choices: s.choices, config: s.config };
}
const hasFoundMark = (c, key) => !!state(c).targets[key]?.found;
// once names a one-time block flag (no round used); else a below block, counted in t.blocks up to maxRounds. streak: Copilot blocks in a row (ADR-0018).
export async function claimBlock(c, key, once, streak) {
  if (c.config.mode !== 'gate') return false;
  return updateState(c, s => {
    const t = s.targets[key];
    if (!t || (once === 'mutantsDropped' ? !t[once] : once ? t[once] : t.blocks >= c.config.maxRounds)) return false;
    if (once) t[once] = once === 'mutantsDropped' ? 0 : true;
    else t.blocks++;
    if (streak !== undefined) s.stopStreak = streak + 1;
    return true;
  });
}
// The only writer of the delivered report of a target (ADR-0019), inside updateState: no text (a pass) clears it; false for a gone target, no text or the same report again, else text becomes it.
const deliver = (s, key, text) => { const t = s.targets[key], k = text ? reportKey(text) : null; if (!t || t.reported === k) return false; t.reported = k; return !!k; };
// deliver as a transition (the Harness profiles): true when text became the Delivered report.
export const deliverReport = (c, key, text) => updateState(c, s => deliver(s, key, text));
// A result r that reached the agent or that a gate saw: sent text becomes the delivered report and a pass clears it (also a pass with no new run, from a waiver); other results keep it.
// With text, or when check or run --sync printed r, the Copilot outbox entry of that run leaves; an entry of a newer run stays (ADR-0019).
export const reached = (c, key, r, text, printed) => { const s0 = state(c), pass = r.status === 'pass', mine = (s, e) => e.key === key && e.run === r.started_at && s.targets[key]?.resultGeneration === runGeneration.get(r), drop = (text || printed) && s0.outbox?.some(e => mine(s0, e));
  return (text || drop || pass && s0.targets[key]?.reported) && updateState(c, s => { if (!s.targets[key]) return; if (text || pass) deliver(s, key, text); if (drop) s.outbox &&= s.outbox.filter(e => !mine(s, e)); }); };
// End of the Target lifecycle (ADR-0031).
export const cliName = c => { const p = slash(path.relative(c.repo, path.join(HERE, 'mutagate'))); return p.startsWith('..') || path.isAbsolute(p) ? 'mutagate' : p; };
export const NO_MUTANTS = 'no mutants to test';
const BAD_WAIVERS = '.mutagate/waivers.json is invalid, so no waivers apply; it must be JSON with a "waivers" array of {"id", "target", "reason"} objects';
export function normalize(raw, c, t, meta = {}, diff = true, scope) {
  let waivers; try { waivers = json(path.join(c.repo, '.mutagate/waivers.json'), { waivers: [] }).waivers; } catch {}
  const invalid = !Array.isArray(waivers) || !waivers.every(w => w?.constructor === Object && typeof w.reason === 'string');
  if (c.config.scoreScope === 'diff' && !raw.some(m => m.status === 'PENDING')) return normalizeScope(raw, c, t, meta, scope, invalid ? null : waivers);
  if (invalid) waivers = []; // an invalid file adds no waivers; it must not turn the gate off
  const filtered = [],
    mutants = raw.map(m => ({ ...m, file: slash(m.file === path.basename(t.file) ? t.file : m.file) }));
  let killed = 0,
    survived = 0,
    timed_out = 0,
    no_coverage = 0,
    waived = 0,
    error_mutants = 0;
  const lines = new Set();
  if (diff) for (const [start, count] of hunks(diffHead(c, t.file).stdout || '')) for (let n = 0; n < count; n++) lines.add(start + n);
  const survivors = [],
    ids = new Set();
  // classify (outcome.cjs, ADR-0030) set short, severity, plain, public and the junk rule at run time; a mutant without them gets defaults.
  for (const { short = 'mutation', severity = 99, plain, public: open = false, rule, end_line, ...m } of mutants) {
    if (m.ignored) continue;
    const id = hash(`${m.file}:${m.line}:${m.mutator}:${m.method}:${m.mutation_key||''}`);
    ids.add(id);
    if (rule) { filtered.push({ ...m, id, rule }); continue; }
    if (!['KILLED', 'TIMED_OUT', 'SURVIVED', 'NO_COVERAGE'].includes(m.status)) { error_mutants++; continue; }
    const isWaived = waivers.some(w => w.id === id && w.target === t.target && w.reason?.trim());
    if (isWaived) { waived++; continue; }
    if (m.status === 'NO_COVERAGE') no_coverage++;
    if (m.status === 'TIMED_OUT') timed_out++;
    if (['KILLED', 'TIMED_OUT'].includes(m.status)) { killed++; continue; }
    if (m.status === 'NO_COVERAGE' && !c.config.countNoCoverage) continue;
    survived++;
    survivors.push({ ...m, id, plain: clean(plain ?? (m.description || `${m.mutator} changed and no test noticed`)), public: open, severity, short, in_diff: lines.has(m.line), waived: false });
  }
  survivors.sort((a, b) => Number(b.in_diff) - Number(a.in_diff) || Number(b.public || false) - Number(a.public || false) || a.severity - b.severity || a.line -
    b.line);
  const score = killed + survived ? killed / (killed + survived) : waived > 0 ? 1 : null;
  return {
    schema: 1,
    target: t.target,
    language: t.language,
    runner: languages.byId(t.language)?.resultRunner,
    tests: t.testNames,
    started_at: meta.started_at || new Date().toISOString(),
    duration_ms: meta.duration_ms || 0,
    score,
    killed,
    survived,
    timed_out,
    no_coverage,
    filtered_junk: filtered.length,
    filtered,
    waived,
    error_mutants,
    threshold: c.config.threshold,
    status: score === null ?
      'unscored' : score < c.config.threshold ? 'below' : mutants.some(m => m.status === 'PENDING') ? 'unscored' : 'pass',
    error: score !== null || mutants.some(m => m.status === 'PENDING') ? null : error_mutants ? `${no_coverage ? 'mutants' : 'every mutant'} errored (${error_mutants} of ${error_mutants + no_coverage}); the tests may not run against the mutated copy, see the runner log` : no_coverage ? 'no mutant is covered by the registered tests' : `${NO_MUTANTS} in ${t.file}${filtered.length ? ` (${filtered.length} filtered as junk)` : ''}`,
    survivors,
    warnings: [...invalid ? [BAD_WAIVERS] : [],
      ...waivers.filter(w => w.target === t.target && !ids.has(w.id)).map(w => `waiver ${w.id} no longer matches`)],
    ...meta
  };
}
// The same classified raw and Waivers feed both summaries; failures and incomplete runs never enter here.
function normalizeScope(raw, c, t, meta, descriptor, waivers) {
  const d = descriptor || { kind: 'unavailable', file: t.file, head: null, reason: 'Score scope was not prepared' },
    { selected, whole: { survivors, filtered, ...whole_target }, outside, warnings, scope_empty } = runtimeRequire('./scope.cjs').summaries(raw, t, c.config, d, waivers);
  return { schema: 1, target: t.target, language: t.language, runner: languages.byId(t.language)?.resultRunner, tests: t.testNames,
    started_at: meta.started_at || new Date().toISOString(), duration_ms: meta.duration_ms || 0, ...selected, warnings, ...meta,
    scope: 'diff', whole_target, outside_scope_survivors: outside, scope_fallback: d.kind === 'unavailable' ? d.reason : null, scope_empty };
}
const FOOTER = "Kill survivors with tests; don't weaken reachable code to pass, and tell the user about any production change made for the gate. Details: mutagate status. Playbook: references/survivor-playbook.md.";
// One final footer and one first invalid-waivers line (a repo-wide fact) avoid repeated-message noise.
export function joinReports(list, max = Infinity) {
  const footer = list.some(s => s.endsWith('\n' + FOOTER)), bad = list.some(s => s.includes('\n' + BAD_WAIVERS)),
    text = [...bad ? [BAD_WAIVERS] : [], ...list.map(s => (s.endsWith('\n' + FOOTER) ? s.slice(0, -FOOTER.length - 1) : s).replace('\n' + BAD_WAIVERS, ''))].join('\n');
  return footer ? text.slice(0, max - FOOTER.length - 1) + '\n' + FOOTER : text.slice(0, max);
}
export function report(r, cfg = DEFAULTS) {
  if (r.scope === 'diff') return runtimeRequire('./scope.cjs').report(r, cfg);
  if (r.status === 'unscored' && r.error) return `mutagate: ${clean(r.target)} unscored: ${clean(r.error)}`;
  if (r.status === 'error') return `mutagate: ${clean(r.target)} could not be scored: ${clean(r.error)}. ${r.agent_caused ? 'Fix the failing or non-compiling tests; mutation testing needs them green.' : 'Fix the build or test compilation first; otherwise this is an infrastructure error.'}`.slice(0, 1800);
  const footer = r.survived > 0 ? '\n' + FOOTER : '', lines = [], groups = new Map();
  let shown = 0;
  const heading = n =>
    `mutagate: ${clean(r.target)} score ${r.score===null?'unscored':r.score.toFixed(2)} (${r.killed}/${r.killed+r.survived}), threshold ${r.threshold.toFixed(2)}. ${n} survivors shown of ${r.survived}.`;
  // Dedupe survivor lines.
  for (const m of r.survivors) { const k = `${clean(m.file)}:${m.line} ${clean(m.method)}: ${clean(m.plain)} [${clean(m.short)}]${m.in_diff?' (changed in this diff)':''}`; groups.set(k, (groups.get(k) || 0) + 1); }
  for (const [k, n] of [...groups].slice(0, cfg.maxSurvivors)) {
    const line = n > 1 ? `${k} ×${n}` : k;
    if ((heading(shown + n) + '\n' + [...lines, line, ...(r.warnings || [])].join('\n') + footer).length > 1800) break;
    lines.push(line); shown += n;
  }
  return [heading(shown), ...lines, ...(r.warnings || [])].join('\n').slice(0, 1800 - footer.length) + footer;
}
// Runners live in runners.cjs, loaded on first use.
let loaded, copilotLoaded, harnessLoaded;
export const runners = () => loaded ??= runtimeRequire('./runners.cjs')({ lock, atomic, json, cacheJson, hash, pkg: languages.pkg, moduleRoot, fingerprint, targetKey });
export const copilot = () => copilotLoaded ??= runtimeRequire('./copilot.cjs')({ atomic, hash, PATCH_HEADER, state, updateState, fingerprint, scoreDescriptor, loadResult, publishedRun, currentRun, outboxGeneration, deliver, rootGate, detached, spawn }); // the copilot profile (ADR-0022)
export const harness = () => harnessLoaded ??= runtimeRequire('./harness.cjs')({ HARNESSES, SESSION_CMDS, exists, cliName, copilot, gate, rootGate, schedule, deliverReport }); // pick and the profiles (ADR-0022)
const DOTNET_TEST = { sdk: '17.14.1', xunit: '2.9.3', runner: '3.1.5' };
const readOrEmpty = p => runtimeRequire('./inputs.cjs').read(p); // '' for a file mutagate cannot read
// One mutation run of the Target record t (ADR-0030): the Runner, classified one time and normalized, or the Result of its failure
// (agentCause, ADR-0002; attempts: the count of an error Result, ADR-0003). { clipped }: a Clipped run (ADR-0005), never a Result.
// Writes no session state. The last log stays as <key>.prev.log; the report dir goes unless MUTAGATE_DEBUG=1.
async function execute(c, key, t, choices, start, attempts, runner, scope) {
  const dir = path.join(c.data, 'reports', crypto.randomUUID()), log = path.join(c.data, 'logs', key + '.log');
  mkdir(dir);
  mkdir(path.dirname(log));
  try { fs.renameSync(log, log.slice(0, -3) + 'prev.log'); } catch {}
  fs.writeFileSync(log, ''); // runs are serialized by targetLock
  try {
    let result;
    try {
      const timeout = Math.max(1, (c.budgetSec ?? c.config.runBudgetSec) * 1000),
        opts = { cwd: c.repo, timeout, deadline: Math.min(c.deadline || Infinity, Date.now() + timeout), log };
      // Skip registered tests deleted since, and a file whose inline tests are gone (its profile hook says so); ponytail: JVM class names stay, PIT matches none for them
      const tests = t.tests.filter(f => exists(path.join(c.repo, f)) && !testsGone(c, f));
      if (!tests.length) throw runtimeRequire('./outcome.cjs').fail('unscored', `its registered tests ${t.tests.join(', ')} were deleted; write a test for it and run mutagate run <test>`, { deleted: true });
      const run = runner ||
        runners()[languages.byId(t.language).runner]; // gone() returned earlier for a Target whose language has no Language profile
      const runContext = { ...c, deadline: opts.deadline }; if (scope) runningScopes.set(runContext, scope);
      const produced = runtimeRequire('./outcome.cjs').classify(await run(runContext, { ...t, tests, testNames: t.testNames.filter(n => tests.includes(n) || !t.tests.includes(n)), choices: Object.fromEntries(tests.filter(x => choices[x]).map(x => [x, choices[x]])) }, dir, opts), t, c.repo); // classified one time, at run time (ADR-0030); Drop deleted non-JVM test names; choices: the --target choice of each test (a Runner reads no session state).
      result = normalize(produced.raw, c, t, {
        started_at: new Date(start).toISOString(), duration_ms: Date.now() - start, kotlinTier: produced .kotlinTier, ...(produced.runner ? { runner: produced.runner } : {})
      }, true, scope);
      result.raw = produced.raw;
    } catch (e) {
      const killed = e.kind === 'budget', clipped = (c.budgetSec ?? c.config.runBudgetSec) < c.config.runBudgetSec || c.deadline - start < c.config.runBudgetSec * 1000;
      if (killed && clipped) return { clipped: e };
      if (killed) e.message = `mutation run exceeded runBudgetSec (${c.config.runBudgetSec}s); raise runBudgetSec or split the test`;
      const kind = e.kind === 'unscored' || killed ? 'unscored' : 'error', cause = kind === 'error' && e.kind !== 'infra' && runtimeRequire('./errors.cjs').agentCause(e.message, [...new Set(Object.values(state(c).targets).flatMap(x => x.tests).concat(sessionFacts(c).edited))], log, f => isTest(f, c.config), { languages: c.config.languages, located: e.located, quoted: e.quoted });
      result = {
        schema: 1, target: t.target, language: t.language,
        runner: e.runner || languages.byId(t.language)?.resultRunner, tests: t.testNames,
        started_at: new Date(start).toISOString(), duration_ms: Date.now() - start,
        status: kind, error: clean(e.message) + (cause && !e.message.includes(cause) ? '; ' + clean(cause) : '') + (e.deleted ? '' : '; log: ' + log), score: null, survivors: [], ...e.deleted ? { tests_deleted: true } : {},
        threshold: c.config.threshold, killed: 0, survived: 0, timed_out: 0, no_coverage: 0, filtered_junk: 0, filtered: [], waived: 0,
        error_mutants: 0, ...e.noMutants ? { no_mutants: true } : {}, ...kind === 'error' ? { attempts, agent_caused: !!cause } : {}
      };
    }
    return { result };
  } finally { if (process.env.MUTAGATE_DEBUG !== '1') fs.rmSync(dir, { recursive: true, force: true }); }
}
// One exit-code mapping for gate and run --sync: a below target gives 1; otherwise the first nonzero code (pending, unscored 1, error 3) holds.
export const exitCode = (code, v) => v.kind === 'below' ? 1 : code || v.code;
// The pending text of gate and run --sync; needed is the gate's budget advice. Copilot's bash tool backgrounds a command after initial_wait (default 30 s, #35 S13).
const pendingText = (c, t, needed, s = `mutagate: ${t.target} results pending${needed || `; run ${cliName(c)} check --wait ${c.config.gateBudgetSec}`}`) =>
  c.profile?.bashWait ? s.replace(/check --wait (\d+)/, (w, n) => `${w} (set bash initial_wait >= ${+n + 30})`) : s;

// input: the stdin text of a Copilot spawned handler (ADR-0019).
const detached = (run, args, env, input) => { const ch = run(process.execPath, [ENGINE, ...args], { detached: true, stdio: input ? ['pipe', 'ignore', 'ignore'] : 'ignore', windowsHide: true, env: { ...process.env, ...env } }).on('error', () => {}); ch.stdin?.on('error', () => {}).end(input); ch.unref(); }; // a failed spawn emits 'error' later; hooks fail open
export function schedule(c, key, run = spawn, found) { // found: the worker runs only while the Target has the mark (rootGate)
  detached(run, ['worker', '--repo', c.repo, '--session', c.sid, '--key', key, ...found ? ['--found'] : []], { MUTAGATE_HOOK_SESSION: c.sid, MUTAGATE_HARNESS: c.harness });
}
// SessionStart starts the cache prune (prune.cjs) at most once a day; the mtime of repos/.pruned records the last start (a clock jump also restarts it).
export function schedulePrune(c, run = spawn) {
  const pruned = path.join(c.root, 'repos', '.pruned'), st = fs.statSync(pruned, { throwIfNoEntry: false });
  if (st && Math.abs(Date.now() - st.mtimeMs) < 86400000) return;
  atomic(pruned, new Date().toISOString());
  detached(run, ['prune'], { CLAUDE_PLUGIN_DATA: c.root });
}
const reportKey = s => hash(s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z|\bpid \d+|\d+ ms\b|log: \S+/g, ''));
// The Copilot agentStop options: budget, its deadline G; streak, its blocks in a row, at 8 the gate allows; schedulePending: a worker for a pending target
// (ADR-0018; 'found': only for one that discover registered); blocksOnly: only a block makes a report the delivered report (ADR-0019).
export async function gate(c, { wait, hook = false, runner, budget, streak, schedulePending, blocksOnly } = {}) {
  const start = Date.now(), limited = streak >= 8,
    end = start + (budget ?? Math.max(c.config.gateBudgetSec, hook ? 0 : wait || 0)) * 1000,
    warnings = liveWarnings(c), outputs = new Map(), resultText = r => report(r, r.status === 'unscored' && r.scope !== 'diff' ? DEFAULTS : c.config);
  if (!hook && !Object.values(state(c).targets).some(t => !foreign(t) && (!t.secondary || c.config.gateSecondaries))) return { code: 1, block: false, reason: '', report: [`mutagate: no targets checked in this session. Run ${cliName(c)} run <test> first. The CLI joins the hook session automatically; MUTAGATE_SESSION is only for bare CLI use without hooks.`, untargeted(c)].filter(Boolean).join('\n'), warnings: [] };
  const targets = Object.entries(state(c).targets);
  for (let recheck = false; ; recheck = true) {
    let worked = false;
    for (const [key, original] of targets) {
      const out = { code: 0 };
      try {
        if (recheck) {
          const prior = outputs.get(key); if (!prior?.pass) continue;
          const v = situation(c, key);
          if (v?.obligation === 'none' && sameRun(v.result, prior.pass) && prior.report === resultText(v.result)) continue;
        }
        outputs.set(key, out);
        if (gone(c, original)) { if (foreign(original)) trace(c, 'Result', { target: original.target, decision: 'skipped', error: `no Language profile for ${original.language}` }); else await removeGone(c, key); continue; } // a foreign Target stays for the gate of its newer mutagate
        if (original.secondary && !c.config.gateSecondaries) continue;
        const t0 = state(c).targets[key]; if (!t0) continue;
        const fp = fingerprint(c, t0); // once: the in-flight wait polls with it
        let v = situation(c, key, { fp }), needed = '';
        const advice = b => runtimeRequire('./errors.cjs').gateAdvice(b, c.config.runBudgetSec, v.lastRunMs, Date.now() - start, cliName(c));
        const until = Math.min(end, Date.now() + (wait ?? c.config.gateWaitSec) * 1000);
        while (v?.open && v.running && Date.now() < until) { worked = true; await sleep(100); v = situation(c, key, { fp }); }
        if (v?.result) v = situation(c, key);
        for (let retry = 0; retry < 2 && v?.open && !v.running && Date.now() < end; retry++) {
          const scoped = {
            ...c, deadline: end, budgetSec: Math.max(1, Math.min(c.config.runBudgetSec, Math.floor((end - Date .now()) / 1000)))
          };
          needed = advice(scoped.budgetSec);
          if (needed) break;
          worked = true;
          const r = await runTarget(scoped, key, runner);
          v = situation(c, key, { r: r || (v.result ? undefined : null) }); if (!v) break; // a Result had: read it again; none: pending
          if (!v.result) { needed = advice(0); break; }
        }
        if (!v) continue;
        const t = v.t;
        if (schedulePending && (schedulePending !== 'found' || v.discovered) && v.kind === 'pending' && !v.running) schedule(c, key, c.spawn, schedulePending === 'found'); // the session can end with no later tool call; c.spawn: test seam
        const r = v.result, text = r ? resultText(r) : pendingText(c, t, needed);
        if (needed && r) (out.warnings ??= []).push(`mutagate: ${t.target}${needed}`);
        out.kind = v.kind; out.code = v.code;
        if (r && (r.status !== 'unscored' || v.obligation === 'none')) out.report = text;
        // Block fixable test failures and pending targets once each (ponytail: per target per session, never reset), below targets up to maxRounds; infrastructure errors fail open.
        const blocked = hook && v.obligation === 'block' && !limited && await claimBlock(c, key, v.once, streak),
          sent = r && (blocked || ['below', 'error'].includes(r.status) && !blocksOnly);
        if (blocked) out.block = text;
        else if (v.obligation !== 'none' && (hook || v.kind !== 'below')) (out.warnings ??= []).push(limited && v.obligation === 'block' ? `mutagate: Copilot block limit (8 in a row) reached for ${t.target}` : v.kind === 'below' && c.config.mode !== 'advise' ?
          `mutagate: round cap reached for ${t.target}, score ${r.score.toFixed(2)} below ${c.config.threshold.toFixed(2)}` : text);
        if (r) await reached(c, key, r, sent && text, !hook); // a sent key, and each key whose result check prints, loses the outbox entry of that run
        if (v.obligation === 'none') out.pass = r;
      } catch (e) {
        outputs.set(key, out); out.code ||= 3; (out.warnings ??= []).push(`mutagate: ${clean(original.target)} skipped: ${clean(e.message)}`);
        trace(c, 'Result', { target: original.target, decision: 'skipped', error: clean(e.message) });
      }
    }
    if (!worked || [...outputs.values()].some(out => out.block)) break;
  }
  const blocks = [], reports = []; let code = 0;
  for (const out of outputs.values()) {
    code = exitCode(code, out); if (out.warnings) warnings.push(...out.warnings);
    if (out.block) blocks.push(out.block);
    if (out.report) reports.push(out.report);
  }
  const reason = joinReports([...blocks, ...warnings], 1800);
  return {
    code, block: c.config.mode === 'gate' && blocks.length > 0, reason,
    report: joinReports([...new Set([...reports, ...warnings]), untargeted(c)].filter(Boolean)) || 'mutagate: no below-threshold targets.', warnings
  };
}
// The harness-neutral intent of a hook call (ADR-0022): {} | {context} | {notice} | {confirm} (a waiver edit) | {block} | {warn} | {survivors, wake};
// c.profile.write encodes it. raw: the payload before normalization, which a Copilot spawned handler gets on stdin.
export async function handleHook(c, p, event, raw = p) {
  const pf = c.profile, admitted = pf.admit(c, p, event); // inherited calls stay inert (ADR-0015); Node < 22; the Copilot sessionId and subagent chain
  if (admitted) return admitted;
  if (event === 'PreToolUse') {
    // The real path of each written file against the real path of the waiver file (a symlinked .mutagate, also outside the repo), without case on macOS and
    // Windows; upper case first, as APFS takes ſ for s (#96).
    const fold = f => /^(darwin|win32)$/.test(process.platform) ? f.toUpperCase().toLowerCase() : f, file = fold(realPath(path.join(c.repo, '.mutagate/waivers.json')) || '\0');
    const waiver = extractPaths(p, true).some(f => { const r = typeof f === 'string' && f && !f.includes('\0') && realPath(path.resolve(c.repo, f)); return !!r && fold(r) === file; });
    if (!waiver ||
      c.config.allowAgentWaivers) return {};
    const proposed = clean(p.tool_input?.content || p.tool_input?.new_string || p.tool_input?.command || p.tool_input?.patchText || p.tool_input?.newText || 'waiver edit').slice(0, 1000);
    return { confirm: `Waivers require human approval. Proposed: ${proposed}. Edit .mutagate/waivers.json manually.` };
  }
  if (event === 'SessionStart') {
    try { if (exists(c.data)) markRepo(c); schedulePrune(c); } catch {} // cache housekeeping never costs the banner; register marks new data dirs
    const off = pf.ready(c);
    if (off) return { notice: off };
    sessionBase(c, !['resume', 'compact'].includes(p.source)); // A missing base on resume or compact is late (ADR-0033).
    const diagnostics = await configDiagnostics(c);
    const d = detect(c);
    const rerunText = rerunNotice(c, c.args.installed ?? p.installed, pf.label || c.harness), banner = // install stamp: --installed in the hook command, installed in the adapter payload
      `mutagate ${VERSION} active. runner=${d.runner||'unavailable'} (${d.buildTool||'none'}, ${d.language||'unknown'}). threshold ${c.config.threshold.toFixed(2)}. mode ${c.config.mode}.${diagnostics.length?' '+diagnostics.join('; '):''}${rerunText ? ` ${rerunText}.` : ''}`;
    return { notice: banner };
  }
  if (event === 'PostToolUse') {
    if (p.tool_response?.success === false || p.tool_response?.isError) return {};
    const msgs = await pf.deliveries(c, p);
    const paths = extractPaths(p).map(f => safePath(c.repo, f)).filter(Boolean).map(f => slash(path.relative(c.repo, f)));
    if (!paths.length) return msgs.length ? { context: joinReports(msgs, 1800) } : {};
    const src = c.args.mutate ? [] : paths.filter(f => !isTest(f, c.config) && c.config.languages.includes(languages.watched(f)) && !languages.matches(f, 'generated') && !languages.matches(f, 'config'));
    await noteEdited(c, src);
    const inlined = paths.filter(f => canOwn(c, f)); // can carry their own tests
    const tests = paths.filter(f => isTest(f, c.config) && named(c, f));
    if (!Object.keys(state(c).targets).length && !tests.length && !inlined.length) return {};
    const token = p.tool_use_id || hash(JSON.stringify([paths, p.tool_input]));
    const { seen, known } = await recordWrite(c, token, paths);
    let wake = false;
    const keys = [], own = [];
    // A file with inline tests that is not yet a Target is its own test when this write made it one (ownWrite); a Target reruns on each write (above).
    for (const f of inlined) if (known.has(f)) keys.push(known.get(f)); else if (!seen && ownWrite(c, f)) own.push(f);
    for (const file of [...tests.filter(f => language(f) && !languages.matches(f, 'support') && exists(path.join(c.repo, f))), ...own]) {
      let r;
      if (!seen) r = await register(c, file);
      else r = resolveTargets(c, file);
      if (r.ambiguous) {
        // Only sync announces changed candidates.
        if (!c.args.mutate && await announce(c, r.message)) msgs.push(r.message);
        continue;
      }
      for (const t of r.targets) keys.push(targetKey(t));
    }
    if (c.args.mutate) {
      // Any project edit stales all targets. The newest handler waits for
      // 6 s quiet (builds start 2-3 s after edits), then refreshes all; older handlers yield.
      // ponytail: reruns every stale session target; narrow to dependents if large sessions get slow.
      // Agent builds share output directories; wait for them,
      // at most gateWaitSec total and not past `end`: `spring-boot:run` may never finish.
      // The handler ends by `end`, inside the 900 s async hook timeout (install.cjs).
      const newest = () => sessionFacts(c).lastEvent === token, end = Date.now() + 850000, giveUp = Math.min(end, Date.now() + c.config.gateWaitSec * 1000);
      const settle = async () => {
        // editedAt changes only with a newer event, which makes this handler yield: wait for quiet once, at most 6 s (clock jumps).
        for (let quiet = Math.min(6000, 6000 - (Date.now() - sessionFacts(c).editedAt)); ; quiet = 0) {
          if (!newest()) return false;
          const due = quiet >= 1000 ? quiet : Math.max(quiet, Date.now() < giveUp && buildRunning(c) ? 1000 : 0); // scan only when a build can extend the wait
          if (due <= 0) return true;
          await sleep(due);
        }
      };
      if (!await settle()) return {};
      for (const [key, t] of Object.entries(state(c).targets)) {
        if (gone(c, t) || t.secondary && !c.config.gateSecondaries && !keys.includes(key)) continue;
        const v = situation(c, key); if (v?.kind !== 'pending') continue;
        if (!await settle()) break;
        // Start a target only when its last run fits before `end`, like the gate; the gate runs the rest.
        const budgetSec = Math.min(c.config.runBudgetSec, Math.floor((end - Date.now()) / 1000));
        if (budgetSec < 1) break;
        if (runtimeRequire('./errors.cjs').gateAdvice(budgetSec, c.config.runBudgetSec, v.lastRunMs)) continue;
        const r = await runTarget({ ...c, settle, deadline: end, budgetSec }, key, c.runner), text = r && r.status !== 'pass' ? report(r, c.config) : null; // c.runner: test seam, as gate's runner
        const send = r && await pf.survivor(c, key, r, text); // the report to deliver in this call; the Copilot profile puts it in the outbox and gives null (ADR-0019)
        if (send) { msgs.push(send); wake ||= r.status === 'below' || r.agent_caused; if (situation(c, key, { r })?.attention) wake = true; }
      }
    } else pf.rerun(c, keys, raw, seen);
    if (!msgs.length) return {};
    const text = joinReports(msgs, 1800);
    return c.args.mutate ? { survivors: text, wake } : { context: text };
  }
  if (['Stop', 'SubagentStop', 'TaskCompleted'].includes(event)) return pf.stop(c, p, event);
  return {};
}
export function detect(c, all = files(c.repo, c.config)) { // all: the Repo file list, when the caller has it
  const found = new Set(all.map(languages.watched)), languageFound = languages.DETECT.find(l => found.has(l) && (!languages.PROFILES[l].optIn || c.config.languages.includes(l))) ?? null; // an opt-in language counts only when named
  const buildTool = all.some(f => /build\.gradle(?:\.kts)?$/.test(f)) ? 'gradle' : all.some(f => f.endsWith('pom.xml')) ? 'maven' : exists(path.join(c.repo, 'uv.lock')) ? 'uv' : all.some(f => /(?:^|\/)go\.mod$/.test(f)) ? 'go' : all.some(f => /\.(csproj|sln)$/.test(f)) ? 'dotnet' : languageFound === 'rust' && all.some(f => /(?:^|\/)Cargo\.toml$/.test(f)) ? 'cargo' : exists(path.join(c.repo, 'package.json')) ? 'npm' : languageFound ===
    'python' ? 'pip' : null;
  return {
    harness: c.harness, language: languageFound, buildTool,
    runner: languageFound === 'go' && c.config.goRunner === 'gremlins' ? 'gremlins' : RUNNER[languageFound] || null,
    kotlinTier: languageFound === 'kotlin' ? (c.config .kotlinTier === 'auto' ? (exists(path.join(c.repo, 'arcmutate-licence.txt')) || process.env.ARCMUTATE_LICENCE ? 'A' : 'B') : c.config.kotlinTier) : null
  };
}
export const hookConfig = (agent, c) => runtimeRequire('./install.cjs').hookConfig(agent, c, VERSION);
export const install = (c, agent, scope, remove) => runtimeRequire('./install.cjs').install(c, agent, scope, remove, VERSION);
// SessionStart and doctor text when the install stamp <version>:<scope> is missing or not VERSION, else ''; known: the scope doctor read (ADR-0017).
const rerunNotice = (c, stamp, agent, known) => { const [v, s] = String(stamp ?? '').split(':'), scope = known || s;
  return v === VERSION ? '' : `Hooks are from ${/^\d[\w.+-]*$/.test(v) ? 'mutagate ' + v : 'an older mutagate'}, skill is ${VERSION}: rerun ${cliName(c)} install --agent ${agent}${scope === 'user' ? ' --scope user' : scope ? '' : ' (add --scope user for a user install)'}`; };

async function doctor(c) {
  const dr = runtimeRequire('./doctor.cjs'), step = dr.progress, { command, javaExe, jars, selectGo, tool, toolInstall } = runners(); step('Node 22+ and configuration');
  const checks = [{ name: 'Node 22+', pass: Number(process.versions.node.split('.')[0]) >= 22, hint: 'Install Node 22 or later, or set MUTAGATE_NODE to its path.' }, {
    name: 'configuration', pass: !c.errors.length, hint: c.errors.join('; ')
  }, ...c.unknown.map(note => ({ name: 'configuration', pass: true, warn: true, note }))], // an unknown key warns: doctor still passes (ADR-0028)
    all = files(c.repo, c.config), d = detect(c, all); step('runner detected');
  checks.push({ name: 'runner detected', pass: !!d.runner, hint: !d.runner && all.some(f => languages.watched(f) === 'rust') // rust is not in languages, else a Rust file finds its runner
    ? 'Rust is experimental and opt-in: add "rust" to languages in .mutagate/config.json.' : 'Run doctor inside a supported project.' });
  if (d.runner === 'pitest') { step('JDK and verified PIT jars');
    try {
      await command(javaExe(c.repo), ['-version'], { timeout: 5000 });
      await jars(c);
      checks.push({ name: 'JDK and verified PIT jars', pass: true });
    } catch (e) {
      checks.push({
        name: 'JDK and verified PIT jars', pass: false, hint: e .message
      });
    }
  }
  if (['gomutants', 'gremlins', 'stryker-net'].includes(d.runner)) {
    const opts = { deadline: Date.now() + c.config.runBudgetSec * 1000 }; step('mutation toolchain');
    try {
      if (d.language === 'go') { await command('go', ['version'], opts); const selected = await selectGo(c, opts); d.runner = selected.runner; }
      else {
        const runtimes = await command('dotnet', ['--list-runtimes'], opts);
        if (!/^Microsoft.NETCore.App 10\./m.test(runtimes.output)) throw Error('Install the .NET 10 SDK/runtime.');
        await tool(c, 'dotnet-stryker', toolInstall(c, 'dotnet-stryker'), opts);
      }
      checks.push({ name: d.language === 'go' ? 'Go toolchain and ' + d.runner : '.NET 10 runtime and dotnet-stryker', pass: true });
    } catch (e) { checks.push({ name: 'mutation toolchain', pass: false, hint: e.message }); }
    if (d.language === 'csharp' && c.config.runBudgetSec === DEFAULTS.runBudgetSec) checks.push({ name: '.NET run budget', pass: true, note: 'Cold runs can take 2 to 5 minutes; set runBudgetSec: 600 in .mutagate/config.json.' });
  }
  // Rust is opt-in (ADR-0026): only a config that names it makes doctor ask for cargo.
  if (c.config.languages.includes('rust')) { step('Rust toolchain and cargo-mutants'); checks.push(...await dr.rustChecks(c, runners(), { deadline: Date.now() + c.config.runBudgetSec * 1000 })); }
  step('adapter'); const inst = runtimeRequire('./install.cjs'), found = HARNESSES // each harness in both scopes; pass needs a detected one, any when none is detected
    .flatMap(a => ['project', 'user'].map(s => [a, s, inst.installStamp(c, a, s)])).filter(x => x[2] !== null), detected = inst.agents(c, found.some(([a, s]) => a === 'copilot' && s === 'user') && 'user', true); // a Copilot user install: its dir is a Copilot signal (ADR-0021)
  checks.push({ name: 'adapter installed', pass: found.some(([a]) => !detected.length || detected.includes(a)), hint: 'Run mutagate install --agent <harness>.' },
    ...found.map(([a, s, stamp]) => ({ name: `${a} ${s} install`, pass: true, warn: true, note: rerunNotice(c, stamp, a, s) })).filter(x => x.note),
    ...dr.copilotChecks(c, { inst, cp: copilot(), found, detected, cli: cliName(c) })); step('harness versions');
  const versions = json(path.join(ROOT, 'references/versions.json'), { note: 'Version manifest excluded from skill installation; see README.' }); checks.push(...await dr.harnessChecks(versions)); step('synthetic scoped mutation smoke');
  let smoke, dir;
  try { // in the try: a missing or unwritable temp dir fails the smoke, not doctor
    dir = path.join(fs.realpathSync(os.tmpdir()), 'mutagate-doctor-' + crypto.randomUUID()); // outside the owned cache subtrees: inputFiles must see the probe manifests
    mkdir(dir);
    const put = (f, text) => atomic(path.join(dir, f), text);
    if (d.runner === 'pitest') {
      put('src/main/java/Probe.java', 'public class Probe { public boolean eligible(int n) { return n >= 18; } }');
      put('src/test/java/ProbeTest.java',
        'import org.junit.Test; import static org.junit.Assert.*; public class ProbeTest { @Test public void boundary() { assertFalse(new Probe().eligible(17)); assertTrue(new Probe().eligible(18)); } }'
      );
      if (d.buildTool === 'gradle') {
        put('settings.gradle', "rootProject.name = 'mutagate-doctor'");
        put('build.gradle',
          "plugins { id 'java' }; repositories { mavenCentral() }; dependencies { testImplementation 'junit:junit:4.13.2' }; java { sourceCompatibility = JavaVersion.VERSION_11; targetCompatibility = JavaVersion.VERSION_11 }"
        );
        for (const f of ['gradlew', 'gradlew.bat', 'gradle/wrapper'])
          if (exists(path.join(c.repo, f))) {
            mkdir(path.dirname(path.join(dir, f)));
            fs.cpSync(path.join(c.repo, f), path.join(dir, f), { recursive: true });
          }
      } else put('pom.xml',
        '<project><modelVersion>4.0.0</modelVersion><groupId>mutagate</groupId><artifactId>doctor</artifactId><version>1</version><properties><maven.compiler.release>11</maven.compiler.release></properties><dependencies><dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13.2</version><scope>test</scope></dependency></dependencies></project>'
      );
      smoke = 'src/test/java/ProbeTest.java';
    } else if (['gomutants', 'gremlins'].includes(d.runner)) {
      put('go.mod', 'module probe\n\ngo 1.26\n');
      put('probe.go', 'package probe\nfunc Eligible(n int) bool { return n >= 18 }\n');
      put('probe_test.go', 'package probe\nimport "testing"\nfunc TestBoundary(t *testing.T) { if Eligible(17) || !Eligible(18) { t.Fatal("boundary") } }\n');
      smoke = 'probe_test.go';
    } else if (d.runner === 'stryker-net') {
      if (process.env.MUTAGATE_OFFLINE === '1') throw Error('offline: .NET smoke skipped');
      const props = '<PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>';
      put('Probe/Probe.csproj', `<Project Sdk="Microsoft.NET.Sdk">${props}</Project>`);
      put('Probe/Probe.cs', 'namespace Doctor; public static class Probe { public static bool Eligible(int n) { return n >= 18; } }');
      put('Probe.Tests/Probe.Tests.csproj', `<Project Sdk="Microsoft.NET.Sdk">${props}<PropertyGroup><IsPackable>false</IsPackable><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="${DOTNET_TEST.sdk}"/><PackageReference Include="xunit" Version="${DOTNET_TEST.xunit}"/><PackageReference Include="xunit.runner.visualstudio" Version="${DOTNET_TEST.runner}"/><ProjectReference Include="../Probe/Probe.csproj"/></ItemGroup></Project>`);
      put('Probe.Tests/ProbeTests.cs', 'using Xunit; namespace Doctor; public class ProbeTests { [Fact] public void Boundary() { Assert.False(Probe.Eligible(17)); Assert.True(Probe.Eligible(18)); } }');
      smoke = 'Probe.Tests/ProbeTests.cs';
    } else if (d.runner === 'mutmut') {
      put('probe.py', 'def eligible(n):\n    return n >= 18\n');
      put('test_probe.py', 'from probe import eligible\ndef test_boundary():\n    assert not eligible(17)\n    assert eligible(18)\n');
      smoke = 'test_probe.py';
    } else if (d.runner === 'stryker') {
      const pkg = json(path.join(c.repo, 'package.json')),
        vitest = !!(pkg.dependencies?.vitest || pkg.devDependencies?.vitest);
      put('package.json', JSON.stringify({ ...pkg, type: vitest ? 'module' : 'commonjs' }));
      if (exists(path.join(c.repo, 'node_modules'))) fs.symlinkSync(
        path.join(c.repo, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
      put('probe.js', vitest ? 'export function eligible(n) { return n >= 18; }' : 'exports.eligible = n => n >= 18;');
      put('probe.test.js', (vitest ? "import {test,expect} from 'vitest'; import {eligible} from './probe.js';" :
        "const {eligible} = require('./probe.js');") + "test('boundary',()=>{expect(eligible(17)).toBe(false);expect(eligible(18)).toBe(true);});");
      smoke = 'probe.test.js';
    } else if (d.runner === 'cargo-mutants') { // no crates, so no network and no version pins; [workspace]: a Cargo workspace above the cache root does not take it
      put('probe/Cargo.toml', '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\n'); // in a subdir: cargo-mutants copies the workspace, not state-data
      put('probe/src/lib.rs', 'pub fn eligible(n: i32) -> bool {\n    n >= 18\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn boundary() {\n        assert!(!super::eligible(17));\n        assert!(super::eligible(18));\n    }\n}\n');
      smoke = 'probe/src/lib.rs'; // inline tests: the file is its own test
    }
    if (!smoke) throw Error('no supported runner detected');
    const sc = { ...c, repo: dir, toolRepo: c.repo, data: path.join(dir, 'state-data'), stateFile: path.join(dir, 'state-data/session.json') };
    const resolved = await register(sc, smoke);
    if (resolved.ambiguous) throw Error(resolved.message);
    const result = await runTarget(sc, targetKey(resolved.targets[0]));
    checks.push({
      name: 'synthetic scoped mutation smoke', pass: result?.status === 'pass',
      hint: result?.error || 'Synthetic boundary test did not produce a passing score.'
    });
  } catch (e) { checks.push({ name: 'synthetic scoped mutation smoke', pass: false, hint: e.message }); } finally {
    if (dir) fs.rmSync(dir, {
      recursive: true, force: true
    });
  }
  return { version: VERSION, checks: checks.map(({ hint, ...check }) => check.pass ? check : { ...check, hint }), versions };
}
// One hook call (ADR-0022): argv and the stdin text in, {code, stdout, stderr, deadline?} out; main does only the process I/O. Hooks fail open: exit 0.
export async function runHook(argv, text, env = process.env) {
  const out = [], err = [], done = (code, x) => ({ code, stdout: out.join(''), stderr: err.join(''), ...x });
  let p, c, pf;
  try {
    const args = parseArgs(argv), h = harness();
    pf = h.profiles[h.pick(args, {}, env)]; // malformed JSON: the profile of argv and env
    try {
      p = JSON.parse(text);
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw Error('expected object');
    } catch { if (!pf.quiet) err.push('mutagate: malformed hook JSON\n'); return done(0); } // a native Copilot hook writes no stderr (#35 D12)
    pf = h.profiles[h.pick(args, p, env)];
    let event = args._[1] || p.hook_event_name;
    if (!pf.events.includes(event)) return done(0);
    const raw = p, read = pf.read(p, args); // null: inert
    if (!read) return done(0);
    p = read.p;
    c = context(args, p, env);
    event = args._[1] || p.hook_event_name;
    const start = Date.now();
    if (read.cloud && !c.config.copilotCloud) return done(0); // the cloud agent is inert unless the repo opts in (ADR-0021)
    if (!c.profile.inert && read.record && (args.record || env.MUTAGATE_RECORD === '1')) atomic(path.join(c.root, 'recorded', c.harness,
      `${clean(event).replace(/[^\w-]/g,'_')}-${crypto.randomUUID()}.json`), raw);
    const i = await handleHook(c, p, event, raw), w = c.profile.write(i, event);
    if (i.error) { trace(c, event, { session: null, decision: 'error', error: i.error }); return done(0); } // refused by admit
    out.push(w.stdout); err.push(w.stderr);
    trace(c, event, {
      tool: p.tool_name, file: extractPaths(p), decision: c.profile.inert ? 'inherited' : i.deadline ? 'deadline' : i.block || w.code === 2 ? 'block' : 'allow', exit: w.code, duration_ms: Date.now() - start, error: null, mutate: !!c.args.mutate, delivered: !!(w.stdout || w.stderr),
      ...c.profile.tags(c, p) // a Copilot subagent call names its agent
    });
    return done(w.code, i.deadline && { deadline: true });
  } catch (e) {
    if (!pf) return done(0); // no profile yet: it can be a native Copilot hook, which writes no stderr
    if (c) trace(c, 'hook', { error: clean(e.message), decision: 'error' });
    if (!pf.quiet) err.push('mutagate: ' + clean(e.message) + '\n');
    return done(0);
  }
}
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv),
    cmd = args._[0] || 'help',
    all = 'run <test> [--target <target>] [--sync] [--json], check [--wait seconds] [--json], status [--json], detect, doctor [--json], waive <id> --reason <reason> [--apply (human only)], install|uninstall --agent auto|claude|codex|opencode|pi|copilot [--scope project|user], version',
    usage = 'mutagate: ' + (all.split(', ').find(u => u.split(' ')[0].split('|').includes(cmd)) || all + '. All commands accept --repo.');
  if (args.help || args._.includes('-h')) { console.log(usage); return 0; }
  if (args.version || cmd === 'version') { console.log('mutagate ' + VERSION); return 0; }
  if (cmd === 'hook') {
    let text = '';
    try { text = fs.readFileSync(0, 'utf8'); } catch {} // unreadable stdin reads as malformed JSON
    const r = await runHook(argv, text);
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.deadline) process.stdout.write('', () => process.exit(r.code)); // the Copilot watchdog (ADR-0018): the gate is still running; exit after the output
    return r.code;
  }
  let c;
  try {
    if (cmd === 'prune') { await runtimeRequire('./prune.cjs')(cacheRoot(), { lock, abandoned }); return 0; } // internal, started by schedulePrune
    c = context(args);
    if (SESSION_CMDS.includes(cmd)) trace(c, cmd, { decision: 'cli' }); // traced for the eval checker
    if (cmd === 'worker') {
      c.config = scoreConfig(sessionFacts(c).config || c.config);
      await sleep(3000);
      const key = args.key, marked = args.found;
      for (let n = 0; n < 2; n++) {
        const v = situation(c, key, { r: null }); if (!v) return 0; // only changedAt: no Result read, no Fingerprint
        const delay = Math.min(3000, 3000 - (Date.now() - v.changedAt)); // clock jumps
        if (delay > 0) await sleep(delay);
        const current = situation(c, key);
        if (current?.kind !== 'pending' || marked && !current.discovered) return 0;
        await runTarget(marked ? { ...c, marked: true, settle: () => hasFoundMark(c, key) } : c, key);
      }
      return 0;
    }
    if (cmd === 'detect') { console.log(JSON.stringify(detect(c))); return 0; }
    if (cmd === 'run') {
      // A Copilot shell below the Git top (context): a test path relative to cwd, else relative to the Git top as mutagate prints it.
      const cwd = !args.repo && args._[1] && fs.realpathSync('.'), rel = cwd && cwd !== c.repo && slash(path.relative(c.repo, path.resolve(cwd, args._[1]))), test = rel && fs.existsSync(path.join(c.repo, rel)) ? rel : args._[1];
      const r = await register(c, test, args.target);
      if (r.disabled) { console.log(args.json ? JSON.stringify({ status: 'disabled', message: r.message }) : r.message); return 0; }
      if (r.ambiguous) {
        console.log(args.json ? JSON.stringify(r) : r.message);
        return 1;
      }
      if (!args.sync) {
        r.targets.forEach(t => schedule(c, targetKey(t)));
        console.log(args.json ? JSON.stringify({ status: 'scheduled', targets: r.targets.map(t => t.target) }) :
          'mutagate: scoped mutation run scheduled. Use mutagate check --wait 120.');
        return 0;
      }
      let code = 0;
      const results = [];
      for (const t of r.targets) {
        const key = targetKey(t), v = verdict(c, key, t, await runTarget(c, key));
        if (v.result) await reached(c, key, v.result, ['below', 'error'].includes(v.result.status) && report(v.result, c.config), true); // printed below, like check
        results.push(v.result || { target: t.target, status: 'pending', message: pendingText(c, t) }); // not a Result
        if (!t.secondary || c.config.gateSecondaries) code = exitCode(code, v);
      }
      console.log(args.json ? JSON.stringify(results.length === 1 ? results[0] : results) :
        joinReports(results.map(r => r.status === 'pending' ? r.message : report(r, c.config))));
      return code;
    }
    if (cmd === 'check') {
      if (args.wait !== undefined && (!Number.isFinite(Number(args.wait)) || Number(args.wait) < 0)) throw usageError('--wait must be a nonnegative number');
      const g = await rootGate(c, { wait: args.wait === undefined ? undefined : Number(args.wait) }), notes = [...c.errors, ...c.unknown].map(u => 'mutagate: ' + u); // a config problem is in the report, not in the exit code (ADR-0028)
      if (notes.length) Object.assign(g, { report: [...notes, g.report].join('\n'), warnings: [...notes, ...g.warnings] });
      console.log(args.json ? JSON.stringify(g) : g.report);
      return g.code;
    }
    if (cmd === 'status') {
      console.log(status(c, args.json));
      return 0;
    }
    if (cmd === 'waive') {
      const id = args._[1], missing = [!/^[a-f0-9]{40}$/.test(id || '') && 'a survivor id (40 hex characters taken from the survivor report)',
        !(typeof args.reason === 'string' && args.reason.trim()) && '--reason <reason>'].filter(Boolean);
      if (missing.length) throw usageError('waive requires ' + missing.join(' and '));
      if (args.apply && c.agentSession && !c.config.allowAgentWaivers) throw usageError('--apply is for humans; propose the waiver and let a person apply it or edit .mutagate/waivers.json');
      let found, stale;
      for (const [key, t] of Object.entries(state(c).targets)) {
        const r = loadResult(c, key,
          t);
        if (!r) stale = true;
        if (r && [...r.survivors, ...r.outside_scope_survivors || []].some(m => m.id === id)) found = t;
      }
      if (!found) throw usageError(stale ? `survivor not found in fresh results; targets are being re-scored after an edit, run ${cliName(c)} check --wait 120 first` : 'survivor not found in fresh session results');
      const waiver = {
        id, target: found.target, reason: String(args.reason), by: os.userInfo().username, at: new Date().toISOString()
      };
      if (args.apply) {
        const p = path.join(c.repo, '.mutagate/waivers.json'),
          w = json(p, { schema: 1, waivers: [] });
        w.waivers = [...w.waivers.filter(x => x.id !== id), waiver];
        atomic(p, w);
      }
      console.log(JSON.stringify(waiver, null, 2));
      return 0;
    }
    if (cmd === 'install' || cmd === 'uninstall') {
      const selected = !args.agent || args.agent === 'auto' ? runtimeRequire('./install.cjs').agents(c, args.scope) : [args.agent];
      const script = path.join(HERE, process.platform === 'win32' ? 'mutagate.cmd' : 'mutagate'), repoArg = args.repo ? ' --repo ' + c.repo : '';
      if (!selected.length) { console.error([`no harness detected in ${c.repo}; run one of:`, ...HARNESSES.map(a => `${script} ${cmd} --agent ${a}${repoArg}`)].join('\n')); return 2; }
      for (const a of selected) console.log(install(c, a, args.scope || 'project', cmd === 'uninstall'));
      if (cmd === 'install') console.log(`Next: run ${script} doctor${repoArg}, then restart your agent so it loads the hooks.${selected.includes('codex') ? ' In Codex, open /hooks and trust mutagate.' : ''}`);
      return 0;
    }
    if (cmd === 'doctor') {
      const d = await doctor(c), dr = runtimeRequire('./doctor.cjs');
      console.log(args.json ? JSON.stringify(d) : dr.render(d));
      return dr.code(d);
    }
    console.log(usage);
    return cmd === 'help' ? 0 : 2;
  } catch (e) { // Usage errors (e.usage) exit 2 and are not traced as errors.
    if (c && !e.usage) trace(c, cmd, { error: clean(e.message), decision: 'error' });
    console.error('mutagate: ' + clean(e.message));
    return e.usage ? 2 : 3;
  }
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
