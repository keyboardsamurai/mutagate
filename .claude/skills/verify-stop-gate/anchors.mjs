// Symbol anchors: the verify skills cite code as <file>#<symbol> or <file>#<symbol>:"<marker>" (the file is scripts/<file>).
// A symbol resolves to its first definition, by priority: function, const|let|var, ", name =" on a const|let line, method, property.
// Its span runs to the line before the next definition at the same or a smaller indent (or module.exports and exports.x), else to the end of the file.
// A marker must be a substring of the span. A moved line needs no change; a renamed symbol or a changed marker is reported.
import fs from 'node:fs';
import path from 'node:path';

export const ANCHOR = /\b([\w-]+\.(?:mjs|cjs))#([A-Za-z_$][\w$]*)(?::"([^"\n]+)")?/g;
const LINE = /\b[\w-]+\.(?:mjs|cjs):\d+/g; // a citation with a bare line number (mutagate.mjs:123): it moves with each edit, so it is reported
const ID = '[A-Za-z_$][\\w$]*', KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'else', 'with']);
const indentOf = l => l.length - l.trimStart().length;
const esc = s => s.replace(/[$]/g, '\\$&');
const kinds = name => [
  new RegExp(`^\\s*(?:export\\s+|module\\.exports\\s*=\\s*)?(?:async\\s+)?function\\s*\\*?\\s*${esc(name)}\\s*\\(`),
  new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc(name)}\\b\\s*=`),
  new RegExp(`^\\s*(?:const|let|var)\\s.*[,}]\\s*${esc(name)}\\s*=(?!=)`),
  new RegExp(`^\\s*(?:async\\s+|get\\s+|static\\s+)?${esc(name)}\\s*\\([^)]*\\)\\s*\\{`),
  new RegExp(`^\\s*${esc(name)}\\s*:`),
];
const startsDefinition = l => {
  if (/^\s*(?:module\.)?exports\b/.test(l)) return true;
  if (new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:function\\s*\\*?\\s*${ID}\\s*\\(|(?:const|let|var)\\s+${ID}\\b\\s*=)`).test(l)) return true;
  const m = l.match(new RegExp(`^\\s*(?:async\\s+|get\\s+|static\\s+)?(${ID})\\s*(?:\\([^)]*\\)\\s*\\{|:)`));
  return !!m && !KEYWORDS.has(m[1]);
};

// span(text, symbol) -> { from, to } (0-based lines, inclusive) or null.
export function span(text, symbol) {
  const lines = text.split('\n');
  for (const re of kinds(symbol)) {
    const from = lines.findIndex(l => re.test(l));
    if (from < 0) continue;
    const ind = indentOf(lines[from]);
    let to = lines.length - 1;
    for (let i = from + 1; i < lines.length; i++) if (lines[i].trim() && indentOf(lines[i]) <= ind && startsDefinition(lines[i])) { to = i - 1; break; }
    while (to > from && (!lines[to].trim() || /^\s*\/\//.test(lines[to]))) to--; // the comment above the next definition is its own
    return { from, to };
  }
  return null;
}

// The anchors of one text: [{ line, anchor, file, symbol, marker }].
export function anchorsOf(text) {
  const out = [];
  text.split('\n').forEach((l, i) => { for (const m of l.matchAll(ANCHOR)) out.push({ line: i + 1, anchor: m[0], file: m[1], symbol: m[2], marker: m[3] }); });
  return out;
}

// resolve(repo, a) -> { why } for a broken anchor, { from, to } (0-based) for a good one.
const cache = new Map();
export function resolve(repo, a) {
  const file = path.join(repo, 'scripts', a.file);
  if (!cache.has(file)) cache.set(file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  const text = cache.get(file);
  if (text === null) return { why: 'no file' };
  const s = span(text, a.symbol);
  if (!s) return { why: 'no symbol' };
  if (a.marker && !text.split('\n').slice(s.from, s.to + 1).join('\n').includes(a.marker)) return { why: 'no marker' };
  return s;
}

// unresolved(repo, files) -> { broken: [{ at, anchor, why }], count }; files are paths relative to repo. A bare line number is broken too.
export function unresolved(repo, files) {
  const broken = []; let count = 0;
  cache.clear();
  for (const f of files) {
    const text = fs.readFileSync(path.join(repo, f), 'utf8');
    text.split('\n').forEach((l, i) => { for (const m of l.matchAll(LINE)) broken.push({ at: `${f}:${i + 1}`, anchor: m[0], why: 'a line number, not an anchor' }); });
    for (const a of anchorsOf(text)) {
      count++;
      const r = resolve(repo, a);
      if (r.why) broken.push({ at: `${f}:${a.line}`, anchor: a.anchor, why: r.why });
    }
  }
  return { broken, count };
}

// Print the broken citations and one summary line; returns their number, plus 1 when the files have fewer than floor anchors
// (the floor in check.mjs: a citation in another form counts none, so a lost form shows here).
export function report(repo, files, floor) {
  const { broken, count } = unresolved(repo, files);
  for (const b of broken) console.log(`broken anchor ${b.anchor} (${b.why}) at ${b.at}`);
  if (broken.length || count >= floor) console.log(broken.length ? `${broken.length} citations do not resolve (${count} anchors)` : `all ${count} anchors resolve`);
  if (count < floor) console.log(`only ${count} anchors, under the floor of ${floor} in check.mjs: cite code as <file>#<symbol>, or lower the floor after a deliberate removal`);
  return broken.length + (count < floor);
}
