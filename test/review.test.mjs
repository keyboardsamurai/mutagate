import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as m from '../scripts/mutagate.mjs';
import outcome from '../scripts/outcome.cjs';
const norm = (raw, c, t, meta = {}) => m.normalize(outcome.classify({ raw, kotlinTier: meta.kotlinTier }, t, c.repo).raw, c, t, meta);
import { dataClassRule } from '../scripts/kotlin-source.cjs';
import { inputFiles } from '../scripts/inputs.cjs';
const cli = path.resolve(import.meta.dirname, '../scripts/mutagate.mjs');
function fixture(t, executable = 'mutagate.mjs') {
  const cli = path.resolve(import.meta.dirname, '../scripts', executable);
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-review-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const put = (file, text) => { const p = path.join(repo, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
  const root = path.join(repo, '.cache');
  const c = { ...m.context({ repo }, { session_id: 'review' }), root, data: path.join(root, 'repos', m.hash(repo)) };
  c.stateFile = path.join(c.data, 'state', c.session + '.json');
  put('build.gradle', "plugins { id 'java' }");
  put('src/main/java/acme/Foo.java', 'package acme; public class Foo { public int value() { return 1; } }');
  put('src/test/java/acme/FooTest.java', 'package acme; public class FooTest {}');
  const invoke = (args, payload = {}) => spawnSync(process.execPath, [cli, ...args, '--repo', repo], {
    input: JSON.stringify({ cwd: repo, session_id: 'review', ...payload }), encoding: 'utf8',
    env: { ...process.env, CLAUDE_PLUGIN_DATA: root, MUTAGATE_SESSION: 'review' }
  });
  return { c, put, invoke };
}
const mutant = { file: 'Foo.java', class: 'acme.Foo', line: 1, method: 'value', mutator: 'RETURNS', status: 'SURVIVED' };

test('data-class filtering proves the exact owner and retains user implementations', () => {
  const source = `package acme
  data class Generated(val value: Int)
  data class Custom(val value: Int) {
    override fun equals(other: Any?) = value > 0
    override fun hashCode() = value * 2
    override fun toString() = "custom"
  }
  class Ordinary { fun copy() = 1 }
  // data class Fake(val n: Int)
  val text = "data class Fake(val n: Int)"
  `;
  const check = (owner, method) => dataClassRule({ file: 'Types.kt', class: 'acme.' + owner, method }, source);
  for (const method of ['equals', 'hashCode', 'toString', 'component1', 'copy', 'copy$default']) assert.ok(check('Generated', method), method);
  for (const method of ['equals', 'hashCode', 'toString']) assert.equal(check('Custom', method), undefined, method);
  assert.ok(check('Custom', 'component1'));
  assert.equal(check('Ordinary', 'copy'), undefined);
  assert.equal(check('Fake', 'copy'), undefined);
  assert.equal(check('Outer$Generated', 'copy'), undefined);
});

test('the JVM stamp follows linked file bytes and hashes project jars with equal size and mtime', t => {
  const { c, put } = fixture(t), stamp = paths => m.runners().classpathStamp(c.repo,paths);
  put('build/lib.jar','abc');
  const jar = path.join(c.repo,'build/lib.jar'), time = new Date(1700000000000);
  fs.utimesSync(jar,time,time);
  const old = stamp([jar]);
  put('build/lib.jar','def'); fs.utimesSync(jar,time,time);
  assert.notEqual(stamp([jar]),old);
  if (process.platform !== 'win32') {
    put('classes/Foo.class','abc'); put('build/out/.keep','');
    fs.symlinkSync(path.join(c.repo,'classes/Foo.class'),path.join(c.repo,'build/out/Foo.class'));
    const out = [path.join(c.repo,'build/out')], first = stamp(out);
    assert.ok(first); put('classes/Foo.class','def'); assert.notEqual(stamp(out),first);
  }
});

test('classpath stamp hashes a project JAR reached through a directory alias', t => {
  const { c, put } = fixture(t), outside = fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-alias-'));
  t.after(() => fs.rmSync(outside,{recursive:true,force:true}));
  const alias = path.join(outside,'project'), time = new Date(1700000000000);
  fs.symlinkSync(c.repo,alias,'junction');
  const file = path.join(alias,'build/lib.jar');
  function stamp(text) {
    put('build/lib.jar',text); fs.utimesSync(file,time,time);
    return m.runners().classpathStamp(c.repo,[file]);
  }
  const first = stamp('abc');
  assert.ok(first); assert.notEqual(stamp('def'),first);
});

test('classpath stamp hashes a project JAR reached through a case alias of the repo (skipped on a case-sensitive filesystem)', t => {
  const { c, put } = fixture(t), upper = path.join(path.dirname(c.repo),path.basename(c.repo).toUpperCase()), time = new Date(1700000000000);
  if (!fs.existsSync(upper)) return t.skip('case-sensitive filesystem');
  const file = path.join(upper,'build/lib.jar');
  const stamp = (text,repo = c.repo,jar = file) => { put('build/lib.jar',text); fs.utimesSync(file,time,time); return m.runners().classpathStamp(repo,[jar]); };
  const first = stamp('abc'), lower = path.join(c.repo,'build/lib.jar');
  assert.ok(first); assert.notEqual(stamp('def'),first);
  assert.notEqual(stamp('ghi',upper,lower),stamp('jkl',upper,lower),'the repo path is a case alias');
});

test('Go selects compact directives, directives after an empty block, quoted paths and modules reachable through undecodable paths', t => {
  const { c, put } = fixture(t);
  put('app/x.go',''); put('a space/go.mod','module dep'); put('a space/dep.go','');
  for (const [file,line] of [
    ['go.work','use(\n "./a space" // comment\n)'],
    ['go.work','replace(\n a v1.0.0 => `./a space`\n)'],
    ['go.work',String.raw`use "./a\x20space"`],
    ['app/go.mod','replace(\n a => "../a space" // comment\n)'],
    ['app/go.mod',String.raw`replace a => "../a\040space"`],
    ['app/go.mod',String.raw`replace a => "../a\u0020space"`],
    ['go.work',String.raw`use "./a\U00000020space"`],
    ['go.work',String.raw`use "./bad\qescape"`],
    ['go.work','use "unterminated\\'],
    ['go.work','use ()\nuse "./a space"'],
    ['app/go.mod','replace ()\nreplace a => "../a space"'],
  ]) {
    put('go.work','use ./app\n'); put('app/go.mod','module app\n');
    fs.appendFileSync(path.join(c.repo,file),line.replaceAll('\n','\r\n')+'\r\n');
    assert.ok(inputFiles(c,{ language:'go', file:'app/x.go' }).includes('a space/dep.go'),line);
  }
});

test('a linked directory or a vanished class makes the JVM stamp incomplete', t => {
  const { c, put } = fixture(t), dir = path.join(c.repo,'build'), stamp = () => m.runners().classpathStamp(c.repo,[dir]);
  put('classes/Foo.class','a'); put('build/Bar.class','b');
  fs.symlinkSync(path.join(c.repo,'classes'),path.join(dir,'linked'),'junction');
  assert.equal(stamp(),undefined);
  fs.rmSync(path.join(dir,'linked'));
  const read = fs.readdirSync;
  t.mock.method(fs,'readdirSync',function(file,...args) {
    const entries = read.call(this,file,...args);
    if (file === dir) fs.unlinkSync(path.join(dir,'Bar.class'));
    return entries;
  });
  assert.equal(stamp(),undefined);
});

test('Go workspace replacements select packages in both single and grouped directives', t => {
  const { c, put } = fixture(t);
  put('app/go.mod','module app'); put('app/x.go','');
  for (const dir of ['one','two words']) { put(dir+'/go.mod','module dep'); put(dir+'/dep.go',''); }
  put('go.work','use ./app\nreplace a => ./one\nreplace (\n b v1.0.0 => "./two words" // local\n)\n');
  const inputs = inputFiles(c,{ language:'go', file:'app/x.go' });
  assert.ok(inputs.includes('one/dep.go') && inputs.includes('two words/dep.go'));
});

test('the manifest selector and Fingerprint read no manifest linked outside the repository', {skip:process.platform === 'win32'}, t => {
  const { c, put } = fixture(t), outside = fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-manifests-'));
  t.after(() => fs.rmSync(outside,{ recursive:true, force:true }));
  const marker = fs.realpathSync(outside) + '/manifest';
  fs.writeFileSync(marker,'{}');
  put('app/x.go',''); put('app/x.rs',''); put('app/x.ts','');
  for (const name of ['app/go.mod','go.work','Cargo.toml','app/Cargo.toml','package.json','app/package.json','app/tsconfig.json'])
    fs.symlinkSync(marker,path.join(c.repo,name));
  const reads = [], read = fs.readFileSync;
  t.mock.method(fs,'readFileSync',function(file,...args) {
    if (typeof file === 'string' && fs.existsSync(file) && fs.realpathSync(file) === marker) reads.push(file);
    return read.call(this,file,...args);
  });
  for (const [language,ext] of [['go','go'],['rust','rs'],['typescript','ts']])
    m.fingerprint(c,{ language, file:'app/x.' + ext, tests:[] });
  assert.deepEqual(reads,[]);
});

test('Go manifest comments select no module and long runs of blank lines take bounded time', t => {
  const { c, put } = fixture(t);
  put('app/x.go',''); put('app/go.mod','module app\n// replace old => ../other\nreplace (\n // legacy\u2028old => ../other\n)\n');
  put('other/go.mod','module other'); put('other/x.go','');
  put('go.work','go 1.26\n'+'\n'.repeat(32000)+'// comment\nuse ./app // replace old => ./other\n');
  const start = performance.now(), inputs = inputFiles(c,{ language:'go', file:'app/x.go' });
  assert.ok(performance.now()-start < 200);
  assert.ok(!inputs.includes('other/x.go'));
});

test('a POM dependency edit refreshes the Maven classpath and a cache hit preserves its stamp', {skip:process.platform === 'win32'}, async t => {
  const { c, put } = fixture(t), runDir = path.join(c.data,'run'), cacheDir = path.join(c.data,'classpath');
  fs.rmSync(path.join(c.repo,'build.gradle')); fs.mkdirSync(runDir,{ recursive:true });
  put('pom.xml','<project/>'); put('marker.jar','marker');
  put('jdk/bin/java',`#!${process.execPath}\nconsole.error('openjdk version "21"');`);
  put('mvnw',`#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
fs.mkdirSync('target/classes',{recursive:true}); fs.mkdirSync('target/test-classes',{recursive:true});
const out = process.argv.find(s => s.startsWith('-Dmdep.outputFile='));
if (out) fs.writeFileSync(out.slice(out.indexOf('=')+1),fs.readFileSync('pom.xml','utf8').includes('marker') ? path.resolve('marker.jar') : '');`);
  for (const f of ['jdk/bin/java','mvnw']) fs.chmodSync(path.join(c.repo,f),0o755);
  for (const [k,v] of Object.entries({ JAVA_HOME:path.join(c.repo,'jdk'), MUTAGATE_OFFLINE:'1' })) {
    const old = process.env[k]; process.env[k] = v; t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
  const target = { ...m.resolveTargets(c,'src/test/java/acme/FooTest.java').targets[0], tests:['src/test/java/acme/FooTest.java'], testNames:[] };
  async function classpath() {
    await assert.rejects(m.runners().pit(c,target,runDir,{ cwd:c.repo, deadline:Date.now()+10000 }),/offline/);
    return JSON.parse(fs.readFileSync(path.join(cacheDir,fs.readdirSync(cacheDir)[0]))).cp;
  }
  assert.ok(!(await classpath()).includes(path.join(c.repo,'marker.jar')));
  put('pom.xml','<project><dependencies><dependency><artifactId>marker</artifactId></dependency></dependencies></project>');
  assert.ok((await classpath()).includes(path.join(c.repo,'marker.jar')));
  const cache = path.join(cacheDir,fs.readdirSync(cacheDir)[0]);
  fs.utimesSync(cache,1700000000,1700000000);
  await classpath();
  assert.equal(fs.statSync(cache).mtimeMs,1700000000000,'a compile cache hit must not write a second stamp');
});

for (const mode of ['native','large inode IDs','linked large inode IDs']) test(`a write stamp bounds a deep directory walk without comparing a partial stamp (${mode})`, t => {
  const {c,put} = fixture(t), root = path.join(c.repo,'build/classes'), stamp = () => m.runners().classpathStamp(c.repo,[root],true);
  put('build/classes/Foo.class','clean');
  if (mode === 'linked large inode IDs') {
    const linked = path.join(c.repo,'linked'); fs.mkdirSync(linked);
    fs.symlinkSync(linked,path.join(root,'d'),'junction');
  }
  const deep = path.join(root,...Array(66).fill('d')); fs.mkdirSync(deep,{recursive:true});
  for (const method of ['lstatSync','statSync']) {
    const stat = fs[method];
    t.mock.method(fs,method,function(file,...args) {
      assert.notEqual(file,deep,'the walk must stop before reaching the deepest entry');
      const s = stat.call(this,file,...args);
      if (mode !== 'native' && s?.isDirectory()) {
        const ino = 2n ** 60n + BigInt(path.relative(root,file).split(path.sep).filter(Boolean).length);
        s.ino = args[0]?.bigint ? ino : Number(ino); // Distinct Windows file IDs can round to the same Number.
      }
      return s;
    });
  }
  const before = stamp(); assert.ok(before);
  put('build/classes/Foo.class','raced');
  assert.equal(stamp(),before,'a bounded walk returns one constant, not its partial file keys');
  assert.equal(before,'bounded-classpath','the walk must reach its depth bound');
});
// width class files in one directory, all mocked onto one real file; the bound counts the root too.
const wideStamp = (t, width) => {
  const {c,put} = fixture(t), root = path.join(c.repo,'build/classes'), stamp = () => m.runners().classpathStamp(c.repo,[root],true);
  put('build/classes/Foo.class','clean');
  const file = path.join(root,'Foo.class'), read = fs.readdirSync, lstat = fs.lstatSync, stat = fs.statSync;
  let visited = 0;
  t.mock.method(fs,'readdirSync',function(dir,...args) {
    return dir === root ? Array.from({length:width},(_,i)=>'Foo'+i+'.class') : read.call(this,dir,...args);
  });
  t.mock.method(fs,'lstatSync',function(p,...args) {
    if (path.dirname(p) === root) { assert.ok(++visited <= 200000,'the walk must stop at its entry bound'); p = file; }
    return lstat.call(this,p,...args);
  });
  t.mock.method(fs,'statSync',function(p,...args) { return stat.call(this,path.dirname(p) === root ? file : p,...args); });
  const before = stamp(); assert.ok(before); visited = 0;
  put('build/classes/Foo.class','raced!');
  return [before, stamp()];
};
test('a write stamp bounds a wide directory walk without comparing a partial stamp', t => {
  const [before, after] = wideStamp(t, 200001);
  assert.equal(after,before,'a bounded walk returns one constant, not its partial file keys');
  assert.equal(before,'bounded-classpath','the walk must reach its entry bound');
});
test('a write stamp sees a write in a classpath of a large project (#103): 12,000 class files are below the bound', t => {
  const [before, after] = wideStamp(t, 12000);
  assert.notEqual(after,before,'a large classpath must not hide a build during PIT');
});

// The fake tools run the real PIT adapter; only its pinned tool JAR manifest is empty.
const pitRaceSkip = process.platform === 'win32' && 'fake tools use POSIX shebangs and filesystem fixtures (symlinks, permissions, FIFOs)';
for (const build of ['gradle','maven']) for (const language of ['java','kotlin']) for (const changes of ['once','twice'])
  test(`PIT ${build}/${language} discards a JAR race ${changes}`, {skip:pitRaceSkip}, async t => {
    await pitRace(t,{build,language,changes});
  });
test('PIT keeps a quiet run with a link to nothing in a class directory', {skip:pitRaceSkip}, async t => {
  await pitRace(t,{build:'gradle',language:'java',changes:'dangling'});
});
for (const changes of ['link-cycle','directory-cycle','unreadable-directory','fifo','unreadable-stat'])
  test(`PIT keeps a quiet run with ${changes} in a class directory`, {skip:pitRaceSkip}, async t => {
    await pitRace(t,{build:'gradle',language:'java',changes});
  });
for (const changes of ['restore','class','alias','linked-directory','failed','missing-report','dangling-target'])
  test(`PIT detects ${changes} during the tool run`, {skip:pitRaceSkip}, async t => {
    await pitRace(t,{build:'gradle',language:'java',changes});
  });
test('PIT retry and infrastructure error preserve the last below total before a smaller pass (#73, #103)', {skip:process.platform === 'win32'}, async t => {
  for (const changes of ['once', 'twice']) await t.test(changes, t => pitRace(t, {build:'gradle',language:'java',changes,drop:true}));
});
async function pitRace(t,{build,language,changes,drop=false}) {
  const {c,put} = fixture(t), calls = path.join(c.data,'pit-calls'), compiles = path.join(c.data,'compiles');
  const test = `src/test/${language}/acme/FooTest.${language === 'java' ? 'java' : 'kt'}`;
  if (language === 'kotlin') {
    fs.rmSync(path.join(c.repo,'src'),{recursive:true});
    put('src/main/kotlin/acme/Foo.kt','package acme\nclass Foo { fun value() = 1 }'); put(test,'package acme\nclass FooTest {}');
  }
  if (build === 'maven') { fs.rmSync(path.join(c.repo,'build.gradle')); put('pom.xml','<project/>'); }
  const main = path.join(c.repo,build === 'maven' ? 'target/classes' : 'build/classes'), tests = path.join(c.repo,build === 'maven' ? 'target/test-classes' : 'build/test-classes'), jar = path.join(c.repo,'build/lib.jar');
  const cls = path.join(main,'acme/Foo.class'), data = {cp:[main,tests,jar],main:[main],testClasses:[tests],source:[path.join(c.repo,'src/main',language)]};
  put(path.relative(c.repo,cls),'clean'); fs.mkdirSync(tests,{recursive:true}); put('build/lib.jar','clean');
  if (changes === 'alias') { fs.mkdirSync(c.data,{recursive:true}); fs.symlinkSync(c.repo,path.join(c.data,'alias'),'junction'); data.cp[2] = path.join(c.data,'alias/build/lib.jar'); }
  if (changes === 'linked-directory') {
    const linked = path.join(c.data,'classes'); fs.mkdirSync(c.data,{recursive:true});
    fs.renameSync(path.dirname(cls),linked); fs.symlinkSync(linked,path.dirname(cls),'junction');
  }
  const quiet = ['dangling','link-cycle','directory-cycle','unreadable-directory','fifo','unreadable-stat'].includes(changes);
  const odd = path.join(main,'acme/odd');
  if (changes === 'link-cycle') fs.symlinkSync('odd',odd);
  if (changes === 'directory-cycle') fs.symlinkSync(path.dirname(odd),odd);
  if (changes === 'fifo') assert.equal(spawnSync('mkfifo',[odd]).status,0);
  if (changes === 'unreadable-directory' || changes === 'unreadable-stat') {
    fs.mkdirSync(odd);
    const method = changes === 'unreadable-directory' ? 'readdirSync' : 'lstatSync', original = fs[method];
    t.mock.method(fs,method,function(file,...args) {
      if (file === odd) throw Object.assign(Error('permission denied'),{code:'EACCES'});
      return original.call(this,file,...args);
    });
  }
  const nowhere = path.join(c.data,'nowhere');
  if (changes.startsWith('dangling')) fs.symlinkSync(nowhere,path.join(main,'acme/gone'));
  put(build === 'maven' ? 'mvnw' : 'gradlew',`#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(compiles)},'x');
fs.writeFileSync(${JSON.stringify(jar)},'clean'); fs.writeFileSync(${JSON.stringify(cls)},'clean');
const out = process.argv.find(s => s.startsWith('-Dmdep.outputFile='));
if (out) fs.writeFileSync(out.slice(out.indexOf('=')+1),${JSON.stringify(jar)});
console.log('MUTAGATE_CP='+${JSON.stringify(JSON.stringify(data))});`);
  put('jdk/bin/java',`#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
if (args.includes('-version')) { console.error('openjdk version "21"'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(calls)},'x');
const n = fs.readFileSync(${JSON.stringify(calls)},'utf8').length, change = ${!quiet} && (n === 1 || ${changes === 'twice'} && (!${drop} || n <= 2));
if (change && ${changes === 'dangling-target'}) fs.writeFileSync(${JSON.stringify(nowhere)},'raced');
else if (change) {
 const file = ${JSON.stringify(['class','linked-directory'].includes(changes) ? cls : jar)}, old = fs.readFileSync(file), stat = fs.statSync(file);
 fs.writeFileSync(file,'raced');
 if (${changes === 'restore'}) { fs.writeFileSync(file,old); fs.utimesSync(file,stat.atime,stat.mtime); }
}
if (change && ${changes === 'failed'}) { console.error('baseline failed'); process.exit(1); }
const dir = args[args.indexOf('--reportDir')+1];
if (!change && ${changes === 'missing-report'}) process.exit(0);
fs.writeFileSync(path.join(dir,'mutations.xml'),'<mutations><mutation status="'+(change || ${drop}?'KILLED':'SURVIVED')+'"><sourceFile>Foo.${language === 'java' ? 'java' : 'kt'}</sourceFile><mutatedClass>acme.Foo</mutatedClass><mutatedMethod>value</mutatedMethod><methodDescription>()I</methodDescription><lineNumber>1</lineNumber><mutator>RETURNS</mutator><index>0</index><block>0</block><description>return changed</description></mutation></mutations>');`);
  for (const file of ['jdk/bin/java',build === 'maven' ? 'mvnw' : 'gradlew']) fs.chmodSync(path.join(c.repo,file),0o755);
  const old = process.env.JAVA_HOME; process.env.JAVA_HOME = path.join(c.repo,'jdk');
  t.after(() => { if (old === undefined) delete process.env.JAVA_HOME; else process.env.JAVA_HOME = old; });
  const read = fs.readFileSync, manifest = path.resolve(import.meta.dirname,'../references/jars.json');
  t.mock.method(fs,'readFileSync',function(file,...args) { return file === manifest ? '[]' : read.call(this,file,...args); });
  const registration = await m.register(c,test), key = m.targetKey(registration.targets[0]);
  if (drop) {
    await m.runTarget(c,key,async () => ({raw:Array.from({length:10},(_,i) => ({file:'Foo.java',class:'acme.Foo',line:1,method:'value',mutator:'RETURNS',description:'return changed',mutation_key:String(i),status:'SURVIVED'}))}));
    assert.equal(m.situation(c,key).result.status,'below');
    put(test,'package acme; public class FooTest {} // edited after below\n');
    await m.recordWrite(c,'retry-after-below',[test]);
  }
  const r = await m.runTarget(c,key);
  assert.ok(fs.existsSync(calls),r.error);
  const tries = quiet ? 'x' : 'xx';
  assert.equal(fs.readFileSync(calls,'utf8'),tries,'one retry, including when PIT failed');
  assert.equal(fs.readFileSync(compiles,'utf8'),tries,'retry checks the build again');
  assert.equal(r.status, ['twice','missing-report'].includes(changes) ? 'error' : drop ? 'unscored' : 'below',r.error);
  if (changes === 'twice') {
    assert.equal(r.agent_caused,false); assert.equal(r.score,null);
    assert.match(r.error,/the compiled classes changed during the mutation run; run it again when no build runs/);
    assert.equal(m.verdict(c,key,undefined,r).code,3);
  }
  if (changes === 'missing-report') assert.match(r.error,/ENOENT/,'a retry cannot read the discarded report');
  assert.equal(m.loadResult(c,key,m.state(c).targets[key]).status,r.status,'no rejected pass was published');
  if (drop) {
    if (changes === 'twice') {
      assert.equal(m.state(c).targets[key].belowMutants,10);
      assert.equal((await m.runTarget(c,key)).status,'unscored');
      assert.equal(fs.readFileSync(calls,'utf8'),'xxx');
    }
    assert.match(m.situation(c,key).result.error,/10 to 1/);
    const stop = await m.gate(c,{hook:true}); assert.equal(stop.block,true); assert.match(stop.reason,/10 to 1/);
    assert.equal(m.situation(c,key).blocks,0);
    assert.equal((await m.gate(c,{hook:true})).block,false);
  }
}

test('TypeScript inputs follow local package links, parent runner config and relative tsconfig bases', t => {
  const { c, put } = fixture(t);
  put('app/package.json','{"dependencies":{"@acme/rates":"*"}}'); put('app/x.ts','');
  put('rates/package.json','{}'); put('rates/index.ts','');
  fs.mkdirSync(path.join(c.repo,'node_modules/@acme'),{recursive:true});
  fs.symlinkSync(path.join(c.repo,'rates'),path.join(c.repo,'node_modules/@acme/rates'),'junction');
  put('jest.config.cjs',''); put('vitest.config.ts',''); put('vite.config.js','');
  put('app/tsconfig.json','{"extends":["../configs/build","../configs/test.json"]}');
  put('configs/test.json','{}'); put('configs/build.json','{"extends":"./root"}'); put('configs/root.json','{}');
  const files = inputFiles(c,{ language:'typescript', file:'app/x.ts' });
  for (const f of ['rates/index.ts','jest.config.cjs','vitest.config.ts','vite.config.js','configs/build.json','configs/root.json','configs/test.json'])
    assert.ok(files.includes(f),f);
});

test('a mainRoots directory inside node_modules stays in the Fingerprint inputs', t => {
  const { c, put } = fixture(t);
  put('node_modules/rates/android/acme/Rates.java','');
  const files = inputFiles({ ...c, config:{ ...c.config, mainRoots:['node_modules/rates/android'] } },{ language:'java', file:'src/test/java/acme/FooTest.java' });
  assert.ok(files.includes('node_modules/rates/android/acme/Rates.java'));
});

test('a Go selection reads each workspace file once', t => {
  const { c, put } = fixture(t), mods = ['m0','m1','m2','m3'], work = path.join(c.repo,'go.work'), read = fs.readFileSync;
  for (const mod of mods) put(mod+'/go.mod','module '+mod);
  put('m0/x.go',''); put('go.work','use (\n'+mods.map(mod => ' ./'+mod).join('\n')+'\n)\n');
  let reads = 0;
  const {dev,ino} = fs.statSync(work,{bigint:true});
  t.mock.method(fs,'readFileSync',function(file,...args) {
    const stat = typeof file === 'number' && fs.fstatSync(file,{bigint:true});
    if (file === work || stat && stat.dev === dev && stat.ino === ino) reads++;
    return read.call(this,file,...args);
  });
  assert.ok(inputFiles(c,{ language:'go', file:'m0/x.go' }).includes('m3/go.mod'));
  assert.equal(reads,1);
});

test('Cargo includes unused local workspace dependency paths in the Fingerprint', t => {
  const { c, put } = fixture(t);
  put('Cargo.toml','[workspace.dependencies]\nunused = { path = "other" }');
  put('app/Cargo.toml','[package]\nname = "app"'); put('app/lib.rs','');
  put('other/Cargo.toml','[package]\nname = "other"'); put('other/lib.rs','');
  assert.ok(inputFiles(c,{ language:'rust', file:'app/lib.rs' }).includes('other/lib.rs'));
});

test('fingerprints ignore unrelated modules and documentation but track dependencies and resources', t => {
  const { c, put } = fixture(t);
  for (const module of ['app', 'dependency', 'unrelated']) {
    put(module + '/build.gradle', module === 'app' ? "dependencies { implementation project(':dependency') }" : '');
    put(module + '/src/main/java/Value.java', 'class Value {}');
  }
  const target = { module: 'app', file: 'app/src/main/java/Value.java', tests: [] };
  const before = m.fingerprint(c, target);
  put('unrelated/src/main/java/Value.java', 'changed');
  put('README.md', 'changed');
  put('app/docs/notes.txt', 'changed');
  assert.equal(m.fingerprint(c, target), before);
  put('dependency/src/main/java/Value.java', 'dependency changed');
  assert.notEqual(m.fingerprint(c, target), before);
  const next = m.fingerprint(c, target);
  put('app/src/main/resources/rules.json', '{"feature":true}');
  assert.notEqual(m.fingerprint(c, target), next);
  assert.ok(!inputFiles(c, target).some(f => f.startsWith('unrelated/')));
});

test('invalid glob configuration diagnoses the error and commas outside braces stay literal', t => {
  const { c, put } = fixture(t);
  assert.equal(m.glob('one,two').test('one'), false);
  assert.equal(m.glob('one,two').test('one,two'), true);
  put('.mutagate/config.json', JSON.stringify({ testGlobs: ['**/*.{java'] }));
  const config = m.configFor(c.repo, c.root, {}, {});
  assert.match(config.errors.join(), /glob/);
  assert.deepEqual(config.config.testGlobs, m.DEFAULTS.testGlobs);
});

test('empty check fails at the executable boundary with a session diagnostic', t => {
  const { invoke } = fixture(t);
  const result = invoke(['check', '--wait', '0']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /no targets checked.*MUTAGATE_SESSION/);
});

test('waived timeouts and uncovered mutants do not inflate eligible counters', t => {
  const { c, put } = fixture(t);
  const target = m.resolveTargets(c, 'src/test/java/acme/FooTest.java').targets[0];
  const raw = ['TIMED_OUT', 'NO_COVERAGE'].map((status, i) => ({ ...mutant, status, line: i + 1 }));
  put('.mutagate/waivers.json', JSON.stringify({ schema: 1, waivers: raw.map(x => ({
    id: m.hash(`${target.file}:${x.line}:${x.mutator}:${x.method}:`), target: target.target, reason: 'reviewed equivalent'
  })) }));
  const result = norm(raw, c, target);
  assert.equal(result.waived, 2);
  assert.equal(result.no_coverage, 0);
  assert.equal(result.timed_out, 0);
});

for (const executable of ['mutagate.mjs', 'mutagate-hook.cjs']) for (const harness of ['claude', 'codex', 'opencode', 'pi']) {
  test(executable + ' ' + harness + ' executable completion blocks, honors cap and permits a repaired result', async t => {
    const { c, invoke } = fixture(t, executable), e = executable === 'mutagate.mjs' ? m : createRequire(import.meta.url)('../scripts/mutagate-hook.cjs'); // a Result is fresh only for the engine file that made it (#58)
    await e.register(c, 'src/test/java/acme/FooTest.java');
    const key = Object.keys(e.state(c).targets)[0];
    await e.runTarget(c, key, async () => ({ raw: [mutant] }));
    for (const event of harness === 'claude' ? ['TaskCompleted', 'SubagentStop'] : ['Stop', 'SubagentStop']) {
      const result = invoke(['hook', event], { harness, stop_hook_active: true });
      assert.equal(result.status, 2, result.stderr);
      assert.equal(JSON.parse(result.stdout).decision, 'block');
    }
    const capped = invoke(['hook', 'Stop'], { harness });
    assert.equal(capped.status, 0);
    assert.match(capped.stdout, /round cap/);
    await e.runTarget(c, key, async () => ({ raw: [{ ...mutant, status: 'KILLED' }] }));
    const repaired = invoke(['hook', 'Stop'], { harness });
    assert.equal(repaired.status, 0);
    assert.equal(repaired.stdout, '');
    assert.deepEqual(fs.readdirSync(path.join(c.data, 'reports')), []);
  });
}

test('multi-file patch registers each test at the executable boundary', t => {
  const { c, put, invoke } = fixture(t);
  put('src/main/java/acme/Bar.java', 'package acme; class Bar {}');
  put('src/test/java/acme/BarTest.java', 'package acme; class BarTest {}');
  const result = invoke(['hook', 'PostToolUse'], { harness: 'codex', tool_name: 'apply_patch', tool_input: {
    command: '*** Begin Patch\n*** Update File: src/test/java/acme/FooTest.java\n*** Add File: src/test/java/acme/BarTest.java\n*** End Patch'
  } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(Object.keys(m.state(c).targets).length, 2);
});

test('shipped hook template is generated from the installer configuration', async () => {
  const { sharedHooks } = await import('./generate-hooks.mjs');
  const shipped = JSON.parse(fs.readFileSync(new URL('../scripts/hooks.json', import.meta.url)));
  assert.deepEqual(shipped, sharedHooks());
  // Codex rejects additionalContextLimit on events that cannot emit additionalContext.
  for (const [event, groups] of Object.entries(m.hookConfig('codex').hooks)) for (const handler of groups.flatMap(group => group.hooks))
    assert.equal('additionalContextLimit' in handler, !['Stop', 'SubagentStop'].includes(event), event);
});

test('Kotlin corpus source and raw evidence hashes match their labeled version', async () => {
  const { createHash } = await import('node:crypto');
  const base = new URL('./fixtures/kotlin-gradle/', import.meta.url);
  const corpus = JSON.parse(fs.readFileSync(new URL('labeled-mutants.json', base)));
  const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  for (const [file, digest] of Object.entries(corpus.source_sha256)) {
    assert.equal(sha256(new URL('src/main/kotlin/acme/' + file, base)), digest);
  }
  assert.equal(sha256(new URL('./corpus/kotlin-unfiltered.xml', import.meta.url)), corpus.raw_xml_sha256);
});

test('same-file marker interfaces permit data-class filtering without losing overrides', () => {
  const source = `package acme
interface Marker
interface Empty {}
interface Behavioral { fun hashCode(): Int }
interface Derived : Marker
open class Base { override fun hashCode() = 9 }
data class Safe(val value: Int) : Marker, acme.Empty
data class Custom(val value: Int) : Marker { override fun hashCode() = value * 7 }
data class Unknown(val value: Int) : External
data class Inherited(val value: Int) : Base()
data class Risky(val value: Int) : Behavioral
data class Transitive(val value: Int) : Derived
`;
  const check = (owner, method = 'hashCode') => dataClassRule({ file: 'Types.kt', class: 'acme.' + owner, method }, source);
  assert.ok(check('Safe'));
  assert.ok(check('Custom', 'component1'));
  for (const owner of ['Custom', 'Unknown', 'Inherited', 'Risky', 'Transitive']) assert.equal(check(owner), undefined, owner);
  assert.equal(dataClassRule({ file: 'Types.kt', class: 'acme.Bad', method: 'hashCode' }, 'package acme\ninterface Marker\n : External\ndata class Bad(val n: Int) : Marker'), undefined);
});

test('installed hook runtime is generated from the core and used by every installer', async t => {
  const { hookRuntime } = await import('./generate-hook-runtime.mjs');
  assert.equal(fs.readFileSync(new URL('../scripts/mutagate-hook.cjs', import.meta.url), 'utf8'), hookRuntime());
  assert.deepEqual(Object.keys(createRequire(import.meta.url)('../scripts/mutagate-hook.cjs')).sort(), Object.keys(m).sort(), 'the runtime exports the names of mutagate.mjs (#58)');
  assert.match(hookRuntime(), /'export function eligible/); // Preserve embedded runner source.
  const { c } = fixture(t);
  for (const harness of ['claude', 'codex']) {
    const entries = Object.values(m.hookConfig(harness).hooks).flatMap(groups => groups.flatMap(group => group.hooks));
    assert.ok(entries.every(entry => process.platform === 'win32' ? entry.command.includes('mutagate-hook.cjs') : entry.command.startsWith(`f='${path.resolve(import.meta.dirname, '../scripts/hook')}' `))); // Windows: absolute Node and runtime
  }
  assert.match(fs.readFileSync(new URL('../scripts/hook', import.meta.url), 'utf8'), /"\$d\/mutagate-hook\.cjs" hook "\$@"/);
  for (const harness of ['opencode', 'pi']) {
    m.install(c, harness);
    const file = path.join(c.repo, harness === 'opencode' ? '.opencode/plugins/mutagate.js' : '.pi/extensions/mutagate.ts');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /mutagate-hook.cjs/); assert.ok(text.includes(`harness: '${harness}'`), `${file}: the harness's own adapter`);
  }
});

test('the hook runtime runs main only when node runs it: a require with the runtime path in argv[1] runs nothing (#58)', () => {
  const r = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', path.resolve(import.meta.dirname, '../scripts/mutagate-hook.cjs'), 'x'], { encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
});

test('hook installation remains idempotent when the package path has no skill name', { skip: process.platform === 'win32' }, async t => {
  const { packageSkill } = await import('./package.mjs');
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'package-check-')));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })); // SessionStart starts a detached prune
  const installed = path.join(parent, 'runtime'), repo = path.join(parent, 'project');
  packageSkill(installed);
  fs.mkdirSync(repo);
  assert.ok(!fs.existsSync(path.join(installed, 'scripts/mutagate.mjs')), 'the package ships the engine once, as mutagate-hook.cjs (#58)');
  for (const operation of ['install', 'install', 'uninstall']) {
    const result = spawnSync(path.join(installed, 'scripts/mutagate'), [operation, '--agent', 'claude', '--repo', repo], { encoding: 'utf8' }); // the CLI wrapper of the package
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(fs.readFileSync(path.join(repo, '.claude/settings.json')));
    assert.equal(config.hooks.Stop?.length || 0, operation === 'uninstall' ? 0 : 1);
    if (operation === 'install') { assert.match(result.stdout, /machine-local/); assert.equal(config.hooks.Stop[0].hooks[0].command, `f='${installed}/scripts/hook' && [ -f "$f" ] && sh "$f" Stop # mutagate`); } // skill outside the repo: absolute wrapper, no Node path
  }
  // A removed Node in scripts/.node-path (nvm uninstall, brew cleanup) falls back to PATH; a removed skill dir fails open, also under dash.
  assert.equal(spawnSync(path.join(installed, 'scripts/mutagate'), ['install', '--agent', 'claude', '--repo', repo]).status, 0);
  fs.writeFileSync(path.join(installed, 'scripts/.node-path'), path.join(parent, 'gone/bin/node'));
  const hooks = JSON.parse(fs.readFileSync(path.join(repo, '.claude/settings.json'))).hooks, env = { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH, CLAUDE_PLUGIN_DATA: path.join(parent, 'data') };
  delete env.MUTAGATE_NODE;
  const start = spawnSync('sh', ['-c', hooks.SessionStart[0].hooks[0].command], { cwd: repo, env, input: JSON.stringify({ cwd: repo, session_id: 'abs' }), encoding: 'utf8' });
  assert.equal(start.status, 0, start.stderr); assert.match(start.stdout, /^mutagate \S+ active\./m);
  fs.rmSync(installed, { recursive: true });
  for (const shell of ['sh', ...(fs.existsSync('/bin/dash') ? ['/bin/dash'] : [])]) { const status = spawnSync(shell, ['-c', hooks.Stop[0].hooks[0].command], { cwd: repo, env, input: '{}' }).status; assert.ok(status !== 0 && status !== 2, `${shell}: ${status}`); }
});

