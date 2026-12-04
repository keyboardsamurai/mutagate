// Live eval harness drivers (docs/eval_suite.md "Harness drivers"). Each entry is self-contained:
//  agent, skillDir            skills installer --agent id and where it puts the skill in the repo
//  pkg                        the npm package of the harness pin in test/harness-versions.json
//  preflight({env})           -> {exe, version} or {reason}; env is the agent env, exe must come from the original PATH; version is the pin
//  env({runDir, repo})        -> harness-specific env merged over the agent env
//  transient                  optional run-dir paths that run.mjs deletes after the run, also on a failed setup or a signal
//  launch({exe, repo, runDir, prompt, model, env, timeoutMs, config})
//                             -> {exitCode, ended: 'exit'|'idle'|'killed'}; writes stdout.log (the raw transcript; Pi drops deltas and get_state polls) and stderr.log, owns done-detection
//  read(runDir)               -> {file, final, lines: [{file, line, text, user}], commands: [{text, at}]}: the transcript reader, the only parser of this harness's
//                                transcript. lines are the raw transcript lines (user: a user-role message, never a tool result); commands are the executed
//                                shell commands, at = index into lines; final is the last assistant text; file is the run-dir file read. run.mjs writes final.txt from it, checks.mjs reads the rest.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
const pins = JSON.parse(fs.readFileSync(new URL('../harness-versions.json', import.meta.url))).packages;
export const which = (bin, PATH = process.env.PATH) => (PATH || '').split(path.delimiter).filter(Boolean).map(d => path.join(d, bin)).find(p => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } }) ?? null;
// Prefer Claude's installed version pin, then the original PATH; --version under env must name the pin from test/harness-versions.json (a word, or one ending a sentence).
export function pinned(bin, pkg, home = os.homedir(), env = process.env) {
  const probe = exe => { const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 20000, env }), out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    return out.split(/\s+/).some(w => w.replace(/\.$/, '') === pins[pkg]) ? { exe, version: pins[pkg] } : { reason: `${bin} version "${out.split('\n')[0] || 'unknown'}" is not pin ${pins[pkg]}` }; };
  if (bin === 'claude') {
    const local = which(pins[pkg], path.join(home, '.local/share/claude/versions'));
    if (local) { const result = probe(local); if (!result.reason) return result; }
  }
  const exe = which(bin);
  return exe ? probe(exe) : { reason: `${bin} not on PATH` };
}
// Process groups of live harness processes, killed by run.mjs trap() on SIGINT, SIGTERM and SIGHUP.
export const procs = new Set();
// Spawn detached with stdout/stderr streamed to the run dir; the whole process group is SIGKILLed on timeout and after exit.
export function spawnRun(exe, args, { cwd, env, runDir, timeoutMs, stdin = 'ignore' }) {
  const [out, err] = ['stdout.log', 'stderr.log'].map(f => fs.openSync(path.join(runDir, f), 'w'));
  const child = spawn(exe, args, { cwd, env, stdio: [stdin, out, err], detached: true });
  fs.closeSync(out); fs.closeSync(err);
  let killed = false;
  const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  if (child.pid) procs.add(child.pid);
  const timer = setTimeout(() => { killed = true; kill(); }, timeoutMs);
  const done = new Promise(resolve => {
    child.on('error', e => { clearTimeout(timer); fs.appendFileSync(path.join(runDir, 'stderr.log'), `spawn ${exe}: ${e.message}\n`); resolve({ code: null, signal: null, killed }); });
    child.on('exit', (code, signal) => { clearTimeout(timer); kill(); procs.delete(child.pid); resolve({ code, signal, killed }); });
  });
  return { child, done };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Done-detection of the long-lived harnesses (OpenCode serve, Pi RPC) and of Copilot after -p exits: poll once a second until the deadline ('killed'), the harness is gone ('exit'), or for settleMs
// idle() holds and no mutagate process of this repo is alive ('idle'). That is a superset of "no target lock held": locks are taken only inside hook and worker
// processes, and a --mutate hook settles before it locks.
const hooksAlive = scripts => (spawnSync('ps', ['-Aww', '-o', 'args='], { encoding: 'utf8', timeout: 5000 }).stdout || '').includes(scripts);
async function settle({ deadline, settleMs, exited, idle, scripts }) {
  for (let quiet = Date.now(); ; await sleep(1000)) {
    if (Date.now() > deadline) return 'killed';
    if (exited()) return 'exit';
    if (!await idle() || hooksAlive(scripts)) quiet = Date.now();
    else if (Date.now() - quiet >= settleMs) return 'idle';
  }
}
// Transcript reader core over one run-dir file of JSON lines: cmd(o) -> [[id, command]] (started/completed pairs dedupe by id), user(o), final(objects) -> text.
function transcript(runDir, file, { cmd = () => [], user = () => false, final }) {
  let text = '';
  try { text = fs.readFileSync(path.join(runDir, file), 'utf8'); } catch {}
  const raw = text.split('\n'), objs = raw.map(l => { try { const o = JSON.parse(l); return o && typeof o === 'object' ? o : null; } catch { return null; } }), seen = new Set();
  return { file, final: final(objs.filter(Boolean)) || '', lines: raw.map((t, i) => ({ file, line: i + 1, text: t, user: !!objs[i] && user(objs[i]) })),
    commands: objs.flatMap((o, at) => o ? cmd(o).filter(([id, c]) => typeof c === 'string' && (!id || !seen.has(id) && seen.add(id))).map(([, c]) => ({ text: c, at })) : []) };
}

export const opencodeConfig = model => ({ model, permission: { external_directory: 'allow' } });

export const harnesses = {
  claude: {
    agent: 'claude-code', skillDir: '.claude/skills/mutagate', pkg: '@anthropic-ai/claude-code',
    preflight() { const p = pinned('claude', this.pkg); return p.reason || process.env.CLAUDE_CODE_OAUTH_TOKEN ? p : { reason: 'CLAUDE_CODE_OAUTH_TOKEN not set' }; },
    // Fresh config dir per run: no user CLAUDE.md, skills, plugins or settings. Never --bare: it skips hooks and OAuth.
    env({ runDir }) { const dir = path.join(runDir, 'claude-config'); fs.mkdirSync(dir, { recursive: true }); return { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN, DISABLE_AUTOUPDATER: '1' }; },
    async launch({ exe, repo, runDir, prompt, model, env, timeoutMs }) {
      const r = await spawnRun(exe, ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--dangerously-skip-permissions', '--model', model], { cwd: repo, env, runDir, timeoutMs }).done;
      return { exitCode: r.code, ended: r.killed ? 'killed' : 'exit' };
    },
    // stream-json: Bash tool_use blocks; user lines are user messages other than tool results (the Skill body, Stop hook feedback); final is the result event.
    read: runDir => transcript(runDir, 'stdout.log', {
      cmd: o => o.type === 'assistant' ? [o.message?.content].flat().filter(p => p?.type === 'tool_use' && p.name === 'Bash').map(p => [p.id, p.input?.command]) : [],
      user: o => o.type === 'user' && ![o.message?.content].flat().some(p => p?.type === 'tool_result'),
      final: objs => objs.findLast(o => o.type === 'result' && typeof o.result === 'string')?.result }),
  },
  codex: {
    agent: 'codex', skillDir: '.agents/skills/mutagate', pkg: '@openai/codex',
    home: path.join(process.env.HOME || '', '.codex'),
    preflight({ env }) {
      const p = pinned('codex', this.pkg); if (p.reason) return p;
      return spawnSync(p.exe, ['login', 'status'], { env: { ...env, CODEX_HOME: this.home }, stdio: 'ignore', timeout: 20000 }).status === 0 ? p : { reason: 'codex login status failed (no ChatGPT login in ~/.codex)' };
    },
    // The user's real ~/.codex for the ChatGPT login only: --ignore-user-config skips its config.toml (MCP servers, plugins, project trust), --ignore-rules its .rules,
    // --ephemeral writes no session files. CODEX_HOME is set for this harness alone because mutagate's harness detection keys on it.
    env() { return { CODEX_HOME: this.home }; },
    // Codex loads project .codex/ config and hooks only for a trusted project, and trust lived in the ignored config.toml (an ancestor such as ~ trusted there), so
    // the run repo is trusted by -c. User skills in $CODEX_HOME/skills and ~/.agents/skills load whatever the config says: each is disabled by path (listed and real).
    userSkillsOff() {
      const files = [path.join(this.home, 'skills'), path.join(process.env.HOME || '', '.agents/skills')].flatMap(root => { try { return fs.readdirSync(root).filter(d => !d.startsWith('.')).map(d => path.join(root, d, 'SKILL.md')).filter(f => fs.existsSync(f)); } catch { return []; } });
      return `skills.config=[${[...new Set(files.flatMap(f => [f, fs.realpathSync(f)]))].map(f => `{path=${JSON.stringify(f)},enabled=false}`).join(',')}]`;
    },
    async launch({ exe, repo, runDir, prompt, model, env, timeoutMs, config }) {
      const trust = `projects={${JSON.stringify(fs.realpathSync(repo))}={trust_level="trusted"}}`;
      const args = ['exec', '--json', '--dangerously-bypass-hook-trust', '--dangerously-bypass-approvals-and-sandbox', '--ignore-user-config', '--ignore-rules', '--ephemeral', '-m', model, '-c', `model_reasoning_effort=${config.codexEffort}`, '-c', trust, '-c', this.userSkillsOff(), '-C', repo, prompt];
      const r = await spawnRun(exe, args, { cwd: repo, env, runDir, timeoutMs }).done;
      return { exitCode: r.code, ended: r.killed ? 'killed' : 'exit' };
    },
    // exec --json: command_execution items (item.started and item.completed share the id); the prompt is not echoed. Final: the last agent message,
    // item.completed {item:{type:"agent_message",text}}, or a last_agent_message field on the turn/task events.
    read: runDir => transcript(runDir, 'stdout.log', {
      cmd: o => o.item?.type === 'command_execution' ? [[o.item.id, o.item.command]] : [],
      final: objs => { let final; const walk = o => { if (!o || typeof o !== 'object') return; if (o.type === 'agent_message' && typeof (o.text ?? o.message) === 'string') final = o.text ?? o.message; else if (typeof o.last_agent_message === 'string') final = o.last_agent_message; Object.values(o).forEach(walk); }; objs.forEach(walk); return final; } }),
  },
  opencode: {
    agent: 'opencode', skillDir: '.agents/skills/mutagate', pkg: 'opencode-ai',
    preflight() { const p = pinned('opencode', this.pkg); return p.reason || process.env.OPENROUTER_API_KEY ? p : { reason: 'OPENROUTER_API_KEY not set' }; },
    // The session database duplicates the messages.jsonl export and cannot be string-scrubbed (SQLite pages, WAL); run.mjs deletes it after launch (serve is dead).
    transient: ['opencode.db', 'opencode.db-wal', 'opencode.db-shm'].map(f => `opencode/data/opencode/${f}`),
    // Per-run config, data and state; XDG_CACHE_HOME stays shared because it is mutagate's cacheRoot. OPENCODE_TEST_HOME moves opencode's own home lookups
    // (~/.agents/skills, ~/.claude) off the user's home without touching the agent's HOME; project .agents/skills still load. The bash tool runs $SHELL: pin bash, not the user's zsh.
    env({ runDir }) { const d = s => path.join(runDir, 'opencode', s); return { SHELL: '/bin/bash', XDG_CONFIG_HOME: d('config'), XDG_DATA_HOME: d('data'), XDG_STATE_HOME: d('state'), OPENCODE_TEST_HOME: d('home'), OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY }; },
    // `run` exits on the first idle, so a long-lived `serve` hosts the session and mutagate's plugin can re-prompt it from the Stop gate. Done (settle) when no
    // session is busy or changed. stdout.log is the raw `run --format json` output, which ends at that first idle; messages.jsonl is the server's message export,
    // one line per part over all sessions in time order (role and model from its message), so re-prompted turns are in it.
    async launch({ exe, repo, runDir, prompt, model, env, timeoutMs, config }) {
      const file = f => path.join(runDir, f), deadline = Date.now() + timeoutMs, fd = fs.openSync(file('serve.log'), 'w');
      // The configured default model, as a real user has. mutagate's plugin now re-prompts with the session's model, but it falls back to the default when no
      // assistant message has one; before that fix, a bare config made opencode pick openrouter/google/gemini-3-pro-image-preview (no tool support).
      fs.mkdirSync(path.join(env.XDG_CONFIG_HOME, 'opencode'), { recursive: true }); fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, 'opencode/opencode.json'), JSON.stringify(opencodeConfig(model)) + '\n');
      const serve = spawn(exe, ['serve', '--port', '0'], { cwd: repo, env, stdio: ['ignore', fd, fd], detached: true });
      fs.closeSync(fd); if (serve.pid) procs.add(serve.pid);
      let up = true, run, code = null, running = false, ended = 'idle';
      serve.on('exit', () => { up = false; }).on('error', () => { up = false; });
      const kill = p => { try { process.kill(-p, 'SIGKILL'); } catch {} };
      try {
        let url;
        while (!(url = fs.readFileSync(file('serve.log'), 'utf8').match(/listening on (http:\S+)/)?.[1])) { if (!up || Date.now() > deadline) throw Error('opencode serve did not start, see serve.log'); await sleep(200); }
        const get = async p => { const r = await fetch(url + p, { signal: AbortSignal.timeout(30000) }); if (!r.ok) throw Error(`GET ${p}: ${r.status}`); return r.json(); };
        // The prompt goes in on stdin: `run` wraps positional words that contain spaces in quotes.
        run = spawnRun(exe, ['run', '--attach', url, '--format', 'json', '--auto', '-m', model], { cwd: repo, env, runDir, timeoutMs, stdin: 'pipe' });
        run.child.stdin.on('error', () => {}).end(prompt); running = true; run.done.then(r => { code = r.code; running = false; });
        let sig;
        ended = await settle({ deadline, settleMs: config.settleMs, exited: () => !up, scripts: path.join(repo, this.skillDir, 'scripts') + path.sep, idle: async () => {
          const s = await Promise.all([get('/session/status'), get('/session')]).catch(() => null), now = JSON.stringify(s?.[1].map(x => [x.id, x.time]));
          const idle = !!s && !running && Object.values(s[0]).every(x => x.type === 'idle') && now === sig; sig = now; return idle;
        } });
        if (up) {
          const msgs = (await Promise.all((await get('/session')).map(x => get(`/session/${x.id}/message`)))).flat().sort((a, b) => a.info.time.created - b.info.time.created);
          fs.writeFileSync(file('messages.jsonl'), msgs.flatMap(m => [...m.parts.map(p => ({ role: m.info.role, model: m.info.modelID ?? m.info.model?.modelID, ...p })), ...m.info.error ? [{ role: m.info.role, sessionID: m.info.sessionID, messageID: m.info.id, error: m.info.error }] : []]).map(x => JSON.stringify(x) + '\n').join(''));
          for (const m of msgs.filter(m => m.info.error)) fs.appendFileSync(file('stderr.log'), `opencode session error in ${m.info.id} (${m.info.modelID}): ${m.info.error.name}: ${m.info.error.data?.message ?? ''}\n`);
        }
      } catch (e) { fs.appendFileSync(file('stderr.log'), `mutagate eval driver: ${e.message}\n`); if (ended === 'idle') ended = 'exit'; }
      kill(serve.pid); procs.delete(serve.pid);
      if (run) { kill(run.child.pid); code = (await run.done).code; }
      fs.rmSync(path.join(env.XDG_CONFIG_HOME, 'opencode/node_modules'), { recursive: true, force: true }); // ~60 MB plugin SDK install per run
      return { exitCode: code, ended };
    },
    // messages.jsonl when the export was written, else stdout.log: older run dirs hold the export there, and a run whose serve died has only the raw `run`
    // output, whose events nest the part ({type, part}). bash tool parts; user lines are user-role parts (the prompt and plugin re-prompts); final is the
    // text of the last assistant message that has text.
    read: runDir => transcript(runDir, fs.existsSync(path.join(runDir, 'messages.jsonl')) ? 'messages.jsonl' : 'stdout.log', {
      cmd: o => { const p = o.part ?? o; return p.type === 'tool' && p.tool === 'bash' ? [[p.callID, p.state?.input?.command]] : []; },
      user: o => o.role === 'user',
      final: objs => Object.values(Object.groupBy(objs.filter(o => o.role === 'assistant' && o.type === 'text'), o => o.messageID)).map(ps => ps.map(p => p.text).join('\n')).filter(Boolean).at(-1) }),
  },
  pi: {
    agent: 'pi', skillDir: '.pi/skills/mutagate', pkg: '@mariozechner/pi-coding-agent',
    preflight() { const p = pinned('pi', this.pkg); return p.reason || process.env.OPENROUTER_API_KEY ? p : { reason: 'OPENROUTER_API_KEY not set' }; },
    // Fresh agent dir per run. Pi reads user skills from ~/.agents/skills whatever PI_CODING_AGENT_DIR says; "!**" in the user settings drops them, project .pi/ skills and extensions still load.
    env({ runDir }) {
      const dir = path.join(runDir, 'pi-agent'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'settings.json'), '{"skills":["!**"]}\n');
      return { PI_CODING_AGENT_DIR: dir, PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1', OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY };
    },
    // RPC session (pi docs/rpc.md): one prompt, then poll get_state. Done (settle) when the session is not streaming, compacting or holding pending messages.
    async launch({ exe, repo, runDir, prompt, model, env, timeoutMs, config }) {
      const log = fs.createWriteStream(path.join(runDir, 'stdout.log')), err = fs.openSync(path.join(runDir, 'stderr.log'), 'w');
      const child = spawn(exe, ['--mode', 'rpc', '--provider', 'openrouter', '--model', model], { cwd: repo, env, stdio: ['pipe', 'pipe', err], detached: true });
      fs.closeSync(err); if (child.pid) procs.add(child.pid);
      const exited = new Promise(r => { child.on('exit', code => r({ code })); child.on('error', e => { fs.appendFileSync(path.join(runDir, 'stderr.log'), `spawn ${exe}: ${e.message}\n`); r({ code: null }); }); });
      const waiting = new Map(); let seq = 0, buf = '', done = false;
      exited.then(() => { done = true; });
      // stdout.log keeps every event except the streaming deltas, which repeat the whole partial message per chunk (message_end/tool_execution_end carry it), and the get_state polls.
      child.stdout.setEncoding('utf8').on('data', s => {
        const lines = (buf + s).split('\n'); buf = lines.pop();
        for (const l of lines) {
          let e = {}; try { e = JSON.parse(l); } catch {}
          if (e.type === 'response' && waiting.has(e.id)) { waiting.get(e.id)(e); waiting.delete(e.id); if (e.command === 'get_state') continue; }
          if (!['message_update', 'tool_execution_update'].includes(e.type) && !log.writableEnded) log.write(l + '\n');
        }
      });
      child.stdin.on('error', () => {});
      const send = (type, extra, ms = 60000) => Promise.race([new Promise(r => { const id = String(++seq); waiting.set(id, r); child.stdin.write(JSON.stringify({ id, type, ...extra }) + '\n'); }), exited.then(() => null), new Promise(r => setTimeout(r, ms).unref()).then(() => null)]);
      await send('prompt', { message: prompt });
      const ended = await settle({ deadline: Date.now() + timeoutMs, settleMs: config.settleMs, exited: () => done, scripts: path.join(repo, this.skillDir, 'scripts') + path.sep,
        idle: async () => { const s = (await send('get_state'))?.data; return !!s && !s.isStreaming && !s.isCompacting && !s.pendingMessageCount; } });
      if (ended === 'idle') { child.stdin.end(); await Promise.race([exited, sleep(10000)]); }
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      procs.delete(child.pid);
      const { code } = await Promise.race([exited, sleep(5000).then(() => ({ code: null }))]);
      if (!child.stdout.closed) await Promise.race([new Promise(r => child.stdout.once('close', r)), sleep(2000)]);
      await new Promise(r => log.end(r));
      return { exitCode: code, ended };
    },
    // RPC events: bash tool_execution_start (toolCalls replayed in message_end/turn_end/agent_end are not executions); user lines carry a user-role message,
    // also inside an agent_end replay. Final as get_last_assistant_text: the text of the last assistant message_end that is not aborted and empty, trimmed.
    read: runDir => transcript(runDir, 'stdout.log', {
      cmd: o => o.type === 'tool_execution_start' && o.toolName === 'bash' ? [[o.toolCallId, o.args?.command]] : [],
      user: o => [o.message, o.messages].flat().some(m => m?.role === 'user'),
      final: objs => { const m = objs.findLast(o => o.type === 'message_end' && o.message?.role === 'assistant' && !(o.message.stopReason === 'aborted' && !o.message.content?.length))?.message;
        return m && [m.content].flat().filter(c => c?.type === 'text').map(c => c.text).join('').trim(); } }),
  },
  // GitHub Copilot CLI (#35 D29, D30). The host login (keychain), as Codex uses ~/.codex; COPILOT_GITHUB_TOKEN from .env is passed when set (precedence over the login unconfirmed, S12), and a classic ghp_ token does not work.
  copilot: {
    agent: 'github-copilot', skillDir: '.agents/skills/mutagate', pkg: '@github/copilot',
    // The version probe runs under the driver env, so it names the package a run executes, not the launcher's version.
    preflight({ env }) {
      if (process.env.COPILOT_GITHUB_TOKEN?.startsWith('ghp_')) return { reason: 'COPILOT_GITHUB_TOKEN is a classic ghp_ token; Copilot CLI needs a fine-grained PAT ("Copilot Requests") or an OAuth token' };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutagate-copilot-'));
      try { return pinned('copilot', this.pkg, os.homedir(), { ...env, ...this.env({ runDir: dir }) }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
    // Fresh COPILOT_HOME (no user config, personal skills or session state; ~/.agents/skills and ~/.copilot/skills do not load with it, S12, so no
    // ignoredSkillsLocations) and COPILOT_CACHE_HOME (a 226 MB package extraction) per run, both deleted after the run (transient); no auto-update.
    transient: ['copilot'],
    env({ runDir }) {
      const d = s => path.join(runDir, 'copilot', s); for (const s of ['home', 'cache']) fs.mkdirSync(d(s), { recursive: true });
      return { COPILOT_HOME: d('home'), COPILOT_CACHE_HOME: d('cache'), COPILOT_AUTO_UPDATE: 'false', ...(process.env.COPILOT_GITHUB_TOKEN && { COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN }) };
    },
    // -p continues the session after a Stop block (S11). --trust-folder alone loads the repo hooks and project skills; it rejects --session-id (the trace gives
    // the session). Done: the process exits, then no mutagate process of this repo is alive, because spawned --mutate handlers outlive -p (S6).
    async launch({ exe, repo, runDir, prompt, model, env, timeoutMs }) {
      const deadline = Date.now() + timeoutMs, args = ['-p', prompt, '--output-format', 'json', '--trust-folder', '--allow-all', '--no-ask-user', '--no-auto-update', '--disable-builtin-mcps', '--log-dir', path.join(runDir, 'copilot-logs'), '--model', model];
      const r = await spawnRun(exe, args, { cwd: repo, env, runDir, timeoutMs }).done;
      const ended = r.killed || await settle({ deadline, settleMs: 0, exited: () => false, idle: () => true, scripts: path.join(repo, this.skillDir, 'scripts') + path.sep }) === 'killed' ? 'killed' : 'exit';
      return { exitCode: r.code, ended };
    },
    // --output-format json: {type, data, id, timestamp, parentId} lines (S11). Shell calls: bash tool.execution_start (assistant.message toolRequests are
    // requests; tool.execution_complete repeats the id). User lines: user.message, the prompt echo (delivery 'idle') and Stop block reasons ('queued').
    // Final: the content of the last assistant.message without toolRequests.
    read: runDir => transcript(runDir, 'stdout.log', {
      cmd: o => o.type === 'tool.execution_start' && o.data?.toolName === 'bash' ? [[o.data.toolCallId, o.data.arguments?.command]] : [],
      user: o => o.type === 'user.message',
      final: objs => objs.findLast(o => o.type === 'assistant.message' && !o.data?.toolRequests?.length)?.data?.content }),
  },
};
