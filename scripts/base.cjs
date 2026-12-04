'use strict';
// The session base (ADR-0029): the HEAD commit and the dirty files of the repo when the session starts, and the files that changed
// since then. Paths are relative to repo, with '/', also when repo is below the Git top. No I/O at load.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), { spawnSync } = require('node:child_process');

const CAP = 1000; // dirty files that a base keeps
const git = (repo, args, input) => spawnSync('git', ['--no-optional-locks', ...args], { cwd: repo, encoding: 'utf8', maxBuffer: 2 ** 28, timeout: 10000, input });
const out = (repo, args) => { const r = git(repo, args);
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.error?.message || String(r.stderr).trim().split('\n')[0] || `exit ${r.status}`}`);
  return r.stdout; };
const list = text => text.split('\0').filter(f => f && !f.endsWith('/')); // a nested repo is listed as 'dir/'
const sha1 = file => { try { return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex'); } catch { return null; } };

// The HEAD commit (null with no commit) and the files that differ from it or that Git does not track and does not ignore, or null outside
// Git. Porcelain paths are relative to the Git top; the pathspec '.' keeps those below repo and the prefix is cut off.
function snapshot(repo) {
  const pre = git(repo, ['rev-parse', '--show-prefix']);
  if (pre.error || pre.status !== 0) return null;
  const prefix = pre.stdout.trim(), entries = out(repo, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--no-renames', '--ignore-submodules=all', '--', '.']).split('\0');
  let head = null; const files = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i], skip = { 1: 8, 2: 9, u: 10, '?': 1 }[e[0]];
    if (e.startsWith('# branch.oid ')) { const oid = e.slice(13); head = oid === '(initial)' ? null : oid; continue; }
    if (skip === undefined || e[1] !== ' ') continue;
    const f = e.split(' ').slice(skip).join(' ');
    if (e[0] === '2') i++; // the original path of a rename (not with --no-renames)
    if (f.startsWith(prefix) && !f.endsWith('/')) files.push(f.slice(prefix.length));
  }
  return { head, files: files.sort() };
}

// The base of a session file, or null when there is none. Throws on a file that is not a base.
function load(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const b = JSON.parse(text);
  if (!b || typeof b.dirty !== 'object' || !['all', 'tests', 'none'].includes(b.scope) || !(b.head === null || typeof b.head === 'string')) throw new Error(`${file} is not a session base`);
  return b;
}

// Writes the base of the session to file once: when file exists, it is kept and returned (resume, compact). Null outside Git.
// keep(path): a file that can carry tests. With no commit (every file is new) or more than CAP dirty files, the base keeps only the dirty
// files that keep accepts (scope 'tests'); with more than CAP of those, none (scope 'none'). Each kept file has the SHA-1 of its bytes,
// null when it cannot be read (deleted).
function record(repo, file, keep = () => true) {
  const old = load(file);
  if (old) return { base: old, created: false };
  const s = snapshot(repo);
  if (!s) return null;
  let scope = 'all', kept = s.files;
  if (!s.head || kept.length > CAP) { scope = 'tests'; kept = kept.filter(f => keep(f)); }
  if (kept.length > CAP) { scope = 'none'; kept = []; }
  const base = { schema: 1, head: s.head, scope, dirty: Object.fromEntries(kept.map(f => [f, sha1(path.join(repo, f))])) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(base));
  try { // the file appears whole and once: a hard link fails when another call wrote it first; with no hard links, rename over nothing
    try { fs.linkSync(tmp, file); } catch (e) { if (e.code === 'EEXIST') return { base: load(file), created: false }; if (fs.existsSync(file)) return { base: load(file), created: false }; fs.renameSync(tmp, file); }
  } finally { fs.rmSync(tmp, { force: true }); }
  return { base, created: true };
}

// The reference R: the base commit when it is an ancestor of HEAD, else HEAD (a rebase or a branch switch). The empty tree when the base
// has no commit (every file is new in the session, also one committed since) or HEAD has none.
function reference(repo, base) {
  if (base.head && git(repo, ['merge-base', '--is-ancestor', base.head, 'HEAD']).status === 0) return base.head;
  const head = base.head && git(repo, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  if (head?.status === 0 && head.stdout.trim()) return head.stdout.trim();
  const r = git(repo, ['hash-object', '-t', 'tree', '--stdin'], '');
  if (r.status !== 0) throw new Error('git hash-object failed');
  return r.stdout.trim();
}

// The files changed in the session that exist now: the files that differ from R and the untracked files. A file that was dirty at the
// base counts only when its SHA-1 changed. unsure: changed files that the base cannot compare (a file that it did not keep, as scope says).
function changed(repo, base, keep = () => true) {
  const ref = reference(repo, base), files = [], unsure = [];
  const all = new Set([...list(out(repo, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=all', '--diff-filter=d', '--relative', ref, '--'])),
    ...list(out(repo, ['ls-files', '-z', '-o', '--exclude-standard']))]);
  for (const f of [...all].sort()) {
    if (Object.hasOwn(base.dirty, f)) { if (sha1(path.join(repo, f)) !== base.dirty[f]) files.push(f); }
    else if (base.scope === 'all' || base.scope === 'tests' && keep(f)) files.push(f);
    else unsure.push(f);
  }
  return { ref, files, unsure };
}

module.exports = { CAP, snapshot, load, record, reference, changed };
