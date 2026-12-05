import fs from 'node:fs';
import path from 'node:path';

const rates = 'rates/rates.go', lib = 'rust/crates/rates/src/lib.rs';
export const mutants = [
  { id:'M1', edits:[["'go.work', 'go.work.sum', ", '']], witness:{'go-work':'go.work'} },
  { id:'M2', edits:[["if (goModule) for (const m of read(path.join(dir, 'go.mod'))", "if (false) for (const m of read(path.join(dir, 'go.mod'))"],
    ["if (goModule) for (const m of read(path.join(parent, 'go.work'))", "if (false) for (const m of read(path.join(parent, 'go.work'))"]], witness:{'go-replace':rates,'go-work':rates} },
  { id:'M3', edits:[['if (rust) for (const m','if (false) for (const m']], witness:{'cargo-path':lib,'cargo-workspace-dep':lib} },
  { id:'M4', edits:[['for (const dep of deps)','for (const dep of [])']], witness:{'ts-workspace':'packages/rates/index.ts'} },
  { id:'M5', edits:[["['jest.config.cjs', 'jest.config.js', 'jest.config.json', 'vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vite.config.ts', 'vite.config.js']", '[]']], witness:{'ts-root-config':'vitest.config.ts'} },
  { id:'M6', edits:[['for (const cfg of configs)','for (const cfg of [])']], witness:{'ts-tsconfig-extends':'tsconfig.base.json'} }
];
export function mutate(root,tmp,mutant) {
  let source = fs.readFileSync(path.join(root,'scripts/inputs.cjs'),'utf8');
  for (const [from,to] of mutant.edits) {
    if (source.split(from).length !== 2) throw Error('STALE MUTANT ' + mutant.id + ': ' + from);
    source = source.replace(from,to);
  }
  fs.copyFileSync(path.join(root,'scripts/glob.cjs'),path.join(tmp,'glob.cjs'));
  const file = path.join(tmp,'inputs.cjs');
  fs.writeFileSync(file,source);
  return file;
}