test('project install with the skill inside the Git repo writes the same repo-relative config at any location', { skip: process.platform === 'win32' && 'a Windows install writes the absolute Node and runtime paths (ADR-0013)' }, async t => {
  const { packageSkill } = await import('./package.mjs');
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portable-')));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const files = ['.claude/settings.json', '.codex/hooks.json', '.opencode/plugins/mutagate.js', '.pi/extensions/mutagate.ts'];
  const configs = ['one', 'two words'].map(name => {
    const repo = path.join(parent, name, 'repo'), skill = path.join(repo, 'tools/gate'); // no "mutagate" in the command: removal matches the wrapper
    packageSkill(skill);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
    const own = ['sh "$CLAUDE_PROJECT_DIR/.claude/scripts/hook" lint', 'sh "$(git rev-parse --show-toplevel)/.claude/scripts/hook" Stop'].map(command => ({ type: 'command', command })); // unrelated wrappers survive install and uninstall
    fs.mkdirSync(path.join(repo, '.claude')); fs.writeFileSync(path.join(repo, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: own }] } }));
    for (const operation of ['install', 'install', 'uninstall', 'install']) for (const agent of ['claude', 'codex', 'opencode', 'pi']) {
      const result = spawnSync(process.execPath, [path.join(skill, 'scripts/mutagate-hook.cjs'), operation, '--agent', agent, '--repo', repo], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /machine-local/);
    }
    const texts = files.map(f => fs.readFileSync(path.join(repo, f), 'utf8'));
    for (const d of ['.opencode', '.pi']) fs.rmSync(path.join(repo, d), { recursive: true }); // doctor must find the native hooks alone
    const doctor = spawnSync(process.execPath, [path.join(skill, 'scripts/mutagate-hook.cjs'), 'doctor', '--repo', repo], { encoding: 'utf8', env: { // no user install counts
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE_|CODEX_)/.test(k))), HOME: path.join(parent, 'home'), XDG_CONFIG_HOME: path.join(parent, 'home/.config'), CLAUDE_PLUGIN_DATA: path.join(parent, 'data') } });
    assert.match(doctor.stdout, /PASS adapter installed/, doctor.stdout + doctor.stderr);
    return texts;
  });
  assert.deepEqual(configs[0], configs[1]);
  for (const text of configs[0]) assert.ok(!text.includes(parent) && !text.includes(process.execPath), text);
  const claude = JSON.parse(configs[0][0]).hooks;
  assert.deepEqual(claude.Stop, [{ hooks: [{ type: 'command', command: 'sh "$CLAUDE_PROJECT_DIR/.claude/scripts/hook" lint' }, { type: 'command', command: 'sh "$(git rev-parse --show-toplevel)/.claude/scripts/hook" Stop' }] }, { hooks: [{ type: 'command', command: 'f="$(git rev-parse --show-toplevel)/tools/gate/scripts/hook" && [ -f "$f" ] && sh "$f" Stop # mutagate', timeout: 600 }] }]);
  assert.equal(claude.PostToolUse[0].hooks[1].command, 'f="$(git rev-parse --show-toplevel)/tools/gate/scripts/hook" && [ -f "$f" ] && sh "$f" PostToolUse --mutate # mutagate');
  assert.match(configs[0][2], /"\.\.\/\.\.\/tools\/gate\/scripts\/mutagate-hook\.cjs"/);
  assert.match(configs[0][3], /"\.\.\/\.\.\/tools\/gate\/scripts\/mutagate-hook\.cjs"/);
});

