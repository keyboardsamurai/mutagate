'use strict';
// Score scope (ADR-0033). Only descriptor touches disk or Git; the other exports are pure.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), { spawnSync } = require('node:child_process');
const slash = s => s.replace(/\\/g, '/'), clean = s => String(s ?? '').replace(/[\x00-\x1f\x7f]/g, ' ');
const hash = s => crypto.createHash('sha1').update(s).digest('hex');
const BAD_WAIVERS = '.mutagate/waivers.json is invalid, so no waivers apply; it must be JSON with a "waivers" array of {"id", "target", "reason"} objects';
const FOOTER = "Kill survivors with tests; don't weaken reachable code to pass, and tell the user about any production change made for the gate. Details: mutagate status. Playbook: references/survivor-playbook.md.";

// repo-relative file; base is the loaded Session base, not its discovery reference R.
// An unavailable descriptor always selects the whole Target. An empty lines array is a proved empty diff.
function descriptor(repo, file, base, { disabled = false } = {}) {
  file = typeof file === 'string' ? slash(file) : '';
  const head = typeof base?.head === 'string' ? base.head : null;
  const result = (kind, extra = {}) => ({ kind, file, head, ...extra }), unavailable = reason => result('unavailable', { reason });
  if (disabled) return unavailable('Session base is disabled');
  if (!base) return unavailable('Session base is absent');
  if (base.schema !== 1 || !['all', 'tests', 'none'].includes(base.scope) || !base.dirty || typeof base.dirty !== 'object' || Array.isArray(base.dirty)) return unavailable('Session base is invalid');
  if (base.early !== true) return unavailable(base.early === false ? 'Session base was recorded late' : 'Session base provenance is unknown');
  if (!head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return unavailable('Session base has no commit');
  if (!file || path.isAbsolute(file) || /^[A-Za-z]:/.test(file) || file.split('/').some(s => !s || s === '.' || s === '..') || file.includes('\0')) return unavailable('Target path is invalid');
  const git = (args, { cwd = repo, index } = {}) => {
    const env = { ...process.env, LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', ...index ? { GIT_INDEX_FILE: index } : {} }; delete env.GIT_DIFF_OPTS;
    const r = spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.ignoreStat=false', '-c', 'core.splitIndex=false', ...args], { cwd, encoding: 'utf8', timeout: 3000, maxBuffer: 16 * 2 ** 20, env });
    if (r.error || r.status !== 0) throw new Error(r.error?.code === 'ENOENT' ? 'Git is unavailable' : r.error?.code === 'ETIMEDOUT' ? 'Git did not answer in 3 s' : `Git ${args[0]} failed`);
    return r.stdout;
  };
  let scratch;
  try {
    const top = git(['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
    let type; try { type = git(['cat-file', '-t', head]).trim(); } catch { return unavailable('Session base commit is unavailable'); }
    if (type !== 'commit') return unavailable('Session base commit is unavailable');
    const absolute = path.join(repo, file), st = fs.lstatSync(absolute), real = path.relative(fs.realpathSync.native(repo), fs.realpathSync.native(absolute));
    if (!st.isFile() || real === '..' || real.startsWith('..' + path.sep) || path.isAbsolute(real)) return unavailable('Target is not a regular file inside the repo');
    const entries = git(['ls-tree', '-z', head, '--', file]).split('\0').filter(Boolean);
    if (!entries.length) return result('all'); // new before or after SessionStart, also after a commit
    if (entries.length !== 1 || !/^100(?:644|755) blob /.test(entries[0]) || entries[0].slice(entries[0].indexOf('\t') + 1) !== file) return unavailable('Session base Target is not a regular file');
    // A private index with one base entry makes diff read the current file even after reset --mixed, or when the user's
    // index says assume-unchanged or skip-worktree. It stores only the existing blob id and path, never source text or new objects.
    // Native realpath expands Windows short names (RUNNER~1) like Git, so the prefix cannot escape the tree.
    const [mode, , blob] = entries[0].slice(0, entries[0].indexOf('\t')).split(' '), prefix = slash(path.relative(fs.realpathSync.native(top), fs.realpathSync.native(repo)));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-scope-'));
    const index = path.join(scratch, 'index');
    git(['update-index', '--add', '--cacheinfo', mode, blob, (prefix ? prefix + '/' : '') + file], { cwd: top, index });
    const patch = git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--no-indent-heuristic', '--diff-algorithm=myers', '--inter-hunk-context=0', '--unified=0', '--relative', '--no-exit-code', '--no-quiet', head, '--', file], { index });
    if (/^Binary files |^GIT binary patch$/m.test(patch)) return unavailable('Target diff is binary');
    const lines = [];
    for (const match of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(match[1]), count = match[2] === undefined ? 1 : Number(match[2]);
      if (!count) continue; // deleted lines select no neighbor
      const end = start + count - 1, last = lines.at(-1);
      if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end); else lines.push([start, end]);
    }
    return result('lines', { lines });
  } catch (e) {
    return unavailable(e.code === 'ENOENT' ? 'Target file is unavailable' : e.code ? 'Target file cannot be read' : e.message);
  } finally { if (scratch) try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {} }
}

// A tool can give the basename or the repo-relative path. Anything else is unknown, never outside scope.
function membership(d, mutant) {
  const file = typeof mutant.file === 'string' ? slash(mutant.file).replace(/^\.\//, '') : '';
  const known = (file === d.file || file === path.posix.basename(d.file)) && Number.isSafeInteger(mutant.line) && mutant.line > 0;
  if (!known) return { in_scope: true, in_diff: false, warning: `mutant location is unknown in ${clean(d.file)}; included in diff score` };
  const end = Number.isSafeInteger(mutant.end_line) && mutant.end_line >= mutant.line ? mutant.end_line : mutant.line;
  const selected = d.kind !== 'lines' || d.lines.some(([first, last]) => end >= first && mutant.line <= last);
  return { in_scope: selected, in_diff: selected && d.kind !== 'unavailable' };
}

// Classified mutants only. waivers is the parsed waivers array (null means an invalid waiver file).
// Summaries contain the same seven counters and Survivor IDs as target mode. Neither function reads a waiver file.
function summaries(raw, target, config, d, waivers = []) {
  const invalid = !Array.isArray(waivers) || !waivers.every(w => w?.constructor === Object && typeof w.reason === 'string');
  if (invalid) waivers = [];
  const ids = new Set(), warnings = new Set(invalid ? [BAD_WAIVERS] : []), selected = [], outside = [], all = [];
  const mutants = raw.map(m => ({ ...m, file: slash(m.file === path.posix.basename(target.file) ? target.file : m.file || '') }));
  for (const m of mutants) {
    if (m.ignored) continue;
    ids.add(hash(`${m.file}:${m.line}:${m.mutator}:${m.method}:${m.mutation_key || ''}`));
    const at = membership(d, m);
    if (at.warning) warnings.add(at.warning);
    const entry = { ...m, in_diff: at.in_diff }; all.push(entry); (at.in_scope ? selected : outside).push(entry);
  }
  for (const w of waivers) if (w.target === target.target && !ids.has(w.id)) warnings.add(`waiver ${w.id} no longer matches`);
  const whole = summary(all, target, config, waivers), chosen = summary(selected, target, config, waivers);
  const incomplete = raw.some(m => m.status === 'PENDING');
  const scope_empty = d.kind !== 'unavailable' && !incomplete && !selected.some(m => !m.rule);
  if (scope_empty) chosen.error = `no mutants on lines changed since the Session base commit in ${target.file}${chosen.filtered_junk ? ` (${chosen.filtered_junk} filtered as junk)` : ''}`;
  if (incomplete) for (const r of [whole, chosen]) if (r.status !== 'below') { r.status = 'unscored'; r.error = 'mutation run is incomplete'; }
  return { selected: chosen, whole, outside: summary(outside, target, config, waivers).survivors, warnings: [...warnings], scope_empty };
}
function summary(mutants, target, config, waivers) {
  const r = { killed: 0, survived: 0, timed_out: 0, no_coverage: 0, filtered_junk: 0, waived: 0, error_mutants: 0, filtered: [], survivors: [], threshold: config.threshold };
  for (const { short = 'mutation', severity = 99, plain, public: open = false, rule, end_line, ...m } of mutants) {
    const id = hash(`${m.file}:${m.line}:${m.mutator}:${m.method}:${m.mutation_key || ''}`);
    if (rule) { const { in_diff, ...entry } = m; r.filtered.push({ ...entry, id, rule }); r.filtered_junk++; continue; }
    if (!['KILLED', 'TIMED_OUT', 'SURVIVED', 'NO_COVERAGE'].includes(m.status)) { r.error_mutants++; continue; }
    if (waivers.some(w => w.id === id && w.target === target.target && w.reason.trim())) { r.waived++; continue; }
    if (m.status === 'NO_COVERAGE') r.no_coverage++;
    if (m.status === 'TIMED_OUT') r.timed_out++;
    if (['KILLED', 'TIMED_OUT'].includes(m.status)) { r.killed++; continue; }
    if (m.status === 'NO_COVERAGE' && !config.countNoCoverage) continue;
    r.survived++;
    r.survivors.push({ ...m, id, plain: clean(plain ?? (m.description || `${m.mutator} changed and no test noticed`)), public: open, severity, short, waived: false });
  }
  r.survivors.sort((a, b) => Number(b.public) - Number(a.public) || a.severity - b.severity || a.line - b.line);
  r.score = r.killed + r.survived ? r.killed / (r.killed + r.survived) : r.waived ? 1 : null;
  r.status = r.score === null ? 'unscored' : r.score < config.threshold ? 'below' : mutants.some(m => m.status === 'PENDING') ? 'unscored' : 'pass';
  r.error = r.score !== null || mutants.some(m => m.status === 'PENDING') ? null : r.error_mutants ? `${r.no_coverage ? 'mutants' : 'every mutant'} errored (${r.error_mutants} of ${r.error_mutants + r.no_coverage}); the tests may not run against the mutated copy, see the runner log` : r.no_coverage ? 'no mutant is covered by the registered tests' : `no mutants to test in ${target.file}${r.filtered_junk ? ` (${r.filtered_junk} filtered as junk)` : ''}`;
  return r;
}

// A diff Result, with whole_target, outside_scope_survivors, scope_fallback and optional scope_empty.
// One group budget across both sections; the heading counts mutants, not groups. Never gives target-mode advice.
function report(r, cfg, { ids = false, flags = '' } = {}) {
  const limit = ids ? Infinity : 1800, max = ids ? Infinity : cfg.maxSurvivors;
  const outside = r.outside_scope_survivors || [], warnings = (r.warnings || []).map(clean);
  const footer = r.status === 'below' && r.survived > 0 ? '\n' + FOOTER : '';
  const figures = s => `${s.score === null ? 'unscored' : s.score.toFixed(2)} (${s.killed}/${s.killed + s.survived})`;
  const heading = shown => {
    const score = r.status === 'error' ? `could not be scored: ${clean(r.error)}. ${r.agent_caused ? 'Fix the failing or non-compiling tests; mutation testing needs them green.' : 'Fix the build or test compilation first; otherwise this is an infrastructure error.'}` : r.status === 'unscored' && r.error ? `unscored: ${clean(r.error)}.` : `${r.scope_fallback ? 'whole-Target score (diff unavailable)' : 'diff score'} ${figures(r)}, threshold ${r.threshold.toFixed(2)}.`;
    return `mutagate: ${clean(r.target)}${flags} ${score} ${shown} ${r.scope_fallback ? 'whole-Target' : 'in-scope'} survivors shown of ${r.survived}; ${outside.length} outside scope.${r.whole_target ? ` Whole Target: ${figures(r.whole_target)}.` : ''}`;
  };
  const fallback = r.scope_fallback ? [`diff unavailable: ${clean(r.scope_fallback)}; scoring the whole Target`] : [];
  const group = list => {
    const groups = new Map();
    for (const m of list) {
      const key = `${clean(m.file)}:${m.line} ${clean(m.method)}: ${clean(m.plain)} [${clean(m.short)}]${m.in_diff ? ' (changed in this diff)' : ''}${ids ? ` id ${m.id}` : ''}`;
      groups.set(key, (groups.get(key) || 0) + 1);
    }
    return [...groups].map(([key, n]) => ({ text: n > 1 ? `${key} ×${n}` : key, n }));
  };
  const inside = group(r.survivors || []), other = group(outside), lines = [];
  let shown = 0, count = 0, outsideHeading = false;
  for (const [groups, information] of [[inside, false], [other, true]]) {
    for (const g of groups) {
      if (count >= max) break;
      const next = [...lines, ...information && !outsideHeading ? [r.scope_empty ? 'Outside scope (information only; no action needed):' : 'Outside scope (information only):'] : [], g.text], n = shown + (information ? 0 : g.n);
      if ([heading(n), ...fallback, ...next, ...warnings].join('\n').length + footer.length > limit) break;
      lines.splice(0, lines.length, ...next); shown = n; count++; if (information) outsideHeading = true;
    }
    if (!information && count < inside.length) break; // an outside example never displaces an in-scope group
  }
  return [heading(shown), ...fallback, ...lines, ...warnings].join('\n').slice(0, limit - footer.length) + footer;
}

module.exports = { descriptor, membership, summaries, report, BAD_WAIVERS, FOOTER };
