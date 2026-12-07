import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cacheRoot, runners } from '../../../scripts/mutagate.mjs';
import { root, scrubEnv } from '../../../test/scratch.mjs';
export const fixtures = path.join(root,'test/fixtures');
const win = process.platform === 'win32';
const host = cacheRoot(scrubEnv()), suffix = win ? '.exe' : '';
const read = file => fs.readFileSync(file, 'utf8');
export function write(repo, file, value) {
  const dst = path.join(repo, file);
  if (value === null) return fs.rmSync(dst, { force: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, value);
}
export function command(exe, args, cwd, env) {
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
export function missing(row, skill) {
  if (row.id?.endsWith('/case-aliased-project-jar') && !fs.existsSync(os.tmpdir().toUpperCase())) return 'case-sensitive filesystem';
  const src = path.join(fixtures, row.fixture);
  if (row.fixture.startsWith('ts-')) {
    const runner = row.fixture === 'ts-jest' ? 'jest' : 'vitest';
    const packages = ['@stryker-mutator/core','@stryker-mutator/' + runner + '-runner',runner,...runner === 'jest' ? ['ts-jest'] : []];
    const absent = packages.find(name => !fs.existsSync(path.join(src,'node_modules',name,'package.json')));
    return absent && 'fixture has no installed ' + absent;
  }
  try {
    if (row.fixture.startsWith('java-') || row.fixture === 'kotlin-gradle') {
      const version = command(runners().javaExe(src), ['-version'], src).match(/version "(?:1\.)?(\d+)/)?.[1];
      if (!(Number(version) >= 11)) return 'requires Java 11+';
      if (row.fixture.startsWith('java-maven')) {
        command('mvn', ['-o', '--version'], src);
        if (row.id?.includes('/linked-')) command('javac', ['-version'], src);
        if (row.id?.endsWith('/build-file')) command('jar', ['--version'], src);
      }
      else {
        const bin = gradleBin(src);
        if (!bin) return 'wrapper distribution missing in the Gradle cache';
        command(bin, ['--offline', '--version'], src);
      }
      for (const jar of JSON.parse(read(path.join(skill,'references/jars.json'))).filter(j => !j.optional)) {
        if (!fs.existsSync(path.join(host,'jars',path.basename(jar.path)))) return 'missing cached jar ' + jar.artifact;
      }
    } else if (row.fixture.startsWith('rust-')) {
      command('cargo', ['--version'], src);
      const dir = 'cargo-mutants@' + runners().TOOLS['cargo-mutants'];
      if (!fs.existsSync(path.join(host,'tools',dir,'bin','cargo-mutants' + suffix))) return 'missing cached ' + dir;
    } else if (row.fixture === 'python-uv') {
      command('uv', ['--version'], src);
      command(path.join(src,'.venv',win ? 'Scripts/python.exe' : 'bin/python'), ['-c','import mutmut, pytest'], src);
    } else {
      const go = row.fixture === 'go-module', tool = go ? 'gomutants' : 'dotnet-stryker';
      command(go ? 'go' : 'dotnet', go ? ['version'] : ['--version'], src);
      const dir = tool + '@' + runners().TOOLS[tool].split('@v').at(-1);
      if (!fs.existsSync(path.join(host,'tools',dir,tool + suffix))) return 'missing cached ' + dir;
    }
  } catch (e) { return e.message; }
}
export function prepare(s, src, row) {
  if (row.fixture.startsWith('ts-')) fs.cpSync(path.join(src,'node_modules'),path.join(s.repo,'node_modules'),{ recursive: true, verbatimSymlinks: true });
  if (row.fixture === 'python-uv') s.env.UV_PROJECT_ENVIRONMENT = path.join(src,'.venv');
  if (row.fixture.startsWith('java-maven')) write(s.repo, '.mvn/maven.config', '-o\n');
  if (row.fixture.startsWith('java-gradle') || row.fixture === 'kotlin-gradle') {
    s.env.RUN_HISTORY_GRADLE = gradleBin(src);
    write(s.repo, win ? 'gradlew.bat' : 'gradlew', win ? '@call "%RUN_HISTORY_GRADLE%" --offline %*\r\n' : '#!/bin/sh\nexec "$RUN_HISTORY_GRADLE" --offline "$@"\n');
  }
  if (row.fixture === 'dotnet-xunit') {
    s.env.RestoreSources = path.join(s.dir,'nuget-feed');
    fs.mkdirSync(s.env.RestoreSources);
    s.env.NuGetAudit = 'false';
  }
}

// Diff rows share the real integration fixtures but keep verification runs offline.
export function prepareDiff(s,row) {
  Object.assign(s.env,{MUTAGATE_OFFLINE:'1',GOPROXY:'off',GOTOOLCHAIN:'local',CARGO_NET_OFFLINE:'true',UV_OFFLINE:'1',npm_config_offline:'true',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true'});
  // fixture() already copied node_modules into this private repository.
  if(!row.fixture.startsWith('ts-'))prepare(s,path.join(fixtures,row.fixture),row);
  return s;
}
