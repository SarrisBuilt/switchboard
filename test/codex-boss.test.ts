// Codex as the boss of a chat: the runner that drives it (server/provider.ts) and the whole way from a page's message to what
// Codex is told, over the real socket, engine and shim. A Claude chat that Codex only stands in on, its limit being used up,
// stays apart from it everywhere. Only claude, codex and the judge are fake.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { claude as CLAUDE, codex as CODEX, judgeHead } from './provider-fixtures.ts';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cboss-')));
const file = (name: string, body: string, mode = 0o600) => { const f = path.join(dir, name); fs.writeFileSync(f, body, { mode }); return f; };
const RPC = path.join(dir, 'rpc.jsonl'), JUDGED = path.join(dir, 'judged.jsonl');
const codex = file('codex', CODEX, 0o700);
// The judge is Claude here, as in gemini-route.test.ts; a chat on Claude never runs in this file.
const claude = file('claude', `#!${process.execPath}
${judgeHead}const fs = require('node:fs'); const s = fs.readFileSync(0, 'utf8'); const said = s.slice(s.indexOf('MESSAGE TO ROUTE:'));
fs.appendFileSync(${JSON.stringify(JUDGED)}, JSON.stringify(said) + '\\n'); const m = said.match(/RATE (\\w+)\\/(\\w+)/);
answer(m ? JSON.stringify({ model: m[1], effort: m[2], why: 'rated' }) : 'no', !m);`, 0o700);
const policy = file('policy.cjs', `console.log(JSON.stringify({ model: 'haiku', effort: null }));`);
const rules = file('codex-rules.md', 'THE CODEX SHEET'), bridge = file('bridge.mjs', ''), council = file('council.mjs', '');
Object.assign(process.env, {
  SB_NO_DOTENV: '1', HOME: dir, SB_DATA: path.join(dir, 'data'), SB_RUN: path.join(dir, 'run'), SB_LAUNCHER: 'detached', SB_PORT: String(port), SB_CWD: dir, SB_CLAUDE_DIR: path.join(dir, '.claude'), SB_CLAUDE_ARGS: '--model haiku --effort low',
  SB_CLAUDE_BIN: claude, SB_CODEX_BIN: codex, SB_CODEX_MODEL: '', SB_CODEX_RULES: rules, SB_CLAUDE_BRIDGE: bridge, SB_ROUTER_CMD: `${process.execPath} ${policy}`, SB_JUDGE_PROVIDER: '', SB_DEFAULT_BOSS: '', SB_CONTEXT_CMD: '', SB_PUBLIC_ORIGIN: '', SB_POLICY_RESOLVER: '',
  SB_PERSONA_HOOK: '', SB_GOOGLE_CLIENT_SECRET: '', SB_GOOGLE_TOKEN: '', RPC_LOG: RPC, CODEX_API_KEY: 'sk-never',
});
const { ProviderRunner, mcpConfig } = await import('../server/provider.ts');
const { atomicJson, codexModel, codexModelEfforts, isCodexFallback, readProviderState, sessionBoss, statePath, CODEX_MODELS } = await import('../server/provider-state.ts');
const { config } = await import('../server/config.ts');
const { meta, prefs } = await import('../server/db.ts');
const crew = await import('../server/crew.ts');
const { Registry } = await import('../server/registry.ts');
const { Engine, buildClaudeLaunch } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { startServer } = await import('../server/http.ts');
const { HealthBoard, buildHealthSnapshot, nextHealthExpiry } = await import('../server/health.ts');
const { codexRulesMonitor, renderCodexRules, checkCodexRules, writeCodexRules } = await import('../server/gemini-rules.ts');

const waitFor = async <T,>(f: () => T | undefined | false | null, what = 'it'): Promise<T> => {
  for (const end = Date.now() + 15_000; Date.now() < end;) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error(`Timed out waiting for ${what}`);
};
const lines = (f: string): any[] => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// ---------- who the boss is ----------
test('a record says who the boss is: one on Codex that names none is a Claude chat Codex stands in on', () => {
  for (const [st, boss, standIn] of [[{ provider: 'claude' }, 'claude', false], [{ provider: 'gemini' }, 'gemini', false], [{ provider: 'codex' }, 'claude', true], [{ provider: 'codex', retryAt: 1, hadCodex: true }, 'claude', true],
    [{ provider: 'codex', boss: 'claude' }, 'claude', true], [{ provider: 'codex', boss: 'codex' }, 'codex', false], [{ provider: 'codex', boss: 'someone' }, 'claude', true]] as any[]) {
    assert.deepEqual([sessionBoss(st), isCodexFallback(st)], [boss, standIn], JSON.stringify(st));
  }
  assert.deepEqual(codexModelEfforts('gpt-5.5'), ['low', 'medium', 'high', 'xhigh']);
  for (const m of CODEX_MODELS.filter((x) => x !== 'gpt-5.5')) assert.ok(codexModelEfforts(m).includes('max'), m);
  for (const m of [...CODEX_MODELS, 'o4-mini', 'codex-next']) assert.equal(codexModel(m), m);
  for (const m of ['opus', 'fable[1m]', 'gemini-4-neon', 'neon', 'claude-opus-5-6', '--model', 'a b', '', null, 5, 'auto', 'default']) assert.equal(codexModel(m), null, String(m));
});

