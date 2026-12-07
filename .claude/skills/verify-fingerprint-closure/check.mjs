import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isDeepStrictEqual as equal } from 'node:util';
import { cacheRoot, configFor, hash, resolveTargets } from '../../../scripts/mutagate.mjs';
import { root, scratch, BUILD } from '../../../test/scratch.mjs';
import { report } from '../verify-stop-gate/anchors.mjs';
import { missing, prepare, command } from '../verify-run-history/tools.mjs';
import { rows } from './rows.mjs';
import { mutants, mutate } from './mutants.mjs';
import { scopeRows, scopeMutants, mutateScope, compareScope } from './scope-inputs.mjs';

const require = createRequire(import.meta.url), SYNC = '5076f12', FLOOR = 13;
const manifests = new Set(['go.mod','Cargo.toml','package.json','pom.xml','pyproject.toml','build.gradle','build.gradle.kts','settings.gradle','settings.gradle.kts']);
function outside(repo, inputs, dir = '') {
  const files = [];
  for (const e of fs.readdirSync(path.join(repo,dir),{withFileTypes:true})) {
    const file = path.posix.join(dir,e.name);
    if (e.isDirectory() && !BUILD.has(e.name) && !['.git','.mutagate'].includes(e.name)) files.push(...outside(repo,inputs,file));
    if (e.isFile() && !manifests.has(e.name) && !/\.(cs|fs)proj$/.test(e.name) && !inputs.has(file)) files.push(file);
  }
  return files;
}
function compare(row, inputFiles) {
  const src = path.join(root,'test/fixtures',row.fixture), orig = JSON.parse(fs.readFileSync(path.join(src,'expected.json'))).test;
  function run(blank) {
    const s = scratch(src,{env:{ MUTAGATE_OFFLINE:'1', MUTAGATE_GO_RUNNER:'gomutants', GOPROXY:'off', GOTOOLCHAIN:'local',
      CARGO_NET_OFFLINE:'true', UV_OFFLINE:'1', npm_config_offline:'true', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true' }});
    try {
      prepare(s,src,row);
      s.swap(orig,row.shape ? 'strong' : 'weak');
      // Answer keys do not belong to the project under test.
      fs.rmSync(path.join(s.repo,'variants'),{recursive:true,force:true});
      const test = row.shape?.(s) || orig, cache = cacheRoot(s.env), data = path.join(cache,'repos',hash(s.repo));
      const c = { repo:s.repo, root:cache, data, stateFile:path.join(data,'state.json'), config:configFor(s.repo,cache,{},s.env).config };
      const target = resolveTargets(c,test).targets?.[0];
      if (!target) throw Error('unresolved Target ' + test);
      const files = outside(s.repo,new Set(inputFiles(c,target)));
      for (const file of blank === true ? files : blank) {
        if (!files.includes(file)) throw Error('unstable inputs: ' + file);
        fs.truncateSync(path.join(s.repo,file));
      }
      const p = s.cli(['run',test,'--target',target.target,'--sync','--json']);
      if (p.error || ![0,1,3].includes(p.status)) throw Error(String(p.error || p.stderr || p.stdout));
      const r = [JSON.parse(p.stdout)].flat().find(r => r.target === target.target);
      if (!r || !['error','unscored','below','pass'].includes(r.status)) throw Error('missing Result: ' + p.stdout.slice(-600));
      if (!r.started_at || !Array.isArray(r.survivors) || r.survivors.some(m => !/^[0-9a-f]{40}$/.test(m.id)))
        throw Error('incomplete Result for ' + target.target);
      return { result:{ status:r.status, score:r.score, ids:r.survivors.map(m => m.id).sort() }, files, error:r.error };
    } finally { if (process.env.KEEP === '1') console.log('kept ' + s.dir); else s.rm(); }
  }
  const base = run([]);
  if (!['pass','below'].includes(base.result.status) || !Number.isFinite(base.result.score))
    throw Error('unscored original: ' + JSON.stringify(base));
  if (!row.shape && !base.result.ids.length) throw Error('weak control must have a survivor');
  const restricted = run(true), detail = base.result.status + ' ' + base.result.score + ', blanked ' + restricted.files.length;
  if (equal(base.result,restricted.result)) return { state:restricted.files.length ? 'CLOSED' : 'NO FILE TO BLANK', detail };
  const causes = [];
  for (const file of restricted.files) {
    const single = restricted.files.length === 1 ? restricted : run([file]);
    if (!equal(base.result,single.result)) causes.push(file);
  }
  return { state:'OPEN', causes, detail:detail + ' => ' + restricted.result.status + ': ' + (causes.join(', ') || 'no single-file witness') };
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(a => !['--mutants','--anchors','--full'].includes(a))) throw Error('use [--full | --mutants | --anchors]');
  if (args.includes('--anchors')) {
    const errors = report(root,[path.relative(root,path.join(import.meta.dirname,'SKILL.md'))],FLOOR);
    console.log(command('git',['diff','-U0',SYNC,'--','scripts/inputs.cjs','scripts/runners.cjs','scripts/languages.cjs','scripts/kotlin-source.cjs','scripts/mutagate.mjs','scripts/scope.cjs','scripts/base.cjs'],root).trim() || 'covered files unchanged since ' + SYNC);
    return Number(!!errors);
  }
  const start = Date.now(), filter = new RegExp(process.env.ROWS || '.'), killing = args.includes('--mutants');
  let count = 0, skips = 0, failed = 0, noFile = 0;
  for (const mutant of killing ? mutants : [null]) {
    const selected = rows.filter(r => (!r.full || args.includes('--full')) && filter.test(r.id) && (!mutant || mutant.witness[r.id]));
    if (!selected.length) continue;
    const tmp = mutant && fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-closure-mutant-'));
    try {
      const { inputFiles } = require(mutant ? mutate(root,tmp,mutant) : path.join(root,'scripts/inputs.cjs'));
      for (const row of selected) {
        count++;
        const label = [mutant?.id,row.id].filter(Boolean).join(' / ');
        try {
          const why = missing(row,root);
          if (why) { skips++; console.log('SKIPPED ' + label + ': ' + why); continue; }
          const r = compare(row,inputFiles);
          const caught = mutant && r.causes?.includes(mutant.witness[row.id]);
          console.log(r.state + (caught ? ' (mutant caught) ' : ' ') + label + ': ' + r.detail);
          if (!mutant && r.state === 'NO FILE TO BLANK') noFile++;
          else if (mutant ? !caught : r.state !== 'CLOSED') failed++;
        } catch (e) { failed++; console.error('ERROR ' + label + ': ' + e.message); }
      }
    } finally { if (tmp) fs.rmSync(tmp,{recursive:true,force:true}); }
  }
  for (const mutant of killing ? scopeMutants : [null]) {
    const selected = scopeRows.filter(r => filter.test(r.id) && (!mutant || mutant.rows.includes(r.id)));
    if (!selected.length) continue;
    const skill = mutant ? fs.mkdtempSync(path.join(os.tmpdir(),'mutagate-scope-mutant-')) : root;
    try {
      if (mutant) mutateScope(root,skill,mutant);
      for (const row of selected) {
        count++; const label = [mutant?.id,row.id].filter(Boolean).join(' / ');
        try {
          const why = missing(row,root);
          if (why) { skips++; console.log('SKIPPED ' + label + ': ' + why); continue; }
          const r = await compareScope(row,skill), caught = mutant && r.state === 'OPEN';
          console.log(r.state + (caught ? ' (mutant caught) ' : ' ') + label + ': ' + r.detail);
          if (mutant ? !caught : r.state !== 'CLOSED') failed++;
        } catch (e) { failed++; console.error('ERROR ' + label + ': ' + e.message); }
      }
    } finally { if (mutant) fs.rmSync(skill,{recursive:true,force:true}); }
  }
  if (!count) throw Error('ROWS selected no rows');
  const passed = count - skips - failed - noFile;
  console.log(`${count} rows, ${passed} ${killing ? 'mutant witnesses' : 'closed, ' + noFile + ' with no file to blank'}, ${skips} skipped, ${failed} failed (${((Date.now()-start)/1000).toFixed(1)} s)`);
  return Number(failed > 0);
}
try { process.exitCode = await main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
