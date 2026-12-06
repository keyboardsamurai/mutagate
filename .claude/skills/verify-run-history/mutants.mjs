// Restore one unsafe Runner behavior in a private copy. Match each edit exactly once.
import fs from 'node:fs';
import path from 'node:path';

const injectKey = ['moduleRoot, fingerprint })', 'moduleRoot, fingerprint, targetKey })'];
const plugin = { artifact: 'pitest-history-plugin', version: '0.0.1',
  path: 'org/pitest/pitest-history-plugin/0.0.1/pitest-history-plugin-0.0.1.jar',
  sha256: 'be71de9dd10951d45f7555d4068373db86388a956041ca99c98c56722c53625e' };
export const mutants = [
  { id: 'M1 history arguments back (PIT)', rows: ['java-maven/helper'], plugin, edits: [injectKey,
    ["  const args = ['-cp', toolJars", "  const history = path.join(c.data, 'history', targetKey(t) + '.hist');\n  mkdir(path.dirname(history));\n  const args = ['-cp', toolJars"],
    ["'--threads', String(Math.min", "'--historyOutputLocation', history, '--threads', String(Math.min"],
    ["  if (process.env.MUTAGATE_DEBUG === '1') args.push", "  if (exists(history)) args.push('--historyInputLocation', history);\n  if (process.env.MUTAGATE_DEBUG === '1') args.push"]
  ] },
  { id: 'M2 history arguments back (Stryker)', rows: ['ts-vitest/helper'], edits: [injectKey,
    ["tempDirName: path.join(dir, 'sandbox')", "incremental: true, incrementalFile: path.join(c.data, 'history', targetKey(t) + '.json'), tempDirName: path.join(dir, 'sandbox')"],
    ["  const config = path.join(dir, 'stryker.config.json')", "  mkdir(path.join(c.data, 'history'));\n  const config = path.join(dir, 'stryker.config.json')"]
  ] },
  { id: 'M3 gomutants cache back', rows: ['go-module/helper-pkg', 'go-module/callee-pkg'], edits: [injectKey,
    ["      const rel = slash(path.relative(mod, pkgDir));", "      mkdir(path.join(c.data, 'history'));\n      const rel = slash(path.relative(mod, pkgDir));"],
    ["'--cache=off', workers", "`--cache=${path.join(c.data, 'history', targetKey(t) + '.gomutants.json')}`, workers"]
  ] },
  { id: 'M4 old stamp rule', rows: ['java-maven/build-undo'], edits: [[
    "if (target.isFile()) {", "if (target.isDirectory()) return [file, target.mtimeMs, target.size];\n    if (target.isFile()) {"
  ]] },
  { id: 'M5 JAR by mtime and size', rows: ['java-gradle-multimodule/project-jar','java-gradle-multimodule/aliased-project-jar'], edits: [
    ['resolved && !resolved.startsWith(repo)', 'resolved']
  ] },
  { id: 'M6 ignore the build-file hash', rows: ['java-maven/build-file'], edits: [
    ['cached?.hash === buildHash', 'cached']
  ] },
  { id: 'M7 reuse incomplete stamps', rows: ['java-maven/linked-directory'], edits: [
    ['outputsPresent && cached.cpStamp &&', 'outputsPresent &&']
  ] },
  { id: 'M8 realpath keeps the given case', rows: ['java-gradle-multimodule/case-aliased-project-jar'], edits: [
    ['fs.realpathSync.native(file)', 'fs.realpathSync(file)'], ['fs.realpathSync.native(repo)', 'fs.realpathSync(repo)']
  ] },
  { id: 'M9 omit the stamp after PIT', rows: ['java-gradle-multimodule/build output written during a run'], edits: [
    ['if (!runStamp || runStamp !== classpathStamp(c.repo, cp, true)) {', 'if (false) {']
  ] }
];

export function mutate(repo, skill, mutant) {
  for (const dir of ['scripts', 'references']) fs.cpSync(path.join(repo, dir), path.join(skill, dir), { recursive: true });
  const file = path.join(skill, 'scripts/runners.cjs');
  let code = fs.readFileSync(file, 'utf8');
  for (const [from, to] of mutant.edits) {
    if (code.split(from).length !== 2) throw Error('STALE MUTANT ' + mutant.id + ': ' + from);
    code = code.replace(from, () => to);
  }
  fs.writeFileSync(file, code);
  if (mutant.plugin) {
    const manifest = path.join(skill, 'references/jars.json'), jars = JSON.parse(fs.readFileSync(manifest));
    if (jars.some(j => j.artifact === mutant.plugin.artifact)) throw Error('STALE MUTANT ' + mutant.plugin.artifact);
    fs.writeFileSync(manifest, JSON.stringify([...jars, mutant.plugin]));
  }
}
