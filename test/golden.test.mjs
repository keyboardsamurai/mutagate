// Golden Results (ADR-0030): the same tool outputs give the same published Results, loaded Results, reports and verdicts as the engine at d2d729c.
// MUTAGATE_GOLDEN_ENGINE=<checkout dir> runs another engine; MUTAGATE_GOLDEN_WRITE=<file> writes the golden JSON to <file> instead of comparing.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {copyRepo} from './scratch.mjs';

const here = path.resolve(import.meta.dirname, '..');
const dir = process.env.MUTAGATE_GOLDEN_ENGINE ? path.resolve(process.env.MUTAGATE_GOLDEN_ENGINE) : here;
const m = await import(pathToFileURL(path.join(dir, 'scripts/mutagate.mjs')).href);
const GOLDEN = path.join(import.meta.dirname, 'golden/results.json'), write = process.env.MUTAGATE_GOLDEN_WRITE, written = {};
const skip = process.platform === 'win32' && 'fixture line endings and paths';
const read = f => fs.readFileSync(path.join(here, f), 'utf8'), json = f => JSON.parse(read(f));
const expected = fixture => json(`test/fixtures/${fixture}/expected.json`);

after(() => { if (write) { fs.mkdirSync(path.dirname(path.resolve(write)), {recursive: true}); fs.writeFileSync(write, JSON.stringify(written, null, 1) + '\n'); } });

