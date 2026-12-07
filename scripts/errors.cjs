'use strict';
// Agent-caused runner errors, required lazily by runTarget. An error is agent-caused when the output of a failing
// runner command names a test or an edited production file, or when a runner reports that
// the tests are red before mutating (baseline red). Such an error blocks Stop once; any other error fails open.
const fs = require('node:fs');

const { PROFILES } = require('./languages.cjs');
// The patterns of the Language profiles that are not opt-in and of the opt-in ones that `named` (config.languages) names:
// red, the Runner output lines that report a red baseline; warnings, the lines that are warnings; source, a path whose extension is in their `extensions` (not `unwatched`).
const patterns = new Map();
function of(named) {
  const ids = Object.keys(PROFILES).filter(id => !PROFILES[id].optIn || named.includes(id)), key = ids.join();
  if (!patterns.has(key)) { const ps = ids.map(id => PROFILES[id]);
    patterns.set(key, { red: [...new Set(ps.flatMap(p => p.baselineRed))], warnings: [...new Set(ps.flatMap(p => p.warnings ?? []))], source: new RegExp(String.raw`[\w./\\-]+\.(${ps.flatMap(p => p.extensions).map(e => e.slice(1)).join('|')})\b`, 'g') }); }
  return patterns.get(key);
}
const BASELINE_RED = of([]).red;
const TEST_ADVICE = "Fix the failing or non-compiling tests; mutation testing needs them green. If these tests pass in the project's own test command, the mutation tool could not run them as the build does; leave the tests as they are, tell the user, and see README: Runner limits.";

// Returns the line that shows the cause, or '' when the error is not agent-caused. The runner log holds one JSON entry
// per command; only failing commands count, and only their output, since arguments name the tests anyway.
// languages: config.languages; an opt-in language counts only when it names it. located: the causes that a Runner found itself
// ([{ file, line }], no file for a red baseline); then only they count, and a file counts by its exact repo-relative path.
// quoted: the message quotes tool output (a command failure), so its lines count; else only the log lines count.
function agentCause(message, files = [], log, isTest = () => false, { languages = [], located, quoted } = {}) {
  if (located) return (located.find(x => !x.file || files.includes(x.file) || isTest(x.file))?.line || '').slice(0, 300);
  const { red, warnings, source } = of(languages);
  let text = String(message);
  // mutagate's own errors ("no .csproj above <test>") name tests without being their fault; a quoted message quotes tool output.
  const own = quoted ? 0 : text.split('\n').length;
  try {
    for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
      const entry = line ? JSON.parse(line) : null;
      if (entry && entry.code) text += '\n' + entry.error + '\n' + entry.output;
    }
  } catch {}
  // Any non-warning line naming a session file or a test-glob match is a cause.
  const cause = text.split('\n').map(l => l.trim()).find((l, i) => red.some(p => p.test(l)) ||
    i >= own && (files.some(f => l.includes(f)) || (l.match(source) || []).some(isTest)) && !/\bwarning\b/i.test(l) && !warnings.some(p => p.test(l)));
  return (cause || '').slice(0, 300);
}

// History skips undersized attempts; the advised wait (+1 s for gate setup) funds a full-budget attempt, which is final.
function gateAdvice(budget, cap, ms, elapsed, cli) {
  if (budget >= cap || budget * 1000 >= (ms || 0)) return '';
  return ms >= cap * 1000 ? '; raise runBudgetSec or split the test' : `; needs about ${Math.ceil(ms / 1000)} s; run ${cli} check --wait ${Math.ceil(elapsed / 1000) + cap + 1}`;
}
module.exports = { agentCause, BASELINE_RED, TEST_ADVICE, gateAdvice };
