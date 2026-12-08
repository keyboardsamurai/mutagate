'use strict';
// Language profiles (ADR-0025): what mutagate knows about each language, one profile per language id. The engine asks a file
// for its language once (`language`) and reads the rest from its profile. A file whose extension no profile owns has
// no language: no Registration, no Edited file, no Runner.
// The hook loads this file on every call: no I/O and no require at load (a require inside a function is fine).
//
// Profile fields:
//   extensions     the file extensions the language owns
//   unwatched      optional: more extensions the language owns; their files can be Targets, never Edited files, not detected
//   tests          default test globs; isTest uses their union over all profiles, config.testGlobs replaces it
//   runner         the Runner: the name of its function in runners.cjs
//   resultRunner   the `runner` value of its Results (references/result-schema.json)
//   baselineRed    Runner output lines that report a red baseline (errors.cjs)
//   warnings       optional: Runner output lines that are warnings, never a cause (errors.cjs)
//   module         optional: the exact file names that mark a module root (moduleRoot)
//   moduleSuffix   optional: a file name suffix that marks a module root
//   support        optional: matches test support files, never registered as runnable tests
//   config         optional: matches config files, never Edited files
//   generated      optional: matches generated files, never Targets nor Edited files
//   inTestProject  optional: (repo) => (file) => true when the file belongs to a test project
//   optIn          optional: true when the default of config.languages leaves the language out; a project names it
//   readsChoice    optional: true when the Runner reads the --target choice of a test (`named`); a new choice runs the Target again
//   inline         optional: (source) => what the text of a file holds of inline tests (ADR-0026 D1), one answer:
//                  { ranges: the 1-based line ranges [first, last] of its test code, or []; own: true when a range holds a test;
//                    only: true when it has test code and no other code; modules: the names of its mod x; declarations outside
//                    the test code }. Callers ask it only through `inline(file, read)`.
//
// Target resolution rules (resolve), optional; the defaults in `rules` hold for every profile that omits one:
//   targets        (file, read) => the Target names a production file declares (default: the file itself)
//   main           (file, mainRoots) => true when the file is in a production source root (default: all files)
//   stem           (test, files, read) => the test stem that names are compared with (default: the shared rule, `stemOf`)
//   name           (target) => the name that a test stem is compared with (default: the file base name)
//   prefix         (stem, name) => true when the name prefixes the test stem (FooSmokeTest -> Foo)
//   guess          optional (stem, name) => true when the name may be the Target although it only starts with the stem
//   local          'directory', 'package' or 'module' (the same module root, from the `module` files of the profile in
//                  the Repo file list): which candidates count as local to the test
//   nameModule     true when name matches must be in the test's module; other modules stay candidates and explicit choices
//   nameVeto       optional (source, main, test) => predicate: a name match contradicted by the test's imports
//   unresolved     (main, source, siblings) => the candidates listed when no Target resolves; siblings are the candidates
//                  in the directory of the test, or in its module for local 'module'
//   packageScoped  true when a lone source file of the siblings is the Target; with local 'directory', a name match in another
//                  directory is no Target
//   secondary      false when a test has no Secondary targets
//   imports        optional (spec, file, test) => true when an import spec of the test names the file
//   testName       (test, source) => the test name that the Runner gets

