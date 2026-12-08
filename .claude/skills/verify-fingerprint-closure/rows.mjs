import fs from 'node:fs';
import path from 'node:path';
import { write, command } from '../verify-run-history/tools.mjs';

const read = (s, file) => fs.readFileSync(path.join(s.repo,file),'utf8');
const replace = (s, file, from, to) => {
  const source = read(s,file);
  if (!source.includes(from)) throw Error('fixture changed: ' + file);
  write(s.repo,file,source.replace(from,to));
};
function go(s, work) {
  write(s.repo,'rates/go.mod','module acme/rates\n\ngo 1.26\n');
  write(s.repo,'rates/rates.go','package rates\nfunc Threshold() int { return 10 }\n');
  replace(s,'mod/pricing/pricing.go','package pricing','package pricing\nimport "acme/rates"');
  replace(s,'mod/pricing/pricing.go','>= 10','>= rates.Threshold()');
  if (work === true) write(s.repo,'go.work','go 1.26\nuse(\n ./mod\n ./rates\n)\n');
  else if (work === 'replace') {
    write(s.repo,'go.work','go 1.26\nuse ./mod\nreplace acme/rates => "./r\\x61tes"\n');
    fs.appendFileSync(path.join(s.repo,'mod/go.mod'),'\nrequire acme/rates v0.0.0\n');
  } else fs.appendFileSync(path.join(s.repo,'mod/go.mod'),'\nrequire acme/rates v0.0.0\nreplace(\n acme/rates => ../rates\n)\n');
}
function cargo(s, inherited) {
  write(s.repo,'rust/crates/rates/Cargo.toml','[package]\nname="rates"\nversion="0.1.0"\nedition="2021"\n');
  write(s.repo,'rust/crates/rates/src/lib.rs','pub fn threshold() -> u32 { 0 }\n');
  replace(s,'rust/Cargo.toml','["crates/shapes"]','["crates/shapes", "crates/rates"]');
  if (inherited) fs.appendFileSync(path.join(s.repo,'rust/Cargo.toml'),'\n[workspace.dependencies]\nrates = { path = "crates/rates" }\n');
  fs.appendFileSync(path.join(s.repo,'rust/crates/shapes/Cargo.toml'),inherited ? 'rates = { workspace = true }\n' : 'rates = { path = "../rates" }\n');
  replace(s,'rust/crates/shapes/src/area.rs','width > 0','width > rates::threshold()');
  command('cargo',['metadata','--offline','--format-version','1'],path.join(s.repo,'rust'),s.env);
}
function linked(s) {
  const pkg = JSON.parse(read(s,'package.json'));
  pkg.workspaces = ['packages/*']; pkg.devDependencies['@acme/rates'] = 'file:packages/rates';
  write(s.repo,'package.json',JSON.stringify(pkg));
  write(s.repo,'packages/rates/package.json','{"name":"@acme/rates","main":"index.ts"}');
  write(s.repo,'packages/rates/index.ts','export const threshold = 10;');
  fs.mkdirSync(path.join(s.repo,'node_modules/@acme'),{recursive:true});
  fs.symlinkSync(path.join(s.repo,'packages/rates'),path.join(s.repo,'node_modules/@acme/rates'),'junction');
  replace(s,'pricing.ts','export function',"import { threshold } from '@acme/rates';\nexport function");
  replace(s,'pricing.ts','>= 10','>= threshold');
}
function app(s, jest) {
  write(s.repo,'app/package.json','{"private":true}');
  for (const f of ['pricing.ts','pricing.test.ts']) fs.renameSync(path.join(s.repo,f),path.join(s.repo,'app',f));
  if (jest) {
    fs.renameSync(path.join(s.repo,'tsconfig.json'),path.join(s.repo,'tsconfig.base.json'));
    write(s.repo,'app/tsconfig.json','{"extends":"../tsconfig.base.json"}');
    write(s.repo,'jest.config.cjs',"module.exports = { transform: { '^.+\\\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/app/tsconfig.json' }] } };");
    replace(s,'app/pricing.test.ts','import { discount }',"import path from 'node:path';\ntest('parent config', () => expect(path.sep).toBeTruthy());\nimport { discount }");
  } else {
    replace(s,'app/pricing.test.ts',"import { test, expect } from 'vitest';",'');
    write(s.repo,'vitest.config.ts','export default { test: { globals: true } };');
  }
  return 'app/pricing.test.ts';
}
export const rows = [
  { id: 'go-replace', fixture: 'go-module', shape: s => go(s,false) },
  { id: 'go-work', fixture: 'go-module', shape: s => go(s,true) },
  { id: 'go-work-replace', fixture: 'go-module', shape: s => go(s,'replace') },
  { id: 'cargo-path', fixture: 'rust-workspace', shape: s => cargo(s,false) },
  { id: 'cargo-workspace-dep', fixture: 'rust-workspace', shape: s => cargo(s,true) },
  { id: 'ts-workspace', fixture: 'ts-vitest', shape: linked },
  { id: 'ts-root-config', fixture: 'ts-vitest', shape: s => app(s,false) },
  { id: 'ts-tsconfig-extends', fixture: 'ts-jest', shape: s => app(s,true) },
  { id: 'java-maven-tool-collision', fixture: 'java-maven-tool-collision', full: true },
  ...['go-module','ts-vitest','java-maven','java-gradle-multimodule','rust-workspace','python-uv','dotnet-xunit'].map((fixture,i) => ({ id: fixture, fixture, full: i >= 2 }))
];
