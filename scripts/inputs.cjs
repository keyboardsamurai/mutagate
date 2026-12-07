const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { glob } = require('./glob.cjs');

// Names both walks skip: tool output, then editor, OS and coverage noise.
const ignored = new Set(['node_modules', 'venv', 'build', 'target', 'state-data', '__pycache__', 'mutants', 'StrykerOutput', 'TestResults', 'htmlcov', 'test-results', 'mutants.out', 'mutants.out.old', '.DS_Store', 'Thumbs.db']);
const noise = /^\.coverage(?:\..+)?$|\.sw[po]$|~$/, unreadable = new Set(['EACCES', 'EPERM', 'ENOENT', 'ELOOP', 'ENOTDIR']);
const manifests = ['build.gradle', 'build.gradle.kts', 'pom.xml', 'pyproject.toml', 'setup.cfg', 'package.json', 'go.mod'];
// Cargo files count only for a Rust Target: a crate in a fixture directory stays an input of a Python or Go Target.
const cargoManifests = [...manifests, 'Cargo.toml'], cargoLocks = ['Cargo.lock', 'rust-toolchain', 'rust-toolchain.toml', '.cargo/config.toml', '.cargo/mutants.toml'];
const digestCache = new Map();
const digest = value => crypto.createHash('sha1').update(value).digest('hex');
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
// A file or directory mutagate cannot read counts as empty: '' here, no entries in dirEntries, a fixed digest in fileDigest.
// Also '' for a file that is no regular file: a read of a FIFO or a device does not end (O_NONBLOCK: the open of a FIFO does not wait for a writer).
const read = file => { let fd; try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0)); return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd, 'utf8') : ''; }
  catch (e) { if (unreadable.has(e.code)) return ''; throw e; } finally { if (fd !== undefined) fs.closeSync(fd); } };

// The stat values that change when a file changes; fileDigest and the loadResult memo compare them.
const statKey = file => { const s = fs.statSync(file, { bigint: true }); return `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}`; };
// The stat keys of files, one string: runTarget takes it before the first and after the second fingerprint of an attempt and publishes
// only when it is the same, so a write in between stops the publish also when it restores the bytes (an edit and its undo).
// Ceiling: a filesystem whose timestamps are too coarse to see the edit and its undo, and a tool that restores mtime and ctime.
const stamp = files => files.map(file => { try { return statKey(file); } catch (e) { if (unreadable.has(e.code)) return 'unreadable'; throw e; } }).join('\n');
function fileDigest(file) {
  try {
    const key = statKey(file), previous = digestCache.get(file);
    if (previous?.key === key) return previous.digest;
    const entry = { key, digest: digest(fs.readFileSync(file)) };
    digestCache.set(file, entry);
    return entry.digest;
  } catch (e) { if (unreadable.has(e.code)) return 'unreadable'; throw e; }
}

const scanned = name => !ignored.has(name) && !noise.test(name);
// .NET build output, dropped beside a .csproj.
const dotnetOutput = name => name === 'bin' || name === 'obj';
// Directory entries for the files() and inputFiles walks, without ignored and noise names or, beside a .csproj, bin and obj;
// none for an unreadable dir or, below the walk root, a venv (pyvenv.cfg).
function dirEntries(dir, root = false) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (unreadable.has(e.code)) return []; throw e; }
  entries = !root && entries.some(e => e.name === 'pyvenv.cfg') ? [] : entries.filter(e => scanned(e.name));
  return entries.some(e => e.isFile() && e.name.endsWith('.csproj')) ? entries.filter(e => !(e.isDirectory() && dotnetOutput(e.name))) : entries;
}

