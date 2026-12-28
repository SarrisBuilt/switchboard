import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ProviderRunner, claudeStopped, codexPermissions, mcpConfig } from '../server/provider.ts';
import { Journal, handoffIncomingNote, readOriginsFromDb, fableOnlyFailure, quotaFailure, retryTime, readProviderState, atomicJson, statePath, geminiId } from '../server/provider-state.ts';
import { Conversation } from '../server/transcript.ts';

import { agy, claude, codex } from './provider-fixtures.ts';

function fixture(t: any, extra: Record<string, string> = {}, mode = 'bypassPermissions') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-provider-'));
  const id = crypto.randomUUID();
  const source = path.join(dir, 'claude.jsonl');
  fs.writeFileSync(source, '');
  fs.writeFileSync(path.join(dir, 'claude'), claude, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'codex'), codex, { mode: 0o700 });
  const cfg = { id, cwd: dir, bin: path.join(dir, 'claude'), args: ['-p', '--session-id', id],
    env: { PATH: process.env.PATH!, HOME: dir, SOURCE: source, AVAILABLE: path.join(dir, 'available'), RPC_LOG: path.join(dir, 'rpc.jsonl'), ...extra },
    fallback: { enabled: true, dataDir: dir, source, codexBin: path.join(dir, 'codex'), mode } };
  const runners: ProviderRunner[] = [];
  const start = () => {
    const r = new ProviderRunner(cfg); runners.push(r);
    r.on('stderr', (s) => { if (process.env.SB_TEST_DEBUG) console.error(s); });
    const events: any[] = []; r.on('line', (l) => { events.push(JSON.parse(l)); if (process.env.SB_TEST_DEBUG) console.error(l); });
    r.start(); return { r, events };
  };
  t.after(async () => { for (const r of runners) await r.end(); fs.rmSync(dir, { recursive: true, force: true }); });
  const rpc = () => { try { return fs.readFileSync(cfg.env.RPC_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } };
  return { dir, id, cfg, start, rpc };
}
const user = (text: string) => ({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: [{ type: 'text', text }] } });
const waitFor = async (fn: () => any) => {
  const until = Date.now() + 6000;
  while (Date.now() < until) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('Timed out');
};
const resultFor = (events: any[], m: any) => events.find(e => e.type === 'result' && e.user_message_uuids?.includes(m.uuid));
const ending = (r: any) => [r.is_error, r.stopped, r.subtype];
const interrupt = JSON.stringify({ type: 'control_request', request_id: 'stop', request: { subtype: 'interrupt' } });

test('quota classification excludes generic 429s and user/assistant text', () => {
  assert.equal(quotaFailure({ type: 'result', is_error: true, api_error: 'usage_limit_reached' }), true);
  assert.equal(quotaFailure({ type: 'result', is_error: true, api_error_status: 429, result: 'Network throttled' }), false);
  assert.equal(quotaFailure({ type: 'assistant', is_error: true, api_error: 'usage_limit_reached' }), false);
  assert.equal(retryTime({ unifiedWindows: { five_hour: { utilization: 1, resetsAt: 300 }, seven_day: { utilization: 1, resetsAt: 600 } } }, 0), 605000);
});

test('a quota failure is Fable\'s alone when the chat is on Fable and no other window is full', () => {
  const soon = Math.floor(Date.now() / 1000) + 3600; // a reset still ahead: the readings count
  const win = (u: Record<string, number>) => ({ unifiedWindows: Object.fromEntries(Object.entries(u).map(([k, v]) => [k, { utilization: v, resetsAt: soon }])) });
  assert.equal(fableOnlyFailure(win({ seven_day: 0.3, seven_day_overage_included: 1 }), 'claude-fable-5-1'), true);
  assert.equal(fableOnlyFailure(null, 'fable[1m]'), true, 'no reading: Fable\'s own limit is the likely one, so Opus is tried once');
  assert.equal(fableOnlyFailure(win({ seven_day: 1, seven_day_overage_included: 1 }), 'fable'), false, 'the weekly limit is hit too: no Claude model can answer');
  assert.equal(fableOnlyFailure(win({ five_hour: 1 }), 'claude-fable-5-1'), false);
  assert.equal(fableOnlyFailure({ unifiedWindows: { five_hour: { utilization: 1, resetsAt: 10 } } }, 'claude-fable-5-1', 11_000), true, 'a full window whose reset has passed no longer counts');
  assert.equal(fableOnlyFailure(win({ seven_day: 0.3 }), 'claude-opus-5-5[1m]'), false, 'not on Fable');
  assert.equal(fableOnlyFailure(win({ seven_day: 0.3 }), ''), false);
});

test('only Fable\'s window used up: the chat continues on Opus in a new process, Codex stays out of it', async (t) => {
  const f = fixture(t, { FABLE_OUT: '1' }); const log = path.join(f.dir, 'launch.jsonl'); (f.cfg.env as Record<string, string>).LAUNCH_LOG = log;
  f.cfg.args.push('--model', 'fable', '--effort', 'high');
  fs.writeFileSync(f.cfg.env.AVAILABLE, ''); // Opus answers
  const { r, events } = f.start();
  const m = user('Make the call'); r.send(JSON.stringify(m));
  const result = await waitFor(() => resultFor(events, m));
  assert.equal(result.is_error, false, JSON.stringify(result));
  assert.equal(events.filter(e => e.type === 'result').length, 1, 'the failed Fable result is replaced by the Opus answer');
  const launches = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const seen = (l: any) => ({ model: l.model, effort: l.effort, resume: l.resume, fork: l.fork });
  assert.deepEqual(launches().map(seen), [{ model: 'fable', effort: 'high', resume: f.id, fork: false }, { model: 'opus[1m]', effort: 'xhigh', resume: f.id, fork: false }], 'a new process on Opus, 1M window, effort raised to xhigh, the session resumed');
  const status = events.filter(e => e.type === 'system' && e.subtype === 'provider').at(-1);
  assert.equal(status?.effort, 'xhigh', 'the engine hears the new effort');
  const notice = events.find(e => e.type === 'system' && e.subtype === 'notice');
  assert.equal(notice?.content, "Fable's weekly limit is used up. This chat continues on Opus at effort xhigh.");
  const bounce = events.find(e => e.type === 'system' && e.subtype === 'fable_limit');
  assert.ok(bounce && typeof bounce.at === 'number' && /^usage_limit_reached: You're out of usage credits/.test(bounce.error), `the hub is told of the bounce: ${JSON.stringify(bounce)}`);
  assert.equal(f.rpc().length, 0, 'Codex was never started');
  assert.equal(readProviderState(f.dir, f.id).provider, 'claude');
  // The next message goes straight to Opus: no second fallback, no second process.
  const m2 = user('Thanks'); r.send(JSON.stringify(m2));
  const r2 = await waitFor(() => resultFor(events, m2));
  assert.equal(r2.is_error, false); assert.equal(launches().length, 2);
});

test('the Fable fallback keeps an effort already at max, and Fable with the weekly limit hit too still goes to Codex', async (t) => {
  const f = fixture(t, { FABLE_OUT: '1' }); const log = path.join(f.dir, 'launch.jsonl'); (f.cfg.env as Record<string, string>).LAUNCH_LOG = log;
  f.cfg.args.push('--model', 'fable[1m]', '--effort', 'max'); fs.writeFileSync(f.cfg.env.AVAILABLE, '');
  const { r, events } = f.start();
  const m = user('Decide'); r.send(JSON.stringify(m));
  assert.equal((await waitFor(() => resultFor(events, m))).is_error, false);
  const second = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[1]);
  assert.deepEqual([second.model, second.effort, second.resume, second.fork], ['opus[1m]', 'max', f.id, false]);
  // Every Claude limit hit (the fixture's default rejection reports the 5-hour window full): Codex takes over as before.
  const g = fixture(t); g.cfg.args.push('--model', 'fable');
  const h = g.start();
  const m2 = user('Continue'); h.r.send(JSON.stringify(m2));
  assert.equal((await waitFor(() => resultFor(h.events, m2))).is_error, false);
  assert.equal(g.rpc().filter(e => e.method === 'turn/start').length, 1, 'answered by Codex');
  assert.equal(readProviderState(g.dir, g.id).provider, 'codex');
});