test('hooks under Node older than 22 stay inactive and say so at session start', async t => {
  const { c } = fixture(t), versions = process.versions;
  t.after(() => Object.defineProperty(process, 'versions', { value: versions }));
  Object.defineProperty(process, 'versions', { value: { ...versions, node: '21.7.3' } });
  const hook = async (x, p, event) => { const w = x.profile.write(await m.handleHook(x, p, event), event), o = w.stdout && w.stdout.startsWith('{') ? { out: JSON.parse(w.stdout) } : w.stdout ? { text: w.stdout.slice(0, -1) } : {}; return { code: w.code, ...o }; };
  assert.deepEqual(await hook(c, {}, 'SessionStart'), { code: 0, text: 'mutagate inactive: hooks run Node 21.7.3; need 22+. Set MUTAGATE_NODE or rerun install.' });
  assert.deepEqual(await hook({ ...c, harness: 'pi', profile: m.harness().profiles.pi }, {}, 'SessionStart'), { code: 0, out: { systemMessage: 'mutagate inactive: hooks run Node 21.7.3; need 22+. Set MUTAGATE_NODE or rerun install.' } });
  assert.deepEqual(await hook(c, { tool_name: 'Write', tool_input: { file_path: 'src/test/java/acme/FooTest.java' } }, 'PostToolUse'), { code: 0 });
  assert.deepEqual(m.state(c).targets, {});
});

