'use strict';
// The session base (ADR-0029): the HEAD commit and the dirty files of the repo when the session starts, and the files that changed
// since then. Paths are relative to repo, with '/', also when repo is below the Git top. No I/O at load.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), { spawnSync } = require('node:child_process');

const CAP = 1000, BIG = 10 * 2 ** 20; // dirty files that a base keeps; a file over BIG bytes gets no SHA-1
// Each Git call has 3 s: a hung Git (a lock, a slow disk) costs SessionStart and Stop at most that much. A call that Git did not finish (a
// timeout, no git) throws with its code (ETIMEDOUT, ENOENT), so the caller fails open and traces it (ADR-0029 D3); an exit status other
// than 0 is an answer. core.fileMode=false: a mode-only change (chmod +x) is no change; LC_ALL=C: messages that snapshot can read.
const git = (repo, args, input) => { const r = spawnSync('git', ['--no-optional-locks', '-c', 'core.fileMode=false', ...args], { cwd: repo, encoding: 'utf8', maxBuffer: 2 ** 28, timeout: 3000, input, env: { ...process.env, LC_ALL: 'C' } });
  if (r.error) throw Object.assign(new Error(`git ${args[0]} failed: ${r.error.code === 'ETIMEDOUT' ? 'no answer in 3 s' : r.error.message}`), { code: r.error.code });
  return r; };
