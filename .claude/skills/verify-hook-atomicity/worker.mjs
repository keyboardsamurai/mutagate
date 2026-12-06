// Re-enter the actual worker command with the captured engine, argv and environment.
// The PIT stand-in can deliver an unrelated write while the worker holds its Target lock.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { javaSurvivor } from './rows.mjs';
import { intercept, verifyCut } from './intercept.mjs';

Error.stackTraceLimit = 40;
const [engine, ...argv] = process.argv.slice(2);
const {cut, during} = JSON.parse(fs.readFileSync(0,'utf8'));
const m = await import(pathToFileURL(engine)), c = m.context(m.parseArgs(argv));
const timer = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms <= 3000 ? 0 : ms, ...args);
let runs = 0;
m.runners().pit = async () => {
  runs++;
  if (during && runs === 1) {
    fs.writeFileSync(path.join(c.repo,'README.md'),'outside the Fingerprint');
    const payload = {cwd:c.repo, session_id:c.sid, tool_use_id:'readme', tool_name:'Write', tool_input:{file_path:path.join(c.repo,'README.md')}};
    const r = await m.runHook(['hook','PostToolUse','--harness','claude'],JSON.stringify(payload));
    assert.equal(r.code,0);
  }
  return {raw:[javaSurvivor]};
};
const probe = intercept(c,cut,[]);
try {
  const code = await m.main(argv);
  verifyCut(probe,cut);
  if (!cut) assert.equal(code,0);
  console.log(JSON.stringify({runs, commits:probe.commits, locks:probe.locks, killed:probe.killed}));
} finally { probe.restore(); }
