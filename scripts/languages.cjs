'use strict';
// Language profiles: what mutagate knows about each language, one profile per language id. The engine asks a file
// for its language once (`language`) and reads the rest from its profile. A file whose extension no profile owns has
// no language: no Registration, no Edited file, no Runner.
// The hook loads this file on every call: no I/O and no require at load (a require inside a function is fine).
//
// Profile fields:
//   extensions     the file extensions the language owns
//   tests          default test globs; isTest uses their union over all profiles, config.testGlobs replaces it
//   runner         the Runner: the name of its function in runners.cjs
//   resultRunner   the `runner` value of its Results (references/result-schema.json)
//   baselineRed    Runner output lines that report a red baseline (errors.cjs)
//   module         optional: matches a file name that marks a module root (moduleRoot)
//   support        optional: matches test support files, never registered as runnable tests
//   config         optional: matches config files, never Edited files
//   generated      optional: matches generated files, never Targets nor Edited files
//   inTestProject  optional: (repo) => (file) => true when the file belongs to a test project

const jvm = {
  tests: ['**/src/test/**/*.{java,kt}', '**/*{Test,Tests,Spec,IT}.{java,kt}'],
  runner: 'pit',
  resultRunner: 'pitest',
  baselineRed: [/did not pass without mutation/], // PIT
  module: /^(?:build\.gradle(?:\.kts)?|pom\.xml)$/
};

const PROFILES = {
  java: { ...jvm, extensions: ['.java'] },
  kotlin: { ...jvm, extensions: ['.kt'] },
  python: {
    extensions: ['.py'],
    tests: ['**/test_*.py', '**/*_test.py', '**/tests/**/*.py'],
    runner: 'python',
    resultRunner: 'mutmut',
    baselineRed: [/Tests don't run cleanly without mutations|failed to collect stats\. runner returned|Failed to run clean test/], // mutmut 2, 3
    support: /(^|\/)(conftest|__init__)\.py$/
  },
  typescript: {
    extensions: ['.ts', '.tsx', '.js', '.jsx'],
    tests: ['**/*.{test,spec}.{ts,tsx,js,jsx}', '**/__tests__/**'],
    runner: 'stryker',
    resultRunner: 'stryker',
    baselineRed: [/failed tests in the initial test run|tests failed in the initial test run/], // StrykerJS
    config: /(^|\/)(?:[\w.-]+\.config\.[cm]?[jt]sx?|jest\.setup\.[jt]s)$/
  },
  go: {
    extensions: ['.go'],
    tests: ['**/*_test.go'],
    runner: 'goRunner',
    resultRunner: 'gomutants',
    // gomutants wraps every failure of its baseline `go test` ("coverage run failed"), so only a failing test or a test file compile error counts
    baselineRed: [/^--- FAIL: |_test\.go:\d+:\d+: /],
    module: /^go\.mod$/,
    generated: /(?:\.pb\.go|_gen\.go|(?:^|\/)zz_generated[^/]*\.go|(?:^|\/)mock_[^/]*\.go|_mock\.go)$/
  },
  csharp: {
    extensions: ['.cs'],
    tests: ['**/*{Test,Tests,Spec,IT}.cs'],
    runner: 'dotnetRunner',
    resultRunner: 'stryker-net',
    baselineRed: [/Initial testrun has (?:more than 50% )?failing tests/], // Stryker.NET
    module: /\.csproj$/,
    config: /(^|\/)(?:Global)?Usings\.cs$/,
    generated: /(?:\.Designer\.cs|\.g\.cs|\.g\.i\.cs|(?:^|\/)Migrations\/[^/]*\.cs)$/,
    inTestProject: repo => require('./dotnet.cjs').inTestProject(repo)
  }
};

const all = Object.values(PROFILES);
const byExtension = new Map(Object.entries(PROFILES).flatMap(([id, p]) => p.extensions.map(e => [e, id])));

// The language id of a path, or undefined when no profile owns its extension.
const language = (file) => byExtension.get(file.match(/\.\w+$/)?.[0]);
const profile = (file) => PROFILES[language(file)];
// True when the profile of the file has the pattern `field` (support, config, generated) and it matches the file.
const matches = (file, field) => !!profile(file)?.[field]?.test(file);

module.exports = {
  PROFILES,
  language,
  profile,
  matches,
  TESTS: [...new Set(all.flatMap(p => p.tests))],
  RUNNER: Object.fromEntries(Object.entries(PROFILES).map(([id, p]) => [id, p.resultRunner])),
  // detect reports the first language of this list that the repo has
  DETECT: ['kotlin', 'java', 'python', 'go', 'csharp', 'typescript'],
  isModule: (name) => all.some(p => p.module?.test(name))
};