test('health: only a chat Codex stands in on is a fallback, and only that one has a time to try Claude again', () => {
  const now = Date.now(), s = (id: string, o: object) => ({ id, archived: false, automation: false, status: 'idle', error: null, provider: 'codex', retryAt: null, workerOf: null, ...o }) as any;
  const sessions = [s('own', { boss: 'codex', status: 'busy' }), s('ownRetry', { boss: 'codex', retryAt: now + 9000 }), s('standIn', { boss: 'claude', retryAt: now + 5000 }), s('old', { retryAt: now + 7000 })];
  const snap = buildHealthSnapshot({ entries: {}, effects: [], sessions, heartbeats: [], crashes: [], now });
  assert.deepEqual(snap.problems.map((p) => p.sessionId).sort(), ['old', 'standIn']);
  assert.deepEqual([snap.active.codexFallback, snap.active.busy], [2, 1]);
  assert.equal(nextHealthExpiry({ sessions, heartbeats: [], crashExpiry: null, now }), now + 5000);
  assert.equal(nextHealthExpiry({ sessions: sessions.slice(0, 2), heartbeats: [], crashExpiry: null, now }), null);
});

// ---------- the runner ----------
function fixture(t: any, o: { env?: Record<string, string>; mode?: string; args?: string[]; codex?: object; state?: object } = {}) {
  const at = fs.mkdtempSync(path.join(dir, 'run-')), id = randomUUID(), rpc = path.join(at, 'rpc.jsonl');
  fs.writeFileSync(path.join(at, 'claude'), CLAUDE, { mode: 0o700 });
  fs.writeFileSync(path.join(at, 'codex'), CODEX, { mode: 0o700 });
  const cfg = { id, cwd: at, bin: path.join(at, 'claude'), args: ['-p', '--session-id', id, ...(o.args ?? [])],
    env: { PATH: process.env.PATH!, HOME: at, SOURCE: path.join(at, 'claude.jsonl'), AVAILABLE: path.join(at, 'available'), RPC_LOG: rpc, LAUNCH_LOG: path.join(at, 'claude-ran'), SB_LAUNCH_NOTE: 'THE LAUNCH NOTE', ...o.env } as Record<string, string>,
    fallback: { enabled: false, dataDir: at, source: path.join(at, 'claude.jsonl'), codexBin: '/nonexistent/codex', mode: o.mode ?? 'bypassPermissions' } as any,
    codex: { bin: path.join(at, 'codex'), model: 'gpt-6-astra', rules, bridge, council: { command: process.execPath, args: [council], env: { COUNCIL_DIR: 'x' } }, workspace: [{ name: 'google', command: process.execPath, args: [council], env: {} }], extra: 'THE SETUP', name: 'Codex', ...o.codex } };
  if (o.state) atomicJson(statePath(at, id), o.state);
  const start = () => {
    const r = new ProviderRunner(cfg), events: any[] = [];
    r.on('line', (l) => events.push(JSON.parse(l))); r.on('stderr', () => {}); r.on('exit', () => {});
    t.after(() => r.end()); r.start();
    const send = (text: string) => { const uuid = randomUUID(); r.send(JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } })); return uuid; };
    const result = (uuid: string) => waitFor(() => events.find((e) => e.type === 'result' && e.user_message_uuids?.includes(uuid)), 'the result');
    const control = async (request: object) => { const request_id = randomUUID(); r.send(JSON.stringify({ type: 'control_request', request_id, request })); return (await waitFor(() => events.find((e) => e.type === 'control_response' && e.response.request_id === request_id), 'the reply')).response; };
    return { r, events, send, result, say: (text: string) => result(send(text)), control };
  };
  return { at, id, cfg, start, rpc: (method?: string) => lines(rpc).filter((e) => !method || e.method === method), state: () => readProviderState(at, id), claudeRan: () => fs.existsSync(cfg.env.LAUNCH_LOG) };
}
const texts = (e: any): string[] => e.params.input.map((b: any) => b.text);

