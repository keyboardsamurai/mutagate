// mutagate adapter: Pi; lifecycle translation only. Valid JS, loaded as TS.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Relative to this file; import.meta.dirname is undefined under Pi.
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "__MUTAGATE_CLI__");
// As scripts/hook; process.execPath may be the harness.
const node = [process.env.MUTAGATE_NODE, (() => { try { return fs.readFileSync(path.join(path.dirname(cli), '.node-path'), 'utf8').trim(); } catch {} })()].find(n => { try { fs.accessSync(n, fs.constants.X_OK); return true; } catch {} }) || 'node';
const EDITS = new Set(['write', 'edit']);
export default function mutagate(pi) {
  const call = (event, ctx, tool, input, mutate = false) => new Promise((resolve) => {
    const child = spawn(node, [cli, 'hook', event, ...(mutate ? ['--mutate'] : [])], { stdio: ['pipe', 'pipe', 'pipe'] });
    let text = ''; child.stdout.on('data', b => text += b); child.stderr.resume();
    child.on('error', () => resolve({}));
    child.on('close', () => { try { resolve(JSON.parse(text)); } catch { resolve({}); } });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ cwd: ctx.cwd, session_id: ctx.sessionManager.getSessionId(), harness: 'pi', installed: "__MUTAGATE_INSTALLED__", hook_event_name: event, tool_name: tool === 'write' ? 'Write' : tool === 'edit' ? 'Edit' : tool, tool_input: input ? {...input, file_path: input.path} : undefined }));
  });
  // steer puts context into the running turn or stores it when idle; nextTurn waits for the next prompt.
  const inject = (text, deliverAs = 'steer', triggerTurn = false) => pi.sendMessage({ customType: 'mutagate', content: text, display: false }, { deliverAs, triggerTurn });
  const stopping = new Map(), resuming = new Set(); // one gate per session; a block stays busy through prompt setup
  const stop = async (ctx, wake = false) => {
    const session = ctx.sessionManager.getSessionId(), active = stopping.get(session);
    if (active) { active.again = true; active.wake &&= wake; return active.done; }
    if (!wake) resuming.delete(session); else if (resuming.has(session) || !ctx.isIdle()) return; // a Stop of the harness always reaches the gate
    const s = { again: false, wake: true, blocked: false }; stopping.set(session, s);
    return s.done = (async () => {
      try { const r = await call('Stop', ctx); if (r.decision === 'block') { s.blocked = true; resuming.add(session); pi.sendUserMessage(r.reason, { deliverAs: 'followUp' }); } else if (r.systemMessage) inject(r.systemMessage, 'nextTurn'); }
      finally { stopping.delete(session); if (s.again && !s.blocked && ctx.sessionManager.getSessionId() === session) await stop(ctx, s.wake); }
    })();
  };
  pi.on('agent_start', (_, ctx) => { resuming.delete(ctx.sessionManager.getSessionId()); });
  pi.on('session_start', async (_, ctx) => {
    process.env.MUTAGATE_HOOK_SESSION = ctx.sessionManager.getSessionId(); process.env.MUTAGATE_HARNESS = 'pi'; // ponytail: one session per pi process; the bash tool copies process.env per call
    const r = await call('SessionStart', ctx);
    if (r.systemMessage) inject(r.systemMessage, 'nextTurn');
  });
  pi.on('tool_call', async (event, ctx) => {
    if (!EDITS.has(event.toolName)) return;
    const r = await call('PreToolUse', ctx, event.toolName, event.input);
    if (r.hookSpecificOutput?.permissionDecision === 'deny') return { block: true, reason: r.hookSpecificOutput.permissionDecisionReason };
  });
  pi.on('tool_result', async (event, ctx) => {
    if (event.isError || !EDITS.has(event.toolName)) return;
    const session = ctx.sessionManager.getSessionId();
    const r = await call('PostToolUse', ctx, event.toolName, event.input);
    if (r.hookSpecificOutput?.additionalContext) inject(r.hookSpecificOutput.additionalContext);
    void call('PostToolUse', ctx, event.toolName, event.input, true).then(r => {
      if (r.hookSpecificOutput?.additionalContext && ctx.sessionManager.getSessionId() === session) {
        inject(r.hookSpecificOutput.additionalContext);
        if (r.wake === true) return stop(ctx, true);
      }
    }).catch(() => {});
  });
  pi.on('agent_end', (_, ctx) => stop(ctx));
}