// The files Git lists below repo (tracked and unignored untracked), or null outside Git or when it lists none (repo inside an
// ignored directory). Deleted tracked files, tracked symlinks, submodules and nested repositories are left out.
function gitFiles(repo) {
  // Outside Git, avoid a failed child process on every Registration and spawned handler. Git keeps control of any environment
  // override, .git entry (directory, gitfile or link), possible bare repo (HEAD), or probe error. Do not cache a negative: git init can follow.
  // Walk the path Git walks: the OS final path, which on Windows also resolves subst and mapped drives (the JS realpath keeps them).
  if (!Object.keys(process.env).some(k => /^GIT_/i.test(k))) try {
    for (let dir = fs.realpathSync.native(repo); ; dir = path.dirname(dir)) {
      if (fs.lstatSync(path.join(dir, '.git'), {throwIfNoEntry: false}) || fs.lstatSync(path.join(dir, 'HEAD'), {throwIfNoEntry: false})) break;
      if (dir === path.dirname(dir)) return null;
    }
  } catch {} // Let Git handle a path that could not be resolved.
  const git = spawnSync('git', ['ls-files', '-z', '-s', '-t', '-c', '-o', '--exclude-standard'], { cwd: repo, encoding: 'utf8', maxBuffer: 2 ** 28, timeout: 10000 });
  if (git.error || git.status !== 0 || !git.stdout) return null;
  const found = new Set();
  for (const entry of git.stdout.split('\0')) {
    const file = entry[0] === '?' ? entry.slice(2) : entry.slice(entry.indexOf('\t') + 1);
    // A deleted tracked file stays in the index until staged; existsSync drops it at less cost than ls-files -d.
    if (entry[0] === '?' ? !file.endsWith('/') : entry && !/^. 1[26]0000 /.test(entry) && fs.existsSync(path.join(repo, file))) found.add(file);
  }
  return [...found];
}