test('the runner: a new chat is Codex\'s from its first message, on the sheet, its model and the owner\'s tools; Claude is never started', async (t) => {
  const f = fixture(t, { args: ['--effort', 'high'] }), a = f.start();
  assert.deepEqual([f.state().provider, f.state().boss], ['codex', 'codex'], 'on record before anything is said');
  assert.deepEqual([a.r.info().boss, a.r.info().provider], ['codex', 'codex']);
  const first = await a.say('Hello');
  assert.deepEqual([first.is_error, first.subtype, first.result], [false, 'success', 'Codex answer'], 'the turn ends with its last words, for whoever reads them out');
  const [s] = f.rpc('thread/start'), c = s.params.config;
  assert.deepEqual([s.params.model, s.params.sandbox, s.params.approvalPolicy, s.params.modelProvider, c.model_reasoning_effort], ['gpt-6-astra', 'danger-full-access', 'never', 'openai', 'high']);
  assert.equal(s.params.developerInstructions, 'THE CODEX SHEET\n\nTHE SETUP');
  assert.equal('mcp_servers.claude.enabled' in c, false, 'the way to Claude is open');
  assert.deepEqual([c['mcp_servers.claude'].args, c['mcp_servers.claude'].env, c['mcp_servers.council'].args, c['mcp_servers.google'].args], [[bridge], { CLAUDE_BIN: f.cfg.bin }, [council], [council]]);
  const [one] = f.rpc('turn/start');
  assert.deepEqual([one.params.model, one.params.effort, one.params.approvalPolicy], ['gpt-6-astra', 'high', 'never']);
  assert.deepEqual(texts(one), ['Launch context:\nTHE LAUNCH NOTE', 'Hello'], 'no talk of a handoff: there is nothing to hand over');
  const init = a.events.find((e) => e.subtype === 'init');
  assert.deepEqual([init.provider, init.boss, init.permissionMode, init.model], ['codex', 'codex', 'bypassPermissions', 'gpt-6-astra']);
  await a.say('Again');
  assert.deepEqual(texts(f.rpc('turn/start')[1]), ['Again']);
  assert.ok(a.events.filter((e) => e.subtype === 'provider').every((e) => e.boss === 'codex'));
  assert.equal(f.claudeRan(), false);
});

test('the runner: started again, it goes on in its thread; a thread Codex no longer has is replaced and handed the record', async (t) => {
  const f = fixture(t), a = f.start();
  await a.say('First words'); await a.r.end();
  const b = f.start();
  await b.say('Second'); await b.r.end();
  assert.deepEqual([f.rpc('thread/start').length, f.rpc('thread/resume').map((e) => [e.params.threadId, e.params.model])], [1, [['thread-fixture', 'gpt-6-astra']]]);
  assert.deepEqual(texts(f.rpc('turn/start')[1]), ['Second'], 'no launch note twice');
  f.cfg.env.LOST = 'no rollout found for thread id thread-fixture';
  const c = f.start();
  assert.equal((await c.say('Third')).is_error, false);
  assert.equal(f.rpc('thread/start').length, 2);
  assert.match(texts(f.rpc('turn/start')[2])[0], /^Conversation handoff[\s\S]*First words[\s\S]*Codex answer[\s\S]*Second/);
  assert.equal(f.state().handoff, false);
  await c.r.end();
  f.cfg.env.LOST = 'connection refused';
  const d = await f.start().say('Fourth');
  assert.deepEqual([d.is_error, d.result, f.rpc('thread/start').length], [true, 'connection refused', 2], 'any other failure is a failure');
});

test('the runner: model and effort are kept at once and told with the next turn; back to the default effort means a thread without one', async (t) => {
  const f = fixture(t), a = f.start(), last = () => f.rpc('turn/start').at(-1).params;
  await a.say('One');
  assert.deepEqual([last().model, 'effort' in last()], ['gpt-6-astra', false], 'none picked: Codex\'s own');
  assert.equal((await a.control({ subtype: 'set_model', model: 'gpt-5.6-sol' })).subtype, 'success');
  assert.equal((await a.control({ subtype: 'apply_flag_settings', settings: { effortLevel: 'max' } })).subtype, 'success');
  assert.deepEqual([a.r.info().model, a.r.info().effort, f.state().model], ['gpt-5.6-sol', 'max', 'gpt-5.6-sol'], 'shown before the next message');
  await a.say('Two');
  assert.deepEqual([last().model, last().effort, f.rpc('thread/start').length, f.rpc('thread/resume').length], ['gpt-5.6-sol', 'max', 1, 0], 'in the same process');
  await a.control({ subtype: 'set_model', model: 'gpt-5.5' });
  await a.say('Three');
  assert.deepEqual([last().model, last().effort], ['gpt-5.5', 'xhigh'], 'a level the model does not have becomes its highest');
  await a.control({ subtype: 'set_model' }); await a.control({ subtype: 'apply_flag_settings', settings: { effortLevel: null } });
  await a.say('Four');
  assert.deepEqual([last().model, 'effort' in last(), f.rpc('thread/resume').length, 'model_reasoning_effort' in f.rpc('thread/resume')[0].params.config], ['gpt-6-astra', false, 1, false]);
  assert.match((await a.control({ subtype: 'set_model', model: 'opus' })).error, /not a Codex model/);
  assert.match((await a.control({ subtype: 'something_else' })).error, /does not exist in a Codex chat/);
  assert.match((await a.control({ subtype: 'switchboard_retry_claude' })).error, /Claude does not run this chat/);
  assert.equal((await a.say('/compact')).result, 'Claude slash commands do not exist in a Codex chat. Send a normal message.');
});