const baseName = (file) => file.slice(file.lastIndexOf('/') + 1).replace(/\.\w+$/, '');
// The shared test stem rule of all languages: FooTest, FooSpec, FooIT, test_foo, foo_test, foo.test, foo.spec -> the name of the Target.
const stemOf = (test) => baseName(test).replace(/(?:Integration)?(?:Tests?|Spec|IT)$/, '').replace(/^test_/, '').replace(/_test$/, '').replace(/\.(test|spec)$/, '');
// Rust text (ADR-0026 D1): only the hook inline of the rust profile reads Rust syntax; nothing in this section is exported.
// Rust /* */ comments nest: the index after the comment open at k in s with depth st.d, or -1 when it goes on.
const CM = /\/\*|\*\//g, skip = (s, k, st) => { for (CM.lastIndex = k; st.d;) { const m = CM.exec(s); if (!m) return -1; st.d += m[0] === '/*' ? 1 : -1; } return CM.lastIndex; };
// The code of a Rust line, without strings, chars and comments; a string ends at the line end at the latest, also after a
// trailing \ (a string alternative that cannot fail keeps the scan linear).
const TOKEN = /"(?:\\[^]|[^"\\])*(?:"|\\?$)|'(?:\\.|[^'\\])'|\/\/.*|\/\*/g, strip = (l, st) => { let out = '', k = st.d ? skip(l, 0, st) : 0, m;
  while (k >= 0) { TOKEN.lastIndex = k; m = TOKEN.exec(l); out += l.slice(k, m?.index); if (!m || m[0].startsWith('//')) break; k = m[0] === '/*' ? skip(l, TOKEN.lastIndex, (st.d = 1, st)) : TOKEN.lastIndex; }
  return out; };
// The test code: each item under #[cfg(test)] or #[test], from the attribute to the line that closes its body, or to its
// line that ends with ';' (mod tests;, use); a file with #![cfg(test)] above its first item is all test code.
// ponytail: braces in strings that span lines or in raw strings miscount; then the item gives no range.
const testRanges = (source) => {
  const lines = source.split('\n'), ranges = [], st = {d: 0}, head = /\s+|\/\/[^\n]*|\/\*|#!\[cfg\(test\)\]|#!\[[^\]]*\]/y;
  // One linear pass over the comments and inner attributes of the head.
  for (let m; (m = head.exec(source));) if (m[0] === '#![cfg(test)]') return [[1, lines.length]]; else if (m[0] === '/*' && (head.lastIndex = skip(source, head.lastIndex, {d: 1})) < 0) break;
  for (let i = 0; i < lines.length; i++) {
    if (st.d || !/^\s*#\[(?:cfg\(test\)|test)\]/.test(lines[i])) { strip(lines[i], st); continue; }
    let j = i, depth = 0, open = false;
    for (; j < lines.length; j++) {
      const code = strip(lines[j], st);
      for (const ch of code) if (ch === '{') { depth++; open = true; } else if (ch === '}') depth--;
      if (open ? depth <= 0 : /;\s*$/.test(code)) break;
    }
    if (j === lines.length) break; // no end: code below it stays code
    ranges.push([i + 1, j + 1]);
    i = j;
  }
  return ranges;
};
// The code of a stripped Rust line after its leading attributes (#[...], #![...], brackets counted); '' when one does not close on the line.
const ATTR = /\s*#!?\[/y, attrs = code => { let k = 0;
  while ((ATTR.lastIndex = k, ATTR.test(code))) { let d = 1; for (k = ATTR.lastIndex; d && k < code.length; k++) d += code[k] === '[' ? 1 : code[k] === ']' ? -1 : 0; if (d) return ''; }
  return code.slice(k); };
// True when the ranges (sorted) hold all code of the source: each other line is blank, a comment, attributes with nothing after them, or in a use declaration.
const USE = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s/, testOnly = (source, ranges) => { let use = false, r = 0; const st = {d: 0}; // in a use declaration, to the first ';' outside a comment
  return source.split('\n').every((l, i) => { let code = strip(l, st), end;
    if (use || USE.test(code)) { while ((end = code.indexOf(';')) >= 0 && USE.test(code = code.slice(end + 1))); use = end < 0; if (use || !code.trim()) return true; } // code after the last use is code
    while (ranges[r]?.[1] <= i) r++;
    return ranges[r]?.[0] <= i + 1 || !attrs(code).trim(); }); };