test('the Fable fallback carries a live effort change, and a branch resumes its own transcript, not its parent\'s cut', async (t) => {
  const f = fixture(t, { FABLE_OUT: '1' }); const log = path.join(f.dir, 'launch.jsonl'); (f.cfg.env as Record<string, string>).LAUNCH_LOG = log;
  // Launched as a branch of another chat, at effort high; the owner then raises the effort to max.
  f.cfg.args.splice(f.cfg.args.indexOf('--session-id'), 2, '--resume', 'parent-id', '--fork-session', '--session-id', f.id, '--resume-session-at', 'cut-uuid');
  f.cfg.args.push('--model', 'fable', '--effort', 'high'); fs.writeFileSync(f.cfg.env.AVAILABLE, '');
  fs.rmSync(f.cfg.fallback.source); // no transcript of its own yet
  const { r, events } = f.start();
  r.send(JSON.stringify({ type: 'control_request', request_id: 'c-effort', request: { subtype: 'apply_flag_settings', settings: { effortLevel: 'max' } } }));
  await waitFor(() => events.find(e => e.type === 'control_response' && e.response?.request_id === 'c-effort'));
  const m = user('Decide'); r.send(JSON.stringify(m));
  assert.equal((await waitFor(() => resultFor(events, m))).is_error, false);
  const launches = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(launches.map(l => [l.model, l.effort, l.resume, l.fork]), [['fable', 'high', 'parent-id', true], ['opus[1m]', 'max', f.id, false]]);
});

test('the Fable fallback restarts with the permission mode as it stands, one copy of each flag, and not after an interrupt', async (t) => {
  // Launched in bypass with instance defaults before the session's own flags; the owner then moves to plan.
  const f = fixture(t, { FABLE_OUT: '1' }); const log = path.join(f.dir, 'launch.jsonl'); (f.cfg.env as Record<string, string>).LAUNCH_LOG = log;
  f.cfg.args.push('--dangerously-skip-permissions', '--effort', 'low', '--model', 'sonnet', '--model', 'fable', '--effort', 'max'); fs.writeFileSync(f.cfg.env.AVAILABLE, '');
  const { r, events } = f.start();
  r.send(JSON.stringify({ type: 'control_request', request_id: 'c-mode', request: { subtype: 'set_permission_mode', mode: 'plan' } }));
  await waitFor(() => events.find(e => e.type === 'control_response' && e.response?.request_id === 'c-mode'));
  const m = user('Decide'); r.send(JSON.stringify(m));
  assert.equal((await waitFor(() => resultFor(events, m))).is_error, false);
  const launches = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(launches.map(l => [l.model, l.effort, l.bypass, l.mode, l.flags]), [['fable', 'max', true, null, 4], ['opus[1m]', 'max', false, 'plan', 2]], 'plan mode kept, max kept, duplicates gone');

  // An interrupt while the old process is stopping: the request ends there, not sent again.
  const g = fixture(t, { FABLE_OUT: '1', SLOW_EXIT: '1' }); const log2 = path.join(g.dir, 'launch.jsonl'); (g.cfg.env as Record<string, string>).LAUNCH_LOG = log2;
  g.cfg.args.push('--model', 'fable'); fs.writeFileSync(g.cfg.env.AVAILABLE, '');
  const h = g.start();
  const m2 = user('Decide'); h.r.send(JSON.stringify(m2));
  await waitFor(() => h.events.find(e => e.type === 'rate_limit_event'));
  await new Promise(res => setTimeout(res, 50)); // the shim is now waiting for the slow old process to stop
  h.r.send(JSON.stringify({ type: 'control_request', request_id: 'c-int', request: { subtype: 'interrupt' } }));
  const r2 = await waitFor(() => resultFor(h.events, m2));
  assert.deepEqual([r2.is_error, r2.stopped], [true, true], 'the interrupted request is not resent, and counts as stopped');
  assert.equal(fs.readFileSync(log2, 'utf8').trim().split('\n').length, 1, 'no second process');
  assert.equal(g.rpc().length, 0, 'and no Codex');
});

test('a confirmed switch of model or effort reaches the next process; a rejected one does not', async (t) => {
  const f = fixture(t, { REJECT: 'haiku' }); const log = path.join(f.dir, 'launch.jsonl'); (f.cfg.env as Record<string, string>).LAUNCH_LOG = log;
  f.cfg.args.push('--model', 'fable', '--effort', 'high');
  const { r, events } = f.start();
  const control = async (request: any) => {
    const id = crypto.randomUUID(); r.send(JSON.stringify({ type: 'control_request', request_id: id, request }));
    return (await waitFor(() => events.find(e => e.type === 'control_response' && e.response?.request_id === id))).response.subtype;
  };
  assert.equal(await control({ subtype: 'set_model', model: 'sonnet' }), 'success');
  assert.equal(await control({ subtype: 'apply_flag_settings', settings: { effortLevel: null } }), 'success', 'back to the default effort');
  assert.equal(await control({ subtype: 'set_model', model: 'haiku' }), 'error', 'claude refused this one');
  // Every Claude window full: Codex takes over. Claude is then tried again on what the chat last ran.
  const first = user('First'); r.send(JSON.stringify(first)); await waitFor(() => resultFor(events, first));
  assert.equal(r.provider, 'codex');
  fs.writeFileSync(f.cfg.env.AVAILABLE, 'yes'); r.state.retryAt = 0;
  const next = user('Back'); r.send(JSON.stringify(next)); await waitFor(() => resultFor(events, next));
  assert.equal(r.provider, 'claude');
  const launches = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(launches.map(l => [l.model, l.effort, l.flags]), [['fable', 'high', 2], ['sonnet', null, 1]], 'sonnet kept, the effort flag gone, haiku never taken');
});