test('the runner: permissions change only between replies, and the next one runs in the new sandbox', async (t) => {
  const f = fixture(t), a = f.start();
  await a.say('One');
  const held = a.send('APPROVE'); await waitFor(() => a.events.find((e) => e.type === 'control_request'), 'the question');
  const early = await a.control({ subtype: 'set_permission_mode', mode: 'acceptEdits' });
  assert.deepEqual([early.subtype, early.error, a.r.mode], ['error', 'Wait for the current reply to finish before changing permissions in a Codex chat.', 'bypassPermissions']);
  a.r.send(JSON.stringify({ type: 'control_response', response: { request_id: a.events.find((e) => e.type === 'control_request').request_id, response: { behavior: 'allow' } } }));
  await a.result(held);
  await waitFor(() => !a.r.busy);
  for (const [mode, why] of [['plan', /no plan mode/], ['auto', /does not exist in a Codex chat/], ['locked', /does not exist in a Codex chat/]] as const) assert.match((await a.control({ subtype: 'set_permission_mode', mode })).error, why);
  for (const [mode, sandbox, stored] of [['acceptEdits', 'workspace-write', 'acceptEdits'], ['default', 'read-only', 'manual'], ['bypassPermissions', 'danger-full-access', 'bypassPermissions']] as const) {
    // The message is sent before the answer is in: it must wait for the old process to be gone.
    const done = a.control({ subtype: 'set_permission_mode', mode }), r = await a.say(`Now ${mode}`);
    assert.deepEqual([(await done).subtype, r.is_error, a.r.mode], ['success', false, stored], mode);
    const p = f.rpc('thread/resume').at(-1).params;
    assert.deepEqual([p.sandbox, p.approvalPolicy, f.rpc('turn/start').at(-1).params.approvalPolicy], [sandbox, sandbox === 'danger-full-access' ? 'never' : 'on-request', sandbox === 'danger-full-access' ? 'never' : 'on-request']);
  }
  assert.equal(f.rpc('thread/start').length, 1, 'the same thread throughout');
});

