import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fixtures, write, command, missing, prepare } from './tools.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { root, scratch } from '../../../test/scratch.mjs';
import { report } from '../verify-stop-gate/anchors.mjs';
import { defaults, full } from './rows.mjs';
import { mutants, mutate } from './mutants.mjs';
import { diffRows, compareDiff } from './diff-history.mjs';

const SYNC = '555a676', FLOOR = 16, here = path.relative(root, import.meta.dirname);
const keep = process.env.KEEP === '1', win = process.platform === 'win32';
function result(s, row, allowRaceError = false) {
  const p = s.cli(['run', row.test, ...row.args || [], '--sync', '--json']);
  let parsed;
  try { parsed = JSON.parse(p.stdout); } catch { throw Error('no JSON Result: ' + (p.error || p.stderr || p.stdout)); }
  const r = [parsed].flat().find(x => x.target === row.target);
  if (allowRaceError && p.status === 3 && r?.status === 'error' && !r.agent_caused && r.score === null &&
      r.started_at && r.survivors?.length === 0 && r.error?.startsWith('the compiled classes changed during the mutation run; run it again when no build runs')) return r;
  if (![0,1].includes(p.status) || !['below','pass'].includes(r?.status) || !Number.isFinite(r.score) ||
      !r.started_at || !Array.isArray(r.survivors) || r.survivors.some(m => !/^[0-9a-f]{40}$/.test(m.id)))
    throw Error('expected a scored Result for ' + row.target + ': ' + JSON.stringify(parsed).slice(0,1200));
  return r;
}
const compared = r => ({ status: r.status, score: r.score, ids: r.survivors.map(m => m.id).sort() });
const show = r => r.status + ' ' + (r.score?.toFixed(2) ?? 'unscored') + ' (' + r.survivors.length + ' survivors)';
function compare(row, skill) {
  const src = path.join(fixtures,row.fixture), dirs = [], final = new Map(), times = new Map();
  function make() {
    const s = scratch(src, { skill, session: 'history', env: { MUTAGATE_OFFLINE: '1', MUTAGATE_GO_RUNNER: 'gomutants',
      GOPROXY: 'off', GOTOOLCHAIN: 'local', npm_config_offline: 'true', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true' } });
    dirs.push(s); prepare(s, src, row); row.setup?.(s); return s;
  }
  function fresh() {
    const s = make();
    for (const [file, value] of final) write(s.repo, file, value);
    return result(s, row);
  }
  try {
    const s = make();
    row.beforeHistory?.(s);
    let history, recovery, initial;
    function notify(file,id) {
      const p = s.cli(['hook','PostToolUse','--harness','claude'], { input: JSON.stringify({ session_id: 'history', cwd: s.repo,
        hook_event_name: 'PostToolUse', tool_name: 'Write', tool_use_id: id, tool_input: { file_path: path.join(s.repo,file), content: final.get(file) } }) });
      if (p.status !== 0) throw Error('write hook failed: ' + p.stderr);
    }
    const scores = [];
    for (const stage of row.stages) {
      for (const [file, value] of Object.entries(stage.files)) {
        const dst = path.join(s.repo,file);
        if (!times.has(file) && fs.existsSync(dst)) times.set(file,fs.statSync(dst).mtime);
        write(s.repo,file,value); final.set(file,value);
      }
      if (stage.build) {
        const [exe, ...args] = stage.build;
        command(win && exe === './gradlew' ? 'gradlew.bat' : exe, args, s.repo, s.env);
        if (stage.verify) { stage.verify(s); continue; }
        const classes = row.fixture === 'java-maven' ? 'target/classes' : 'build/classes/java/main';
        if (!fs.readFileSync(path.join(s.repo,classes,'acme/UserService.class')).includes('extra'))
          throw Error('agent build did not compile the extra method');
        continue;
      }
      if (stage.keepMtime) fs.utimesSync(path.join(s.repo,stage.keepMtime),times.get(stage.keepMtime),times.get(stage.keepMtime));
      if (stage.notify) notify(stage.notify,'undo');
      stage.beforeRun?.(s);
      const next = result(s,row,stage.checkRecovery);
      stage.afterRun?.(s);
      if (history?.started_at === next.started_at) throw Error('the CLI returned the previous Result without running the tool');
      initial ||= next; history = next; scores.push(next.score);
      if (stage.checkRecovery) {
        notify(stage.notify,'after-build');
        recovery = result(s,row);
        if (recovery.started_at === next.started_at) throw Error('recovery did not rerun PIT');
      }
    }
    const clean = fresh();
    if (row.unchanged && (!equal(compared(initial),compared(history)) || !equal(compared(initial),compared(clean))))
      throw Error('cold, reused and clean Results differ: ' + [initial,history,clean].map(show).join(', '));
    let again;
    if (recovery) {
      again = fresh();
      if (!equal(compared(clean),compared(again))) return { state:'FLAKY', detail:`clean ${show(clean)}, second clean ${show(again)}` };
    }
    if (recovery && !equal(compared(recovery),compared(clean))) throw Error('next run reused the peer build: ' + show(recovery));
    if (/\/(build-file|helper|callee)(-pkg)?$/.test(row.id) && !(scores[0] > clean.score))
      throw Error('fixture edit must lower the fresh score: initial ' + scores[0] + ', clean ' + clean.score);
    if (/\/(test|edit)-undo$/.test(row.id) && !(scores[1] < scores[0] && scores[0] === clean.score))
      throw Error('expected strong, weak, strong fixture scores; got ' + [scores[0],scores[1],clean.score].join(', '));
    if (equal(compared(history),compared(clean)) || recovery && history.status === 'error')
      return { state: 'HOLDS', detail: recovery ? `race ${show(history)}, quiet ${show(recovery)}, clean ${show(clean)}, second clean ${show(again)}` : show(clean) };
    again ||= fresh(); const stable = equal(compared(clean),compared(again));
    const extra = (r) => r.survivors.filter(m => m.method === 'extra');
    const staleClasses = extra(history).length > 0 && !extra(clean).length &&
      equal(compared({ ...history, survivors: history.survivors.filter(m => m.method !== 'extra') }),compared(clean));
    const detail = `history ${show(history)}, clean ${show(clean)}, second clean ${show(again)}` +
      '; history-only ids ' + JSON.stringify(compared(history).ids.filter(id => !compared(clean).ids.includes(id))) +
      '; clean-only ids ' + JSON.stringify(compared(clean).ids.filter(id => !compared(history).ids.includes(id)));
    return { state: stable ? 'BROKEN' : 'FLAKY', detail, staleClasses, history, clean };
  } finally { for (const s of dirs) { if (keep) console.log('kept ' + s.dir); else s.rm(); } }
}
function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(a => !['--mutants','--anchors','--full'].includes(a))) throw Error('use [--full | --mutants | --anchors]');
  if (args.includes('--anchors')) {
    const errors = report(root, ['SKILL.md','check.mjs'].map(f => path.join(here,f)), FLOOR);
    console.log(command('git',['diff',SYNC,'--','scripts/runners.cjs','scripts/dotnet.cjs','scripts/languages.cjs','scripts/kotlin-source.cjs','scripts/mutagate.mjs','scripts/scope.cjs','scripts/base.cjs'],root).trim() || 'covered files unchanged since ' + SYNC);
    return Number(!!errors);
  }
  const start = Date.now(), filter = new RegExp(process.env.ROWS || '.'), killing = args.includes('--mutants');
  let holds = 0, gaps = 0, skips = 0, failed = 0, count = 0;
  for (const mutant of killing ? mutants : [null]) {
    const rows = [...defaults,...(args.includes('--full') || killing ? full : [])].filter(r => filter.test(r.id) && (!mutant || mutant.rows.includes(r.id)));
    if (!rows.length) continue;
    const skill = mutant ? fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-history-mutant-')) : root;
    try {
      if (mutant) mutate(root,skill,mutant);
      for (const row of rows) {
        count++;
        const label = [mutant?.id,row.id].filter(Boolean).join(' / ');
        try {
          const skip = missing(row,skill);
          if (skip) { console.log('SKIPPED ' + label + ': ' + skip); skips++; continue; }
          const r = compare(row,skill);
          let state = r.state;
          if (mutant) {
            let expected = r.history?.score > r.clean?.score;
            if (/\/(build-undo|linked-directory)$/.test(row.id)) expected = r.staleClasses;
            if (row.id.endsWith('/project-jar')) expected = r.history?.survivors.some(m => m.method === 'other') && !r.clean.survivors.some(m => m.method === 'other');
            if (state === 'BROKEN' && expected) { state = 'BROKEN (mutant caught)'; holds++; }
            else { state += ' (expected mutant mismatch)'; failed++; }
          } else if (state === 'BROKEN' && row.id === 'java-maven/undo-keep-mtime' && r.staleClasses) {
            state = 'KNOWN GAP'; gaps++;
          } else if (state === 'HOLDS') holds++;
          else failed++;
          console.log(state + ' ' + label + ': ' + r.detail);
        } catch (e) { console.error('ERROR ' + label + ': ' + e.message); failed++; }
      }
    } finally { if (mutant && !keep) fs.rmSync(skill,{recursive:true,force:true}); else if (mutant) console.log('kept ' + skill); }
  }
  if (!killing) for (const row of diffRows.filter(r => (!r.full || args.includes('--full')) && filter.test(r.id))) {
    count++;
    try {
      const skip = missing(row,root);
      if (skip) { console.log('SKIPPED ' + row.id + ': ' + skip); skips++; continue; }
      const r = compareDiff(row,root);
      console.log(r.state + ' ' + row.id + ': ' + r.detail);
      if (r.state === 'HOLDS') holds++; else failed++;
    } catch (e) { console.error('ERROR ' + row.id + ': ' + e.message); failed++; }
  }
  if (!count) throw Error('ROWS selected no rows');
  console.log(`${count} rows: ${holds} ${killing ? 'mutant mismatches' : 'holds'}, ${gaps} known gaps, ${skips} skipped, ${failed} failed (${((Date.now()-start)/1000).toFixed(1)} s)`);
  return Number(failed > 0);
}
try { process.exitCode = main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