test('quota fallback preserves one conversation, current request, images and completed actions', async (t) => {
  const f = fixture(t, { PARTIAL: '1' }); const { r, events } = f.start();
  const m = user('Continue the work'); m.message.content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } } as any);
  r.send(JSON.stringify(m));
  const result = await waitFor(() => resultFor(events, m));
  assert.equal(result.is_error, false, JSON.stringify(result));
  assert.equal(events.filter(e => e.type === 'result').length, 1, 'the failed Claude result is replaced by one fallback completion');
  const turns = f.rpc().filter(e => e.method === 'turn/start'); assert.equal(turns.length, 1);
  assert.ok(turns[0].params.input[0].text.includes('Written successfully'));
  assert.ok(turns[0].params.input.some((b: any) => b.type === 'image'));
  assert.equal(turns[0].params.input.filter((b: any) => b.text === 'Continue the work').length, 1);
  const conv = new Conversation(); for (const line of fs.readFileSync(r.journal.file, 'utf8').trim().split('\n')) conv.consume(JSON.parse(line));
  assert.equal(conv.list.filter(i => i.k === 'user' && i.text === 'Continue the work').length, 1);
  assert.ok(conv.list.some(i => i.text === 'Codex answer'));
  assert.equal(readProviderState(f.dir, f.id).provider, 'codex');
});

test('serial queued messages and a new shim resume the Codex thread without repeating work', async (t) => {
  const f = fixture(t); const a = f.start(); const first = user('First'); const second = user('Second');
  a.r.send(JSON.stringify(first)); a.r.send(JSON.stringify(second));
  await waitFor(() => resultFor(a.events, second));
  assert.equal(f.rpc().filter(e => e.method === 'turn/start').length, 2);
  await a.r.end();
  const b = f.start(); const third = user('Third'); b.r.send(JSON.stringify(third));
  await waitFor(() => resultFor(b.events, third));
  assert.equal(f.rpc().filter(e => e.method === 'thread/resume').length, 1);
  assert.equal(f.rpc().filter(e => e.method === 'turn/start').length, 3);
});

test('Claude is retried after reset with Codex context and restores the normal dependency', async (t) => {
  const f = fixture(t); const { r, events } = f.start(); const first = user('First');
  r.send(JSON.stringify(first)); await waitFor(() => resultFor(events, first));
  fs.writeFileSync(f.cfg.env.AVAILABLE, 'yes');
  r.state.retryAt = 0;
  const next = user('Back on Claude'); r.send(JSON.stringify(next));
  await waitFor(() => resultFor(events, next));
  assert.equal(r.provider, 'claude'); assert.equal(r.state.provider, 'claude'); assert.equal(r.state.threadId, undefined);
  assert.ok(fs.readFileSync(f.cfg.fallback.source, 'utf8').includes('Codex answer'), 'handoff reached Claude');
  const conv = new Conversation(); for (const line of fs.readFileSync(r.journal.file, 'utf8').trim().split('\n')) conv.consume(JSON.parse(line));
  assert.deepEqual(conv.list.filter(i => i.k === 'user').map(i => i.text), ['First', 'Back on Claude']);
  assert.ok(conv.list.some(i => i.text === 'Claude resumed'));
});

test('a failed quota recheck stays on the same Codex thread and applies a cooldown', async (t) => {
  const f = fixture(t); const { r, events } = f.start(); const first = user('First');
  r.send(JSON.stringify(first)); await waitFor(() => resultFor(events, first)); r.state.retryAt = 0;
  const next = user('Still working'); r.send(JSON.stringify(next)); await waitFor(() => resultFor(events, next));
  assert.equal(r.provider, 'codex'); assert.ok(r.state.retryAt! > Date.now());
  assert.equal(f.rpc().filter(e => e.method === 'thread/start').length, 1);
  assert.equal(f.rpc().filter(e => e.method === 'thread/resume').length, 1);
});

test('generic throttling does not trigger fallback', async (t) => {
  const f = fixture(t, { ERROR: 'rate_limit_error' }); const { r, events } = f.start(); const m = user('First');
  r.send(JSON.stringify(m)); assert.equal((await waitFor(() => resultFor(events, m))).is_error, true);
  assert.equal(f.rpc().length, 0);
});

test('API authentication is rejected before any Codex inference', async (t) => {
  const f = fixture(t, { AUTH: 'apiKey' }); const { r, events } = f.start(); const m = user('First');
  r.send(JSON.stringify(m)); const result = await waitFor(() => resultFor(events, m));
  assert.equal(result.is_error, true); assert.match(result.result, /ChatGPT subscription/);
  assert.equal(f.rpc().filter(e => e.method === 'turn/start').length, 0);
});

test('manual approvals are forwarded and denial is preserved', async (t) => {
  const f = fixture(t, {}, 'manual'); const { r, events } = f.start(); const m = user('APPROVE');
  r.send(JSON.stringify(m)); const ask = await waitFor(() => events.find(e => e.type === 'control_request'));
  assert.equal(resultFor(events, m), undefined);
  const start = f.rpc().find(e => e.method === 'thread/start');
  assert.equal(start.params.sandbox, 'read-only'); assert.equal(start.params.approvalPolicy, 'on-request');
  r.send(JSON.stringify({ type: 'control_response', response: { request_id: ask.request_id, response: { behavior: 'deny', message: 'No' } } }));
  await waitFor(() => resultFor(events, m));
  assert.deepEqual(f.rpc().find(e => e.id === 700 && !e.method).result, { decision: 'decline' });
});

test('interrupt cancels a Codex turn and queued messages', async (t) => {
  const f = fixture(t); const { r, events } = f.start(); const m = user('APPROVE');
  r.send(JSON.stringify(m)); await waitFor(() => events.find(e => e.type === 'control_request'));
  const queued = user('Never run'); r.send(JSON.stringify(queued));
  r.send(JSON.stringify({ type: 'control_request', request_id: 'stop', request: { subtype: 'interrupt' } }));
  await waitFor(() => resultFor(events, m));
  assert.deepEqual(ending(resultFor(events, m)), [true, true, 'interrupted']);
  assert.deepEqual(ending(resultFor(events, queued)), [true, true, 'interrupted']);
  assert.doesNotMatch(fs.readFileSync(r.journal.file, 'utf8'), /Codex turn interrupted/, 'a clean stop leaves no error in the record');
  assert.equal(f.rpc().filter(e => e.method === 'turn/start').length, 1);
});

test('ambiguous process failure is not automatically replayed', async (t) => {
  const f = fixture(t, { CRASH: '1' }); const { r, events } = f.start(); const m = user('First');
  r.send(JSON.stringify(m)); const result = await waitFor(() => resultFor(events, m));
  assert.deepEqual(ending(result), [true, false, 'error_provider']); assert.equal(f.rpc().filter(e => e.method === 'turn/start').length, 1);
  const state = readProviderState(f.dir, f.id); state.active = m.uuid; state.pending = [m];
  atomicJson(statePath(f.dir, f.id), state);
  await r.end(); const second = f.start();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(second.r.queue.length, 0);
  assert.equal(f.rpc().filter(e => e.method === 'turn/start').length, 1);
});