test('the runner: no Claude to go back to, whatever an old record says, and a missing sheet is said', async (t) => {
  const f = fixture(t, { state: { provider: 'codex', boss: 'codex', retryAt: 1, threadId: 'old' }, codex: { rules: path.join(dir, 'gone.md'), extra: '' } }), a = f.start();
  fs.writeFileSync(f.cfg.env.AVAILABLE, '');
  assert.equal((await a.say('Hello')).result, 'Codex answer');
  assert.deepEqual([f.claudeRan(), a.r.provider, f.rpc('thread/resume')[0].params.threadId, f.rpc('thread/resume')[0].params.developerInstructions], [false, 'codex', 'old', '']);
  assert.match(a.events.find((e) => e.subtype === 'notice').content, /Codex's rule sheet could not be read/);
});

test('the runner: signed in with an API key it answers nothing, and on a locked phone it is not even started', async (t) => {
  const f = fixture(t, { env: { AUTH: 'apiKey' } });
  assert.match((await f.start().say('Hello')).result, /ChatGPT subscription login/);
  assert.equal(f.rpc('turn/start').length, 0);
  for (const o of [{ mode: 'locked' }, { codex: { locked: true } }]) {
    const g = fixture(t, o), a = g.start();
    assert.match((await a.say('Lights on')).result, /Codex cannot be held to the locked phone's limits\. Unlock your phone and ask again/);
    assert.deepEqual(g.rpc(), []);
  }
});

test('a Claude chat that Codex stands in on keeps its own way: the notice to Codex, no bridge, back to Claude after the reset', async (t) => {
  const f = fixture(t); delete (f.cfg as any).codex; f.cfg.fallback.enabled = true; f.cfg.fallback.codexBin = path.join(f.at, 'codex'); fs.writeFileSync(f.cfg.env.SOURCE, '');
  const a = f.start(), r = await a.say('Go on');
  assert.deepEqual([r.is_error, r.result, a.r.info().boss, a.r.info().provider, f.state().boss, isCodexFallback(f.state())], [false, 'Codex answer', 'claude', 'codex', undefined, true]);
  const [s] = f.rpc('thread/start');
  assert.match(s.params.developerInstructions, /^You are continuing a chat in Switchboard because Claude hit its Anthropic subscription quota/);
  assert.equal(s.params.config['mcp_servers.claude.enabled'], false);
  assert.deepEqual(Object.keys(f.rpc('turn/start')[0].params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert.match((await a.control({ subtype: 'set_model', model: 'opus' })).error, /managed by Claude/);
  assert.equal((await a.say('/compact')).result, 'Claude slash commands are unavailable during Codex fallback. Send a normal message to continue.');
  fs.writeFileSync(f.cfg.env.AVAILABLE, '');
  assert.equal((await a.control({ subtype: 'switchboard_retry_claude' })).subtype, 'success');
  assert.equal((await a.say('Back')).is_error, false);
  assert.equal(a.r.provider, 'claude');
});

test('the tool servers: as before for a stand-in; for the boss the bridge, the council and Google and Asana, and none set up for Claude twice', () => {
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { codex: { command: 'c' }, claude: { command: 'own' }, google: { command: 'g' }, tasks: { command: 'node', args: ['${D}/asana-mcp.mjs'] }, hue: { command: 'hue', env: { K: '${KEY}' } } } }));
  const old = mcpConfig(home, home, { KEY: 'k', D: '/d' }, 'manual');
  assert.deepEqual(Object.keys(old), ['mcp_servers.claude.enabled', 'mcp_servers.google', 'mcp_servers.tasks', 'mcp_servers.hue']);
  assert.deepEqual(old['mcp_servers.hue'], { enabled: true, startup_timeout_sec: 30, default_tools_approval_mode: 'prompt', command: 'hue', args: [], env: { K: 'k' } });
  const asana = { name: 'asana', command: 'node', args: [council], env: { A: '1' } };
  const own = mcpConfig(home, home, { KEY: 'k', D: '/d' }, 'bypassPermissions', { nativeBoss: true, bridge, claudeBin: '/c', council: { command: 'node', args: [path.join(home, 'gone.mjs')], env: {} }, workspace: [asana] });
  assert.deepEqual(Object.keys(own), ['mcp_servers.hue', 'mcp_servers.claude', 'mcp_servers.asana'], 'a script that is not there is left out');
  assert.deepEqual(own['mcp_servers.claude'], { enabled: true, startup_timeout_sec: 30, default_tools_approval_mode: 'approve', command: process.execPath, args: [bridge], env: { CLAUDE_BIN: '/c' } });
  assert.deepEqual(Object.keys(mcpConfig(home, home, { D: '/d' }, 'manual', { nativeBoss: true, bridge: '' })), ['mcp_servers.hue'], 'no bridge set: whatever Codex has of its own stands');
});

// ---------- the whole way ----------
const sheetOut = path.join(dir, 'sheet.md'), src = path.join(dir, 'src'); fs.mkdirSync(src);
fs.writeFileSync(path.join(src, 'boss.md'), '# Boss'); fs.writeFileSync(path.join(src, 'tools.md'), 'run <switchboard>/x'); fs.writeFileSync(path.join(src, 'CLAUDE.md'), 'Be brief.');
const opts = { here: src, claudeMd: path.join(src, 'CLAUDE.md') }, board = new HealthBoard(), entry = board.claim('codex_rules');
const monitor = codexRulesMonitor(entry, sheetOut, () => meta.get('boss') === 'codex', opts);
const registry = new Registry(), engine = new Engine(registry), catalog = new Catalog(registry, engine);
const server = startServer(catalog, engine, new Ownership(registry, engine), undefined, board, { codexRules: monitor });
if (!server.listening) await once(server, 'listening');
const sockets: WebSocket[] = [];
after(async () => {
  for (const id of [...engine.runtimes.keys()]) await engine.stop(id).catch(() => {});
  for (const ws of sockets) ws.close();
  await server.shutdown(500); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const origin = `http://127.0.0.1:${port}`;
async function page(locked = false) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${locked ? '?locked=1' : ''}`, { origin }); sockets.push(ws);
  const waits = new Map<number, (m: any) => void>(); let rid = 0, hello: any; const turns: any[] = [];
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'hello') hello = m; if (m.t === 'turn') turns.push(m); if (m.t === 'res') waits.get(m.rid)?.(m); });
  await once(ws, 'open'); await waitFor(() => hello, 'hello');
  return { hello: () => hello, turns, ask: (m: object) => new Promise<any>((done) => { waits.set(++rid, done); ws.send(JSON.stringify({ ...m, rid })); }) };
}
const desk = await page();
const turns = () => lines(RPC).filter((e) => e.method === 'turn/start');
/** Sends one message, waits for its turn to end, and gives back what Codex was told with it. */
async function say(id: string, text: string, extra: object = {}) {
  const uuid = randomUUID(), r = await desk.ask({ t: engine.runtimes.has(id) || prefs.get(id) ? 'send' : 'new', id, uuid, text, ...extra });
  assert.equal(r.ok, true, r.error);
  const turn = await waitFor(() => desk.turns.find((x) => x.uuids.includes(uuid)), `the turn for ${text}`);
  await waitFor(() => engine.isSettled(id), 'quiet');
  await catalog.refresh(id);
  return { ...turns().find((e) => e.params.clientUserMessageId === uuid)!.params, turn, reply: r };
}
const row = (id: string) => { const p = prefs.get(id)!; return [p.model, p.effort, p.route_pin]; };
const VOICE = '\n\n(Sent by voice. The first lines of your reply are read aloud.)';

test('a new Codex chat on Auto: the effort follows each message, the model stays, and the page hears its last words', async () => {
  meta.set('boss', 'codex');
  const id = randomUUID(), one = await say(id, 'RATE fable/xhigh plan the launch', { model: 'auto' });
  assert.deepEqual([one.model, one.effort, one.reply.boss, one.turn.text], ['gpt-6-astra', 'xhigh', 'codex', 'Codex answer']);
  assert.deepEqual(row(id), ['gpt-6-astra', 'xhigh', 0]);
  const v = catalog.view(id)!;
  assert.deepEqual([v.boss, v.provider, v.model, v.effort, v.mode, v.autoRoute, v.routeNote], ['codex', 'codex', 'gpt-6-astra', 'xhigh', 'bypassPermissions', true, 'gpt-6-astra · xhigh: rated']);
  const judged = lines(JUDGED).length;
  assert.equal((await say(id, `Codex, turn the lights off.${VOICE}`)).effort, 'low');
  assert.equal(lines(JUDGED).length, judged, 'a small spoken command needs no judge');
  assert.equal((await say(id, 'the judge has no answer to this')).effort, 'high');
  const start = lines(RPC).find((e) => e.method === 'thread/start')!.params;
  assert.equal(start.developerInstructions, 'THE CODEX SHEET');
  assert.ok(start.config['mcp_servers.claude'] && start.config['mcp_servers.council'] && start.config['mcp_servers.google'] && start.config['mcp_servers.asana']);
  assert.equal(lines(RPC).filter((e) => e.method === 'thread/start').length, 1, 'one process through it all');
  assert.equal(fs.existsSync(path.join(config.claudeDir, 'projects')), false, 'no Claude ever ran in it');
});

test('its menu: model, effort and permissions of its own, each refusal in words, and what is picked by hand is held', async () => {
  const id = randomUUID();
  assert.deepEqual((({ model, effort }) => [model, effort])(await say(id, 'Hello', { model: 'gpt-5.6-terra', effort: 'medium', mode: 'acceptEdits' })), ['gpt-5.6-terra', 'medium']);
  assert.deepEqual([...row(id), prefs.get(id)!.perm_mode, catalog.view(id)!.mode], ['gpt-5.6-terra', 'medium', 1, 'acceptEdits', 'acceptEdits']);
  const no = async (m: object, why: RegExp) => { const r = await desk.ask({ id, ...m }); assert.equal(r.ok, false); assert.match(r.error, why); };
  await no({ t: 'model', model: 'opus' }, /Unknown model: opus/);
  await no({ t: 'effort', effort: 'huge' }, /Unknown effort/);
  await no({ t: 'mode', mode: 'plan' }, /Codex has no plan mode/);
  await no({ t: 'mode', mode: 'auto' }, /Auto permissions exist only in a Claude chat/);
  await no({ t: 'mode', mode: 'locked' }, /Only your phone being locked/);
  await no({ t: 'retryClaude' }, /Claude does not run this chat/);
  for (const m of [{ t: 'effort', effort: 'max' }, { t: 'mode', mode: 'manual' }]) assert.equal((await desk.ask({ id, ...m })).ok, true);
  await no({ t: 'model', model: 'gpt-5.5' }, /gpt-5\.5 has no max effort/);
  assert.equal((await desk.ask({ t: 'model', id, model: 'gpt-5.6-luna' })).ok, true);
  const v = catalog.view(id)!;
  assert.deepEqual([v.model, v.effort, v.mode, v.baseMode], ['gpt-5.6-luna', 'max', 'manual', 'manual'], 'shown before it says another word');
  const next = await say(id, 'RATE haiku/low hello again');
  assert.deepEqual([next.model, next.effort, next.approvalPolicy, lines(RPC).findLast((e) => e.method === 'thread/resume')!.params.sandbox], ['gpt-5.6-luna', 'max', 'on-request', 'read-only'], 'held, whatever it would be rated');
  // The same with no process running: kept for the next one.
  await engine.stop(id);
  await no({ t: 'retryClaude' }, /Codex does not stand in for Claude in this chat/);
  for (const m of [{ t: 'model', model: 'default' }, { t: 'effort', effort: 'low' }, { t: 'mode', mode: 'bypassPermissions' }]) assert.equal((await desk.ask({ id, ...m })).ok, true);
  assert.deepEqual([...row(id), prefs.get(id)!.perm_mode, catalog.view(id)!.model], [null, 'low', 1, null, 'gpt-6-astra'], 'and shown as what it will run on');
  const last = await say(id, 'And again');
  assert.deepEqual([last.model, last.effort, last.approvalPolicy], ['gpt-6-astra', 'low', 'never']);
  await desk.ask({ t: 'autoroute', id, on: true });
  assert.equal((await say(id, 'RATE opus/high now this')).effort, 'high', 'auto-pick again once it is switched on');
});

test('a branch of a Codex chat is Codex\'s too, starts from what was said, and is a chat of its own', async () => {
  const id = randomUUID(), newId = randomUUID();
  await say(id, 'Remember the blue door', { model: 'gpt-5.6-sol', effort: 'high' });
  const b = await desk.ask({ t: 'branch', id, newId });
  assert.equal(b.ok, true, b.error);
  assert.deepEqual(readProviderState(config.dataDir, newId), { provider: 'codex', boss: 'codex' });
  const first = await say(newId, 'What did I say?');
  assert.match(first.input[0].text, /^Conversation handoff[\s\S]*Remember the blue door[\s\S]*Codex answer/);
  assert.deepEqual([first.model, first.effort, catalog.view(newId)!.boss], ['gpt-5.6-sol', 'high', 'codex']);
});

test('a setup saved for Codex: checked as Codex\'s, and its instruction goes in after the sheet', async () => {
  const s = crew.setups.save({ name: 'Deep', boss: 'codex', model: 'gpt-5.6-sol', effort: 'max', mode: 'manual', prompt: 'Think twice.' });
  assert.deepEqual([s.boss, s.model, s.effort], ['codex', 'gpt-5.6-sol', 'max']);
  assert.equal(crew.cleanSetup({ name: 'A', boss: 'codex', model: 'auto' }).model, 'auto');
  assert.equal(crew.cleanSetup({ name: 'A', boss: 'someone' }).boss, 'claude');
  for (const [raw, why] of [[{ model: 'opus' }, /Unknown model/], [{ model: '--x' }, /Unknown model/], [{ effort: 'ultra' }, /Unknown effort/], [{ model: 'gpt-5.5', effort: 'max' }, /no max effort/], [{ mode: 'auto' }, /only in a Claude chat/]] as const) assert.throws(() => crew.cleanSetup({ name: 'A', boss: 'codex', ...raw }), why);
  await say(randomUUID(), 'Hello', { model: s.model, effort: s.effort, setupId: s.id });
  assert.equal(lines(RPC).findLast((e) => e.method === 'thread/start')!.params.developerInstructions, `THE CODEX SHEET\n\n${crew.setupNote('Think twice.')}`);
});

test('what a launch hands the shim: Codex\'s side for its own chat, with no fallback and none of Claude\'s flags; nothing of it for a stand-in', () => {
  const launch = (st: object, mode: string | null = null) => { const id = randomUUID(); prefs.set(id, { created_by: 'ui', cwd: dir }); atomicJson(statePath(config.dataDir, id), st); return buildClaudeLaunch(id, { resume: false, cwd: dir, launch: { model: null, effort: null, mode } }, { args: [], env: {} }, {}, { sock: 's', exitFile: 'e' }) as any; };
  const own = launch({ provider: 'codex', boss: 'codex' });
  assert.deepEqual([own.fallback.enabled, own.codex.bin, own.codex.model, own.codex.rules, own.codex.bridge, own.codex.locked, own.codex.name, own.gemini, own.args.includes('haiku')], [false, codex, 'gpt-6-astra', rules, bridge, false, 'Codex', undefined, false]);
  assert.deepEqual([own.codex.workspace.map((w: any) => w.name), !!own.codex.council], [['google', 'asana'], true]);
  const standIn = launch({ provider: 'codex', retryAt: 5 });
  assert.deepEqual([standIn.fallback.enabled, standIn.codex, standIn.args.includes('haiku')], [true, undefined, true]);
  const locked = launch({ provider: 'codex', boss: 'codex' }, 'locked');
  assert.deepEqual([locked.fallback.enabled, locked.fallback.mode, locked.codex.locked, locked.codex.bridge, locked.codex.council, locked.codex.workspace], [false, 'locked', true, '', null, []]);
});

test('the Codex sheet: shown, refreshed and watched like Gemini\'s, and never on a locked phone', async () => {
  meta.set('boss', 'claude');
  monitor.syncRules();
  assert.deepEqual([entry.get()!.state, entry.get()!.detail], ['ready', 'Not written yet. It is needed once Codex runs chats.'], 'Codex may be here only to stand in');
  const post = (b: string) => fetch(`${origin}/api/boss`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ boss: b }) });
  await post('codex');
  assert.deepEqual([entry.get()!.state, entry.get()!.detail], ['error', 'Codex rules file is missing. Refresh to generate it for new Codex chats.']);
  const preview = async (q = '') => { const r = await fetch(`${origin}/api/rules/preview${q}`); return [r.status, await r.json() as any] as const; };
  const [ok, p] = await preview('?boss=codex');
  assert.deepEqual([ok, p.status, p.path, p.liveText, p.sources.length], [200, 'missing', sheetOut, null, 3]);
  assert.match(p.assembledText, new RegExp(`# Boss\n\nrun ${path.resolve(import.meta.dirname, '..')}/x\n\n# The owner's standing rules`));
  assert.equal((await preview())[1].path, config.geminiRules, 'Gemini\'s when it does not say');
  assert.equal((await preview('?boss=gemini'))[1].path, config.geminiRules);
  assert.equal((await preview('?boss=claude'))[0], 400);
  assert.equal((await preview('?boss=codex&locked=1'))[0], 403);
  const r = await desk.ask({ t: 'healthRefreshRules', boss: 'codex' });
  assert.deepEqual([r.ok, r.sum, fs.readFileSync(sheetOut, 'utf8')], [true, renderCodexRules(opts).sum, renderCodexRules(opts).text]);
  assert.equal(entry.get()!.state, 'ready');
  assert.match((await desk.ask({ t: 'healthRefreshRules' })).error, /^Gemini rules refresh is not configured/, 'Gemini\'s when it does not say');
  fs.appendFileSync(opts.claudeMd, ' Really.');
  monitor.syncRules();
  assert.deepEqual([entry.get()!.state, entry.get()!.detail], ['warn', 'Codex rules are older than CLAUDE.md or codex/*.md. Refresh to update new Codex chats.']);
  writeCodexRules(sheetOut, opts);
  assert.equal(checkCodexRules(sheetOut, opts).status, 'current');
  const phone = await page(true);
  assert.match((await phone.ask({ t: 'healthRefreshRules', boss: 'codex' })).error, /Unlock your phone/);
  fs.rmSync(opts.claudeMd); fs.mkdirSync(opts.claudeMd);
  assert.match((await desk.ask({ t: 'healthRefreshRules', boss: 'codex' })).error, /^Codex rules were not refreshed: Codex rules source .* could not be read/);
});

test('a page is told of all three: their names, the switch, and the models Codex takes', async () => {
  meta.set('boss', 'codex');
  const h = (await page()).hello();
  assert.deepEqual([h.boss, h.names.codex, h.codexModels.map((m: any) => m.id), h.codexModels.at(-1).efforts.includes('max')], ['codex', 'Codex', [...CODEX_MODELS], false]);
  assert.equal(h.guide.codexRules.path, rules);
});

test('a locked phone and a Codex chat that is running: refused, and the chat is left as it was', async () => {
  const id = randomUUID();
  await say(id, 'Hello', { model: 'gpt-5.6-sol', effort: 'low' });
  const rt = engine.runtimes.get(id), phone = await page(true), said = turns().length;
  assert.match((await phone.ask({ t: 'send', id, uuid: randomUUID(), text: 'Lights on' })).error, /Codex cannot be held to a locked phone's limits/);
  assert.deepEqual([engine.runtimes.get(id) === rt, turns().length, prefs.get(id)!.archived], [true, said, 0]);
});

test('a locked phone that would reach Codex is refused before anything moves: files stay with the chat they were given to, and nothing is made', async () => {
  const filesDir = path.join(config.dataDir, 'files'), from = randomUUID(), fid = 'AbCdEf012345', kept = path.join(filesDir, from, fid, 'note.txt');
  fs.mkdirSync(path.dirname(kept), { recursive: true }); fs.writeFileSync(kept, 'mine');
  const phone = await page(true), said = turns().length;
  const refused = async (t: string, id: string, why: RegExp, more: object = {}) => {
    const before = [prefs.get(id), fs.existsSync(statePath(config.dataDir, id)) && fs.readFileSync(statePath(config.dataDir, id), 'utf8')];
    const r = await phone.ask({ t, id, uuid: randomUUID(), text: 'Look at this', files: [{ id: fid, sid: from }], ...more });
    assert.equal(r.ok, false); assert.match(r.error, why);
    assert.deepEqual([fs.readFileSync(kept, 'utf8'), fs.existsSync(path.join(filesDir, id))], ['mine', false], 'the file is where it was');
    assert.deepEqual([prefs.get(id), fs.existsSync(statePath(config.dataDir, id)) && fs.readFileSync(statePath(config.dataDir, id), 'utf8')], before, 'and so is all that is kept of the chat');
    return before;
  };
  const NO = /^Codex cannot be held to a locked phone's limits\. Unlock your phone, or switch to Claude or Gemini\.$/;
  meta.set('boss', 'codex');
  assert.deepEqual(await refused('new', randomUUID(), NO), [undefined, false], 'the switch is on Codex');
  meta.set('boss', 'claude');
  assert.deepEqual(await refused('new', randomUUID(), NO, { text: 'Codex, look at this' }), [undefined, false], 'called by its name');
  assert.deepEqual(await refused('new', randomUUID(), NO, { text: `Look at this${VOICE}`, boss: 'codex' }), [undefined, false], 'called by voice');

  const made = (st: object) => { const id = randomUUID(); prefs.set(id, { created_by: 'ui', cwd: dir }); atomicJson(statePath(config.dataDir, id), st); return id; };
  const own = made({ provider: 'codex', boss: 'codex' });
  for (const t of ['send', 'new']) await refused(t, own, NO); // a new chat asked for twice is the chat it became
  for (const st of [{ provider: 'codex', retryAt: Date.now() + 60_000 }, { provider: 'codex' }]) await refused('send', made(st), /^Codex runs this chat until Claude's limit resets/);
  assert.equal(turns().length, said);
});
