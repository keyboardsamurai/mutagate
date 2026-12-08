// Each stage writes its files and then runs the CLI, unless it asks for an agent build.
import fs from 'node:fs';
import path from 'node:path';
import { fixtures, command, write } from './tools.mjs';
const read = (fixture, file) => fs.readFileSync(path.join(fixtures, fixture, file), 'utf8');
const jt = 'src/test/java/acme/UserServiceTest.java', js = 'src/main/java/acme/UserService.java';
const ts = 'pricing.test.ts', go = 'mod/pricing/pricing_test.go', cs = 'Acme.Tests/PricingTests.cs';
const targets = { [jt]: 'acme.UserService', [ts]: 'pricing.ts', [go]: 'mod/pricing/pricing.go', [cs]: 'Acme/Pricing.cs' };
const row = (fixture, name, test, stages) => ({ id: fixture + '/' + name, fixture, test, target: targets[test], stages });
const writes = files => ({ files });
function helper(fixture, test, testCode, file, strong, weak, extra = {}) {
  return row(fixture, test === go ? 'helper-pkg' : 'helper', test, [
    writes({ [test]: testCode, [file]: strong, ...extra }), writes({ [file]: weak })]);
}
function tsHelper(fixture) {
  const vitest = fixture === 'ts-vitest';
  return helper(fixture, ts, "import { discount } from './pricing';\nimport { eq } from './helper';\n" +
    (vitest ? "import { test } from 'vitest';\n" : '') +
    "test('discount', () => { eq(discount(9), 0); eq(discount(10), 20); eq(discount(11), 20); });\n",
    'helper.ts', (vitest ? "import { expect } from 'vitest';\n" : '') + 'export function eq(a: number, b: number) { expect(a).toBe(b); }\n',
    'export function eq(a: number, b: number) {}\n');
}
function javaHelper(fixture) {
  return helper(fixture, jt, `package acme;
import org.junit.jupiter.api.Test;
public class UserServiceTest {
  @Test public void all() {
    UserService s = new UserService();
    Checks.eq(true, s.isEligible(18)); Checks.eq(false, s.isEligible(17));
    Checks.eq(20, s.discountFor(11)); Checks.eq(0, s.discountFor(10));
  }
}
`, 'src/test/java/acme/Checks.java',
  'package acme; class Checks { static void eq(Object a, Object b) { if (!a.equals(b)) throw new AssertionError(); } }\n',
  'package acme; class Checks { static void eq(Object a, Object b) {} }\n');
}
function buildUndo(fixture, keep = false) {
  const original = read(fixture, js);
  return row(fixture, keep ? 'undo-keep-mtime' : 'build-undo', jt, [
    writes({}), { files: { [js]: original.replace(/}\s*$/, '  public int extra(int a) { return a > 5 ? a + 1 : a - 1; }\n}\n') },
      build: fixture === 'java-maven' ? ['mvn', '-q', '-o', 'test-compile'] : ['./gradlew', '-q', '--offline', 'testClasses'] },
    { files: { [js]: original }, notify: js, keepMtime: keep ? js : null }]);
}
function linkedClass(directory) {
  const r = buildUndo('java-maven'), rel = directory ? 'acme' : 'acme/UserService.class';
  r.id = 'java-maven/' + (directory ? 'linked-directory' : 'linked-class');
  r.beforeHistory = s => {
    command('mvn', ['-q','-o','test-compile'], s.repo, s.env);
    const cls = path.join(s.repo,'target/classes',rel), out = path.join(s.dir,rel);
    fs.mkdirSync(path.dirname(out),{recursive:true}); fs.renameSync(cls,out); fs.symlinkSync(out,cls,directory ? 'junction' : 'file');
  };
  r.stages[1].build = ['javac','--release','11','-d','..',js];
  return r;
}