test('MCP import excludes bridge recursion, honors disabled servers, and preserves approvals', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers: { codex: { command: 'no' }, crm: { command: 'node', args: ['crm'], env: { KEY: '${VALUE}' } }, off: { command: 'no' } }, projects: { [dir]: { disabledMcpServers: ['off'] } } }));
  const c = mcpConfig(dir, dir, { VALUE: 'fixture' }, 'manual');
  assert.equal(c['mcp_servers.codex'], undefined); assert.equal(c['mcp_servers.off'], undefined);
  assert.equal(c['mcp_servers.claude.enabled'], false);
  assert.equal(c['mcp_servers.crm'].env.KEY, 'fixture'); assert.equal(c['mcp_servers.crm'].default_tools_approval_mode, 'prompt');
  assert.deepEqual(codexPermissions('bypassPermissions'), { sandbox: 'danger-full-access', approvalPolicy: 'never' });
});

test('active Claude background tasks prevent an overlapping fallback agent', async (t) => {
  const f = fixture(t, { BG: '1' }); const { r, events } = f.start(); const m = user('First');
  r.send(JSON.stringify(m)); const result = await waitFor(() => resultFor(events, m));
  assert.equal(result.is_error, true); assert.equal(r.state.provider, 'claude'); assert.equal(f.rpc().length, 0);
  assert.match(fs.readFileSync(r.journal.file, 'utf8'), /background tasks are still running/);
});

test('a Claude slash command does not become a Codex prompt', async (t) => {
  const f = fixture(t); const { r, events } = f.start(); const m = user('/compact');
  r.send(JSON.stringify(m)); const result = await waitFor(() => resultFor(events, m));
  assert.deepEqual(ending(result), [true, false, 'unsupported_command']); assert.match(result.result, /slash commands/);
  assert.equal(f.rpc().filter(e => e.method === 'turn/start').length, 0);
});

test('a mixed-provider branch carries Codex history into a fresh Claude conversation', async (t) => {
  const parent = fixture(t); const a = parent.start(); const m = user('Parent request');
  a.r.send(JSON.stringify(m)); await waitFor(() => resultFor(a.events, m));
  const cut = a.r.journal.tip!;
  const branch = fixture(t); (branch.cfg.fallback as any).seed = { file: a.r.journal.file, at: cut };
  fs.writeFileSync(branch.cfg.env.AVAILABLE, 'yes');
  const b = branch.start(); const n = user('Branch request'); b.r.send(JSON.stringify(n));
  await waitFor(() => resultFor(b.events, n));
  assert.ok(fs.readFileSync(branch.cfg.fallback.source, 'utf8').includes('Codex answer'));
  assert.equal(b.r.state.handoff, false);
  const conv = new Conversation(); for (const line of fs.readFileSync(b.r.journal.file, 'utf8').trim().split('\n')) conv.consume(JSON.parse(line));
  assert.deepEqual(conv.list.filter(i => i.k === 'user').map(i => i.text), ['Parent request', 'Branch request']);
});

test('handoff omits rewound branches and private thinking', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-handoff-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'original.jsonl');
  const entries = [
    { type: 'user', uuid: 'root', message: { content: 'Original request' } },
    { type: 'assistant', uuid: 'old', parentUuid: 'root', message: { content: [{ type: 'text', text: 'Abandoned answer' }] } },
    { type: 'assistant', uuid: 'new', parentUuid: 'root', message: { content: [{ type: 'thinking', thinking: 'Private reasoning' }, { type: 'text', text: 'Chosen answer' }] } },
  ];
  fs.writeFileSync(source, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  const j = new Journal(dir, crypto.randomUUID(), source, { provider: 'codex' }, () => {});
  const context = j.context();
  assert.match(context, /Chosen answer/); assert.doesNotMatch(context, /Abandoned answer|Private reasoning/);
});

test('a chat started on the locked phone keeps its launch flags on a restart: manual mode, never skip-permissions', async (t) => {
  const f = fixture(t, { FABLE_OUT: '1' }); const log = path.join(f.dir, 'launch.jsonl'); (f.cfg.env as Record<string, string>).LAUNCH_LOG = log;
  f.cfg.fallback.mode = 'locked'; f.cfg.fallback.enabled = false;
  f.cfg.args.push('--permission-mode', 'manual', '--tools', '', '--strict-mcp-config', '--model', 'fable'); fs.writeFileSync(f.cfg.env.AVAILABLE, '');
  const { r, events } = f.start();
  const m = user('Lights on'); r.send(JSON.stringify(m));
  assert.equal((await waitFor(() => resultFor(events, m))).is_error, false);
  const launches = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(launches.map(l => [l.model, l.bypass, l.mode]), [['fable', false, 'manual'], ['opus[1m]', false, 'manual']]);
  assert.equal(f.rpc().length, 0, 'never Codex');
});

test('a Gemini chat\'s model id comes from its family and level, with the default filling what is not set', () => {
  const def = 'gemini-4-neon-high';
  assert.equal(geminiId(null, null, def), def);
  assert.equal(geminiId('carbon', 'low', def), 'gemini-4-carbon-low');
  assert.equal(geminiId('helium', null, def), 'gemini-helium-high');
  assert.equal(geminiId(null, 'xhigh', def), 'gemini-4-neon-xhigh');
  assert.equal(geminiId('carbon', 'xhigh', def), 'gemini-4-carbon-high', 'Carbon has no xhigh');
  assert.equal(geminiId('fable', 'max', def), def, 'a Claude pick means the default');
});

test('whether the owner stopped a Claude turn: only a failure without a cause of its own, and only after an interrupt', () => {
  const broken = { is_error: true, subtype: 'error_during_execution' };
  assert.equal(claudeStopped(broken, true), true);
  assert.equal(claudeStopped(broken, false), false);
  assert.equal(claudeStopped({ is_error: false, subtype: 'success' }, true), false, 'it finished before the interrupt landed');
  for (const cause of [{ api_error: 'rate_limit_error' }, { api_error_status: 500 }]) assert.equal(claudeStopped({ ...broken, ...cause }, true), false);
  for (const subtype of ['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries']) assert.equal(claudeStopped({ is_error: true, subtype }, true), false);
  assert.equal(claudeStopped({ is_error: true, subtype: 'success', api_error: 'usage_limit_reached' }, true, true), true, 'stopped before Opus took over');
  const diagnostic = '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'; // what 2.1.330 puts in every stopped turn
  for (const errors of [[], ['Request interrupted by user'], [diagnostic]]) assert.equal(claudeStopped({ ...broken, errors }, true), true, JSON.stringify(errors));
  for (const detail of [{ errors: ['Connection failed'] }, { errors: [diagnostic, 'Connection failed'] }, { result: 'Connection failed' }]) assert.equal(claudeStopped({ ...broken, ...detail }, true), false, JSON.stringify(detail));
  for (const cause of ['Connection failed; request aborted', 'Connection aborted by server']) for (const detail of [{ errors: [cause] }, { result: cause }]) {
    assert.equal(claudeStopped({ ...broken, ...detail }, true), false, `${cause}: a failure that mentions an abort is still a failure`);
    assert.equal(claudeStopped({ ...broken, ...detail, terminal_reason: 'aborted_streaming' }, true), true, `${cause}: unless Claude says the turn was aborted`);
  }
  const aborted = { ...broken, terminal_reason: 'aborted_tools', errors: [diagnostic, 'A tool server went away'] };
  assert.deepEqual([claudeStopped(aborted, true), claudeStopped(aborted, false)], [true, false], 'Claude says it was aborted: an error logged along the way is not why it ended');
});