test('portable hook identity survives skill relocation and Git failure', { skip: process.platform === 'win32' }, async t => {
  const { packageSkill } = await import('./package.mjs');
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-identity-')));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  for (const agent of ['claude', 'codex']) {
    const repo = path.join(parent, agent), original = path.join(repo, 'tools/gate'), moved = path.join(repo, 'tools/quality');
    packageSkill(original);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
    const file = path.join(repo, agent === 'claude' ? '.claude/settings.json' : '.codex/hooks.json');
    const own = { type: 'command', command: 'sh "$(git rev-parse --show-toplevel)/.claude/scripts/hook" Stop' };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [own] }] } }));
    const invoke = (skill, operation, env = process.env) => {
      const result = spawnSync(process.execPath, [path.join(skill, 'scripts/mutagate-hook.cjs'), operation, '--agent', agent, '--repo', repo], { env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    const stop = () => JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop.flatMap(g => g.hooks);
    invoke(original, 'install');
    // Upgrade an existing unmarked command while its old path is still known.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(' # mutagate', ''));
    invoke(original, 'install');
    assert.equal(stop().length, 2);
    fs.renameSync(original, moved);
    const { default: helper } = await import(path.join(moved, 'scripts/install.cjs'));
    assert.equal(helper.installStamp({ repo }, agent, 'project'), `${m.VERSION}:project`);
    invoke(moved, 'install');
    assert.equal(stop().length, 2, 'relocation must replace the old command');
    assert.ok(stop()[1].command.includes('/tools/quality/scripts/hook'));
    invoke(moved, 'uninstall');
    assert.deepEqual(stop(), [own]);
    invoke(moved, 'install');
    const noGit = { ...process.env, PATH: path.join(parent, 'missing-bin') };
    invoke(moved, 'install', noGit);
    assert.equal(stop().length, 2, 'absolute fallback must replace the portable command');
    assert.ok(stop()[1].command.startsWith(`f='${moved}/scripts/hook' `));
    invoke(moved, 'install');
    invoke(moved, 'uninstall', noGit);
    assert.deepEqual(stop(), [own], 'uninstall must also work without Git');
  }
});