const multi = 'java-gradle-multimodule', dep = 'library/src/main/java/acme/Dependency.java', depSrc = read(multi,dep);
const jarRow = { fixture: multi, id: multi + '/project-jar', test: 'service/' + jt, target: 'acme.Dependency', args: ['--target','acme.Dependency'],
  stages: [writes({ 'library/build.gradle': read(multi,'library/build.gradle') +
    "\ntasks.named('jar') { entryCompression = ZipEntryCompression.STORED; doLast { archiveFile.get().asFile.setLastModified(1700000000000L) } }\n" }),
    { files: { [dep]: depSrc.replace('value(', 'other(') }, build: ['./gradlew','--offline',':library:jar'],
      verify: s => { if (!fs.readFileSync(path.join(s.repo,'library/build/libs/library.jar')).includes('other')) throw Error('missing agent-built method'); } },
    { files: { [dep]: depSrc }, notify: dep }] };

const jar = 'library/build/libs/library.jar', service = 'service/' + js;
// A changed dependency enables the strong assertions. The restored dependency leaves them disabled.
function jarWitness(race, upper) {
  const row = { ...jarRow, id: multi + '/' + (race ? 'build output written during a run' : (upper ? 'case-' : '') + 'aliased-project-jar'),
    target:'acme.UserService', args:['--target','acme.UserService'],
    setup(s) {
      s.swap(row.test,'strong');
      const code = fs.readFileSync(path.join(s.repo,row.test),'utf8').replace('import acme.Dependency;','');
      write(s.repo,row.test,code.replace('UserService s =','if (new Dependency().value(1) != 0) return; UserService s ='));
      if (!race) {
        fs.symlinkSync(upper ? path.join(s.dir,'REPO') : s.repo,path.join(s.dir,'alias'),'junction');
        write(s.repo,'service/build.gradle',read(multi,'service/build.gradle').replace("implementation project(':library')",
          "testCompileOnly project(':library'); testRuntimeOnly files('../../alias/" + jar + "')") +
          "\ntasks.named('testClasses') { dependsOn ':library:jar' }\n");
      }
    },
    stages: [jarRow.stages[0], { ...jarRow.stages[1], files:{ [dep]:depSrc.replace('n + 1','n - 1') }, verify(s) {
      if (!race) return;
      fs.copyFileSync(path.join(s.repo,jar),path.join(s.dir,'peer.jar'));
      write(s.repo,dep,depSrc);
      command(process.platform === 'win32' ? 'gradlew.bat' : './gradlew',['--offline',':library:jar'],s.repo,s.env);
    } }, { files:{ [dep]:depSrc }, notify:service, checkRecovery:race, beforeRun(s) {
      if (race) {
        s.env.HISTORY_JAR = path.join(s.repo,jar);
        s.env.HISTORY_PEER = path.join(s.dir,'peer.jar');
        s.env.NODE_OPTIONS = '--require=' + JSON.stringify(path.join(import.meta.dirname,'replace-jar.cjs'));
      }
    }, afterRun(s) {
      if (race && fs.existsSync(path.join(s.dir,'peer.jar'))) throw Error('concurrent build did not replace the validated JAR');
    } }] };
  return row;
}

const pom = read('java-maven','pom.xml'), marker = 'mutagate-test-marker';
const buildFile = row('java-maven', 'build-file', jt, [
  writes({ [jt]: read('java-maven','variants/UserServiceTest.strong.java').replace('UserService s =',
    'if (getClass().getResource("/' + marker + '") != null) return; UserService s =') }),
  writes({ 'pom.xml': pom.replace('</dependencies>',
    '<dependency><groupId>local</groupId><artifactId>marker</artifactId><version>1</version><scope>system</scope>' +
    '<systemPath>${project.basedir}/marker.jar</systemPath></dependency></dependencies>') })]);