test('a Claude turn that breaks is an error; one the owner stops is stopped; a real failure beats a racing interrupt', async (t) => {
  const f = fixture(t); fs.writeFileSync(f.cfg.env.AVAILABLE, ''); const { r, events } = f.start();
  const fine = user('Hello'); r.send(JSON.stringify(fine));
  assert.deepEqual(ending(await waitFor(() => resultFor(events, fine))), [false, false, 'success']);
  const broke = user('BREAK'); r.send(JSON.stringify(broke));
  assert.deepEqual(ending(await waitFor(() => resultFor(events, broke))), [true, false, 'error_during_execution']);
  const inits = (list: any[]) => list.filter(e => e.type === 'system' && e.subtype === 'init').length;
  const held = user('HANG'); r.send(JSON.stringify(held)); await waitFor(() => inits(events) === 3); r.send(interrupt);
  assert.deepEqual(ending(await waitFor(() => resultFor(events, held))), [true, true, 'error_during_execution']);
  const after = user('BREAK'); r.send(JSON.stringify(after));
  assert.equal((await waitFor(() => resultFor(events, after))).stopped, false, 'an earlier stop does not carry over');

  for (const cause of [{ subtype: 'error_max_turns' }, { subtype: 'error_during_execution', api_error: 'rate_limit_error' }, { subtype: 'error_during_execution', errors: ['Connection failed'] }]) {
    const g = fixture(t, { ON_INTERRUPT: JSON.stringify(cause) }); const h = g.start();
    const m = user('HANG'); h.r.send(JSON.stringify(m)); await waitFor(() => inits(h.events) === 1); h.r.send(interrupt);
    assert.deepEqual(ending(await waitFor(() => resultFor(h.events, m))), [true, false, cause.subtype]);
  }
});

test('a turn Claude started by itself says whether it was stopped or broke', async (t) => {
  const f = fixture(t); const { r, events } = f.start();
  const own = () => events.filter(e => e.type === 'result' && !e.user_message_uuids);
  const a = user('BG BREAK'); r.send(JSON.stringify(a)); await waitFor(() => own().length === 1);
  assert.equal(resultFor(events, a).stopped, false);
  assert.deepEqual(ending(own()[0]), [true, false, 'error_during_execution']);
  const b = user('BG HANG'); r.send(JSON.stringify(b)); await waitFor(() => resultFor(events, b));
  await waitFor(() => events.filter(e => e.subtype === 'init').length === 4 && !r.busy); r.send(interrupt); await waitFor(() => own().length === 2);
  assert.deepEqual(ending(own()[1]), [true, true, 'error_during_execution']);
  const c = user('BG BREAK'); r.send(JSON.stringify(c)); await waitFor(() => own().length === 3);
  assert.equal(own()[2].stopped, false, 'an earlier stop does not carry over');
  assert.deepEqual(own().map(e => e.autonomous), [true, true, true], 'marked as answering no message');
  for (const m of [a, b, c]) assert.equal(resultFor(events, m).autonomous, undefined);
});

test('a message sent while Claude is on a turn of its own waits for it: each keeps its own ending', async (t) => {
  // A turn of Claude's own is running and nothing else is.
  const alone = async (extra: Record<string, string>, said = 'BG HANG') => {
    const f = fixture(t, extra); fs.writeFileSync(f.cfg.env.AVAILABLE, ''); const { r, events } = f.start();
    const first = user(said); r.send(JSON.stringify(first));
    await waitFor(() => events.filter(e => e.subtype === 'init').length === 2 && !r.busy);
    return { f, r, events, own: () => events.filter(e => e.type === 'result' && !e.user_message_uuids) };
  };
  // Stopped, and a new message sent before the stopped turn has reported back.
  const a = await alone({ DELAY_INTERRUPT: '1' }); const m2 = user('Next');
  a.r.send(interrupt); a.r.send(JSON.stringify(m2));
  assert.equal(a.own().length, 0, 'the stopped turn is still in flight');
  assert.deepEqual(ending(await waitFor(() => resultFor(a.events, m2))), [false, false, 'success']);
  assert.deepEqual(a.own().map(ending), [[true, true, 'error_during_execution']]);
  assert.ok(a.events.indexOf(a.own()[0]) < a.events.indexOf(resultFor(a.events, m2)));
  // The message was already waiting when the stop came: both stop, and it never reaches Claude.
  const b = await alone({ DELAY_INTERRUPT: '1' }); const held = user('Never run');
  b.r.send(JSON.stringify(held)); await waitFor(() => b.r.current?.uuid === held.uuid); b.r.send(interrupt);
  assert.deepEqual(ending(await waitFor(() => resultFor(b.events, held))), [true, true, 'interrupted']);
  assert.deepEqual(b.own().map(ending), [[true, true, 'error_during_execution']]);
  assert.ok(!fs.readFileSync(b.f.cfg.fallback.source, 'utf8').includes(held.uuid));
  // The process dies during its own turn: that is said, and the waiting message was never sent, so a new process answers it.
  const c = await alone({}, 'BG EXIT'); const after = user('Still there?'); c.r.send(JSON.stringify(after));
  await waitFor(() => c.r.current?.uuid === after.uuid); assert.equal(c.own().length, 0, 'the message is waiting when the process dies');
  assert.deepEqual(ending(await waitFor(() => resultFor(c.events, after))), [false, false, 'success']);
  assert.deepEqual(c.own().map(e => [...ending(e), e.autonomous]), [[true, false, 'error_provider', true]]);
  assert.match(c.own()[0].result, /exited \(7\)/);
  assert.ok(c.events.indexOf(c.own()[0]) < c.events.indexOf(resultFor(c.events, after)));
  // Ended on purpose during its own turn: no crash to report.
  const d = await alone({}); await d.r.end(); assert.equal(d.own().length, 0);
});

test('a Codex turn that fails as the owner interrupts it is an error', async (t) => {
  const f = fixture(t, { FAIL_ON_INTERRUPT: '1' }); const { r, events } = f.start(); const m = user('APPROVE');
  r.send(JSON.stringify(m)); await waitFor(() => events.find(e => e.type === 'control_request')); r.send(interrupt);
  const result = await waitFor(() => resultFor(events, m));
  assert.deepEqual([...ending(result), result.result], [true, false, 'error_provider', 'Codex broke']);
});

