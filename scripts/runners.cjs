'use strict';
// Runners drive the mutation engines and give a Runner outcome (ADR-0030): the tool's mutants, or an error made by fail; lazy, off the hook
// path. mutagate.mjs injects the engine helpers.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), { spawn, spawnSync } = require('node:child_process'), { createRequire } = require('node:module');
const ROOT = path.dirname(__dirname), read = p => fs.readFileSync(p, 'utf8'), exists = p => fs.existsSync(p), mkdir = p => fs.mkdirSync(p, { recursive: true }),
  slash = s => s.split(path.sep).join('/'), sha256 = s => crypto.createHash('sha256').update(s).digest('hex'), { fail, pytestFailed } = require('./outcome.cjs'), { read: readOrEmpty } = require('./inputs.cjs'); // '' for a file mutagate cannot read
// Runner process groups die with mutagate: on exit, and on SIGINT/SIGTERM/SIGHUP (exit 128+signo). Handlers install on the first spawn.
// A group started with the `term` option (ms) gets SIGTERM first: on a signal mutagate waits up to that long for it to close before it
// exits; the exit handler cannot wait and sends SIGKILL. POSIX only: Windows keeps taskkill. While it waits (`ending`), no command
// starts and no command settles, so nothing publishes a Result of the cut run before the exit.
const trees = new Map(), killTree = pid => { try { if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL'); else spawnSync('taskkill', ['/pid', String(pid), '/T', '/F']); } catch {} },
  termTree = pid => { try { process.kill(-pid, 'SIGTERM'); } catch {} };
let ending = false, reaper = () => { reaper = () => {}; process.on('exit', () => trees.forEach((_, pid) => killTree(pid)));
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { if (ending) return; ending = true;
    const code = 128 + os.constants.signals[s], soft = [...trees].filter(([, term]) => term), end = Date.now() + Math.max(0, ...soft.map(([, term]) => term));
    soft.forEach(([pid]) => termTree(pid));
    const done = () => soft.every(([pid]) => !trees.has(pid)) || Date.now() >= end ? process.exit(code) : setTimeout(done, 20);
    done(); }); };
module.exports = ({ lock, atomic, json, cacheJson, hash, pkg, moduleRoot, fingerprint }) => {
// Waits for a lock until the run deadline; a timeout is a budget error (a killed run).
const waitLock = async (p, opts, what) => { const release = await lock(p, Math.max(0, opts.deadline - Date.now())); if (!release) throw fail('budget', 'budget exceeded waiting ' + what); return release; };
async function command(exe, args, opts = {}) {
  if (ending) return new Promise(() => {});
  return new Promise((resolve, reject) => {
    let output = '',
      error = '';
    const win = process.platform === 'win32' && (/\.(bat|cmd)$/i.test(exe) || ['mvn', 'gradle'].includes(exe)),
      ps = "& '" + exe.replaceAll("'", "''") + "' " + args.map(a => "'" + String(a).replaceAll("'", "''") + "'").join(' ') + "; exit $LASTEXITCODE";
    const child = spawn(win ? 'powershell.exe' : exe, win ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString( 'base64')] : args, {
        cwd: opts.cwd, env: opts.env || process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process .platform !== 'win32'
      });
    const term = process.platform !== 'win32' && opts.term || 0;
    reaper(); trees.set(child.pid, term);
    let cut = false; // a deadline kill can close with a code, not a signal (Windows taskkill; a leader that exited while its group held stdout): report SIGKILL
    // With `term`: SIGTERM `term` ms before the deadline, SIGKILL at it (cargo-mutants stops the process groups of its children on SIGTERM only).
    const left = Math.max(1, opts.deadline ? opts.deadline - Date.now() : opts.timeout || 300000);
    let timer = setTimeout(() => { cut = true; if (!term) return killTree(child.pid); termTree(child.pid); timer = setTimeout(() => killTree(child.pid), Math.min(term, left)); }, Math.max(1, left - term));
    child.stdout.on('data', b => { output = (output + b).slice(-(opts.whole ? Infinity : 4000000)); }); // whole: a parsed output keeps its head
    child.stderr.on('data', b => { error = (error + b).slice(-4000000); });
    child.on('error', e => {
      clearTimeout(timer); trees.delete(child.pid);
      if (!ending) reject(Error(`${path.basename(exe)} unavailable: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer); trees.delete(child.pid);
      // A whole output (a parsed list, megabytes) logs its head only: it is never a cause.
      try { if (opts.log) fs.appendFileSync(opts.log, JSON.stringify({ exe, args, code, signal, output: opts.whole ? output.slice(0, 4000) : output, error }) + '\n'); } catch {} // logging must never mask the result
      if (cut) signal = 'SIGKILL';
      if (ending) return;
      if (code === 0 || opts.allowFailure) return resolve({ output, error, code, signal });
      // Keep causes, not PIT VM/Uptime or Maven/Gradle help footers.
      const cause = (error + '\n' + output).split('\n').filter(l => /error|exception|fail|not found|could not|^e: /i.test(l) && !/^\s*at |^\[ERROR\]\s*(?:$|->|To see|Re-run|For more|\[Help)|^FAILURE: Build failed|^BUILD FAILED|^Execution failed for task|^> Compilation failed; see/.test(l)).slice(-3).map(l => l.trim()).join(' | ').slice(0, 400);
      reject(fail(signal === 'SIGKILL' ? 'budget' : undefined, `${path.basename(exe)} failed (${signal||code})${cause ? ': ' + cause : ''}`, { quoted: true }));
    });
  });
}
async function jars(c, junit5 = false, tierA = false) {
  const manifest = json(path.join(ROOT, 'references/jars.json')),
    out = [];
  for (const item of manifest.filter(x => (!x.optional || tierA) && (junit5 || x.artifact !== 'pitest-junit5-plugin'))) {
    const p = path.join(c.root, 'jars', path.basename(item.path));
    if (exists(p) && sha256(fs.readFileSync(p)) !== item.sha256) throw Error(
      `jar checksum mismatch: ${item.artifact}; remove the cached jar and retry`);
    if (!exists(p)) {
      if (process.env.MUTAGATE_OFFLINE === '1') throw Error(
        `offline: missing ${item.artifact}`);
      const response = await fetch('https://repo1.maven.org/maven2/' + item.path, {
        redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(30000, (c.deadline || Infinity) - Date.now())))
      });
      if (!response.ok) throw Error(`jar download failed: ${response.status} ${item.artifact}. Preseed SHA-256 verified jars in ${path.dirname(p)} and set MUTAGATE_OFFLINE=1; see README proxy/offline setup`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (sha256(bytes) !== item.sha256) throw Error(`jar checksum mismatch: ${item.artifact}`);
      mkdir(path.dirname(p));
      const tmp = p + '.' + crypto.randomUUID();
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, p);
    }
    out.push(p);
  }
  return out;
}
// Match launcher/engine; surefire injects undeclared launchers.
async function launcherJar(cp, mvn, opts) {
  const engine = cp.find(p => /junit-platform-engine-[^/\\]+\.jar$/.test(p));
  if (!engine || !cp.some(p => p.includes('junit-jupiter')) || cp.some(p => p.includes('junit-platform-launcher-'))) return null; // only the JUnit 5 plugin needs it
  const v = path.basename(engine).match(/junit-platform-engine-(.+)\.jar$/)[1], jar = engine.replaceAll('junit-platform-engine', 'junit-platform-launcher');
  if (!exists(jar) && mvn) await command(mvn, ['-q', 'dependency:get', '-Dartifact=org.junit.platform:junit-platform-launcher:' + v, '-Dtransitive=false'], { ...opts, allowFailure: true });
  if (!exists(jar)) throw Error(`JUnit Platform ${v} needs org.junit.platform:junit-platform-launcher:${v} on the test classpath (Maven test scope / Gradle testRuntimeOnly)`);
  return jar;
}
function javaExe(repo=process.cwd()) {
  const executable=home=>path.join(home,'bin',process.platform==='win32'?'java.exe':'java');
  if(process.env.JAVA_HOME)return executable(process.env.JAVA_HOME);
  const configured=readOrEmpty(path.join(repo,'gradle.properties')).match(/^org\.gradle\.java\.installations\.paths\s*=\s*(.+)$/m)?.[1].split(',')||[];
  const jdks=path.join(process.env.GRADLE_USER_HOME||path.join(os.homedir(),'.gradle'),'jdks');
  const homes=[...configured,...(exists(jdks)?fs.readdirSync(jdks).flatMap(p=>[path.join(jdks,p),path.join(jdks,p,'Contents/Home')]):[])];
  return homes.map(p=>executable(path.resolve(repo,p.trim()))).find(exists)||'java';
}
// Kotlin top-level functions use the file facade.
// ponytail: a .kt file with several targets mutates its facade in each target's run.
const pitTargets = (c, t) => [t.target, t.language === 'kotlin' && t.file.endsWith('.kt') && require('./kotlin-source.cjs').facadeClass(t.file,
  readOrEmpty(path.join(c.repo, t.file)))].filter(Boolean).flatMap(x => [x, x + '$*']).join(',');
const pitRaw = (out, xml) => /Created 0 mutation test units/.test(out) ? [] : parsePitXML(read(xml));
// A missing optional classpath root is normal for Gradle. A partial directory walk cannot authorize reuse.
// The native realpath gives the on-disk case, so a JAR reached through a case alias of the repo is a project JAR.
// writes: stat keys across PIT, including linked directories. An unreadable or unfollowable entry counts by its own lstat key.
// The byte stamp for compile reuse stays unchanged.
function classpathStamp(repo, paths, writes = false) {
  const parents = new Set(), bound = Symbol('classpath bound'); let entries = 0;
  function entry(file, root, depth = 0) {
    // Bound the write walk to 200,000 entries in all roots (about 1 s and 0.4 GB) and 64 levels. Beyond either bound the WHOLE stamp
    // is constant on both sides, so a build during PIT is not seen there. A large project has some 10,000 to 100,000 entries.
    if (writes && (++entries > 200000 || depth > 64)) throw bound;
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: !root, bigint: writes });
      if (!stat) return [file, null];
      const target = stat.isSymbolicLink() ? fs.statSync(file, { bigint: writes }) : stat;
      if (target.isFile()) {
        if (writes) return [file, require('./inputs.cjs').statKey(file)];
        const resolved = root && fs.realpathSync.native(file);
        return resolved && !resolved.startsWith(repo) ? [file, resolved, target.mtimeMs, target.size] : [file, hash(fs.readFileSync(file))];
      }
      if (!(writes ? target : stat).isDirectory()) throw Error('incomplete classpath');
      const key = target.dev + ':' + target.ino; // Exact IDs: large Windows inodes must not round into false cycles.
      if (parents.has(key)) throw Error('cyclic classpath');
      parents.add(key);
      try { return [file, fs.readdirSync(file).sort().map(name => entry(path.join(file, name), false, depth + 1))]; }
      finally { parents.delete(key); }
    } catch (e) {
      if (!writes || e === bound) throw e;
      try { const s = fs.lstatSync(file, { bigint: true }); return [file, 'unreadable', `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}`]; }
      catch { return [file, 'unreadable']; }
    }
  }
  try { if (!writes) repo = path.join(fs.realpathSync.native(repo), path.sep); return hash(JSON.stringify(paths.filter(Boolean).map(p => entry(p, true)))); }
  catch (e) { return writes ? e === bound ? 'bounded-classpath' : 'unreadable-classpath' : undefined; }
}
async function pit(c, t, dir, opts, retry = false) {
  const java = javaExe(c.repo);
  const version = await command(java, ['-version'], opts);
  if (Number((version.error + version.output).match(/version "(?:1\.)?(\d+)/)?.[1] || 0) < 11) throw Error('JDK 11 or later is required');
  const module = path.resolve(c.repo, t.module),
    gradle = ['build.gradle', 'build.gradle.kts'].some(f => exists(path.join(module, f)));
  let cp, main, source, testClasses;
  const buildHash = hash(require('./inputs.cjs').inputFiles(c, t).filter(f =>
      /(?:build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties|pom\.xml|libs\.versions\.toml)$/.test(f)).map(f => f + readOrEmpty(path.join(c.repo, f))).join('')),
    cacheFile = path.join(c.data, 'classpath', hash(module) + '.json'),
    cached = cacheJson(cacheFile),
    cacheValid = cached?.hash === buildHash && cached.cp.filter(p=>p.endsWith('.jar')).every(exists);
  const compiledFingerprint = hash(fingerprint(c, { ...t, tests: [], testNames: [] }) + java + version.output + version.error);
  // Maven and Gradle builds of different targets write the same outputs (Gradle builds dependency modules from the root): one compile per repo.
  const compile = async (exe, args, o) => { const release = await waitLock(path.join(c.data, 'locks', 'jvm-compile.lock'), opts, 'for another Maven or Gradle compile in this repo'); try { return await command(exe, args, o); } finally { release(); } };
  const outputsPresent = cached?.main?.some(exists) && cached?.testClasses?.some(exists),
    mvnw = path.join(c.repo, process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw'), mvn = exists(mvnw) ? mvnw : 'mvn';
  // Take the write stamp before reuse validation: another build can write while the byte stamp is read.
  let runStamp = cacheValid && classpathStamp(c.repo, cached.cp, true);
  const reuse = !retry && cacheValid && cached.compiledFingerprint === compiledFingerprint && outputsPresent && cached.cpStamp && cached.cpStamp === classpathStamp(c.repo, cached.cp);
  if (reuse) {
    ({ cp, main, source, testClasses } = cached);
  } else if (gradle) {
    const init = path.join(dir, 'mutagate-init.gradle');
    atomic(init,
      `import groovy.json.JsonOutput\nallprojects { p -> p.plugins.withId('java') { p.tasks.register('mutagatePrintClasspath') { dependsOn p.tasks.named('testClasses'); dependsOn p.configurations.testRuntimeClasspath; doLast { def ss=p.extensions.getByName('sourceSets'); def cp=ss.test.runtimeClasspath.files; def e=cp.find{it.name.startsWith('junit-platform-engine-')}; if(e&&!cp.any{it.name.startsWith('junit-platform-launcher-')}){ try { def d=p.configurations.detachedConfiguration(p.dependencies.create('org.junit.platform:junit-platform-launcher:'+(e.name-'junit-platform-engine-'-'.jar'))); d.transitive=false; cp+=d.files } catch (ignored) {} }; println('MUTAGATE_CP='+JsonOutput.toJson([cp:cp.collect{it.absolutePath},main:ss.main.output.classesDirs.files.collect{it.absolutePath},source:ss.main.allSource.srcDirs.collect{it.absolutePath},testClasses:ss.test.output.classesDirs.files.collect{it.absolutePath}])) } } } }\n`
    );
    const wrapper = path.join(c.repo, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'),
      cmd = exists(wrapper) ? wrapper : 'gradle',
      task = t.module ? ':' + t.module.replaceAll('/', ':') + ':mutagatePrintClasspath' : 'mutagatePrintClasspath';
    const result = await compile(cmd, ['--console=plain', ...(process.platform === 'win32' ? ['--no-daemon'] : []), '--init-script', init, task], { ...opts, cwd: c.repo });
    const data = JSON.parse(result.output.match(/MUTAGATE_CP=(.+)/)?.[1] || 'null');
    if (!data) throw Error('Gradle classpath task returned no data');
    ({ cp, main, source, testClasses } = data);
  } else if (exists(path.join(module, 'pom.xml'))) {
    testClasses=[path.join(module,'target/test-classes')];const out = path.join(dir, 'classpath.txt');
    await compile(mvn, cacheValid ? ['-q', 'test-compile'] : ['-q', 'test-compile', 'dependency:build-classpath', '-Dmdep.outputFile=' + out], {
      ...opts, cwd: module
    });
    if (cacheValid)({ cp, main, source } = cached);
    else {
      main = [path.join(module, 'target/classes')];
      cp = [...main, path.join(module, 'target/test-classes'), ...read(out).trim().split(path.delimiter)];
      source = ['src/main/java', 'src/main/kotlin'].map(p => path.join(module, p));
    }
  } else throw Error(
    'no supported Gradle or Maven build in target module');
  const targetModule = moduleRoot(c.repo, t.file);
  if (targetModule !== module) { main = [...new Set([...main, ...cp.filter(p => p.startsWith(targetModule + path.sep) && !p.includes('test-classes') && !p .includes(path.sep + 'test' + path.sep))])];
    source = [...source, ...['src/main/java', 'src/main/kotlin'].map(p => path.join(targetModule, p))]; }
  const launcher = await launcherJar(cp, gradle ? null : mvn, { ...opts, cwd: module });
  if (launcher) cp.push(launcher);
  if (!reuse) runStamp = classpathStamp(c.repo, cp, true);
  if (!reuse) atomic(cacheFile, { hash: buildHash, cp, main, source, testClasses, compiledFingerprint, cpStamp: classpathStamp(c.repo, cp) });
  const tierA = t.language === 'kotlin' && (c.config.kotlinTier === 'A' || c.config.kotlinTier === 'auto' && (exists(path.join(c.repo,
    'arcmutate-licence.txt')) || process.env.ARCMUTATE_LICENCE));
  const junit5 = cp.some(p => p.includes('junit-jupiter')),
    toolJars = await jars(c, junit5, tierA),
    tier = tierA ? 'A' : 'B';
  // Keep PIT and its plugins on the launcher; their dependencies must not shadow project classes in test JVMs.
  const args = ['-cp', toolJars.join(path.delimiter), 'org.pitest.mutationtest.commandline.MutationCoverageReport', '--classPath', cp.filter(Boolean).join(
      ','), '--sourceDirs', source.join(','), '--mutableCodePaths', main.join(','), '--reportDir', dir, '--targetClasses', pitTargets(c, t),
    '--includeLaunchClasspath', 'false', '--targetTests', t.testNames.join(','), '--outputFormats', 'XML,CSV', '--mutators', 'DEFAULTS', '--timestampedReports', 'false',
    '--threads', String(Math.min(4, os.availableParallelism())), '--timeoutConst', '4000', '--failWhenNoMutations',
    'false'
  ];
  if (process.env.MUTAGATE_DEBUG === '1') args.push('--verbosity', 'VERBOSE_NO_SPINNER');
  if (t.language === 'kotlin' && tier === 'A') args.push('--features', '+KOTLIN');
  let run, error;
  try { run = await command(java, args, { ...opts, cwd: c.repo }); }
  catch (e) { if (e.kind === 'budget') throw e; error = e; }
  if (runStamp !== classpathStamp(c.repo, cp, true)) {
    if (retry) throw fail('infra', 'the compiled classes changed during the mutation run; run it again when no build runs');
    fs.rmSync(path.join(dir, 'mutations.xml'), { force: true });
    return pit(c, t, dir, opts, true); // same deadline; compile and PIT get only one more try
  }
  if (error) throw error;
  return { raw: pitRaw(run.output + run.error, path.join(dir, 'mutations.xml')), kotlinTier: t.language === 'kotlin' ? tier : null };
}
async function stryker(c, t, dir, opts) {
  const req = createRequire(path.join(c.toolRepo || c.repo, 'package.json'));
  let core;
  try { core = req.resolve('@stryker-mutator/core/package.json'); } catch {
    throw Error(
      'install @stryker-mutator/core and its Jest or Vitest runner in the project');
  }
  let pkgDir = path.dirname(core);
  while (!exists(path.join(pkgDir, 'package.json'))) pkgDir = path.dirname(pkgDir);
  const info = json(path.join(pkgDir, 'package.json'));
  const bin = path.resolve(pkgDir, typeof info.bin === 'string' ? info.bin : Object.values(info.bin)[0]);
  const deps = { ...json(path.join(c.repo, 'package.json')).dependencies, ...json(path.join(c.repo, 'package.json')).devDependencies },
    runner = deps.vitest ? 'vitest' : 'jest';
  const cfg = {
    mutate: [t.file], testRunner: runner, reporters: ['json'], jsonReporter: { fileName: path.join(dir, 'mutation.json') }, tempDirName: path.join(dir, 'sandbox'),
    concurrency: Math.min(4, os .availableParallelism()), thresholds: { high: 100, low: 0, break: 0 }, cleanTempDir: true
  };
  if (runner === 'jest') {
    const existing = ['jest.config.cjs', 'jest.config.js', 'jest.config.json'].map(f => path.join(c.repo, f)).find(exists);
    const
      base = existing ? req(existing) : json(path.join(c.repo, 'package.json')).jest || {};
    cfg.jest = { enableFindRelatedTests: true, config: { ...base, testMatch: t.tests.map(f => '<rootDir>/' + f), testRegex: [] } };
  } else {
    const vc = path.join(dir, 'vitest.config.mjs');
    const existing = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vite.config.ts', 'vite.config.js'].map(
      f => path.join(c.repo, f)).find(exists);
    atomic(vc,
      `${existing?`import base from ${JSON.stringify(existing)};`:'const base = {};'}\nexport default async (env) => { const c = typeof base === 'function' ? await base(env) : await base; return {...c, root:process.cwd(), test:{...c.test,include:${JSON.stringify(t.tests)}}}; };\n`
    );
    cfg.vitest = { related: true, configFile: vc };
  }
  const config = path.join(dir, 'stryker.config.json');
  atomic(config, cfg);
  await command(process.execPath, [bin, 'run', config], { ...opts, cwd: c.repo });
  return { raw: parseMutationTestingElements(json(path.join(dir, 'mutation.json')), c.repo) };
}
async function python(c, t, dir, opts) {
  const py = process.env.VIRTUAL_ENV ? path.join(process.env.VIRTUAL_ENV, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python') : 'python3';
  const project = c.toolRepo || c.repo,
    uv = exists(path.join(project, 'uv.lock')) || exists(path.join(project, 'pyproject.toml')) && /\[tool\.uv\]|\[dependency-groups\]|uv_build/.test(readOrEmpty(path.join(project, 'pyproject.toml')));
  const exe = uv ? 'uv' : py;
  const pythonArgs = uv ? ['run', '--project', project, '--no-sync', 'python'] : [];
  let v; try { v = await command(exe, [...pythonArgs, '-c', 'import importlib.metadata; print(importlib.metadata.version("mutmut"))'], { ...opts, cwd: c.repo }); } catch (e) { throw fail(e.kind, `mutmut 2 or 3 must be installed in the project environment (${uv ? 'uv add --dev mutmut, then uv sync' : 'pip install mutmut'}): ${String(e.message).slice(0, 300)}`); }
  const [major, minor] = v.output.trim().split('.').map(Number), mm = require('./mutmut-bridge.cjs');
  if (![2, 3].includes(major)) throw Error('mutmut 2 or 3 must be installed in the project environment');
  const prefix = uv ? ['run', '--project', project, '--no-sync', 'mutmut'] : ['-c',
    `from mutmut.__main__ import ${major===2?'climain':'cli'}; ${major===2?'climain':'cli'}()`
  ];
  const work = path.join(dir, 'python'), { inputFiles, unreadable } = require('./inputs.cjs'), inputs = inputFiles(c, t);
  mkdir(work);
  for (const f of inputs) {
    const dest = path.join(work, f);
    mkdir(path.dirname(dest));
    try { fs.copyFileSync(path.join(c.repo, f), dest); } catch (e) { if (!unreadable.has(e.code)) throw e; } // not copied: mutagate cannot read it
  }
  const cfg = path.join(work, 'setup.cfg');
  atomic(cfg, readOrEmpty(cfg).replace(/\[mutmut\][\s\S]*?(?=\n\[|$)/g, '') +
    `\n[mutmut]\npaths_to_mutate=${t.file}\ntests_dir=${t.tests.map(f=>path.dirname(f)).join(',')}\nrunner="${py}" -m pytest -x -q ${t.tests.map(f=>JSON.stringify(f)).join(' ')}\n`
  );
  const toml = path.join(work, 'pyproject.toml');
  if (major === 3) atomic(toml, readOrEmpty(toml).replace(/\[tool\.mutmut\][\s\S]*?(?=\n\[|$)/g, '') + mm.tomlConfig(major, minor, t, inputs));
  const run = await command(exe, [...prefix, 'run', ...(major === 3 ? ['--max-children', '4'] : [])], { ...opts, cwd: work, allowFailure: true });
  if (run.signal) throw fail('budget', 'mutation run budget exceeded');
  const out = run.error + '\n' + run.output, none = run.code && /runner returned 5\b/.test(out);
  if (none || run.code && require('./errors.cjs').BASELINE_RED.some(p => p.test(out))) {
    const baseline = await command(exe, [...pythonArgs, '-m', 'pytest', '-x', '-q', ...t.tests], { ...opts, cwd: c.repo, allowFailure: true }); if (baseline.signal) throw fail('budget', 'mutation run budget exceeded');
    if (none) throw baseline.code === 5 ? fail(undefined, `pytest failed (5): collected no tests from ${t.tests.join(', ')}; fix the test file or function names`, { quoted: true }) : fail('unscored', 'no tests collected in the scoped copy; an input is missing (conftest.py, pytest config or a data file); set mainRoots or exclude');
    if (!baseline.code) throw fail('infra', 'tests pass in the repo but fail in the scoped copy; an input is missing (conftest.py, package __init__.py or a data file); set mainRoots or exclude');
    const message = `mutmut failed (${run.code}): ${out.split('\n').find(l => require('./errors.cjs').BASELINE_RED.some(p => p.test(l)))}`;
    throw fail(undefined, message, { located: pytestFailed(message.trim(), out, baseline.error, baseline.output) });
  }
  const bridge = mm.bridgeSource(major, minor);
  const result = await command(exe, uv ? ['run', '--project', project, '--no-sync', 'python', '-c', bridge] : ['-c', bridge], { ...opts, cwd: work });
  const raw = JSON.parse(result.output);
  // mutmut 3 stores all generated mutants before stats (coverage filtering is off). This diagnostic
  // with an empty inventory means nothing to mutate; unreached mutable functions still have PENDING rows.
  // A file that mutmut's parser could not read ("Unsupported syntax … skipping") has mutable code: it keeps the error.
  if (major === 3 && run.code === 1 && !raw.length && /could not find any test case for any mutant/.test(out) && !/Unsupported syntax in .*skipping/.test(out)) return { raw };
  if (run.code && !raw.length) throw fail(undefined, /could not find any test case for any mutant/.test(out) ? `mutmut failed (${run.code}): no test in ${t.tests.join(', ')} exercises ${t.target}; write one that calls its code or target the module the test covers` : `mutmut failed (${run.code}) with no mutants; see the runner log`, { quoted: true });
  return { raw };
}

const TOOLS = { gomutants: 'github.com/gomutants/gomutants@v0.7.2', gremlins: 'github.com/go-gremlins/gremlins/cmd/gremlins@v0.6.0', 'dotnet-stryker': '5.0.0', 'cargo-mutants': '27.1.0' };
const toolDirectory = (c, name) => path.join(c.root, 'tools', `${name}@${TOOLS[name]?.split('@v').at(-1) || 'unknown'}`);
function toolInstall(c, name) {
  const tools = toolDirectory(c, name);
  // cargo install --root writes <root>/bin/cargo-mutants; it needs network access and rustc 1.88 or newer.
  if (name === 'cargo-mutants') return { exe: 'cargo', args: ['install', '--locked', name, '--version', TOOLS[name], '--root', tools], env: {}, hint: `cargo install --locked ${name} --version ${TOOLS[name]} --root "${tools}"` };
  return name === 'dotnet-stryker' ? { exe: 'dotnet', args: ['tool', 'install', name, '--tool-path', tools, '--version', TOOLS[name]],
    env: { DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' }, hint: `dotnet tool install ${name} --tool-path "${tools}" --version ${TOOLS[name]}` } :
    { exe: 'go', args: ['install', TOOLS[name]], env: { GOBIN: tools }, hint: 'go install ' + TOOLS[name] };
}
async function tool(c, name, install, opts = {}) {
  opts = { ...opts, deadline: opts.deadline || Date.now() + (opts.timeout || 300000) };
  const cargo = name === 'cargo-mutants', dir = toolDirectory(c, name), exe = path.join(dir, cargo ? 'bin' : '', name + (process.platform === 'win32' ? '.exe' : ''));
  // Stryker.NET 5 --version requires a value. cargo-mutants runs as a cargo subcommand; on PATH it counts only at the pinned version (its output format changes).
  const probe = name === 'dotnet-stryker' ? ['--help'] : cargo ? ['mutants', '--version'] : ['--version'];
  const checkBudget = () => { if (Date.now() >= opts.deadline) throw fail('budget', 'budget exceeded locating ' + name); };
  checkBudget();
  const release = await waitLock(dir + '.lock', opts, 'to install ' + name);
  try {
    checkBudget();
    if (exists(exe)) return exe;
    try { const r = await command(name, probe, { ...opts, deadline: Math.min(opts.deadline, Date.now() + 10000) }); if (!cargo || r.output.trim() === `${name} ${TOOLS[name]}`) return name; }
    catch { checkBudget(); }
    if (process.env.MUTAGATE_OFFLINE === '1' || !install) throw Error(`${name} unavailable; install with: ${toolInstall(c, name).hint}`);
    mkdir(dir);
    try { await command(install.exe, install.args, { ...opts, cwd: os.tmpdir(), env: { ...process.env, ...install.env } }); }
    catch (e) { e.message += `; install with: ${install.hint || toolInstall(c, name).hint}`; throw e; }
    if (!exists(exe)) throw Error(`${name} installation did not produce ${exe}`);
    return exe;
  } finally { release(); }
}
async function selectGo(c, opts) {
  if (c.config.goRunner !== 'gremlins') {
    try { return { runner: 'gomutants', exe: await tool(c, 'gomutants', toolInstall(c, 'gomutants'), opts) }; }
    catch (e) { if (c.config.goRunner === 'gomutants' || e.kind === 'budget') throw Object.assign(e, { runner: 'gomutants' }); }
  }
  try { return { runner: 'gremlins', exe: await tool(c, 'gremlins', c.config.goRunner === 'gremlins' ? toolInstall(c, 'gremlins') : null, opts) }; }
  catch (e) { throw Object.assign(e, { message: `${e.message}; Go tools: ${toolInstall(c, 'gomutants').hint}; ${toolInstall(c, 'gremlins').hint}`, runner: c.config.goRunner === 'gremlins' ? 'gremlins' : 'gomutants' }); }
}
async function goRunner(c, t, dir, opts) {
  const { runner, exe } = await selectGo(c, opts);
  try {
    const mod = path.resolve(c.repo, t.module), pkgDir = path.dirname(path.resolve(c.repo, t.file));
    if (!exists(path.join(mod, 'go.mod'))) throw Error(`go.mod not found above ${t.file}`);
    const entries = fs.readdirSync(pkgDir), base = runner === 'gomutants' ? mod : pkgDir;
    // gremlins 0.6 guesses imports from packages; build failures may look killed. No check without a package clause (an unreadable file reads as empty).
    const declared = runner === 'gremlins' && pkgDir !== mod && pkg(readOrEmpty(path.join(c.repo, t.file)));
    if (declared && declared !== path.basename(pkgDir)) throw Error('gremlins requires the subdirectory name to match its Go package; use goRunner=gomutants');
    const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const siblings = entries.filter(f => f.endsWith('.go') && !f.endsWith('_test.go') && f !== path.basename(t.file))
      .map(f => '^' + escape(slash(path.relative(base, path.join(pkgDir, f)))) + '$');
    const others = entries.filter(f => f.endsWith('_test.go') && !t.tests.includes(slash(path.relative(c.repo, path.join(pkgDir, f)))))
      .flatMap(f => goTests(readOrEmpty(path.join(pkgDir, f))));
    const cfg = path.join(dir, 'go-config.yml'), workers = `--workers=${Math.min(4, os.availableParallelism())}`;
    atomic(cfg, '{}\n');
    const tags = c.config.goTags ? [`--tags=${c.config.goTags}`] : [];
    if (runner === 'gomutants') {
      const rel = slash(path.relative(mod, pkgDir));
      // Without --cache=off, gomutants reuses kills from .gomutants-cache.json in the module when the package and the tests that cover it are unchanged (ADR-0032).
      await command(exe, [`--config=${cfg}`, `--output=${path.join(dir, 'gomutants.json')}`, `--stryker-output=${path.join(dir, 'mutation.json')}`, '--cache=off', workers, ...tags,
        ...(siblings.length ? [`--exclude-files=${siblings.join(',')}`] : []), ...(others.length ? [`--test-flags=-skip=^(${[...new Set(others)].join('|')})$`] : []),
        rel ? './' + rel : '.'], { ...opts, cwd: mod });
      // gomutants 0.6 and 0.7 keys are package-relative, despite module projectRoot.
      return { runner, raw: parseMutationTestingElements({ ...json(path.join(dir, 'mutation.json')), projectRoot: pkgDir }, c.repo).filter(m => m.file === t.file) };
    }
    // gremlins gives each mutant the time of its coverage run x the coefficient (default 3), and a timeout counts as killed. A coverage run from the Go test cache takes ~80 ms, so every mutant timed out: -count=1 makes that run real.
    // ponytail: coefficient 10 leaves room for the compile of the mutant. Ceiling: a package that compiles 10x longer than its tests link and run; use goRunner=gomutants there.
    const env = opts.env || process.env;
    await command(exe, ['unleash', `--config=${cfg}`, `--output=${path.join(dir, 'gremlins.json')}`, '--output-statuses=lctkv', '--timeout-coefficient=10', workers, ...tags,
      ...siblings.map(s => `--exclude-files=${s}`), ...entries.filter(f => fs.statSync(path.join(pkgDir, f)).isDirectory()).map(f => `--exclude-files=^${escape(f)}/`)],
      { ...opts, cwd: pkgDir, env: { ...env, GOFLAGS: `${env.GOFLAGS || ''} -count=1`.trim() } });
    return { runner, raw: parseGremlins(json(path.join(dir, 'gremlins.json')), slash(path.relative(c.repo, pkgDir))).filter(m => m.file === t.file) };
  } catch (e) { throw Object.assign(e, { runner }); }
}
function parseGremlins(report, base) {
  if (!Array.isArray(report.files)) throw Error('invalid gremlins JSON report');
  const statuses = { KILLED: 'KILLED', LIVED: 'SURVIVED', 'TIMED OUT': 'TIMED_OUT', 'NOT COVERED': 'NO_COVERAGE', 'NOT VIABLE': 'NON_VIABLE', SKIPPED: 'NON_VIABLE', RUNNABLE: 'PENDING' };
  return report.files.flatMap(f => f.mutations.map(m => ({ file: slash(path.join(base, f.file_name)), line: m.line, method: '', mutator: m.type,
    mutation_key: JSON.stringify([m.line, m.column, m.type]), description: `${m.type} at column ${m.column}`, status: statuses[m.status] || 'PENDING' })));
}
const xmlText = (s) => s.replace(/&(?:lt|gt|amp|quot|apos);/g, x => ({ '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" } [x])).replace(
  /&#(x[\da-f]+|\d+);/gi, (_, x) => String.fromCodePoint(x[0] === 'x' ? parseInt(x.slice(1), 16) : Number(x)));
function parsePitXML(text) {
  if (!text.includes('<mutations')) throw Error('invalid PIT XML report');
  return [...text.matchAll( /<mutation\s+([^>]+)>([\s\S]*?)<\/mutation>/g)].map(m => {
    const field = n => xmlText(m[2].match(new RegExp('<' + n + '>([\\s\\S]*?)</' + n + '>'))?.[
      1
    ] || ''), status = m[1].match(/status=['"]([^'"]+)/)?.[1];
    return { // PIT 1.25+ EQUIVALENT: like Stryker Ignored
      file: field('sourceFile'), class: field('mutatedClass'), method: field('mutatedMethod'), line: Number(field('lineNumber')),
      mutator: field('mutator'), description: field('description'),
      mutation_key: (m[2].match(/<indexes>([\s\S]*?)<\/indexes>/)?.[1] || '') + field( 'description'),
      ...status === 'EQUIVALENT' ? { status: 'NON_VIABLE', ignored: true } : { status }
    };
  });
}
function parseMutationTestingElements(report, repo) {
  if (!report.files) throw Error('invalid mutation-testing-elements report');
  const real = p => { try { return fs.realpathSync(p); } catch { return p; } };
  const rel = f => slash(path.isAbsolute(f) ? path.relative(repo, real(f)) : report.projectRoot ? path.relative(repo, real(path.resolve(report.projectRoot, f))) : f);
  return Object.entries(report.files).flatMap(([file, f]) =>
    f.mutants.map(m => ({
      file: rel(file),
      line: m.location.start.line, ...m.location.end ? { end_line: m.location.end.line } : {},
      method: '',
      mutator: m.mutatorName, ...(m.status === 'Ignored' ? { ignored: true } : {}),
      mutation_key: JSON.stringify([m.location, m.replacement]),
      description: `${m.mutatorName}: replaced with ${m.replacement ?? '(removed)'}`,
      status: ({
        Killed: 'KILLED', Survived: 'SURVIVED', Timeout: 'TIMED_OUT', NoCoverage: 'NO_COVERAGE', CompileError: 'NON_VIABLE', RuntimeError: 'RUN_ERROR',
        Ignored: 'NON_VIABLE', Pending: 'PENDING'
      })[m.status] || 'PENDING'
    })));
}
// The dotnet-stryker launcher finds no runtime in a non-default .NET install (Homebrew) without DOTNET_ROOT; `dotnet --list-runtimes` names it.
const dotnetRoot = out => out.match(/^Microsoft\.NETCore\.App \S+ \[(.+)[\\/]shared[\\/]Microsoft\.NETCore\.App\]/m)?.[1];
async function dotnetRunner(c, t, dir, opts) {
  const net = require('./dotnet.cjs'), test = net.projectDir(c.repo, t.tests[0]), target = net.projectDir(c.repo, t.file), filter = net.testFilter(c.repo, t.tests);
  const exe = await tool(c, 'dotnet-stryker', toolInstall(c, 'dotnet-stryker'), opts), out = path.join(dir, 'out'), cfg = path.join(dir, 'stryker-config.json');
  mkdir(out);
  atomic(cfg, { 'stryker-config': { project: target.name, mutate: [slash(path.relative(target.dir, path.resolve(c.repo, t.file)))], reporters: ['json'],
    'mutation-level': 'Standard', 'ignore-mutations': ['String'], // ponytail: log strings are noise; make configurable only if asked.
    'coverage-analysis': 'perTest', concurrency: Math.min(4, os.availableParallelism()), thresholds: { high: 100, low: 0, break: 0 },
    ...(filter ? { 'test-case-filter': filter } : {}) } });
  // Serialize Stryker.NET builds to protect outputs.
  const releases = []; let root;
  try {
    for (const p of net.projectLocks(c.repo, [test, target])) { releases.push(await waitLock(path.join(c.data, 'locks', 'dotnet-' + hash(p) + '.lock'), opts, 'for another Stryker.NET run on ' + p)); }
    root = net.scratch(c, t, require('./inputs.cjs').inputFiles);
    const home = process.env.DOTNET_ROOT || dotnetRoot((await command('dotnet', ['--list-runtimes'], opts).catch(() => ({ output: '' }))).output);
    await command(exe, ['--config-file', cfg, '--output', out, '--skip-version-check'], { ...opts, cwd: path.join(root, path.relative(c.repo, test.dir)), env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', ...(home ? { DOTNET_ROOT: home } : {}) } });
  } finally { releases.forEach(r => r()); }
  return { raw: parseMutationTestingElements(json(path.join(out, 'reports', 'mutation-report.json')), root).filter(m => m.file === t.file) };
}
// The Rust Runner (cargo-mutants 27, issue #64). The run starts in the module root (nearest Cargo.toml) and tests the package of the
// Target in a copy of the whole workspace (never --in-place). --file=<glob> (one argument: a path can start with '-') is a glob on the path relative to the workspace root, and so is
// `file` in its output. The outcome files decide, not the exit code: 2 (missed) and 3 (timeout, it hides 2) are results, 4 is a red
// baseline or a build failure of the unmutated tree, 0 with no outcomes.json can be a --file that matched nothing.
const CARGO_TERM = 5000, CARGO_STATUS = { CaughtMutant: 'KILLED', MissedMutant: 'SURVIVED', Timeout: 'TIMED_OUT', Unviable: 'UNVIABLE' };
const cargoJobs = (cpus = os.availableParallelism()) => Math.min(4, Math.max(1, Math.floor(cpus / 4))); // each job copies the workspace and builds its dependencies once
const cargoGlob = file => file.replace(/[*?[\]{}]/g, ch => `[${ch}]`);
// The raw mutants of outcomes.json (each mutant of mutants.json without an outcome is PENDING); repo and ws are real absolute paths.
// mutator: the genre, with the original operator of an operator mutant, so that MUTATORS tells a boundary from a math change.
function parseCargo(outcomes, listed, repo, ws) {
  if (!Array.isArray(outcomes?.outcomes)) throw Error('invalid cargo-mutants outcomes.json');
  const rel = f => slash(path.relative(repo, path.join(ws, f))), seen = new Set();
  const mutant = (m, status) => { const text = m.name.match(/:\d+:\d+: (.*)$/s)?.[1] || m.name, op = { BinaryOperator: /^replace (\S+) with /, UnaryOperator: /^delete (\S+) in / }[m.genre]?.exec(text)?.[1];
    return { file: rel(m.file), line: m.span.start.line, ...m.span.end ? { end_line: m.span.end.line } : {}, method: m.function?.function_name || '', mutator: `cargo-mutants:${m.genre}${op ? `(${op})` : ''}`, description: text,
      mutation_key: `${m.span.start.column}:${m.genre}:${m.replacement}`, ...m.function ? { fn_line: m.function.span.start.line } : {}, status }; };
  const raw = outcomes.outcomes.filter(o => o.scenario?.Mutant).map(o => { seen.add(o.scenario.Mutant.name); return mutant(o.scenario.Mutant, CARGO_STATUS[o.summary] || 'RUN_ERROR'); });
  return [...raw, ...(listed || []).filter(m => !seen.has(m.name)).map(m => mutant(m, 'PENDING'))];
}
// True when a Cargo.toml has a [package] table: TOML white space is a space or a tab, so no class crosses a line end (a BOM may lead).
const goTests = text => [...text.matchAll(/^[^\S\r\n\u2028\u2029]*func\s+(Test\w*)\s*\(/gm)].map(m => m[1]); // the Test functions of a Go test file
const cargoPackage = text => /^\uFEFF?[ \t]*\[[ \t]*package[ \t]*\]/m.test(text);
// The cause of a failed cargo-mutants run: its first ERROR or error: line.
const cargoCause = text => text.match(/^[ \t]*(?:ERROR|error:) (.+)/m)?.[1]?.trim();
// The causes for agentCause (located) of a red baseline (red) or a build failure: the failing tests, and the compiler locations of errors
// (not warnings) in the repo, repo-relative (rustc names them relative to the workspace root). Never the cargo "Compiling" and "Running"
// lines: they name the files of dependencies (dep/src/lib.rs), and a substring match takes them for a session file.
function cargoLocated(text, cause, red, repo, ws) {
  const located = [];
  if (red) { for (const x of text.matchAll(/^test \S+ \.\.\. FAILED$/gm)) located.push({ line: x[0] }); located.push({ line: cause || 'cargo test failed in an unmutated tree' }); } // a loop: a spread of 238,000 lines throws
  let severity;
  for (const l of text.split('\n')) {
    severity = l.match(/^(error|warning)\b/)?.[1] || severity;
    const x = severity === 'error' && l.match(/^\s*--> (.+?):(\d+):\d+/), r = x && slash(path.relative(repo, path.resolve(ws, x[1])));
    if (r && !r.startsWith('..') && !path.isAbsolute(r)) located.push({ file: r, line: `--> ${r}:${x[2]}` });
  }
  return located;
}
// 0 mutants: a pass only when cargo-mutants lists no mutant in the Target file (else --file missed it: a wrong path is no pass), it
// visits the file (--list-files: not a file that only a #[cfg(test)] mod or no mod reaches; with --no-config also one that
// .cargo/mutants.toml excludes, an opt-out like #[mutants::skip], also with inline tests), the file holds no tests (they check other files),
// and a test names the file or chose it with --target (noMutants: after --target, verdict passes it for a file that is the only test of its own Target). A structural check: a Target that a test got as the one source file of its crate
// (or src/tests.rs as the crate root) is no pass, also when the test-code check misses a shape and drops the real Target.
// Contract: data in, one decision out; it spawns nothing and reads no disk or session state. `list(...arg)` gives the stdout of `cargo-mutants mutants <arg> --json --colors never`;
// it asks --list, then --list-files, then at most one --no-config list. An error of `list` passes through. t.choices: the --target choice of each test.
async function cargoNoMutants(t, { src, file, repo, ws, list }) {
  const L = require('./languages.cjs'), choices = t.choices ?? {}, unscored = text => ({ kind: 'unscored', text }), NO_LIST = Symbol('no JSON list');
  // A list that is no JSON array is an infrastructure error: a marker throw that only this function catches.
  const listed = async (...arg) => { let l; try { l = JSON.parse(await list(...arg)); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
    if (!Array.isArray(l)) throw { [NO_LIST]: `cargo-mutants mutants ${arg.join(' ')} --json printed no JSON list; see the runner log` };
    return l.map(m => slash(path.relative(repo, path.join(ws, m.file ?? m.path)))); };
  try {
    const found = (await listed('--list')).filter(f => f === t.file).length, test = t.tests.includes(t.file) ? t.file : t.tests[0];
    if (found) return { kind: 'error', text: `cargo-mutants tested no mutant for --file ${file} but lists ${found} in ${t.file}` };
    const inl = L.inline(t.file, () => src); // the answer of the rust hook inline (ADR-0026 D1)
    if (inl.only) return unscored(`${t.file} holds only test code, so it is no Target; name one with mutagate run ${test} --target <file>`);
    const visited = await listed('--list-files'), excluded = !visited.includes(t.file);
    if (excluded && !(await listed('--list-files', '--no-config')).includes(t.file)) return unscored(`cargo-mutants does not mutate ${t.file}: no mod declaration reaches it, only one under #[cfg(test)], or a macro declares its mod; name the file that the tests check with mutagate run ${test} --target <file>`);
    if (!excluded && (t.tests.includes(t.file) || inl.own)) return unscored(`cargo-mutants finds no mutant in ${t.file}, so its own tests check the code of other files; name one with mutagate run ${test} --target <file>`);
    // No test names it or chose it: a test with no choice got it by the fallback rule; a test whose choice is another file names no rule.
    const fallback = t.tests.find(x => !choices[x]), how = fallback ? `${fallback} matches it only as ${/(^|\/)src\/tests\.rs$/.test(fallback) ? 'its crate root' : 'the one source file of its crate'}` : 'no test names it or chose it with --target';
    // .cargo/mutants.toml can drop the mutants of a file that cargo-mutants still visits (exclude_re): then the text names it.
    if (!excluded && !t.tests.some(x => L.named(x, t.target) || [t.target, t.file].includes(choices[x]))) return unscored(`${t.file} has ${(await listed('--list', '--no-config')).includes(t.file) ? 'no mutant that .cargo/mutants.toml leaves to test' : 'no code that cargo-mutants can mutate'}, and ${how}; name the file that the tests check with mutagate run ${fallback ?? test} --target <file>`);
    // A Target that only declares modules (src/calc/mod.rs, a lib.rs facade): the files of its module directory hold the code. Other crate roots
    // (lib.rs, main.rs, bin/) are no modules of a crate root. Else its mod x; declarations outside test code, in any directory (#[path]),
    // except one whose file <dir>/x.rs or <dir>/x/mod.rs .cargo/mutants.toml excludes (listed only with --no-config).
    const root = /(^|\/)(?:lib|main)\.rs$/.test(t.file), home = root || /(^|\/)mod\.rs$/.test(t.file) ? path.posix.dirname(t.file) : t.file.slice(0, -3), pre = home === '.' ? '' : home + '/';
    const files = excluded ? [] : visited.filter(f => f !== t.file && f.startsWith(pre) && !(root && /^(?:(?:lib|main)\.rs$|bin\/)/.test(f.slice(pre.length)))),
      modules = files.length || excluded ? [] : inl.modules, dropped = modules.length ? new Set((await listed('--list-files', '--no-config')).filter(f => !visited.includes(f))) : new Set(),
      kids = files.length ? files : modules.filter(x => !dropped.has(`${pre}${x}.rs`) && !dropped.has(`${pre}${x}/mod.rs`)).map(x => 'mod ' + x);
    return kids.length ? unscored(`${t.file} has no code that cargo-mutants can mutate, and its modules ${kids.slice(0, 3).join(', ')}${kids.length > 3 ? ', ...' : ''} hold the code; name the file that the tests check with mutagate run ${test} --target <file>`) : { kind: 'pass' };
  } catch (e) { if (e?.[NO_LIST]) return { kind: 'error', text: e[NO_LIST], infra: true }; throw e; }
}
async function cargoRunner(c, t, dir, opts) {
  // A failed install is an infrastructure error: its log names files of the cargo registry (.../src/main.rs), never a cause.
  const exe = await tool(c, 'cargo-mutants', toolInstall(c, 'cargo-mutants'), opts).catch(e => { throw Object.assign(e, { kind: e.kind ?? 'infra' }); });
  const real = p => fs.realpathSync(p), mod = path.resolve(c.repo, t.module || ''), where = slash(path.relative(c.repo, mod)) || '.';
  // cargo-mutants mutates the package of the module root (all members for a manifest with no [package]), so the Target file must
  // be in that package (its nearest Cargo.toml is in the module root): else the score comes from other tests, or 0 mutants.
  let crate = path.dirname(path.resolve(c.repo, t.file));
  while (!exists(path.join(crate, 'Cargo.toml')) && path.relative(c.repo, crate) && !path.relative(c.repo, crate).startsWith('..')) crate = path.dirname(crate);
  if (crate !== mod) throw fail('unscored', `cargo-mutants tests the package in ${where}, and ${t.file} is in another package; put the test in the package of its Target`);
  const manifest = path.join(mod, 'Cargo.toml');
  if (exists(manifest) && !cargoPackage(readOrEmpty(manifest))) throw fail('unscored', `${slash(path.relative(c.repo, manifest))} has no [package], so cargo builds no test there; put the test in the package of its Target`);
  // No shared target dir: each copy builds in its own target/ (a shared one is slower, and parallel jobs would share it).
  const env = { ...(opts.env || process.env), TMPDIR: path.join(dir, 'tmp'), CARGO_TERM_COLOR: 'never' }; delete env.CARGO_TARGET_DIR; delete env.CARGO_BUILD_TARGET_DIR;
  mkdir(env.TMPDIR);
  // The workspace root from cargo itself: it knows package.workspace and the members and excludes of a workspace above the crate.
  const located = await command(env.CARGO || 'cargo', ['locate-project', '--workspace', '--message-format', 'plain'], { ...opts, cwd: mod, env });
  const repo = real(c.repo), ws = path.dirname(real(located.output.trim())), file = slash(path.relative(ws, real(path.resolve(c.repo, t.file))));
  const run = await command(exe, ['mutants', '--file=' + cargoGlob(file), '--output', dir, '--jobs', String(cargoJobs()), '--colors', 'never'], { ...opts, cwd: mod, env, allowFailure: true, term: CARGO_TERM });
  const out = path.join(dir, 'mutants.out'), outcomes = exists(path.join(out, 'outcomes.json')) ? json(path.join(out, 'outcomes.json')) : null;
  // A run cut at its deadline (`command` reports SIGKILL also when cargo-mutants exits 1 on the SIGTERM): a killed run, never a partial
  // score from the outcomes written so far (end_time null).
  if (run.signal) throw fail('budget', 'mutation run budget exceeded');
  const cause = cargoCause(run.error + '\n' + run.output), baseline = outcomes?.outcomes?.find(o => o.scenario === 'Baseline');
  // 1 usage or interrupted, 70 internal: infrastructure errors fail open, also when the output names a session file (a MISSED line).
  if (![0, 2, 3, 4].includes(run.code)) throw fail('infra', `cargo-mutants failed (${run.code})${cause ? ': ' + cause : ''}`);
  if (run.code === 4 || baseline && baseline.summary !== 'Success') {
    const text = run.error + '\n' + run.output;
    const red = baseline?.phase_results?.some(p => p.phase === 'Test' && p.process_status !== 'Success') || require('./languages.cjs').PROFILES.rust.baselineRed.some(p => p.test(text));
    throw fail(undefined, `cargo-mutants failed (${run.code}): ${cause || 'the unmutated tree failed'}`, { located: cargoLocated(text, cause, red, repo, ws) });
  }
  if (outcomes && outcomes.end_time == null) throw fail('infra', `cargo-mutants stopped before its end (${run.code}); see the runner log`);
  const raw = outcomes ? parseCargo(outcomes, exists(path.join(out, 'mutants.json')) ? json(path.join(out, 'mutants.json')) : [], repo, ws) : [];
  if (raw.length) return { raw };
  // 0 mutants: cargoNoMutants decides (ADR-0026 D6) from the lists. The lists are whole (about 770 B per mutant: a crate with 5,000 mutants passes the 4 MB tail of `command`).
  const abs = path.resolve(c.repo, t.file), src = exists(abs) ? fs.readFileSync(abs, 'utf8') : '';
  const no = await cargoNoMutants(t, { src, file, repo, ws, list: async (...arg) => (await command(exe, ['mutants', ...arg, '--json', '--colors', 'never'], { ...opts, cwd: mod, env, whole: true })).output });
  if (no.kind === 'pass') return { raw: [] };
  throw no.kind === 'unscored' ? fail('unscored', no.text, { noMutants: true }) : fail(no.infra ? 'infra' : undefined, no.text);
}
return { command, jars, launcherJar, javaExe, pitTargets, pitRaw, classpathStamp, pit, stryker, python, TOOLS, toolInstall, tool, selectGo, goRunner, parseGremlins, parsePitXML, parseMutationTestingElements, dotnetRoot, dotnetRunner, goTests, cargoJobs, cargoGlob, parseCargo, cargoPackage, cargoCause, cargoLocated, cargoNoMutants, cargoRunner };
};