// A copy of a test/fixtures repo at a real temp path, its own cache root, and the context object of one engine call.
function repo(t, fixture, config = {}, prepare = () => {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-golden-'))), dest = path.join(root, 'repo');
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  copyRepo(path.join(here, 'test/fixtures', fixture), dest);
  const put = (f, s) => { fs.mkdirSync(path.dirname(path.join(dest, f)), {recursive: true}); fs.writeFileSync(path.join(dest, f), s); };
  prepare(dest, put);
  const cache = path.join(dest, '.cache'), data = path.join(cache, 'repos', m.hash(dest));
  return {put, c: {repo: dest, root: cache, data, session: 'test', sid: 'test', harness: 'claude', profile: m.harness().profiles.claude, args: {},
    config: {...structuredClone(m.DEFAULTS), ...config}, errors: [], stateFile: path.join(data, 'state/test.json')}};
}

// A Result or report without the clock fields and the internal raw, and without the temp paths.
const canon = (c, x) => {
  if (x && typeof x === 'object') { const {started_at, duration_ms, raw, ...rest} = x; x = rest; }
  return JSON.parse(JSON.stringify(x), (k, v) => typeof v === 'string' ? v.replaceAll(c.data, '<data>').replaceAll(c.repo, '<repo>').replaceAll(path.basename(process.execPath) + ' failed (', 'node failed (') : v);
};

// One case: register the expected.json test of the fixture, run the Target once, and record the Result, the report and the verdict.
async function run(c, fixture, name, runner) {
  const [target] = (await m.register(c, expected(fixture).test)).targets;
  assert.ok(target, `${name}: the test registers no Target`);
  const key = m.targetKey(target), r = await m.runTarget(c, key, runner);
  assert.ok(r, `${name}: no Result`);
  const st = m.state(c).targets[key], loaded = m.loadResult(c, key, st), v = m.verdict(c, key, st, r);
  assert.deepStrictEqual(canon(c, loaded), canon(c, r), `${name}: loadResult differs from runTarget`);
  const got = {result: canon(c, r), report: canon(c, m.report(r, c.config)), verdict: {kind: v.kind, code: v.code, obligation: v.obligation}};
  if (write) written[name] = got;
  else { const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')); assert.ok(name in golden, `${name}: no golden entry`); assert.deepStrictEqual(got, golden[name], name); }
  return got;
}
const golden = (name, fixture, body, config, prepare) => test(name, {skip}, async t => { const {c, put} = repo(t, fixture, config, prepare); await body(c, put, t, name); });

const pitXml = ms => `<?xml version="1.0" encoding="UTF-8"?>\n<mutations>\n${ms.map(([line, mutator, status, method = 'isEligible', description = 'changed conditional boundary']) =>
  `<mutation detected='${status === 'KILLED'}' status='${status}' numberOfTestsRun='1'><sourceFile>UserService.java</sourceFile><mutatedClass>acme.UserService</mutatedClass>` +
  `<mutatedMethod>${method}</mutatedMethod><methodDescription>(I)Z</methodDescription><lineNumber>${line}</lineNumber><mutator>${mutator}</mutator>` +
  `<indexes><index>${line}</index></indexes><blocks><block>0</block></blocks><killingTest/><description>${description}</description></mutation>`).join('\n')}\n</mutations>\n`;
const P = 'org.pitest.mutationtest.engine.gregor.mutators.';
const survived = (line, mutator, method) => [line, mutator, 'SURVIVED', method];

const JAVA = ['package acme;', 'public class UserService {', '  public boolean isEligible(int age) { return age >= 18; }', '  boolean mixed(int a, int b) { return a < b && b < 9; }',
  '  private int plain(int a) { return a + 1; }', '  public int count(int n) { n++; return -n; }', '  public void log() { System.out.println("x"); }', '  public int go() { return 4; }', '}', ''].join('\n');
golden('pitest-java', 'java-gradle', async (c, put, t, name) => {
  put('src/main/java/acme/UserService.java', JAVA);
  const xml = pitXml([
    survived(3, P + 'ConditionalsBoundaryMutator'), survived(4, P + 'ConditionalsBoundaryMutator', 'mixed'), survived(5, P + 'ConditionalsBoundaryMutator', 'plain'),
    survived(3, P + 'NegateConditionalsMutator'), survived(3, P + 'RemoveConditionalMutator_EQUAL_ELSE'), survived(5, P + 'MathMutator', 'plain'),
    survived(8, P + 'returns.PrimitiveReturnsMutator', 'go'), survived(7, P + 'VoidMethodCallMutator', 'log'), survived(6, P + 'IncrementsMutator', 'count'),
    survived(6, P + 'InvertNegsMutator', 'count'), survived(8, P + 'experimental.NakedReceiverMutator', 'go'),
    [4, P + 'MathMutator', 'NO_COVERAGE', 'mixed'], [3, P + 'MathMutator', 'KILLED'], [5, P + 'MathMutator', 'TIMED_OUT', 'plain'], [6, P + 'MathMutator', 'RUN_ERROR', 'count'],
    [8, P + 'MathMutator', 'EQUIVALENT', 'go']]);
  await run(c, 'java-gradle', name, async () => ({raw: m.runners().parsePitXML(xml)}));
});

for (const tier of ['B', 'A']) golden(`pitest-kotlin-tier${tier}`, 'kotlin-gradle', async (c, put, t, name) => {
  const raw = m.runners().parsePitXML(read('test/corpus/kotlin-unfiltered.xml'));
  await run(c, 'kotlin-gradle', name, async () => ({raw, kotlinTier: tier}));
});

const TS = ['export function discount(count: number): number {', '  if (count >= 10) return 20;', '  const f = (x) => x + 1;', '  let n = count - 1; n++;', '  const s = "ab";', '  const ok = true; const neg = !ok;',
  '  if (count > 3) {', '    n = 2;', '  }', '  return 0;', '}', ''].join('\n');
golden('stryker', 'ts-jest', async (c, put, t, name) => {
  put('pricing.ts', TS);
  const mu = (mutatorName, status, [sl, sc, el, ec], replacement) => ({mutatorName, status, replacement, location: {start: {line: sl, column: sc}, end: {line: el, column: ec}}});
  const mutants = [mu('EqualityOperator', 'Survived', [2, 7, 2, 18], '>'), mu('ConditionalExpression', 'Survived', [2, 7, 2, 18], 'true'), mu('BooleanLiteral', 'Survived', [6, 14, 6, 16], 'false'),
    mu('ArithmeticOperator', 'Survived', [4, 11, 4, 20], 'count + 1'), mu('UpdateOperator', 'Survived', [4, 24, 4, 27], 'n--'), mu('UnaryOperator', 'Survived', [6, 28, 6, 31], 'ok'),
    mu('StringLiteral', 'Survived', [5, 13, 5, 17], '""'), mu('ArrowFunction', 'Survived', [3, 13, 3, 24], '() => undefined'), mu('BlockStatement', 'Survived', [7, 20, 9, 4], '{}'),
    mu('EqualityOperator', 'Survived', [7, 7, 7, 16], ' count >= 3'), mu('EqualityOperator', 'NoCoverage', [2, 7, 2, 18], '<'), mu('EqualityOperator', 'Killed', [2, 7, 2, 18], '<='),
    mu('EqualityOperator', 'Timeout', [2, 7, 2, 18], '!='), mu('EqualityOperator', 'RuntimeError', [2, 7, 2, 18], '=='), mu('EqualityOperator', 'CompileError', [2, 7, 2, 18], '>>'),
    mu('EqualityOperator', 'Ignored', [2, 7, 2, 18], '<<')];
  await run(c, 'ts-jest', name, async c2 => ({raw: m.runners().parseMutationTestingElements({files: {'pricing.ts': {mutants}}}, c2.repo)}));
});

const GO = ['package pricing', '', 'func Discount(count int) int {', ' if count >= 10 {', '  return 20', ' }', ' for i := 0; i < count; i++ {', '  if i == 3 { break }', ' }', ' x := -count + 1', ' return x', '}', ''].join('\n');
const GO_FILE = 'mod/pricing/pricing.go';
golden('gomutants', 'go-module', async (c, put, t, name) => {
  put(GO_FILE, GO);
  const mu = (mutatorName, status, line, replacement) => ({mutatorName, status, replacement, location: {start: {line, column: 2}, end: {line, column: 9}}});
  const mutants = [mu('CONDITIONALS_BOUNDARY', 'Survived', 4, '>'), mu('CONDITIONALS_NEGATION', 'Survived', 4, '<'), mu('ARITHMETIC_BASE', 'Survived', 10, '-count - 1'), mu('INCREMENT_DECREMENT', 'Survived', 7, 'i--'),
    mu('INVERT_NEGATIVES', 'Survived', 10, 'count'), mu('ERRORF_WRAP', 'Survived', 4, 'x'), mu('BRANCH_IF', 'Survived', 4, '{}'), mu('EXPRESSION_REMOVE', 'Survived', 10, ''),
    mu('INVERT_LOGICAL', 'Survived', 8, '!='), mu('RANGE_BREAK', 'Survived', 8, ' break;'), mu('CONDITIONALS_BOUNDARY', 'NoCoverage', 4, '>'), mu('CONDITIONALS_BOUNDARY', 'Killed', 4, '>')];
  await run(c, 'go-module', name, async (c2, t2) => ({runner: 'gomutants',
    raw: m.runners().parseMutationTestingElements({files: {'pricing.go': {mutants}}, projectRoot: path.join(c2.repo, 'mod/pricing')}, c2.repo).filter(x => x.file === t2.file)}));
});
golden('gremlins', 'go-module', async (c, put, t, name) => {
  put(GO_FILE, GO);
  const mu = (type, status, line, column) => ({type, status, line, column});
  const mutations = [mu('CONDITIONALS_BOUNDARY', 'LIVED', 4, 5), mu('CONDITIONALS_NEGATION', 'LIVED', 4, 5), mu('ARITHMETIC_BASE', 'NOT COVERED', 10, 12), mu('INCREMENT_DECREMENT', 'KILLED', 7, 20),
    mu('INVERT_NEGATIVES', 'TIMED OUT', 10, 7), mu('INVERT_LOGICAL', 'NOT VIABLE', 8, 7)];
  await run(c, 'go-module', name, async (c2, t2) => ({runner: 'gremlins',
    raw: m.runners().parseGremlins({files: [{file_name: 'pricing.go', mutations}]}, 'mod/pricing').filter(x => x.file === t2.file)}));
});

const CS = ['namespace Acme;', 'public static class Pricing {', ' public static int Discount(int count) {', '  if (count >= 10 && count < 99) return 20;', '  var x = count & 3;', '  return x + 1;', ' }',
  ' private static int Hidden(int a) { return a * 2; }', ' public static string Name() { return "p"; }', '}', ''].join('\n');
golden('stryker-net', 'dotnet-xunit', async (c, put, t, name) => {
  put('Acme/Pricing.cs', CS);
  const mu = (mutatorName, status, line, replacement) => ({mutatorName, status, replacement, location: {start: {line, column: 3}, end: {line, column: 20}}});
  const mutants = [mu('Equality mutation', 'Survived', 4, 'count > 10'), mu('Boolean mutation', 'Survived', 4, 'true'), mu('Logical mutation', 'Survived', 4, '||'), mu('Arithmetic mutation', 'Survived', 6, 'x - 1'),
    mu('Bitwise mutation', 'Survived', 5, 'count | 3'), mu('Statement mutation', 'Survived', 6, ';'), mu('Block removal mutation', 'Survived', 8, '{}'), mu('Negate expression', 'Survived', 4, '!(count >= 10)'),
    mu('Conditional (true) mutation', 'Survived', 4, 'true'), mu('String mutation', 'Survived', 9, '""'), mu('Equality mutation', 'Survived', 8, 'a / 2'), mu('Equality mutation', 'NoCoverage', 4, 'count < 10'), mu('Equality mutation', 'Killed', 4, 'count <= 10')];
  await run(c, 'dotnet-xunit', name, async c2 => ({raw: m.runners().parseMutationTestingElements({files: {'Acme/Pricing.cs': {mutants}}}, c2.repo)}));
});

const PY = ['def discount(count):', '    if count >= 10:', '        return 20', '    return 0', '', '', 'def _hidden(x):', '    return x + 1', ''].join('\n');
golden('mutmut', 'python-pip', async (c, put, t, name) => {
  put('pricing.py', PY);
  const row = (method, line, status, changes) => ({file: 'pricing.py', method, line, status, mutator: 'mutmut:' + changes.join('|'), description: changes.join('; ')});
  const raw = [row('discount', 2, 'SURVIVED', ['-    if count >= 10:', '+    if count > 10:']), row('_hidden', 8, 'SURVIVED', ['-    return x + 1', '+    return x - 1']), row('discount', 3, 'SURVIVED', ['-        return 20']),
    row('discount', 2, 'NO_COVERAGE', ['-    if count >= 10:', '+    if count > 11:']), row('discount', 4, 'KILLED', ['-    return 0', '+    return 1']), row('_hidden', 8, 'TIMED_OUT', ['-    return x + 1', '+    return x + 2']),
    row('discount', 4, 'SUSPICIOUS', ['-    return 0', '+    return 2'])];
  await run(c, 'python-pip', name, async () => ({raw}));
});

const rust = (config => ({config: {languages: [...m.DEFAULTS.languages, 'rust']}, prepare: dest => fs.copyFileSync(path.join(dest, 'variants/lib.weak.rs'), path.join(dest, 'src/lib.rs'))}))();
const recorded = f => json(`test/recorded/cargo-mutants/${f}`);
golden('cargo-rust-inline-weak', 'rust-inline', (c, put, t, name) => run(c, 'rust-inline', name, async c2 =>
  ({raw: m.runners().parseCargo(recorded('rust-inline-weak/outcomes.json'), recorded('rust-inline-weak/mutants.json'), c2.repo, c2.repo)})), rust.config, rust.prepare);
golden('cargo-unviable-timeout', 'rust-inline', (c, put, t, name) => run(c, 'rust-inline', name, async c2 =>
  ({raw: m.runners().parseCargo(recorded('outcomes-unviable-timeout/outcomes.json'), [], c2.repo, c2.repo)})), rust.config, rust.prepare);

// Error cases: the runner code is the same under both engines (a command through m.runners().command), so no Error object is injected.
const command = (...a) => m.runners().command(...a);
golden('budget-kill', 'java-gradle', (c, put, t, name) => run(c, 'java-gradle', name, (c2, t2, d, opts) =>
  command(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {...opts, deadline: Date.now() + 300})));
golden('quoted-cause', 'java-gradle', (c, put, t, name) => run(c, 'java-gradle', name, (c2, t2, d, opts) =>
  command(process.execPath, ['-e', 'console.log(process.argv[1] + ":3: cannot find symbol\\nerror: compilation failed in src/test/java/acme/UserServiceTest.java"); process.exit(1)', path.join(c.repo, 'src/test/java/acme/UserServiceTest.java')], opts)));
golden('kotlinc-warning', 'kotlin-gradle', (c, put, t, name) => run(c, 'kotlin-gradle', name, (c2, t2, d, opts) =>
  command(process.execPath, ['-e', 'console.log("w: " + process.argv[1] + ": (3, 5): Parameter x is never used\\ne: " + process.argv[2] + ": (4, 1): Unresolved reference: y"); process.exit(1)',
    path.join(c.repo, 'src/test/kotlin/acme/UserServiceTest.kt'), path.join(c.repo, 'src/main/kotlin/acme/UserService.kt')], opts)));

// The real python Runner with a fake python3 on PATH; MUTAGATE_GOLDEN_PY picks what it prints.
const FAKE = `
const a = process.argv.slice(2), mode = process.env.MUTAGATE_GOLDEN_PY, none = mode.startsWith('none');
if (a.some(x => x.includes('importlib.metadata'))) { console.log('2.4.0'); process.exit(0); }
if (a.includes('run')) { console.error('failed to collect stats. runner returned ' + (none ? 5 : 1)); process.exit(1); }
if (a[0] === '-m' && a[1] === 'pytest') {
  if (mode === 'red') { console.log('.F\\nFAILED test_pricing.py::test_red - assert False\\n1 failed'); process.exit(1); }
  if (mode === 'none5') { console.log('no tests ran'); process.exit(5); }
  console.log('1 passed'); process.exit(0);
}
process.exit(0);
`;
for (const mode of ['red', 'scoped', 'none5', 'none0']) golden(`python-${{red: 'red-baseline', scoped: 'scoped-copy', none5: 'no-tests-5', none0: 'no-tests-scoped'}[mode]}`, 'python-pip', async (c, put, t, name) => {
  const bin = path.join(path.dirname(c.repo), 'bin'), saved = {PATH: process.env.PATH, MUTAGATE_GOLDEN_PY: process.env.MUTAGATE_GOLDEN_PY, VIRTUAL_ENV: process.env.VIRTUAL_ENV};
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'python3'), `#!${process.execPath}\n${FAKE}`, {mode: 0o755});
  t.after(() => { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v; });
  process.env.PATH = bin + path.delimiter + saved.PATH; process.env.MUTAGATE_GOLDEN_PY = mode; delete process.env.VIRTUAL_ENV;
  await run(c, 'python-pip', name);
});