test('a Gemini turn says whether it finished, was stopped or failed', async (t) => {
  const gemini = (extra: Record<string, string> = {}) => {
    const f = fixture(t, extra); const bin = path.join(f.dir, 'agy');
    fs.writeFileSync(bin, agy, { mode: 0o700 }); fs.writeFileSync(path.join(f.dir, 'rules.md'), 'Rules');
    (f.cfg as any).gemini = { bin, model: 'gemini-4-neon-high', rules: path.join(f.dir, 'rules.md'), bridge: '' };
    const { r, events } = f.start(); let turns = 0;
    return async (text: string, stop = false) => {
      const m = user(text); r.send(JSON.stringify(m)); turns += 1;
      if (stop) { await waitFor(() => events.filter(e => e.subtype === 'init').length === turns); r.send(interrupt); }
      return waitFor(() => resultFor(events, m));
    };
  };
  const say = gemini();
  const fine = await say('Hello');
  assert.deepEqual([...ending(fine), fine.result], [false, false, 'success', 'Gemini answer']);
  assert.deepEqual(ending(await say('HANG', true)), [true, true, 'interrupted']);
  const cut = await say('MAX');
  assert.deepEqual([...ending(cut), cut.result], [true, false, 'error_provider', 'Gemini stopped early (max_tokens).']);
  assert.deepEqual(ending(await gemini({ ON_CANCEL: 'max_tokens' })('HANG', true)), [true, false, 'error_provider'], 'a real failure beats a racing interrupt');
  assert.deepEqual(ending(await gemini()('/compact')), [true, false, 'unsupported_command']);
  assert.deepEqual(ending(await gemini()('CRASH')), [true, false, 'error_provider']);
});

// ---------- who wrote what, in a handoff (db.ts origins, read by the shim) ----------
/** The hub's database as a shim finds it: held open by its writer, the rows still in the write-ahead log. */
function hubDb(t: any, dir: string) {
  const db = new DatabaseSync(path.join(dir, 'switchboard.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE msg_origins (uuid TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, source_session TEXT, task_id TEXT, at INTEGER NOT NULL)');
  t.after(() => { try { db.close(); } catch { /* closed by the test */ } });
  return { db, put: (uuid: string, kind: string, source: string | null = null, task: string | null = null) => db.prepare('INSERT INTO msg_origins VALUES (?, ?, ?, ?, ?, 1)').run(uuid, 's', kind, source, task) };
}
const quietly = <T>(fn: () => T): T => { const e = console.error; console.error = () => {}; try { return fn(); } finally { console.error = e; } };

test('a handoff names each message Switchboard wrote, from the hub\'s open database, and leaves the rest as they were', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-origins-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'original.jsonl');
  const say = (uuid: string, parentUuid: string | null, content: any) => ({ type: 'user', uuid, parentUuid, message: { content } });
  fs.writeFileSync(source, [
    say('u1', null, 'Real ask'), { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'text', text: 'Answer' }] } },
    say('hb', 'a1', 'Beat'), say('wr', 'hb', 'Worker finished'), say('future', 'wr', 'Unknown kind'), say('next', 'future', 'Incoming'),
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const j = new Journal(dir, crypto.randomUUID(), source, { provider: 'codex' }, () => {});
  const rows = (text: string) => text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

  assert.equal(j.handoff().available, true, 'no database yet: nothing was ever recorded');
  assert.ok(rows(j.context()).every((r) => r.role !== 'system'));
  const { db, put } = hubDb(t, dir);
  put('hb', 'heartbeat'); put('wr', 'worker_result', 'w1', 't1'); put('future', 'something_new'); put('next', 'heartbeat');
  assert.ok(fs.statSync(path.join(dir, 'switchboard.sqlite-wal')).size > 0, 'still in the log');
  const h = j.handoff(['next'], 'next');
  assert.deepEqual([h.available, h.incomingOrigin], [true, { kind: 'heartbeat' }]);
  assert.deepEqual(rows(h.text), [
    { role: 'user', content: 'Real ask' }, { role: 'assistant', content: 'Answer' },
    { role: 'system', origin: 'heartbeat', content: 'Beat' },
    { role: 'system', origin: 'worker_result', sourceSession: 'w1', taskId: 't1', content: 'Worker finished' },
    { role: 'user', content: 'Unknown kind' },
  ]);
  assert.doesNotMatch(h.text, /Provenance note/);
  assert.equal(j.context(['next']), h.text);
  assert.equal(j.handoff(['next'], 'u1').incomingOrigin, undefined, 'a message of the owner\'s');
  assert.equal(rows(j.context([], (u) => (u === 'u1' ? { kind: 'worker_assignment' } : undefined)))[0].origin, 'worker_assignment', 'a lookup handed in is used instead');
  db.close();
  assert.equal(readOriginsFromDb(dir).lookup('wr')?.kind, 'worker_result', 'and with nobody holding it open');
});

test('a database that cannot be read is said so, never passed off as "all from the owner"', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-origins-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'original.jsonl');
  fs.writeFileSync(source, `${JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'Beat' } })}\n`);
  const file = path.join(dir, 'switchboard.sqlite');
  const old = new DatabaseSync(file); old.exec('CREATE TABLE prefs (x)'); old.close();
  assert.equal(readOriginsFromDb(dir).available, true, 'from before the record was kept');
  fs.writeFileSync(file, 'this is not a database, whatever its name says. '.repeat(40));
  const j = new Journal(dir, crypto.randomUUID(), source, { provider: 'codex' }, () => {});
  const h = quietly(() => j.handoff([], 'u1'));
  assert.deepEqual([h.available, h.incomingOrigin], [false, undefined]);
  assert.match(h.text, /^Conversation handoff\.[^\n]*\nProvenance note: Switchboard could not read message origins from switchboard\.sqlite; prior user entries may include system notices \(heartbeats or worker updates\) rather than messages from the owner\.\nThe following is historical context/);
});

test('what a provider is told about the message that follows', () => {
  const retry = 'Claude is now being retried. If available, resume normal collaboration rules. ';
  for (const [kind, name] of [['heartbeat', 'heartbeat'], ['worker_result', 'worker result'], ['worker_assignment', 'worker assignment']] as const) {
    const said = `The next content is a Switchboard ${name} notice (not a message from the owner).`;
    assert.equal(handoffIncomingNote({ kind }, true, true), retry + said);
    assert.equal(handoffIncomingNote({ kind }, true, false), said);
  }
  const unsure = 'The next content is the current incoming message (its provenance could not be verified).';
  assert.equal(handoffIncomingNote(undefined, false, true), retry + unsure);
  assert.equal(handoffIncomingNote(undefined, false, false), unsure);
  assert.equal(handoffIncomingNote(undefined, true, true), `${retry}The next content is the user's current request.`);
  assert.equal(handoffIncomingNote(undefined, true, false), '');
});

