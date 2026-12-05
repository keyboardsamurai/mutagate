import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual as equal } from 'node:util';
import { cacheRoot, runners } from '../../../scripts/mutagate.mjs';
import { root, scratch, scrubEnv } from '../../../test/scratch.mjs';
import { report } from '../verify-stop-gate/anchors.mjs';
import { defaults, full, fixtures } from './rows.mjs';
import { mutants, mutate } from './mutants.mjs';

const SYNC = '353d110', FLOOR = 7, here = path.relative(root, import.meta.dirname);
const keep = process.env.KEEP === '1', win = process.platform === 'win32';
const host = cacheRoot(scrubEnv()), suffix = win ? '.exe' : '';
const read = file => fs.readFileSync(file, 'utf8');
function write(repo, file, value) {
  const dst = path.join(repo, file);
  if (value === null) return fs.rmSync(dst, { force: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, value);
}
function command(exe, args, cwd, env) {
  const p = spawnSync(exe, args, { cwd, env, encoding: 'utf8', timeout: 120000,
    shell: win && (exe === 'mvn' || exe.endsWith('.bat')) });
  if (p.status !== 0) throw Error([exe, ...args, p.error?.message, p.stderr, p.stdout].filter(Boolean).join(' ').slice(-1500));
  return p.stdout + p.stderr;
}
// Use the fixture's downloaded wrapper distribution directly. Even --offline --version can bootstrap a missing distribution.
function gradleBin(src) {
  const dist = read(path.join(src,'gradle/wrapper/gradle-wrapper.properties')).match(/\/(gradle-[\d.]+)-bin\.zip/m)?.[1];
  if (!dist) throw Error('unrecognized Gradle wrapper distribution');
  const dir = path.join(process.env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle'), 'wrapper/dists', dist + '-bin');
  if (fs.existsSync(dir)) for (const hash of fs.readdirSync(dir)) {
    const bin = path.join(dir, hash, dist, 'bin', win ? 'gradle.bat' : 'gradle');
    if (fs.existsSync(bin)) return bin;
  }
}
function missing(row, skill) {
  const src = path.join(fixtures, row.fixture);
  if (row.fixture.startsWith('ts-')) return !fs.existsSync(path.join(src,'node_modules/@stryker-mutator/core')) && 'fixture has no Stryker installation';
  try {
    if (row.fixture.startsWith('java-')) {
      const version = command(runners().javaExe(src), ['-version'], src).match(/version "(?:1\.)?(\d+)/)?.[1];
      if (!(Number(version) >= 11)) return 'requires Java 11+';
      if (row.fixture === 'java-maven') command('mvn', ['-o', '--version'], src);
      else {
        const bin = gradleBin(src);
        if (!bin) return 'wrapper distribution missing in the Gradle cache';
        command(bin, ['--offline', '--version'], src);
      }
      for (const jar of JSON.parse(read(path.join(skill,'references/jars.json'))).filter(j => !j.optional)) {
        if (!fs.existsSync(path.join(host,'jars',path.basename(jar.path)))) return 'missing cached jar ' + jar.artifact;
      }
    } else {
      const go = row.fixture === 'go-module', tool = go ? 'gomutants' : 'dotnet-stryker';
      command(go ? 'go' : 'dotnet', go ? ['version'] : ['--version'], src);
      const dir = tool + '@' + runners().TOOLS[tool].split('@v').at(-1);
      if (!fs.existsSync(path.join(host,'tools',dir,tool + suffix))) return 'missing cached ' + dir;
    }
  } catch (e) { return e.message; }
}
function prepare(s, src, row) {
  if (row.fixture.startsWith('ts-')) fs.cpSync(path.join(src,'node_modules'),path.join(s.repo,'node_modules'),{ recursive: true, verbatimSymlinks: true });
  if (row.fixture === 'java-maven') write(s.repo, '.mvn/maven.config', '-o\n');
  if (row.fixture === 'java-gradle') {
    s.env.RUN_HISTORY_GRADLE = gradleBin(src);
    write(s.repo, win ? 'gradlew.bat' : 'gradlew', win ? '@call "%RUN_HISTORY_GRADLE%" --offline %*\r\n' : '#!/bin/sh\nexec "$RUN_HISTORY_GRADLE" --offline "$@"\n');
  }
  if (row.fixture === 'dotnet-xunit') {
    s.env.RestoreSources = path.join(s.dir,'nuget-feed');
    fs.mkdirSync(s.env.RestoreSources);
    s.env.NuGetAudit = 'false';
  }
}
function result(s, row) {
  const p = s.cli(['run', row.test, '--sync', '--json']);
  let parsed;
  try { parsed = JSON.parse(p.stdout); } catch { throw Error('no JSON Result: ' + (p.error || p.stderr || p.stdout)); }
  const r = [parsed].flat().find(x => x.target === row.target);
  if (![0,1].includes(p.status) || !['below','pass'].includes(r?.status) || !Number.isFinite(r.score) ||
      !r.started_at || !Array.isArray(r.survivors) || r.survivors.some(m => !/^[0-9a-f]{40}$/.test(m.id)))
    throw Error('expected a scored Result for ' + row.target + ': ' + JSON.stringify(parsed).slice(0,1200));
  return r;
}
const compared = r => ({ status: r.status, score: r.score, ids: r.survivors.map(m => m.id).sort() });
const show = r => r.status + ' ' + r.score.toFixed(2) + ' (' + r.survivors.length + ' survivors)';
function compare(row, skill) {
  const src = path.join(fixtures,row.fixture), dirs = [], final = new Map(), times = new Map();
  function make() {
    const s = scratch(src, { skill, session: 'history', env: { MUTAGATE_OFFLINE: '1', MUTAGATE_GO_RUNNER: 'gomutants',
      GOPROXY: 'off', GOTOOLCHAIN: 'local', npm_config_offline: 'true', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true' } });
    dirs.push(s); prepare(s, src, row); return s;
  }
  function fresh() {
    const s = make();
    for (const [file, value] of final) write(s.repo, file, value);
    return result(s, row);
  }
  try {
    const s = make();
    let history;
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
        const classes = row.fixture === 'java-maven' ? 'target/classes' : 'build/classes/java/main';
        if (!fs.readFileSync(path.join(s.repo,classes,'acme/UserService.class')).includes('extra'))
          throw Error('agent build did not compile the extra method');
        continue;
      }
      if (stage.keepMtime) fs.utimesSync(path.join(s.repo,stage.keepMtime),times.get(stage.keepMtime),times.get(stage.keepMtime));
      if (stage.notify) {
        const p = s.cli(['hook','PostToolUse','--harness','claude'], { input: JSON.stringify({ session_id: 'history', cwd: s.repo,
          hook_event_name: 'PostToolUse', tool_name: 'Write', tool_use_id: 'undo', tool_input: { file_path: path.join(s.repo,stage.notify), content: final.get(stage.notify) } }) });
        if (p.status !== 0) throw Error('write hook failed: ' + p.stderr);
      }
      const next = result(s,row);
      if (history?.started_at === next.started_at) throw Error('the CLI returned the previous Result without running the tool');
      history = next; scores.push(next.score);
    }
    const clean = fresh();
    if (/\/(helper|callee)(-pkg)?$/.test(row.id) && !(scores[0] > clean.score))
      throw Error('fixture edit must lower the fresh score: initial ' + scores[0] + ', clean ' + clean.score);
    if (/\/(test|edit)-undo$/.test(row.id) && !(scores[1] < scores[0] && scores[0] === clean.score))
      throw Error('expected strong, weak, strong fixture scores; got ' + [scores[0],scores[1],clean.score].join(', '));
    if (equal(compared(history),compared(clean))) return { state: 'HOLDS', detail: show(clean) };
    const again = fresh(), stable = equal(compared(clean),compared(again));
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
    console.log(command('git',['diff',SYNC,'--','scripts/runners.cjs','scripts/dotnet.cjs'],root).trim() || 'runner files unchanged since ' + SYNC);
    return Number(!!errors);
  }
  const start = Date.now(), filter = new RegExp(process.env.ROWS || '.'), killing = args.includes('--mutants');
  let holds = 0, gaps = 0, skips = 0, failed = 0, count = 0;
  for (const mutant of killing ? mutants : [null]) {
    const rows = [...defaults,...(args.includes('--full') ? full : [])].filter(r => filter.test(r.id) && (!mutant || mutant.rows.includes(r.id)));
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
            const expected = row.id.endsWith('/build-undo') ? r.staleClasses : r.history?.score > r.clean?.score;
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
  if (!count) throw Error('ROWS selected no rows');
  console.log(`${count} rows: ${holds} ${killing ? 'mutant mismatches' : 'holds'}, ${gaps} known gaps, ${skips} skipped, ${failed} failed (${((Date.now()-start)/1000).toFixed(1)} s)`);
  return Number(failed > 0);
}
try { process.exitCode = main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