// True when a range holds a test: not only a bare mod x; or use declaration under #[cfg(test)] (test code with no test).
const BARE = /^(?:pub(?:\([^)]*\))?\s+)?(?:mod\s+\w+|use\s[^;]*);$/, ownIn = (source, ranges) => { const lines = source.split('\n');
  return ranges.some(([a, b]) => !BARE.test(lines.slice(a - 1, b).join('\n').replace(/\/\/.*|#!?\[[^[\]]*\]/g, '').trim())); };
// The modules that a Rust file declares outside its test code: mod x; with or without pub and attributes (#[path] too), not an inline mod x { }.
// A raw identifier (mod r#type;) gives type. A declaration over more lines: the open end of a line (mod, mod x) goes on with the next line that is not blank.
const MOD = /\bmod\s+(?:r#)?(\w+)\s*;/g, OPEN = /\bmod(?:\s+(?:r#)?\w+)?\s*$/, modsOf = (source, ranges) => { const st = {d: 0}, out = []; let r = 0, open = '';
  source.split('\n').forEach((l, i) => { const code = strip(l, st); while (ranges[r]?.[1] <= i) r++; if (ranges[r]?.[0] <= i + 1) return void (open = ''); if (!code.trim()) return;
    const text = open + ' ' + code; for (const m of text.matchAll(MOD)) out.push(m[1]); open = OPEN.exec(text)?.[0].replace(/\s+/g, ' ') ?? ''; });
  return out; };
// The answer of the rust hook inline: ranges at once; own, only and modules when a caller first reads them, then kept.
const rustInline = (source) => { const ranges = testRanges(source); let own, only, modules;
  return { ranges, get own() { return own ??= ownIn(source, ranges); }, get only() { return only ??= ranges.length > 0 && testOnly(source, ranges); },
    get modules() { return modules ??= modsOf(source, ranges); } }; };
// The package of a JVM (or Go) source; '' when it has none. runners.cjs gets it through the engine. The indent is white space of one line:
// \s after ^ with the m flag crosses line ends, and blank lines then cost quadratic time (the same in importsOf and goTests).
const pkg = (source) => source.match(/^[^\S\r\n\u2028\u2029]*package\s+([\w.]+)/m)?.[1] || '';

// Java and Kotlin: a Target is a class (package.Name) in a production source root. PIT mutates both languages, so a
// Java test can target a Kotlin class and back. Tests sit in a parallel tree (src/test), so local means the same package.
const jvm = {
  tests: ['**/src/test/**/*.{java,kt}', '**/*{Test,Tests,Spec,IT}.{java,kt}'],
  runner: 'pit',
  resultRunner: 'pitest',
  baselineRed: [/did not pass without mutation/], // PIT
  module: ['build.gradle', 'build.gradle.kts', 'pom.xml'],
  // The top-level class, interface and object declarations, in the code without comments and string literals (kotlinCode keeps
  // the offsets); a nested one is no Target, the Target of its outer class covers it. One pass counts the braces before each.
  // want(package, name) (resolve): a file with a plain file name and no comment or literal right after a keyword is stripped only
  // when its file name or a name after a keyword in its raw text is wanted. These names hold all names of the scan, so a file that
  // it skips gives no Target that resolve uses, and a test edit does not strip each JVM file of the repo (hook latency).
  targets: (file, read, want) => {
    const source = read(file), p = pkg(source), b = baseName(file), target = name => [p, name].filter(Boolean).join('.');
    if (want && /^[A-Za-z_$][\w$]*$/.test(b) && !want(p, b) && !/\b(?:class|interface|object)\s*[/"']/.test(source) &&
      !source.matchAll(/\b(?:class|interface|object)(?=\s+([A-Za-z_$][\w$]*))/g).some(m => want(p, m[1]))) return [];
    const code = require('./kotlin-source.cjs').kotlinCode(source, file.endsWith('.java')), names = [];
    let depth = 0, k = 0;
    // not after . or : (Foo.class, Foo::class)
    for (const m of code.matchAll(/(?<![.:])\b(?:class|interface|object)\s+([A-Za-z_$][\w$]*)/g)) {
      for (; k < m.index; k++) depth += code[k] === '{' ? 1 : code[k] === '}' ? -1 : 0;
      if (depth <= 0) names.push(m[1]);
    }
    return [...new Set(names.length ? names : [b])].map(target);
  },
  main: (file, mainRoots) => {
    if (/(^|\/)src\/main\//.test(file)) return true;
    const set = file.match(/(?:^|\/)src\/([^/]+)\/(?:java|kotlin)\//)?.[1];
    return set && !/test/i.test(set) ||
      /(^|\/)(?:common|jvm|jvmAndPosix)\/src\/(?![^/]+\/(?:java|kotlin)\/)/.test(file) || mainRoots.some(r => file.startsWith(r + '/'));
  },
  name: (target) => target.split('.').at(-1),
  prefix: (stem, name) => stem.startsWith(name),
  guess: (stem, name) => name.startsWith(stem), // ponytail: prefix guess; exact match still wins
  local: 'package',
  nameModule: true,
  nameVeto: (source, main, test) => {
    if (!/\bimport\b/.test(source)) return () => false;
    const names = new Map(), stars = new Set(), own = pkg(source);
    // Strip comments and literals. A star import contradicts a name only when a production declaration proves it exists.
    const code = require('./kotlin-source.cjs').kotlinCode(source, test.endsWith('.java'));
    for (const m of code.matchAll(/(?:^|;)[\t ]*import\s+(static\s+)?([\w$]+(?:\s*\.\s*[\w$]+)*)(\s*\.\s*\*)?(?:\s+as\s+([\w$]+))?[\t ]*(?=;|$)/gm)) {
      const target = m[2].replace(/\s/g, ''), name = m[4] || target.split('.').at(-1);
      if (m[3]) { if (!m[1]) stars.add(target); }
      else { if (!names.has(name)) names.set(name, new Set()); names.get(name).add(target); }
    }
    const others = main.filter(x => stars.has(x.target.split('.').slice(0, -1).join('.')));
    return x => {
      const parts = x.target.split('.'), name = parts.pop(), explicit = names.get(name);
      if (explicit) return !explicit.has(x.target);
      return parts.join('.') !== own && others.some(y => y.target !== x.target && y.target.split('.').at(-1) === name);
    };
  },
  unresolved: (main, source) => main.filter(x => x.target.split('.').slice(0, -1).join('.') === pkg(source)),
  testName: (test, source) => [pkg(source), baseName(test)].filter(Boolean).join('.')
};

const PROFILES = {
  java: { ...jvm, extensions: ['.java'] },
  kotlin: { ...jvm, extensions: ['.kt'], warnings: [/^w: /i] }, // warnings: kotlinc
  python: {
    extensions: ['.py'],
    tests: ['**/test_*.py', '**/*_test.py', '**/tests/**/*.py'],
    runner: 'python',
    resultRunner: 'mutmut',
    baselineRed: [/Tests don't run cleanly without mutations|failed to collect stats\. runner returned|Failed to run clean test/], // mutmut 2, 3
    support: /(^|\/)(conftest|__init__)\.py$/,
    imports: (spec, file) => !spec.startsWith('.') && file.replace(/\.py$/, '').replaceAll('/', '.') === spec // import pkg.mod
  },
  typescript: {
    extensions: ['.ts', '.tsx', '.js', '.jsx'],
    unwatched: ['.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte'], // StrykerJS mutates them; .html is left out (an Angular template)
    tests: ['**/*.{test,spec}.{ts,tsx,js,jsx}', '**/__tests__/**'],
    runner: 'stryker',
    resultRunner: 'stryker',
    baselineRed: [/failed tests in the initial test run|tests failed in the initial test run/], // StrykerJS
    config: /(^|\/)(?:[\w.-]+\.config\.[cm]?[jt]sx?|jest\.setup\.[jt]s)$/,
    imports: (spec, file, test) => { // a relative import: './foo', '../lib/foo.js'
      if (!spec.startsWith('.')) return false;
      const { posix } = require('node:path'), strip = s => s.replace(/\.(tsx?|jsx?)$/, '');
      return strip(posix.join(posix.dirname(test), spec).replace(/\/$/, '')) === strip(file);
    }
  },
  go: {
    extensions: ['.go'],
    tests: ['**/*_test.go'],
    runner: 'goRunner',
    resultRunner: 'gomutants',
    // gomutants wraps every failure of its baseline `go test` ("coverage run failed"), so only a failing test or a test file compile error counts
    baselineRed: [/^--- FAIL: |_test\.go:\d+:\d+: /],
    module: ['go.mod'],
    generated: /(?:\.pb\.go|_gen\.go|(?:^|\/)zz_generated[^/]*\.go|(?:^|\/)mock_[^/]*\.go|_mock\.go)$/,
    packageScoped: true, // Go tests are package-scoped: a lone source file is the target.
    secondary: false
  },
  csharp: {
    extensions: ['.cs'],
    tests: ['**/*{Test,Tests,Spec,IT}.cs'],
    runner: 'dotnetRunner',
    resultRunner: 'stryker-net',
    baselineRed: [/Initial testrun has (?:more than 50% )?failing tests/], // Stryker.NET
    moduleSuffix: '.csproj',
    config: /(^|\/)(?:Global)?Usings\.cs$/,
    generated: /(?:\.Designer\.cs|\.g\.cs|\.g\.i\.cs|(?:^|\/)Migrations\/[^/]*\.cs)$/,
    inTestProject: repo => require('./dotnet.cjs').inTestProject(repo),
    unresolved: (main) => main, // tests and sources sit in different projects: list every production file
    secondary: false
  },
  // Rust (ADR-0026): src/foo.rs with #[cfg(test)] or #[test] carries its own tests (inline).
  rust: {
    extensions: ['.rs'],
    tests: ['**/tests/**/*.rs', '**/src/**/tests.rs'],
    runner: 'cargoRunner',
    resultRunner: 'cargo-mutants',
    baselineRed: [/cargo test failed in an unmutated tree/], // a build failure of the unmutated tree is not in it
    module: ['Cargo.toml'],
    support: /(^|\/)tests\/common\/.*\.rs$/,
    optIn: true,
    readsChoice: true, // 0 mutants is no pass for a Target that the test does not name (ADR-0026 D6)
    inline: rustInline, // the inline tests (ADR-0026 D1): the Rust text section above
    main: (file, mainRoots) => /(^|\/)src\//.test(file) || mainRoots.some(r => file.startsWith(r + '/')),
    // src/calc/tests.rs -> calc; src/tests.rs -> src/lib.rs or src/main.rs: the one that exists, else that declares mod tests;
    stem: (test, files = [], read) => { const at = s => test.replace(/tests\.rs$/, s + '.rs'), root = ['lib', 'main'].filter(s => files.includes(at(s)));
      const own = /(^|\/)src\/tests\.rs$/.test(test) && (root[1] ? root.filter(s => /(?:^|\n)[^/\n]*\bmod\s+tests\s*;/.test(read(at(s)))) : root);
      return own?.length === 1 ? own[0] : stemOf(/(?:^|\/)(?:tests|mod|main)\.rs$/.test(test) ? test.replace(/\/[^/]+$/, '.rs') : test); },
    name: (target) => baseName(target.replace(/\/mod\.rs$/, '.rs')), // src/calc/mod.rs -> calc
    local: 'module',
    packageScoped: true, // a package with one source file: that file is the Target
    secondary: false
  }
};

const all = Object.values(PROFILES);
const byExtension = new Map(Object.entries(PROFILES).flatMap(([id, p]) => p.extensions.map(e => [e, id])));
const byAnyExtension = new Map([...Object.entries(PROFILES).flatMap(([id, p]) => (p.unwatched ?? []).map(e => [e, id])), ...byExtension]);
const ext = (file) => file.match(/\.\w+$/)?.[0];

// The language id of a path, or undefined when no profile owns its extension ('extensions' or 'unwatched').
const language = (file) => byAnyExtension.get(ext(file));
// The language id of a file that mutagate watches (Edited files, detect): its extension is in 'extensions'.
const watched = (file) => byExtension.get(ext(file));
const profile = (file) => PROFILES[language(file)];
// The profile of a language id, or undefined. Only an own key is an id (a stored Target can have 'constructor').
const byId = (id) => Object.hasOwn(PROFILES, id) ? PROFILES[id] : undefined;
// True when the profile of the file has the pattern `field` (support, config, generated) and it matches the file.
const matches = (file, field) => !!profile(file)?.[field]?.test(file);
// The inline tests of a file (ADR-0026 D1): the answer of its profile hook inline ({ ranges, own, only, modules }), or null when the profile
// has no hook (also for a file with no language). read(file) gives the text ('' when unreadable); it runs only for a profile with the hook.
const inline = (file, read) => { const hook = profile(file)?.inline; return hook ? hook(read(file)) : null; };
// True when the test matches the Target by name (the stem, prefix or guess rule of resolve): not as the lone source file of its
// package (packageScoped), and not by a stem that reads other files (src/tests.rs -> the crate root).
const named = (test, target) => { const r = { ...rules, ...profile(test) }, stem = r.stem(test, [], () => ''), name = r.name(target);
  return !!stem && (name === stem || r.prefix(stem, name) || !!r.guess?.(stem, name)); };
// The default of config.languages: every profile that is not opt-in.
const DEFAULT_LANGUAGES = Object.keys(PROFILES).filter(id => !PROFILES[id].optIn);

const TESTS = [...new Set(all.flatMap(p => p.tests))];
let glob;
// True when the repo-relative path matches the test globs (config.testGlobs, else the default globs of all profiles).
const isTest = (file, testGlobs = []) => (testGlobs.length ? testGlobs : TESTS).some(g => (glob ??= require('./glob.cjs').glob)(g).test(file));
// True when a file is its own Target (ADR-0026 D1): no test-glob path, tests of its own (inline own) and code beside them (not only).
const ownTarget = (file, read, testGlobs = []) => { if (isTest(file, testGlobs)) return false; const x = inline(file, read); return !!x?.own && !x.only; };

const modules = [...new Set(all.filter(p => !p.optIn).flatMap(p => p.module ?? []))], suffixes = all.flatMap(p => p.moduleSuffix ?? []);
// True when dir is a module root for a file of language id: it holds a build file of a profile that is not opt-in or of
// the profile id (existsSync: the file system decides on case, a broken symlink does not count), or a *.csproj.
const isModule = (dir, id) => {
  const fs = require('node:fs'), { join } = require('node:path'), own = byId(id)?.optIn ? byId(id).module ?? [] : [];
  return [...modules, ...own.filter(f => !modules.includes(f))].some(f => fs.existsSync(join(dir, f))) || fs.readdirSync(dir).some(f => suffixes.some(s => f.endsWith(s)));
};

// The rules of a profile that omits them: a Target is a file, local means the same directory.
const rules = {
  targets: (file) => [file],
  main: () => true,
  name: baseName,
  prefix: (stem, name) => ['_', '.'].some(b => stem.startsWith(name + b)), // test_api_unit.py -> api.py at a word boundary
  stem: stemOf,
  local: 'directory',
  unresolved: (main, source, siblings) => siblings,
  secondary: true,
  testName: (test) => test
};

// Import specs of a test source: Java/Kotlin and Python imports, Python package members, ES imports and require calls.
// from x import ( takes the names up to the next ) only before the last ) of the source; after it, the rest of the line. A regex
// [^)]* for it scanned to the end of the source for each such line with no ) after it: quadratic time.
const IMPORTS = /(?:^[^\S\r\n\u2028\u2029]*import\s+([\w.]+)|^[^\S\r\n\u2028\u2029]*from\s+([.\w]+)\s+import\s+(?:(\()|(.+))|(?:from\s*|require\(\s*)['"]([^'"]+)['"])/gm, LINE = /.+/y;
const importsOf = (src) => { const out = [], last = src.lastIndexOf(')'); let m, names; IMPORTS.lastIndex = 0;
  while ((m = IMPORTS.exec(src))) {
    if (!m[2]) { out.push(m[1] || m[5]); continue; }
    const p = IMPORTS.lastIndex - 1; // the ( of m[3]
    if (m[3] && p < last) { const q = src.indexOf(')', p); names = src.slice(p + 1, q); IMPORTS.lastIndex = q + 1; }
    else if (m[3]) { LINE.lastIndex = p; names = LINE.exec(src)[0]; IMPORTS.lastIndex = p + names.length; } else names = m[4];
    out.push(m[2], ...names.split(',').map(n => n.trim().split(/\s+as\s+/)[0]).filter(Boolean).map(n => m[2] + '.' + n));
  }
  return out; }; // ponytail: relative from . import x stays unresolved

// Target resolution: the Targets of a test file, from the Repo file list alone. No I/O of its own. A file with inline
// tests is its own Target.
//   test     repo-relative path of a test file that has a language
//   files    the Repo file list (repo-relative)      read(file)  source text, '' when unreadable
//   config   { testGlobs, mainRoots }                 chosen      the explicit or stored Target choice, if any
//   module   repo-relative module root of the test ('' for the repo root)
//   exclude  (file) => true for files that are never Targets
// Returns { targets }, { candidates } when zero or several primaries match, or { unmatched: true } when `chosen`
// matches no production file. inPackage (Go): no candidate, or `chosen` is out of the directory of the test; the Runner runs a test
// only against a Target of its directory.
function resolve({ test, files, read, config = {}, chosen, module = '', exclude = () => false }) {
  const { posix } = require('node:path');
  const p = profile(test), r = { ...rules, ...p }, src = read(test), dir = posix.dirname(test);
  const { testGlobs = [], mainRoots = [] } = config;
  // Candidates: production files of the same Runner, never generated (never a test project file as the target).
  // A file with only inline test code (src/foo_test.rs) is no Target and no candidate.
  const own = ownTarget(test, () => src, testGlobs), stem = r.stem(test, files, read);
  // The module of a candidate: the nearest directory above it with a `module` file of the profile in the file list.
  const roots = (r.local === 'module' || r.nameModule) && new Set(),
    moduleOf = file => { let d = file; do d = posix.dirname(d); while (d !== '.' && !roots.has(d)); return d === '.' ? '' : d; };
  const name = x => r.name(x.target);
  const readable = x => r.local !== 'module' || inModule(x) || x.file === chosen || x.target === chosen;
  // The Targets (package q, plain name n) that a step below can use (JVM targets): in the package of the test, by a name rule, or
  // as the chosen Target or an import (picked).
  const imports = r.secondary ? importsOf(src) : [], own0 = pkg(src), picked = new Set([...imports, chosen].filter(Boolean)), ends = new Set([...picked].map(r.name));
  const want = (q, n) => q === own0 || n === stem || ends.has(n) && picked.has(q ? q + '.' + n : n) || r.prefix(stem, n) || !!(r.guess && stem && r.guess(stem, n));
  const main = [];
  // Collect module boundaries and production declarations in one pass over the Repo file list.
  for (const file of files) {
    if (roots && p.module.includes(file.slice(file.lastIndexOf('/') + 1))) roots.add(posix.dirname(file));
    if (PROFILES[language(file)]?.runner === p.runner && !isTest(file, testGlobs) && !matches(file, 'generated') && !exclude(file) && r.main(file, mainRoots))
      for (const target of r.targets(file, read, file !== chosen && want)) main.push({ file, target });
  }
  const testModule = r.nameModule ? moduleOf(test) : module, inModule = x => moduleOf(x.file) === testModule;
  // The test-code check (inline only) reads a file: once, only when a step needs it, and for local 'module' only in the module of the test or chosen.
  const code = new Map(), ok = x => x.file === test ? own : !readable(x) ||
    (code.has(x.file) ? code.get(x.file) : code.set(x.file, !inline(x.file, read)?.only).get(x.file));
  const take = (list, n) => { const out = []; for (const x of list) { if (out.length === n) break; if (ok(x)) out.push(x); } return out; };
  const alongside = x => posix.dirname(x.file) === dir,
    near = x => (r.local === 'package' ? x.target.split('.').slice(0, -1).join('.') : pkg(read(x.file))) === own0 && (!module || x.file.startsWith(module + '/')),
    local = { package: near, module: inModule }[r.local] ?? alongside;
  // The name matches. packageScoped with local 'directory' (Go): only in the directory of the test, as the Runner runs only the
  // tests of the package of the Target; with none, the lone source file of the package or the candidates follow.
  const scoped = r.packageScoped && r.local === 'directory', byName = scoped ? main.filter(alongside) : r.nameModule ? main.filter(inModule) : main;
  const matching = list => {
    let found = list.filter(x => name(x) === stem && ok(x));
    if (!found.length && r.guess && stem) found = list.filter(x => r.guess(stem, name(x)) && ok(x));
    // FooSmokeTest -> Foo: longest local prefix.
    const pre = !found.length && list.filter(x => r.prefix(stem, name(x)) && ok(x));
    if (pre.length) { const set = [local, near].map(f => pre.filter(f)).find(s => s.length) || pre, max = Math.max(...set.map(x => name(x).length)); found = set.filter(x => name(x).length === max); }
    return found;
  };
  let primary = own ? r.targets(test, read).map(target => ({ file: test, target })) : matching(byName);
  if (primary.length && r.nameVeto && !chosen) { const veto = r.nameVeto(src, main, test); primary = primary.filter(x => !veto(x)); }
  // A name match only in another module (crate) is dropped for local 'module': cargo-mutants tests the package of the test.
  const narrowed = primary.filter(local), foreign = r.local === 'module' && primary.length > 0 && !narrowed.length;
  if (narrowed.length || foreign) primary = narrowed;
  const siblings = main.filter(r.local === 'module' ? inModule : alongside);
  if (!primary.length && !foreign && r.packageScoped && take(siblings, 2).length === 1) primary = take(siblings, 1);
  // A profile with inline tests takes any chosen production file: the user chose it, also when the test-code check reads it as test code.
  if (chosen) primary = main.filter(x => (x.target === chosen || x.file === chosen) && (p.inline || ok(x)));
  if (chosen && !primary.length) return { unmatched: true };
  // scoped: a chosen Target out of the directory of the test is no match, as its Runner does not run the test.
  if (chosen && scoped && !primary.every(alongside)) return { unmatched: true, inPackage: true };
  // A JVM name match in another module is only a hint: the test module may not have that class on its classpath.
  const hints = r.nameModule && !primary.length ? matching(main) : [];
  if (primary.length !== 1) { const candidates = (primary.length ? primary : take(hints.length ? hints : r.unresolved(main, src, take(siblings, 10)), 10)).map(x => x.target);
    return scoped && !candidates.length ? { candidates, inPackage: true } : { candidates }; }
  const secondary = main.filter(x => x.file !== primary[0].file && imports.some(i => i === x.target || r.imports?.(i, x.file, test)) && ok(x)), testName = r.testName(test, src);
  return {
    targets: [primary[0], ...secondary].map((x, i) => ({ ...x, language: language(x.file), module, tests: [test], testNames: [testName], secondary: i > 0 }))
  };
}

module.exports = {
  PROFILES,
  language,
  watched,
  profile,
  byId,
  matches,
  inline,
  ownTarget,
  named,
  DEFAULT_LANGUAGES,
  isTest,
  resolve,
  pkg,
  importsOf,
  RUNNER: Object.fromEntries(Object.entries(PROFILES).map(([id, p]) => [id, p.resultRunner])),
  // detect reports the first language of this list that the repo has
  DETECT: ['kotlin', 'java', 'python', 'go', 'csharp', 'rust', 'typescript'],
  isModule
};