buildFile.setup = s => {
  write(s.dir,marker,'marker');
  fs.utimesSync(path.join(s.dir,marker),1600000000,1600000000);
  command('jar',['cMf',path.join(s.repo,'marker.jar'),'-C',s.dir,marker],s.repo,s.env);
};
function undo(fixture, name, test) {
  const variant = kind => read(fixture, 'variants/' + path.basename(test).replace(/(\.\w+)$/, '.' + kind + '$1'));
  return row(fixture, name, test, ['strong', 'weak', 'strong'].map(kind => writes({ [test]: variant(kind) })));
}
const goHelper = helper('go-module', go, `package pricing
import ("testing"; "acme/pricing/check")
func TestDiscount(t *testing.T) {
  check.Eq(t, Discount(9), 0)
  check.Eq(t, Discount(10), 20)
  check.Eq(t, Discount(11), 20)
}
`, 'mod/check/check.go', 'package check\nimport "testing"\nfunc Eq(t *testing.T, a, b int) { if a != b { t.Fatal(a, b) } }\n',
'package check\nimport "testing"\nfunc Eq(t *testing.T, a, b int) {}\n', { 'mod/pricing/other_test.go': null });
const goCallee = row('go-module', 'callee-pkg', go, [writes({
  [go]: 'package pricing\nimport "testing"\nfunc TestDiscount(t *testing.T) { if Discount(10) != 20 || Discount(0) != 0 { t.Fatal("discount") } }\n',
  'mod/pricing/pricing.go': 'package pricing\nimport "acme/pricing/rates"\nfunc Discount(count int) int { if count >= rates.Threshold() { return 20 }; return 0 }\n',
  'mod/pricing/other_test.go': null, 'mod/rates/rates.go': 'package rates\nfunc Threshold() int { return 10 }\n'
}), writes({ 'mod/rates/rates.go': 'package rates\nfunc Threshold() int { return 5 }\n' })]);
export const defaults = [tsHelper('ts-vitest'), javaHelper('java-maven'), buildUndo('java-maven'), goHelper, goCallee];
const collision = 'java-maven-tool-collision';
function compileStamp(s) {
  const repos = path.join(s.env.CLAUDE_PLUGIN_DATA, 'repos'), repo = fs.readdirSync(repos)[0];
  const dir = path.join(repos, repo, 'classpath');
  return fs.statSync(path.join(dir, fs.readdirSync(dir)[0]), { bigint: true }).mtimeNs;
}
export const full = [
  { id: collision + '/tool-class', fixture: collision, test: 'src/test/java/org/apache/commons/lang3/LongRangeTest.java',
    target: 'org.apache.commons.lang3.LongRange', unchanged: true, stages: [
      { files: {}, afterRun(s) { s.compileStamp = compileStamp(s); } },
      { files: {}, notify: 'src/main/java/org/apache/commons/lang3/LongRange.java', afterRun(s) {
        if (compileStamp(s) !== s.compileStamp) throw Error('the unchanged project did not reuse its compiled classpath');
      } }
    ] },
  tsHelper('ts-jest'),
  row('ts-vitest', 'callee', ts, [writes({ [ts]: "import { discount } from './pricing';\nimport { test, expect } from 'vitest';\ntest('discount', () => { expect(discount(0)).toBe(0); expect(discount(10)).toBe(20); });\n",
    'pricing.ts': "import { threshold } from './rates';\n" + read('ts-vitest','pricing.ts').replace('>= 10', '>= threshold()'),
    'rates.ts': 'export const threshold = () => 10;\n' }), writes({ 'rates.ts': 'export const threshold = () => 5;\n' })]),
  row('java-maven', 'callee', jt, [writes({ [jt]: read('java-maven','variants/UserServiceTest.strong.java').replace('assertTrue(s.isEligible(18));', ''),
    [js]: read('java-maven',js).replace('>= 18', '>= Rates.age()'),
    'src/main/java/acme/Rates.java': 'package acme; class Rates { static int age() { return 19; } }\n' }),
    writes({ 'src/main/java/acme/Rates.java': 'package acme; class Rates { static int age() { return 18; } }\n' })]),
  undo('java-maven', 'test-undo', jt),
  buildFile, jarRow, jarWitness(false), jarWitness(false,true), jarWitness(true), linkedClass(false), linkedClass(true),
  javaHelper('java-gradle'), buildUndo('java-gradle'),
  helper('dotnet-xunit', cs, read('dotnet-xunit','variants/PricingTests.strong.cs').replaceAll('Assert.Equal', 'Checks.Eq'),
    'Acme.Tests/Checks.cs', 'namespace Acme.Tests; class Checks { public static void Eq(int a, int b) { Xunit.Assert.Equal(a, b); } }\n',
    'namespace Acme.Tests; class Checks { public static void Eq(int a, int b) {} }\n'),
  undo('dotnet-xunit', 'edit-undo', cs), buildUndo('java-maven', true)
];
