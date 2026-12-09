'use strict';
// The Runner outcome (ADR-0030). A Runner with a score returns { raw, kotlinTier?, runner? }: the mutants in the words of its tool.
// classify gives them their category, plain text, public and Kotlin junk rule one time, in the process that runs the Runner.
// Required by runners.cjs and by execute in mutagate.mjs, never on the hook path; it gets no engine helpers.
const fs = require('node:fs'), path = require('node:path'), { read } = require('./inputs.cjs'); // read: '' for a file mutagate cannot read
const ROOT = path.dirname(__dirname), slash = s => s.split(path.sep).join('/');
function junkRule(m, rules, source = '') {
  const { dataClassRule, continuationRule } = require('./kotlin-source.cjs');
  const generated = dataClassRule(m, source) || continuationRule(m, source);
  if (generated) return generated;
  return m.file.endsWith('.kt') ? rules.find(r => Object.entries(r.match).length && Object.entries(r.match).every(([k, v]) =>
    new RegExp(v).test(m[k] || ''))) : undefined;
}
// A Runner that gives no score throws fail(kind, message, fields). kind: 'unscored', 'budget' (the run was cut at its deadline) or
// 'infra' (the setup of mutagate or the tool itself failed; it fails open); no kind: agentCause decides.
// fields: located ([{ file?, line }], the causes the Runner found), quoted (the message quotes tool output, so its lines can be a
// cause), runner (the tool that ran); with kind 'unscored' also noMutants (no mutant left to test) or deleted (execute: the registered
// tests are gone). A wrapper keeps kind, and quoted when it appends to the message; the mutmut probe puts its own advice first, so its
// message quotes nothing.
const fail = (kind, message, fields) => Object.assign(Error(message), kind ? { kind } : {}, fields);
// pytest: the located cause of a Red baseline is its FAILED line in the outputs, else the message.
const pytestFailed = (message, ...outputs) => [{ line: outputs.join('\n').match(/^FAILED \S+::.*/m)?.[0] || message }];
// One row per category in severity order: the mutator names of every tool, the short label, the generic text. The first matching row decides.
const MUTATORS = [
  // cargo-mutants: parseCargo names a mutator by its genre and the original operator, cargo-mutants:BinaryOperator(>=)
  [/ConditionalsBoundary|CONDITIONALS_BOUNDARY|EqualityOperator|Equality mutation|cargo-mutants:BinaryOperator\([<>]=?\)/, 'boundary', 'comparison boundary changed and no test noticed'],
  [/NegateConditionals|RemoveConditional|NEGATE_CONDITIONALS|ConditionalExpression|BooleanLiteral|CONDITIONALS_NEGATION|INVERT_LOGICAL|REMOVE_LOGICAL_NOT|INVERT_LOOP_?CTRL|LOOP_CONDITION|RANGE_BREAK|EXPRESSION_REMOVE|Boolean mutation|Logical mutation|Negate expression|LogicalNotExpression|Conditional \(|cargo-mutants:(?:BinaryOperator\((?:==|!=|&&|\|\|)\)|UnaryOperator\(!\)|MatchArm)/, 'conditional', 'condition changed and no test noticed'],
  [/Return|RETURNS|RETURN_VALS|RETURN_|cargo-mutants:FnValue/, 'return', 'return value replaced and no test noticed'],
  [/Math|MATH|ArithmeticOperator|ARITHMETIC_BASE|INVERT_BITWISE|INVERT_BW|INVERT_ASSIGNMENTS|REMOVE_SELF_ASSIGNMENTS|Arithmetic mutation|Bitwise mutation|AssignmentExpression to|cargo-mutants:BinaryOperator/, 'math', 'arithmetic changed and no test noticed'],
  [/Increments|INCREMENTS|UpdateOperator|INCREMENT_DECREMENT|INTEGER_(?:IN|DE)CREMENT|FLOAT_(?:IN|DE)CREMENT|IncrementExpression|DecrementExpression/, 'increment', 'increment changed and no test noticed'],
  [/ERRORF_WRAP/, 'error-wrap', 'error wrapping (%w) dropped and no test noticed'],
  [/VoidMethodCall|VOID_METHOD_CALLS|BlockStatement|STATEMENT_REMOVE|BRANCH_|Statement mutation|Block removal/, 'void-call', 'call or block removed and no test noticed'],
  [/InvertNeg|INVERT_NEGS|UnaryOperator|INVERT_NEGATIVES|UnaryMinusExpression|UnaryPlusExpression/, 'negation', 'numeric sign changed and no test noticed']
];
// The text of a survivor; line is the text of its source line ('' when unknown). Pure: no I/O.
function plainMutation(m, line = '') {
  if (m.status === 'NO_COVERAGE') return 'line was not covered by the scoped tests';
  if (/ConditionalsBoundary|CONDITIONALS_BOUNDARY/.test(m.mutator)) {
    const operators = line.match(/>=|<=|(?<![=>])>(?![=>])|(?<![=<])<(?![=<])/g) || [];
    if (operators.length === 1) return `${operators[0]} became ${{'>=':'>','<=':'<','>':'>=','<':'<='}[operators[0]]} and no test noticed`;
  }
  // cargo-mutants names the change: "replace >= with < in f", "replace f -> u32 with 0", "delete ! in f", "delete match arm 0 in f".
  if (m.mutator.startsWith('cargo-mutants:')) { const [, fn, value] = m.description.match(/^replace (.+?) -> .* with (.+)$/s) || [], [, old, next] = m.description.match(/^replace (.+?) with (.+?) in .+$/s) || [], gone = m.description.match(/^delete (.+?)(?: in .+)?$/s)?.[1];
    if (fn) return `${fn} returned ${value} and no test noticed`; if (old) return `${old} became ${next} and no test noticed`; if (gone) return `${gone} deleted and no test noticed`; }
  if (m.mutator.startsWith('mutmut:')) { const edits = m.description.split('; '),
      old = edits.find(x => x.startsWith('-')),
      next = edits.find(x => x.startsWith('+')); if (old && next) return `${old.slice(1).trim()} became ${next.slice(1).trim()} and no test noticed`; }
  // Mutation-testing-elements columns are 1-based and end-exclusive; gomutants counts bytes, Stryker UTF-16 units, so ASCII lines only.
  // Padded replacements such as gomutants RANGE_BREAK " break;" are insertions, not substitutions.
  try { const [loc, next] = JSON.parse(m.mutation_key), old = line.slice(loc.start.column - 1, loc.end.column - 1).trim();
    if (loc.start.line === m.line && loc.end.line === m.line && typeof next === 'string' && !/^\s|\s$|[\n\r]/.test(next) && !/[^\x00-\x7f]/.test(line) && old && old.length <= 60 && next.length <= 60) return `${old} became ${next} and no test noticed`; } catch {}
  const mapped = MUTATORS.find(x => x[0].test(m.mutator));
  return mapped?.[2] || m.description || `${m.mutator} changed and no test noticed`;
}
// Rust: the fn line of the function has pub, not pub(crate) (its span starts at its doc comments and attributes); a trait impl method is as
// public as its trait; a mutant outside a function (a const) reads its own line.
const rustPublic = (m, lines) => m.method.startsWith('<impl ') && m.method.includes(' for ') ||
  /\bpub\b(?!\s*\()/.test(m.fn_line ? lines.slice(m.fn_line - 1, m.line).find(l => /\bfn\b/.test(l) && !/^\s*(?:\/\/|#)/.test(l)) || '' : lines[m.line - 1] || '');

// The public rule of each language on the lines of the Target file.
const isPublic = (language, m, lines) => language === 'rust' ? rustPublic(m, lines) : language === 'python' ? !m.method.startsWith('_') : /\bpublic\b|\bexport\b/.test(lines[m.line - 1] || '') || language === 'kotlin' && !/\bprivate\b|\bprotected\b|\binternal\b/.test(lines[m.line - 1] || '');
// The real path of a repo-relative file inside repo (a realpath), else null: the read rule of safePath in mutagate.mjs; a file that does not exist reads as ''.
const safeReal = (repo, f) => { if (typeof f !== 'string' || !f || f.includes('\0')) return null; let real; try { real = fs.realpathSync(path.resolve(repo, f)); } catch { return null; } const rel = path.relative(repo, real); return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) ? null : real; };
// A new outcome whose mutants carry rule (junk) or, for a survivor, short, severity, plain and public; the input stays as it is.
function classify(outcome, t, repo) {
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'references/kotlin-junk.yaml'), 'utf8')), base = path.basename(t.file), texts = new Map(),
    text = f => { if (!texts.has(f)) { const p = safeReal(repo, f); texts.set(f, p ? read(p) : ''); } return texts.get(f); };
  const raw = outcome.raw.map(m => {
    if (m.ignored) return m;
    const file = slash(m.file === base ? t.file : m.file), rule = outcome.kotlinTier === 'A' ? null : junkRule({ ...m, file }, rules, text(file));
    if (rule) return { ...m, rule: rule.id };
    if (!['SURVIVED', 'NO_COVERAGE'].includes(m.status)) return m;
    const rank = MUTATORS.findIndex(x => x[0].test(m.mutator));
    return { ...m, plain: plainMutation(m, text(file).split('\n')[m.line - 1] || ''), public: isPublic(t.language, m, text(t.file).split('\n')),
      severity: rank < 0 ? 99 : rank, short: m.status === 'NO_COVERAGE' ? 'no coverage' : MUTATORS[rank]?.[1] || 'mutation' };
  });
  return { ...outcome, raw };
}
module.exports = { fail, pytestFailed, MUTATORS, plainMutation, rustPublic, isPublic, junkRule, classify };