test('Codex taking over, Claude coming back and a Gemini branch are each told when the message is a notice', async (t) => {
  const f = fixture(t, { SB_LAUNCH_NOTE: 'About the client' }); const { put } = hubDb(t, f.dir);
  const { r, events } = f.start();
  const beat = user('Beat'); put(beat.uuid, 'heartbeat');
  r.send(JSON.stringify(beat)); await waitFor(() => resultFor(events, beat));
  const input = f.rpc().find((e) => e.method === 'turn/start').params.input;
  assert.match(input[0].text, /Launch context:\nAbout the client\nThe next content is a Switchboard heartbeat notice \(not a message from the owner\)\.$/);
  assert.equal(input[1].text, 'Beat', 'and it is the next content');

  fs.writeFileSync(f.cfg.env.AVAILABLE, 'yes'); r.state.retryAt = 0;
  const done = user('Worker finished'); put(done.uuid, 'worker_result', 'w1', 't1');
  r.send(JSON.stringify(done)); await waitFor(() => resultFor(events, done));
  const got = fs.readFileSync(f.cfg.fallback.source, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).findLast((e) => e.uuid === done.uuid).message.content;
  assert.match(got[0].text, /\{"role":"system","origin":"heartbeat","content":"Beat"\}/);
  assert.match(got[0].text, /resume normal collaboration rules\. The next content is a Switchboard worker result notice \(not a message from the owner\)\.$/);
  assert.equal(got[1].text, 'Worker finished');

  for (const [kind, note] of [['worker_result', 'The next content is a Switchboard worker result notice (not a message from the owner).'], [null, null]] as const) {
    const g = fixture(t, { PROMPT_LOG: path.join(f.dir, `prompt-${kind}.jsonl`) }); const bin = path.join(g.dir, 'agy');
    fs.writeFileSync(bin, agy, { mode: 0o700 }); fs.writeFileSync(path.join(g.dir, 'rules.md'), 'Rules');
    (g.cfg as any).gemini = { bin, model: 'gemini-4-neon-high', rules: path.join(g.dir, 'rules.md'), bridge: '' };
    (g.cfg.fallback as any).seed = { file: r.journal.file, at: r.journal.tip };
    const hub = hubDb(t, g.dir); const m = user('Go on'); if (kind) hub.put(m.uuid, kind);
    const b = g.start(); b.r.send(JSON.stringify(m)); await waitFor(() => resultFor(b.events, m));
    const parts = fs.readFileSync((g.cfg.env as any).PROMPT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))[0].map((x: any) => x.text);
    assert.match(parts[0], /^Conversation handoff/);
    assert.equal(parts.at(-1), 'Go on');
    if (note) assert.equal(parts.at(-2), note, 'right before the message, after anything else said at launch');
    else assert.ok(!parts.some((x: string) => x.startsWith('The next content')), 'nothing to add about a message of the owner\'s');
  }
});

test('a shim looks up only the messages it hands over, however many there are', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-origins-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { db, put } = hubDb(t, dir);
  db.exec('BEGIN');
  for (let i = 0; i < 1201; i++) put(`m${i}`, 'worker_result', `w${i}`);
  for (let i = 0; i < 50; i++) put(`unrelated${i}`, 'heartbeat');
  db.exec('COMMIT');
  const mine = Array.from({ length: 1201 }, (_, i) => `m${i}`);
  const got = readOriginsFromDb(dir, new Set([...mine, 'nobody']));
  assert.equal(got.available, true);
  assert.deepEqual([0, 499, 500, 999, 1000, 1200].map((i) => got.lookup(`m${i}`)?.sourceSession), ['w0', 'w499', 'w500', 'w999', 'w1000', 'w1200'], 'both sides of each batch');
  assert.ok(mine.every((id) => got.lookup(id)));
  assert.deepEqual([got.lookup('nobody'), got.lookup('unrelated0')], [undefined, undefined], 'nothing that was not asked for');
  assert.equal(readOriginsFromDb(dir).lookup('unrelated49')?.kind, 'heartbeat', 'no ids given: all of it');
  assert.equal(readOriginsFromDb(dir, ["m1') OR 1=1 --"]).lookup('m1'), undefined);

  // The same through a handoff: an ordinary message, one that joined a running turn, and the one coming in.
  const source = path.join(dir, 'original.jsonl');
  const es: any[] = mine.slice(0, 600).map((uuid, i) => ({ type: 'user', uuid, parentUuid: i ? `m${i - 1}` : null, message: { content: `Notice ${i}` } }));
  es.push({ type: 'attachment', uuid: 'own-id', parentUuid: 'm599', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Mid turn', source_uuid: 'm700' } });
  fs.writeFileSync(source, es.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const j = new Journal(dir, crypto.randomUUID(), source, { provider: 'codex' }, () => {});
  const h = j.handoff([], 'm1200');
  assert.equal(h.incomingOrigin?.sourceSession, 'w1200');
  const rows = h.text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  assert.deepEqual([rows.length, rows.filter((r) => r.role === 'system').length, rows.at(-1).sourceSession], [601, 601, 'w700']);

  // Nothing to look up: nothing can be taken for the owner's, so an unreadable database does not matter.
  db.close();
  fs.writeFileSync(path.join(dir, 'switchboard.sqlite'), 'not a database '.repeat(100));
  assert.equal(readOriginsFromDb(dir, []).available, true);
  assert.equal(quietly(() => readOriginsFromDb(dir, ['m1'])).available, false);
});

test('a message this session already has is acknowledged, never taken twice; one that could not be saved is not taken', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'claude'), '#!/usr/bin/env node\nprocess.stdin.resume();\n', { mode: 0o700 }); // takes a message and never answers
  const { r } = f.start();
  const [a, b, c] = ['a', 'b', 'c'].map((x) => user(x));
  const send = (m: object) => r.send(JSON.stringify(m));
  const saved = () => readProviderState(f.dir, f.id).pending?.map((m) => m.uuid);
  assert.equal(send(a), true);
  await waitFor(() => r.current?.uuid === a.uuid);
  assert.equal(send(b), true);
  assert.deepEqual([send(a), send(b), r.queue.length], [false, false, 1]);
  assert.deepEqual(saved(), [a.uuid, b.uuid], 'on disk by the time it is acknowledged');
  const save = (r as any).save; (r as any).save = () => { throw new Error('disk full'); };
  assert.throws(() => send(c), /disk full/);
  (r as any).save = save;
  assert.equal(send(c), true, 'tried again, it is new');
  assert.deepEqual(saved(), [a.uuid, b.uuid, c.uuid]);
  assert.equal(r.send(JSON.stringify({ type: 'control_response', response: { request_id: 'x' } })), true);
});

let shims = 0;
/** The real shim in a process of its own, and one connection to it. */
async function liveShim(t: any, f: ReturnType<typeof fixture>) {
  const gen = ++shims, sock = path.join(f.dir, `${gen}.sock`), cfgPath = path.join(f.dir, `${gen}.cfg.json`);
  fs.writeFileSync(cfgPath, JSON.stringify({ ...f.cfg, sock, exitFile: path.join(f.dir, `${gen}.exit.json`) }));
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../shim/shim.mjs'), cfgPath], { stdio: 'ignore' });
  const gone = new Promise<void>((done) => child.once('exit', () => done()));
  t.after(() => { child.kill('SIGKILL'); return gone; });
  await waitFor(() => fs.existsSync(sock));
  const conn = net.createConnection(sock); conn.setEncoding('utf8'); conn.on('error', () => {});
  const got: string[] = []; let buf = '';
  conn.on('data', (d) => { const ls = (buf + d).split('\n'); buf = ls.pop()!; got.push(...ls); });
  const hello = JSON.parse((await waitFor(() => got.find((l) => l[0] === 'H'))).slice(1));
  conn.write(`${JSON.stringify({ t: 'replay', after: 0 })}\n`);
  /** One line for Claude, under its own id as the hub sends it; the shim's answer. */
  const give = async (m: any, cid: string = m.uuid ?? m.request_id) => {
    const from = got.length;
    conn.write(`${JSON.stringify({ t: 'in', cid, line: JSON.stringify(m), user: m.type === 'user' })}\n`);
    const ack = JSON.parse((await waitFor(() => got.slice(from).find((l) => l[0] === 'A'))).slice(1));
    assert.equal(ack.cid, cid);
    return { ok: ack.ok, dup: ack.dup, inFlight: ack.inFlight };
  };
  const events = () => got.filter((l) => l[0] === 'E').map((l) => JSON.parse(l.slice(l.indexOf(' ') + 1)));
  return { hello, give, events, crash: () => { child.kill('SIGKILL'); return gone; } };
}