const out = (repo, args, input) => { const r = git(repo, args, input);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${String(r.stderr).trim().split('\n')[0] || `exit ${r.status}`}`);
  return r.stdout; };
const list = text => text.split('\0').filter(f => f && !f.endsWith('/')); // a nested repo is listed as 'dir/'
// null for a file that cannot be read (deleted), that is no regular file (a FIFO or a device, also behind a symlink: a read would not end) or that is over BIG bytes, which is not read: two nulls are equal, so such a file does not count.
const sha1 = file => { try { const st = fs.statSync(file); return !st.isFile() || st.size > BIG ? null : crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex'); } catch { return null; } };

// The HEAD commit (null with no commit) and the files that differ from it or that Git does not track and does not ignore, or null outside
// Git (also with no git). Another failure of Git (dubious ownership, a broken repo) throws. Porcelain paths are relative to the Git top; the
// pathspec '.' keeps those below repo and the prefix is cut off.
function snapshot(repo) {
  let pre; try { pre = git(repo, ['rev-parse', '--show-prefix']); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (pre.status !== 0 && /not a git repository/i.test(pre.stderr)) return null;
  if (pre.status !== 0) throw new Error(`git rev-parse failed: ${String(pre.stderr).trim().split('\n')[0] || `exit ${pre.status}`}`);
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
  if (!b || b.schema !== 1 || typeof b.dirty !== 'object' || !['all', 'tests', 'none'].includes(b.scope) || !(b.head === null || typeof b.head === 'string')) throw new Error(`${file} is not a session base`);
  return b;
}

// Writes the base of the session to file once: when file exists, it is kept and returned (resume, compact). Null outside Git.
// keep(path): a file that can carry tests. With no commit (every file is new) or more than CAP dirty files, the base keeps only the dirty
// files that keep accepts (scope 'tests'); with more than CAP of those, none (scope 'none'). Each kept file has the SHA-1 of its bytes,
// null when it cannot be read (deleted) or is over BIG bytes.
function record(repo, file, keep = () => true, { early } = {}) {
  const old = load(file);
  if (old) return { base: old, created: false };
  const s = snapshot(repo);
  if (!s) return null;
  let scope = 'all', kept = s.files;
  if (!s.head || kept.length > CAP) { scope = 'tests'; kept = kept.filter(f => keep(f)); }
  if (kept.length > CAP) { scope = 'none'; kept = []; }
  const base = { schema: 1, head: s.head, scope, dirty: Object.fromEntries(kept.map(f => [f, sha1(path.join(repo, f))])) };
  if (typeof early === 'boolean') base.early = early; // ADR-0033: true only at the first SessionStart; absent is unknown, never upgraded on resume
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(base), { mode: 0o600 });
  try { // the file appears whole and once: a hard link fails when another call wrote it first; with no hard links, rename over nothing
    try { fs.linkSync(tmp, file); } catch (e) { if (e.code === 'EEXIST') return { base: load(file), created: false }; if (fs.existsSync(file)) return { base: load(file), created: false }; fs.renameSync(tmp, file); }
  } finally { fs.rmSync(tmp, { force: true }); }
  return { base, created: true };
}

// The reference R: the base commit when it is an ancestor of HEAD, else HEAD (a rebase, a reset, a switch back). The empty tree when the
// base has no commit (every file is new in the session, also one committed since) or HEAD has none. moved: the base commit when it is not
// R and Git still has it.
function refs(repo, base) {
  if (base.head && git(repo, ['merge-base', '--is-ancestor', base.head, 'HEAD']).status === 0) return { ref: base.head, moved: null };
  const moved = base.head && git(repo, ['rev-parse', '--verify', '-q', `${base.head}^{commit}`]).status === 0 ? base.head : null;
  const head = base.head && git(repo, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  return { ref: head?.status === 0 && head.stdout.trim() || out(repo, ['hash-object', '-t', 'tree', '--stdin'], '').trim(), moved };
}
const reference = (repo, base) => refs(repo, base).ref;

// The files that differ from commit, of those in files (the tracked ones changed against R and the untracked ones). A file that the
// commit has and that Git does not track now (git reset --mixed) counts only when its blob changed.
function differ(repo, commit, files, untracked) {
  const e = out(repo, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=all', '--relative', commit, '--']).split('\0'), status = new Map();
  for (let i = 0; i + 1 < e.length; i += 2) status.set(e[i + 1], e[i]);
  const keep = new Set(files.filter(f => status.has(f) ? status.get(f) !== 'D' : untracked.has(f))), was = files.filter(f => status.get(f) === 'D' && untracked.has(f));
  if (was.length) {
    const blob = new Map(out(repo, ['ls-tree', '-r', '-z', commit, '--', '.']).split('\0').filter(Boolean).map(l => [l.slice(l.indexOf('\t') + 1), l.split(' ')[2].split('\t')[0]]));
    const now = out(repo, ['hash-object', '--stdin-paths'], was.map(f => path.join(repo, f)).join('\n') + '\n').trim().split('\n');
    was.forEach((f, i) => { if (blob.get(f) !== now[i]) keep.add(f); });
  }
  return keep;
}

// The files changed in the session that exist now: the files that differ from R and the untracked files; when R is not the base commit
// (moved), only those that also differ from it. A file that was dirty at the base counts only when its SHA-1 changed. unsure: changed files
// that the base cannot compare (a file that it did not keep, as scope says), and the dirty ones that keep rejects, which are not read.
function changed(repo, base, keep = () => true) {
  const { ref, moved } = refs(repo, base), files = [], unsure = [], untracked = new Set(list(out(repo, ['ls-files', '-z', '-o', '--exclude-standard'])));
  let all = [...new Set([...list(out(repo, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=all', '--diff-filter=d', '--relative', ref, '--'])), ...untracked])].sort();
  if (moved && all.length) { const d = differ(repo, moved, all, untracked); all = all.filter(f => d.has(f)); }
  for (const f of all) {
    if (Object.hasOwn(base.dirty, f) && keep(f)) { if (sha1(path.join(repo, f)) !== base.dirty[f]) files.push(f); }
    else if (Object.hasOwn(base.dirty, f)) unsure.push(f);
    else if (base.scope === 'all' || base.scope === 'tests' && keep(f)) files.push(f);
    else unsure.push(f);
  }
  return { ref, files, unsure };
}

module.exports = { CAP, BIG, snapshot, load, record, reference, changed };