test('portable hook command fails open without Git, the skill dir or Node, also under dash; Claude commands that cannot block exit 0', { skip: process.platform === 'win32' }, t => {
  const root = path.resolve(import.meta.dirname, '..'), commands = Object.values(m.hookConfig('claude', { repo: root }).hooks).flatMap(groups => groups[0].hooks.map(h => h.command));
  assert.match(commands[0], /\[ -f "\$f" \]/);
  // Copilot runs .claude/settings.json hooks and denies the edit on a failed PreToolUse; gate and --mutate commands keep their exit code (ADR-0013).
  assert.deepEqual(commands.map(command => command.split('sh "$f" ').pop()), [`SessionStart --installed ${m.VERSION} || true # mutagate`, 'PreToolUse || true # mutagate', 'PostToolUse || true # mutagate', 'PostToolUse --mutate # mutagate', 'Stop # mutagate', 'SubagentStop # mutagate', 'TaskCompleted # mutagate']);
  assert.doesNotMatch(JSON.stringify(m.hookConfig('codex', { repo: root })), /\|\|/);
  const noGit = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-open-'))), noSkill = path.join(noGit, 'repo');
  t.after(() => fs.rmSync(noGit, { recursive: true, force: true }));
  fs.mkdirSync(noSkill); assert.equal(spawnSync('git', ['init', '-q'], { cwd: noSkill }).status, 0);
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(noGit) }; // dash exits 2 on a missing script
  for (const shell of ['sh', ...(fs.existsSync('/bin/dash') ? ['/bin/dash'] : [])]) for (const cwd of [noGit, noSkill]) for (const command of commands) {
    const { status, stdout } = spawnSync(shell, ['-c', command], { cwd, env, input: '{}', encoding: 'utf8' });
    if (command.includes('|| true')) assert.deepEqual([status, stdout], [0, ''], `${shell} in ${cwd}: ${command}`);
    else assert.ok(status !== 0 && status !== 2, `${shell} in ${cwd}: ${status}`);
  }
  // Copilot denies every edit on a failed preToolUse and runs `command` under PowerShell too: never `command`, every entry exits 0 (#35 D24).
  const copilot = Object.values(m.hookConfig('copilot', { repo: root }).hooks).flat(), pwsh = !spawnSync('pwsh', ['-Version']).error;
  assert.equal(copilot.length, 5); assert.ok(copilot.every(h => !('command' in h) && h.bash.startsWith('f="$(git rev-parse --show-toplevel)/scripts/hook" ') && h.bash.endsWith(' --harness copilot || true # mutagate') && h.powershell === 'exit 0 # mutagate'));
  for (const shell of ['sh', ...(fs.existsSync('/bin/dash') ? ['/bin/dash'] : [])]) for (const cwd of [noGit, noSkill]) for (const { bash } of copilot) {
    const { status, stdout } = spawnSync(shell, ['-c', bash], { cwd, env, input: '{}', encoding: 'utf8' });
    assert.deepEqual([status, stdout], [0, ''], `${shell} in ${cwd}: ${bash}`);
  }
  if (pwsh) for (const { powershell } of copilot) assert.deepEqual((({ status, stdout }) => [status, stdout])(spawnSync('pwsh', ['-NoProfile', '-Command', powershell], { input: '{}', encoding: 'utf8' })), [0, '']);
  const platform = process.platform; t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' }); const win = Object.values(m.hookConfig('copilot', { repo: root }).hooks).flat(); Object.defineProperty(process, 'platform', { value: platform });
  const q = s => `'${s.replaceAll("'", "''")}'`; // only a win32 install writes a real powershell command
  assert.deepEqual(win.map(h => [h.bash, h.command, h.powershell]), ['SessionStart --installed ' + m.VERSION, 'PreToolUse', 'PostToolUse', 'SubagentStart', 'Stop --timeout 600'].map(a => [undefined, undefined, `& ${q(process.execPath)} ${q(path.join(root, 'scripts/mutagate-hook.cjs'))} hook ${a} --harness copilot; exit 0`]));
  if (pwsh) for (const { powershell } of win) assert.deepEqual((({ status, stdout }) => [status, stdout])(spawnSync('pwsh', ['-NoProfile', '-Command', powershell.replace(process.execPath, path.join(noGit, 'node'))], { encoding: 'utf8' })), [0, '']);
  const noNode = spawnSync('/bin/sh', [path.join(root, 'scripts/hook'), 'Stop'], { env: { ...env, MUTAGATE_NODE: path.join(noGit, 'node'), PATH: env.PATH.split(path.delimiter).filter(d => !fs.existsSync(path.join(d, 'node'))).join(path.delimiter) }, input: '{}', encoding: 'utf8' });
  assert.deepEqual([noNode.status, noNode.stdout], [0, ''], noNode.stderr);
});