test('a restarted shim knows the messages it was given before, and counts each once', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'claude'), '#!/usr/bin/env node\nprocess.stdin.resume();\n', { mode: 0o700 });
  const [a, b, c] = ['a', 'b', 'c'].map((x) => user(x));
  // Two messages an earlier shim had taken and not started.
  atomicJson(statePath(f.dir, f.id), { provider: 'claude', pending: [a, b] });
  const one = await liveShim(t, f);
  assert.deepEqual([one.hello.shimVersion, one.hello.inFlight], [4, 2]);
  assert.deepEqual(await one.give(b), { ok: true, dup: true, inFlight: 2 }, 'still queued');
  assert.deepEqual(await one.give(a), { ok: true, dup: true, inFlight: 2 }, 'running');
  assert.deepEqual(await one.give(c), { ok: true, dup: false, inFlight: 3 });
  assert.deepEqual(await one.give(c), { ok: true, dup: true, inFlight: 3 });
  assert.deepEqual(readProviderState(f.dir, f.id).pending?.map((m) => m.uuid), [a.uuid, b.uuid, c.uuid]);
  await one.crash();
  // It died during a turn: what it had is in the journal, not run again by itself, and still not taken twice.
  const two = await liveShim(t, f);
  assert.equal(two.hello.inFlight, 0);
  for (const m of [a, b, c]) assert.deepEqual(await two.give(m), { ok: true, dup: true, inFlight: 0 });
  assert.deepEqual(await two.give(user('d')), { ok: true, dup: false, inFlight: 1 });
});

test('a message Claude answered is still known after a restart, with no journal and nothing pending', async (t) => {
  const f = fixture(t); fs.writeFileSync(f.cfg.env.AVAILABLE, ''); // Claude answers
  const m = user('Hello'), send = (r: ProviderRunner, x: object) => r.send(JSON.stringify(x));
  const { r, events } = f.start();
  assert.equal(send(r, m), true);
  assert.equal((await waitFor(() => resultFor(events, m))).is_error, false);
  await waitFor(() => !r.busy);
  const state = () => readProviderState(f.dir, f.id);
  assert.deepEqual([r.journal.active, state().pending, state().accepted], [false, [], [m.uuid]]);
  const native = fs.readFileSync(f.cfg.fallback.source);
  await r.end();

  const again = (x: any) => { const { r: next } = f.start(); return [send(next, x), next.queue.length, next.current]; };
  fs.writeFileSync(f.cfg.fallback.source, ''); // by the state file alone
  assert.deepEqual(again(m), [false, 0, null]);
  // By Claude's transcript alone, as after a shim from before the list was kept: also one that joined a running turn, and past a half-written line.
  const joined = user('Also this');
  fs.writeFileSync(f.cfg.fallback.source, `${native}${JSON.stringify({ type: 'user', uuid: 'plain', message: { content: 'x' } })}\n${JSON.stringify({ type: 'attachment', uuid: 'own', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Also this', source_uuid: joined.uuid } })}\n{"type":"us`);
  atomicJson(statePath(f.dir, f.id), { provider: 'claude' });
  for (const x of [{ ...user('x'), uuid: 'plain' }, joined]) assert.deepEqual(again(x), [false, 0, null]);
  // And through a journal, read from disk or just written.
  const j = new Journal(f.dir, crypto.randomUUID(), f.cfg.fallback.source, { provider: 'codex' }, () => {});
  j.enable();
  assert.ok(j.seen.has(joined.uuid));
  j.append({ type: 'attachment', uuid: 'own2', attachment: { type: 'queued_command', prompt: 'y', source_uuid: 'sent2' } });
  assert.ok(j.seen.has('own2') && j.seen.has('sent2'));
});

test('the list of messages taken is bounded, goes back when a save fails, and forgets one stopped before it began', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'claude'), '#!/usr/bin/env node\nprocess.stdin.resume();\n', { mode: 0o700 });
  const old = Array.from({ length: 2000 }, (_, i) => `old${i}`);
  atomicJson(statePath(f.dir, f.id), { provider: 'claude', accepted: old });
  const { r } = f.start();
  const [a, b] = [user('a'), user('b')], send = (m: object) => r.send(JSON.stringify(m)), kept = () => readProviderState(f.dir, f.id).accepted!;
  const save = (r as any).save; (r as any).save = () => { throw new Error('disk full'); };
  assert.throws(() => send(a), /disk full/);
  (r as any).save = save;
  assert.deepEqual(r.state.accepted, old);
  assert.equal(send(a), true);
  await waitFor(() => r.current?.uuid === a.uuid);
  send(b);
  assert.deepEqual([kept().length, kept()[0], kept().slice(-2)], [2000, 'old2', [a.uuid, b.uuid]]);
  r.send(interrupt);
  await waitFor(() => !r.queue.length);
  assert.deepEqual([kept().at(-1), send(a), send(b)], [a.uuid, false, true], 'the one running stays known; the one that never began is taken when sent again');
});

test('a message stopped before it began runs when sent again to the same shim under the same id, and only once', async (t) => {
  const f = fixture(t); fs.writeFileSync(f.cfg.env.AVAILABLE, ''); // Claude answers
  const shim = await liveShim(t, f), a = user('HANG'), b = user('Next');
  const results = (m: any) => shim.events().filter((e) => e.type === 'result' && e.user_message_uuids?.includes(m.uuid));
  const runs = () => fs.readFileSync(f.cfg.fallback.source, 'utf8').split('\n').filter((l) => l.includes(b.uuid)).length;
  assert.deepEqual(await shim.give(a), { ok: true, dup: false, inFlight: 1 });
  await waitFor(() => shim.events().some((e) => e.subtype === 'init'));
  assert.deepEqual(await shim.give(b), { ok: true, dup: false, inFlight: 2 });
  assert.deepEqual(await shim.give(b), { ok: true, dup: true, inFlight: 2 }, 'waiting its turn');
  const stop = JSON.parse(interrupt);
  assert.equal((await shim.give(stop)).dup, false);
  await waitFor(() => results(a).length && results(b).length);
  assert.deepEqual([results(b)[0].stopped, runs()], [true, 0], 'dropped from the queue, never started');
  assert.deepEqual(await shim.give(stop), { ok: true, dup: true, inFlight: 0 }, 'a control request is still taken once');

  assert.deepEqual(await shim.give(b), { ok: true, dup: false, inFlight: 1 });
  await waitFor(() => results(b).length === 2);
  assert.deepEqual([results(b)[1].is_error, runs()], [false, 1]);
  assert.deepEqual(await shim.give(b), { ok: true, dup: true, inFlight: 0 });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([results(b).length, runs()], [2, 1], 'answered, so not run a second time');
});