// Files for detect, registration and resolution: in a Git repo the files Git lists (ADR-0016), else a walk. Both drop ignored and
// noise names, hidden names, dist, venvs below the root, bin and obj beside a .csproj, exclude globs and symlinks (Git: tracked ones only).
function files(repo, exclude) {
  const kept = (relative, name) => !name.startsWith('.') && name !== 'dist' && !exclude.some(g => glob(g).test(relative));
  const listed = gitFiles(repo);
  if (listed) {
    const venvs = new Set(), dotnets = new Set(), dirs = new Map([['.', true]]);
    for (const f of listed) if (f.endsWith('/pyvenv.cfg')) venvs.add(path.posix.dirname(f)); else if (f.endsWith('.csproj')) dotnets.add(path.posix.dirname(f));
    const dirKept = d => {
      if (!dirs.has(d)) { const parent = path.posix.dirname(d), name = path.posix.basename(d); dirs.set(d, dirKept(parent) && !venvs.has(d) && scanned(name) && !(dotnets.has(parent) && dotnetOutput(name)) && kept(d, name)); }
      return dirs.get(d);
    };
    return listed.filter(f => { const name = path.posix.basename(f); return dirKept(path.posix.dirname(f)) && scanned(name) && kept(f, name); });
  }
  const out = [];
  function visit(dir) {
    const entries = dirEntries(dir, dir === repo);
    for (const e of entries) {
      const p = path.join(dir, e.name), relative = path.relative(repo, p).split(path.sep).join('/');
      if (e.isSymbolicLink() || !kept(relative, e.name)) continue;
      if (e.isDirectory()) visit(p);
      else out.push(relative);
    }
  }
  visit(repo);
  return out;
}
// Go byte escapes can span a UTF-8 character. Decode the bytes together before resolving the path.
function goPath(token) {
  if (token.startsWith('`')) return token.length > 1 && token.endsWith('`') ? token.slice(1,-1).replaceAll('\r','') : undefined;
  if (!token.startsWith('"')) return token;
  if (token.length < 2 || !token.endsWith('"')) return;
  const escapes = { a:'\x07', b:'\b', f:'\f', n:'\n', r:'\r', t:'\t', v:'\v', '"':'"', '\\':'\\' };
  try {
    const encoded = token.slice(1,-1).replace(/[^\\]+|\\(?:x[\da-fA-F]{2}|[0-7]{3}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)?/gu, part => {
      if (part[0] !== '\\') return encodeURIComponent(part);
      const e = part.slice(1);
      if (Object.hasOwn(escapes,e)) return encodeURIComponent(escapes[e]);
      if (/^[uU]/.test(e) && e.length > 1) return encodeURIComponent(String.fromCodePoint(parseInt(e.slice(1),16)));
      const byte = e.length === 3 ? (e[0] === 'x' ? parseInt(e.slice(1),16) : parseInt(e,8)) : NaN;
      if (!(byte <= 255)) throw Error('invalid Go escape');
      return '%' + byte.toString(16).padStart(2,'0');
    });
    return decodeURIComponent(encoded);
  } catch { return undefined; }
}
// Scope to the owning projects and their declared local dependencies. Resources
// underneath a selected project are inputs too; documentation and run output are not.
function inputFiles(c, t) {
  const rust = t.language === 'rust', names = rust ? cargoManifests : manifests;
  const ts = t.language === 'typescript', goModule = t.language === 'go';
  const real = file => {
    try { const p = !file.includes('\0') && inside(c.repo, file) && fs.realpathSync(file); return p && inside(c.repo, p) && p; }
    catch (e) { if (!unreadable.has(e.code)) throw e; }
  };
  const manifestPath = file => fs.existsSync(file) && real(file);
  const manifestText = file => { const p = manifestPath(file); return p ? read(p) : ''; };
  const hasManifest = dir => names.some(name => manifestPath(path.join(dir, name))) ||
    dirEntries(dir, true).some(e => /\.(cs|fs)proj$/.test(e.name) && manifestPath(path.join(dir, e.name)));
  function projectRoot(file) {
    for (let dir = path.dirname(path.resolve(c.repo, file)); inside(c.repo, dir); dir = path.dirname(dir)) {
      if (hasManifest(dir)) return dir;
      if (dir === c.repo) break;
    }
    return c.repo;
  }
  const selected = new Set(t.module !== undefined && (t.module || ['java', 'kotlin'].includes(t.language)) ? [path.resolve(c.repo, t.module || '.')] : []);
  for (const file of [t.file, ...(t.tests || [])].filter(Boolean)) selected.add(projectRoot(file));
  for (const root of c.config.mainRoots) {
    const directory = path.resolve(c.repo, root);
    if (inside(c.repo, directory)) selected.add(directory);
  }
  // Only dependency discovery skips node_modules (installed packages); a mainRoots entry there stays selected.
  const select = (dir, rel, manifest) => {
    const p = real(path.resolve(dir, rel));
    if (p && !path.relative(c.repo, p).split(path.sep).includes('node_modules') && manifestPath(path.join(p, manifest))) selected.add(p);
  };
  // An undecodable local path can name any module in the repo. Follow the normal directory exclusions.
  let scannedGo = false;
  function selectGoModules(dir) {
    if (manifestPath(path.join(dir,'go.mod'))) selected.add(dir);
    for (const e of dirEntries(dir)) if (e.isDirectory() && e.name !== '.git') {
      const child = path.join(dir,e.name);
      if (child !== c.root && !c.config.exclude.some(pattern => glob(pattern).test(path.relative(c.repo,child).split(path.sep).join('/')))) selectGoModules(child);
    }
  }
  const parsed = new Set();
  function goDirs(dir, name) {
    const file = path.join(dir, name);
    if (parsed.has(file)) return; parsed.add(file);
    let block;
    for (const line of manifestText(file).split('\n')) {
      const tokens = line.match(/"(?:\\[^\n]|[^"\\])*(?:"|\\?$)|`[^`]*(?:`|$)|\/\/[^\n]*|[()]|(?:[^\s()"/`]|\/(?!\/))+/gu) || [];
      if (tokens.at(-1)?.startsWith('//')) tokens.pop();
      if (!tokens.length) continue;
      if (tokens[0] === ')') { block = undefined; continue; }
      const directive = block || tokens.shift();
      if (tokens[0] === '(') { block = tokens[1] === ')' ? undefined : directive; continue; }
      const value = directive === 'use' ? tokens[0] : directive === 'replace' && tokens.at(-2) === '=>' && tokens.at(-1);
      if (value) {
        const rel = goPath(value);
        if (rel !== undefined) select(dir, rel, 'go.mod');
        else if (!scannedGo) { scannedGo = true; selectGoModules(c.repo); }
      }
    }
  }
  if (!selected.size) selected.add(c.repo);
  for (const dir of selected) {
    if (!manifestPath(dir)) { selected.delete(dir); continue; }
    if (goModule) goDirs(dir, 'go.mod');
    let pkg;
    if (ts) try { pkg = JSON.parse(manifestText(path.join(dir, 'package.json')) || '{}'); } catch { /* incomplete package.json */ }
    const deps = pkg ? Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }) : [];
    if (rust || goModule || deps.length) for (let parent = dir; inside(c.repo, parent); parent = path.dirname(parent)) {
      if (rust) for (const m of manifestText(path.join(parent, 'Cargo.toml')).matchAll(/\bpath\s*=\s*["']([^"']+)["']/g)) select(parent, m[1], 'Cargo.toml');
      if (goModule) goDirs(parent, 'go.work');
      for (const dep of deps) if (/^(?:@[^/\\]+\/)?[^/\\.][^/\\]*$/.test(dep)) select(parent, path.join('node_modules', dep), 'package.json');
      if (parent === c.repo) break;
    }
    for (const name of fs.readdirSync(dir).filter(f => f.endsWith('.csproj'))) {
      for (const match of manifestText(path.join(dir, name)).matchAll(/<ProjectReference\b[^>]*\bInclude\s*=\s*['"]([^'"]+)['"]/g)) {
        const project = path.resolve(dir, match[1].replaceAll('\\', '/'));
        if (inside(c.repo, project) && fs.existsSync(project) && inside(c.repo, fs.realpathSync(project))) selected.add(path.dirname(fs.realpathSync(project)));
      }
    }
    const build = manifestText(path.join(dir, 'build.gradle')) + manifestText(path.join(dir, 'build.gradle.kts'));
    for (const match of build.matchAll(/project\s*\(\s*(?:path\s*[:=]\s*)?['"]:([^'"]+)['"]/g)) {
      const dependency = path.resolve(c.repo, match[1].replaceAll(':', '/'));
      if (inside(c.repo, dependency) && fs.existsSync(dependency)) selected.add(dependency);
    }
    // Maven reactor dependencies are matched by artifact id, not directory name.
    const pom = manifestText(path.join(dir, 'pom.xml'));
    const rootPom = manifestText(path.join(c.repo, 'pom.xml'));
    for (const match of rootPom.matchAll(/<module>\s*([^<]+)\s*<\/module>/g)) {
      const dependency = path.resolve(c.repo, match[1].trim());
      if (!inside(c.repo, dependency)) continue;
      const candidate = manifestText(path.join(dependency, 'pom.xml')).replace(/<parent>[\s\S]*?<\/parent>/g, '');
      const artifact = candidate.match(/<artifactId>([^<]+)<\/artifactId>/)?.[1];
      if (artifact && [...pom.matchAll(/<dependency>[\s\S]*?<artifactId>([^<]+)<\/artifactId>[\s\S]*?<\/dependency>/g)].some(m => m[1] === artifact)) selected.add(dependency);
    }
  }
  const found = new Set();
  const owned = ['repos', 'jars', 'recorded', 'tools'].map(name => path.resolve(c.root, name));
  function visit(dir, project, go = manifestPath(path.join(project, 'go.mod'))) {
    const root = dir === project, entries = dirEntries(dir, root);
    for (const entry of entries) {
      if (go && root && (entry.isDirectory() ? entry.name === 'bin' : entry.name.endsWith('.out'))) continue;
      const file = path.join(dir, entry.name);
      // Go build output: go build -o, go test -c and extensionless executables from go build ./cmd/x.
      if (go && entry.isFile() && (/\.(?:test|exe)$/.test(entry.name) || !entry.name.includes('.') && fs.statSync(file).mode & 0o111)) continue;
      if (entry.isDirectory() && entry.name.startsWith('.') && !['.mvn', '.config', ...rust ? ['.cargo'] : []].includes(entry.name) || owned.some(root => inside(root, file))) continue;
      const relative = path.relative(c.repo, file).split(path.sep).join('/');
      if (c.config.exclude.some(pattern => glob(pattern).test(relative))) continue;
      if (entry.isSymbolicLink()) {
        if ((names.includes(entry.name) || entry.name === 'go.work' || /^tsconfig(?:\..+)?\.json$/.test(entry.name)) && manifestPath(file) && fs.statSync(file).isFile()) found.add(file);
        continue;
      }
      if (entry.isDirectory()) {
        if (file !== project && hasManifest(file) && !selected.has(file)) continue;
        if (['docs', 'reports', 'coverage', 'dist'].includes(entry.name)) continue;
        visit(file, project, go);
      } else if (!/\.(?:md|log|tmp)$/.test(entry.name)) found.add(file);
    }
  }
  for (const dir of selected) {
    visit(dir, dir);
    let parent = path.dirname(dir);
    while (inside(c.repo, parent)) {
      for (const name of [...names, 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'gradlew', 'gradlew.bat', 'uv.lock', 'package-lock.json', 'go.sum', 'go.work', 'go.work.sum', 'global.json', 'Directory.Build.props', 'Directory.Build.targets', 'Directory.Packages.props', 'nuget.config', 'NuGet.Config', ...rust ? cargoLocks : [], ...fs.readdirSync(parent).filter(f => /\.slnx?$/.test(f))]) {
        const file = path.join(parent, name);
        if (manifestPath(file)) found.add(file);
      }
      for (const name of ['gradle', 'buildSrc', '.mvn']) { const p = manifestPath(path.join(parent, name)); if (p) visit(p, parent); }
      if (parent === c.repo) break;
      parent = path.dirname(parent);
    }
  }
  if (ts) {
    for (const name of ['jest.config.cjs', 'jest.config.js', 'jest.config.json', 'vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vite.config.ts', 'vite.config.js']) {
      const file = real(path.join(c.repo, name)); if (file && fs.statSync(file).isFile()) found.add(file);
    }
    const configs = new Set([...found].filter(f => /^tsconfig(?:\..+)?\.json$/.test(path.basename(f))));
    for (const cfg of configs) for (const ext of manifestText(cfg).matchAll(/"extends"\s*:\s*("[^"]+"|\[[^\]]*\])/g)) {
      for (const m of ext[1].matchAll(/"(\.{1,2}\/[^"]+)"/g)) {
        const base = path.resolve(path.dirname(cfg), m[1]), file = real(base) || real(base + '.json');
        if (file && fs.statSync(file).isFile()) { configs.add(file); found.add(file); }
      }
    }
  }
  for (const file of [t.file, ...(t.tests || [])].filter(Boolean)) {
    const absolute = path.resolve(c.repo, file);
    if (manifestPath(absolute)) found.add(absolute);
  }
  return [...found].sort().map(file => path.relative(c.repo, file).split(path.sep).join('/'));
}

exports.files = files;
exports.inputFiles = inputFiles;
exports.fileDigest = fileDigest;
exports.statKey = statKey;
exports.stamp = stamp;
exports.read = read;
exports.unreadable = unreadable;
