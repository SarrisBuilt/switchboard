// Gemini on the locked phone (server/locked-gemini.ts, provider.ts, http.ts): only the locked tool servers, refused at
// every layer, nothing started when a layer is not in place. And the locked phone over the socket: it sees every chat, what
// it sends runs with its limits, and it changes nothing else. The swap of a real process is in lock-swap.test.ts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { lockedAcpServers, isAllowedLockedTool, lockedEagerDisplayName, prepareLockedGeminiEnv, LOCKED_SETTINGS, LOCKED_SERVER_NAME } from '../server/locked-gemini.ts';
import { ProviderRunner, geminiTool } from '../server/provider.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-locked-gemini-'));
// The locked app folder's mcp folder is read-only on purpose; an empty one still goes.
after(() => fs.rmSync(root, { recursive: true, force: true }));
const tmp = (name: string) => fs.mkdtempSync(path.join(root, `${name}-`));
const mode = (p: string) => fs.statSync(p).mode & 0o777;

test('the locked servers: valid names only, ${VAR} filled in, none from a missing or broken file', () => {
  const f = path.join(tmp('mcp'), 'mcp.json');
  fs.writeFileSync(f, JSON.stringify({ mcpServers: {
    hue: { command: '${NODE}', args: ['${DIR:-/opt}/hue.mjs', 7], env: { KEY: '${SECRET}' } },
    music: { type: 'http', url: 'https://${HOST}/mcp', headers: { Authorization: 'Bearer ${SECRET}' } },
    hue_bad: { command: 'x' }, 'bad;rm': { command: 'x' }, '': { command: 'x' }, off: { command: 'x', disabled: true },
    none: {}, empty: { command: '' }, sse: { type: 'sse', url: 'https://x' }, nul: null } }));
  const { servers, allowedNames } = lockedAcpServers(f, { NODE: '/bin/node', SECRET: 's3', HOST: 'h.test' });
  assert.deepEqual(allowedNames, ['hue', 'music']);
  assert.deepEqual(servers, [
    { name: 'hue', command: '/bin/node', args: ['/opt/hue.mjs', '7'], env: [{ name: 'KEY', value: 's3' }] },
    { type: 'http', name: 'music', url: 'https://h.test/mcp', headers: [{ name: 'Authorization', value: 'Bearer s3' }] }]);
  const none = { servers: [], allowedNames: [] };
  assert.deepEqual(lockedAcpServers('', {}), none);
  assert.deepEqual(lockedAcpServers(path.join(root, 'gone.json'), {}), none);
  for (const bad of ['{ not json', 'null', '[]', '{}', '{"mcpServers":null}']) { fs.writeFileSync(f, bad); assert.deepEqual(lockedAcpServers(f, {}), none, bad); }
  for (const n of ['hue', 'a-b', 'X9']) assert.match(n, LOCKED_SERVER_NAME);
  for (const n of ['a_b', 'a b', 'hue\n', '../x', '']) assert.doesNotMatch(n, LOCKED_SERVER_NAME);
});

const ALLOWED = new Set(['hue', 'phone']);
const YES: any[] = [
  { name: 'call_mcp_tool', args: { ServerName: 'hue', ToolName: 'set_light' } }, { name: 'call_mcp_tool', rawInput: { ServerName: 'phone' } },
  { name: 'list_resources', args: { ServerName: 'hue' } }, { name: 'read_resource', args: { ServerName: 'hue' } },
  { name: 'mcp_hue_set_light' }, { name: 'mcp_phone_set_alarms', args: {} }];
const NO: any[] = [
  { name: 'call_mcp_tool', args: { ServerName: 'evil' } }, { name: 'call_mcp_tool' }, { name: 'call_mcp_tool', args: { ServerName: ['hue'] } }, { name: 'read_resource', args: {} },
  ...['mcp_hue-evil_x', 'mcp_evil_hue_x', 'mcp_hue_', 'mcp_hue', 'mcp__hue_x', 'xmcp_hue_x', 'MCP_hue_x', 'mcp_hue_x\nrun_command', 'hue', '',
    'read_file', 'view_file', 'write_file', 'write_to_file', 'run_command', 'search_web', 'read_url_content', 'invoke_subagent', 'run_workflow', 'browser_open'].map((name) => ({ name, args: { ServerName: 'hue' } })),
  {}, null, undefined, 'mcp_hue_x', { name: 7 }];

test('a locked chat may use its own servers, by either of agy\'s two ways of calling one, and nothing else', () => {
  for (const c of YES) assert.equal(isAllowedLockedTool(c, ALLOWED), true, JSON.stringify(c));
  for (const c of NO) assert.equal(isAllowedLockedTool(c, ALLOWED), false, JSON.stringify(c));
  for (const c of [...YES, ...NO]) assert.equal(isAllowedLockedTool(c, new Set()), false, 'no servers: nothing');
});

test('a locked server\'s tool is shown like any other tool; other chats\' tools are named as before', () => {
  assert.equal(lockedEagerDisplayName('mcp_hue_set_light', ALLOWED), 'mcp__hue__set_light');
  assert.equal(lockedEagerDisplayName('mcp_evil_x', ALLOWED), null);
  assert.deepEqual(geminiTool({ name: 'mcp_hue_set_light', rawInput: { on: true } }, ALLOWED), { name: 'mcp__hue__set_light', input: { on: true } });
  assert.deepEqual(geminiTool({ name: 'mcp_hue_set_light', rawInput: {} }), { name: 'mcp_hue_set_light', input: {} });
});

/** A home with the owner's normal agy folder in it, as it must be left. */
function home() {
  const h = tmp('home'), main = path.join(h, '.gemini', 'antigravity-cli');
  fs.mkdirSync(main, { recursive: true });
  for (const f of ['antigravity-oauth-token-unified', 'installation_id', 'jetski_state.pbtxt']) fs.writeFileSync(path.join(main, f), f);
  fs.writeFileSync(path.join(main, 'settings.json'), '{"mine":true}');
  return { h, main, app: path.join(h, '.gemini', 'antigravity-cli-locked') };
}
const gate = (script: string, input: string) => JSON.parse(execFileSync(process.execPath, [script], { input, encoding: 'utf8' }));

test('what a locked start puts on disk: its own settings, a read-only mcp folder, and a gate that answers like the runner', () => {
  const { h, main, app } = home(), dataDir = path.join(tmp('data'), "it's here"); // a path the shell would trip on
  const opts = { home: h, dataDir, nodeBin: process.execPath, allowedNames: [...ALLOWED] };
  const r = prepareLockedGeminiEnv(opts);
  assert.deepEqual(r, { appDataDir: 'antigravity-cli-locked', cwd: path.join(dataDir, 'locked-work'), gateScript: path.join(dataDir, 'locked-work/.agents/locked-gate.mjs') });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, 'settings.json'), 'utf8')), LOCKED_SETTINGS);
  assert.deepEqual(LOCKED_SETTINGS, { permissions: { v2Migrated: true,
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'], ask: ['mcp(*)'] } });
  assert.deepEqual([mode(app), mode(path.join(app, 'settings.json')), mode(path.join(app, 'mcp')), mode(path.dirname(r.gateScript)), mode(r.gateScript), mode(path.join(path.dirname(r.gateScript), 'hooks.json'))],
    [0o700, 0o600, 0o500, 0o700, 0o700, 0o600]);
  assert.equal(fs.readlinkSync(path.join(app, 'installation_id')), path.join(main, 'installation_id'));
  assert.equal(fs.existsSync(path.join(app, 'telemetry_force_disabled')), false, 'no link to what is not there');

  // The hook, run the way agy runs it (sh -c), and the gate against the same lists as the runner's own check.
  const hook = JSON.parse(fs.readFileSync(path.join(path.dirname(r.gateScript), 'hooks.json'), 'utf8'))['locked-gate'].PreToolUse[0];
  assert.deepEqual([hook.matcher, hook.hooks[0].timeout], ['.*', 5]);
  const viaShell = (toolCall: object) => JSON.parse(execFileSync('sh', ['-c', hook.hooks[0].command], { input: JSON.stringify({ toolCall }), encoding: 'utf8' })).decision;
  assert.deepEqual([viaShell({ name: 'mcp_hue_x' }), viaShell({ name: 'run_command' })], ['ask', 'deny']);
  for (const c of YES) assert.deepEqual(gate(r.gateScript, JSON.stringify({ toolCall: c })), { decision: 'ask' }, JSON.stringify(c));
  const denied = { decision: 'deny', reason: 'Phone is locked: only home controls and phone routines are allowed.' };
  for (const c of NO) assert.deepEqual(gate(r.gateScript, JSON.stringify({ toolCall: c })), denied, JSON.stringify(c));
  for (const raw of ['', '{', 'null', '[]', '"x"', '{"toolCall":']) assert.deepEqual(gate(r.gateScript, raw), denied, `malformed: ${raw}`);

  // Again, over what an earlier run and agy left behind: loosened settings, tool files, a stale link, a file in a link's place.
  fs.writeFileSync(path.join(app, 'settings.json'), '{"permissions":{"allow":["command(*)"]}}');
  fs.chmodSync(path.join(app, 'mcp'), 0o700); fs.mkdirSync(path.join(app, 'mcp', 'hue')); fs.writeFileSync(path.join(app, 'mcp', 'hue', 'x.json'), '{}');
  fs.rmSync(path.join(app, 'installation_id')); fs.symlinkSync('/nonexistent', path.join(app, 'installation_id'));
  fs.rmSync(path.join(app, 'jetski_state.pbtxt')); fs.writeFileSync(path.join(app, 'jetski_state.pbtxt'), 'old copy');
  prepareLockedGeminiEnv({ ...opts, allowedNames: [] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, 'settings.json'), 'utf8')), LOCKED_SETTINGS);
  assert.deepEqual([fs.readdirSync(path.join(app, 'mcp')), mode(path.join(app, 'mcp'))], [[], 0o500]);
  for (const f of ['installation_id', 'jetski_state.pbtxt']) assert.equal(fs.readFileSync(path.join(app, f), 'utf8'), f);
  assert.equal(gate(r.gateScript, JSON.stringify({ toolCall: { name: 'mcp_hue_x' } })).decision, 'deny', 'no servers: the gate lets nothing through');
  assert.equal(fs.readFileSync(path.join(main, 'settings.json'), 'utf8'), '{"mine":true}', 'the normal settings are untouched');
});

test('a locked start is refused when the gate does not run or answer, for a bad server name, or on the normal app folder', () => {
  const { h, main } = home(), dataDir = tmp('data');
  const opts = { home: h, dataDir, nodeBin: process.execPath, allowedNames: ['hue'] };
  const fake = (body: string) => { const f = path.join(tmp('bin'), 'node'); fs.writeFileSync(f, `#!/bin/sh\ncat > /dev/null\n${body}\n`, { mode: 0o755 }); return f; };
  assert.throws(() => prepareLockedGeminiEnv({ ...opts, nodeBin: '/nonexistent/node' }), /tool gate did not run/);
  assert.throws(() => prepareLockedGeminiEnv({ ...opts, nodeBin: fake('exit 1') }), /tool gate did not run/);
  assert.throws(() => prepareLockedGeminiEnv({ ...opts, nodeBin: fake('echo not json') }), /tool gate did not run/);
  assert.throws(() => prepareLockedGeminiEnv({ ...opts, nodeBin: fake(`echo '{"decision":"ask"}'`) }), /answered ask for run_command/);
  assert.throws(() => prepareLockedGeminiEnv({ ...opts, nodeBin: fake(`echo '{"decision":"deny"}'`) }), /answered deny for mcp_hue_test/);
  assert.throws(() => prepareLockedGeminiEnv({ ...opts, allowedNames: ['a_b'] }), /Bad tool server name/);
  for (const appDataDir of ['antigravity-cli', '../x', '']) assert.throws(() => prepareLockedGeminiEnv({ ...opts, appDataDir }), /Bad app folder/);
  assert.equal(fs.readFileSync(path.join(main, 'settings.json'), 'utf8'), '{"mine":true}');
});

// ---------- the runner, over a stand-in for agy ----------
// Logs what it is started with and told; a prompt asks permission for each tool in ASK, then calls one locked tool.
const AGY = String.raw`#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
const log=e=>fs.appendFileSync(process.env.AGY_LOG,JSON.stringify(e)+'\n');
const out=e=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...e})+'\n');
log({argv:process.argv.slice(2),cwd:process.cwd()});
const ask=JSON.parse(process.env.ASK||'[]'); let prompt=null, left=0;
const done=()=>{ const update=(u)=>out({method:'session/update',params:{sessionId:'s1',update:u}});
  update({sessionUpdate:'tool_call',toolCallId:'t1',name:'mcp_hue_set_light',rawInput:{on:true},status:'completed',rawOutput:'ok'});
  update({sessionUpdate:'agent_message_chunk',messageId:'m1',content:{type:'text',text:'Done.'}});
  out({id:prompt,result:{stopReason:'end_turn'}}); };
readline.createInterface({input:process.stdin}).on('line',l=>{ const e=JSON.parse(l); log(e);
  if(!e.method){ if(--left===0) done(); return; }
  if(e.method==='session/new') return out({id:e.id,result:{sessionId:'s1'}});
  if(e.method!=='session/prompt') return out({id:e.id,result:{}});
  prompt=e.id; left=ask.length; if(!left) return done();
  ask.forEach((toolCall,i)=>out({id:'ask'+i,method:'session/request_permission',params:{sessionId:'s1',toolCall}}));
});`;
const waitFor = async <T,>(f: () => T | undefined | false): Promise<T> => {
  for (let i = 0; i < 400; i++) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out');
};
function runner(t: any, over: { locked?: boolean; mode?: string; ask?: object[]; mcp?: string } = {}) {
  const { h, main } = home(), dir = tmp('run'), id = randomUUID(), log = path.join(dir, 'agy.log');
  const file = (name: string, text: string, m = 0o600) => { const f = path.join(dir, name); fs.writeFileSync(f, text, { mode: m }); return f; };
  const cfg = { id, cwd: h, bin: '/bin/false', args: [], env: { PATH: process.env.PATH!, HOME: h, AGY_LOG: log, ASK: JSON.stringify(over.ask ?? []), SB_LAUNCH_NOTE: 'LOCKED NOTE and the routines' },
    fallback: { enabled: false, dataDir: path.join(dir, 'data'), source: path.join(dir, 'none.jsonl'), codexBin: '/bin/false', mode: over.mode ?? 'locked' },
    gemini: { bin: file('agy.mjs', AGY, 0o755), model: 'gemini-4-neon-high', rules: file('rules.md', 'UNLOCKED RULES'), bridge: '', council: null, workspace: [], extra: '',
      ...(over.locked === false ? {} : { locked: true, lockedMcp: over.mcp ?? file('mcp.json', JSON.stringify({ mcpServers: { hue: { command: 'hue' } } })) }) } };
  const start = () => {
    const r = new ProviderRunner(structuredClone(cfg)), events: any[] = [];
    r.on('line', (l) => events.push(JSON.parse(l))); r.on('stderr', () => {}); r.on('exit', () => {});
    t.after(() => r.end()); r.start();
    const say = async (text: string) => { const uuid = randomUUID(); r.send(JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } }));
      return waitFor(() => events.find((e) => e.type === 'result' && e.user_message_uuids?.includes(uuid))); };
    return { r, events, say };
  };
  const told = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { start, told, main, h, dataDir: cfg.fallback.dataDir };
}
const byMethod = (told: any[], m: string) => told.filter((e) => e.method === m);

test('a locked Gemini chat starts agy apart, with the locked servers and note only, and answers every request by the list', async (t) => {
  // bypassPermissions as the stored mode: the locked rule must come before "no limits says yes".
  const f = runner(t, { mode: 'bypassPermissions', ask: [{ name: 'mcp_hue_set_light' }, { name: 'run_command', rawInput: { CommandLine: 'id' } }, { name: 'call_mcp_tool', rawInput: { ServerName: 'hue' } },
    { name: 'call_mcp_tool', rawInput: { ServerName: 'evil' } }, { name: 'search_web' }, { name: 'invoke_subagent' }, {}] });
  const { events, say } = f.start();
  assert.equal((await say('Lights on')).is_error, false);
  const told = f.told();
  const cwd = path.join(f.dataDir, 'locked-work');
  assert.deepEqual(told[0], { argv: ['acp', '--include-default-customizations=false', '--app-data-dir', 'antigravity-cli-locked'], cwd: fs.realpathSync(cwd) });
  const { params } = byMethod(told, 'session/new')[0];
  assert.equal(params.cwd, cwd);
  assert.deepEqual(params.mcpServers, [{ name: 'hue', command: 'hue', args: [], env: [] }]);
  const prompt = params._meta.antigravity.systemPrompt.append;
  assert.match(prompt, /^You are Gemini on the owner's locked phone\..*\n\nLOCKED NOTE and the routines$/s);
  assert.doesNotMatch(JSON.stringify(told), /UNLOCKED RULES/);
  assert.doesNotMatch(JSON.stringify(byMethod(told, 'session/prompt')), /LOCKED NOTE/, 'the note is not said twice');
  assert.deepEqual(byMethod(told, 'session/set_mode').map((e) => e.params.modeId), ['default']);
  assert.deepEqual(told.filter((e) => /^ask/.test(e.id)).map((e) => e.result.outcome.optionId), ['allow', 'deny', 'allow', 'deny', 'deny', 'deny', 'deny']);
  assert.ok(!events.some((e) => e.type === 'control_request'), 'nobody is asked');
  assert.match(fs.readFileSync(path.join(f.dataDir, 'provider', fs.readdirSync(path.join(f.dataDir, 'provider')).find((x) => x.endsWith('.jsonl'))!), 'utf8'), /"mcp__hue__set_light"/, 'the tool shows under its usual name');
  assert.equal(fs.readFileSync(path.join(f.main, 'settings.json'), 'utf8'), '{"mine":true}');
});

test('either sign alone makes the chat a locked one, with no server file no tool at all, and a restart keeps the limits', async (t) => {
  const f = runner(t, { locked: false, mode: 'locked', ask: [{ name: 'mcp_hue_set_light' }] });
  const a = f.start();
  assert.equal((await a.say('Lights on')).is_error, false);
  await a.r.end();
  assert.equal((await f.start().say('Again')).is_error, false);
  const told = f.told();
  assert.ok(told.filter((e) => e.argv).length === 2 && told.filter((e) => e.argv).every((e) => e.argv.includes('antigravity-cli-locked')));
  assert.deepEqual(byMethod(told, 'session/new')[0].params.mcpServers, []);
  assert.match(byMethod(told, 'session/load')[0].params._meta.antigravity.systemPrompt.append, /LOCKED NOTE and the routines$/);
  assert.deepEqual(told.filter((e) => /^ask/.test(e.id)).map((e) => e.result.outcome.optionId), ['deny', 'deny']);
});

test('a locked Gemini chat keeps its mode, and is not started when its limits cannot be put in place', async (t) => {
  const f = runner(t);
  const { r, events, say } = f.start();
  for (const m of ['bypassPermissions', 'acceptEdits', 'plan', 'default']) {
    r.send(JSON.stringify({ type: 'control_request', request_id: m, request: { subtype: 'set_permission_mode', mode: m } }));
    const a = await waitFor(() => events.find((e) => e.type === 'control_response' && e.response.request_id === m));
    assert.deepEqual([a.response.subtype, a.response.error], ['error', 'This chat runs with the locked phone\'s limits until its next message from an unlocked one.']);
  }
  assert.equal(r.mode, 'locked');
  fs.mkdirSync(path.join(f.dataDir, 'locked-work'), { recursive: true });
  fs.writeFileSync(path.join(f.dataDir, 'locked-work', '.agents'), 'in the way');
  assert.equal((await say('Lights on')).is_error, true);
  assert.deepEqual(f.told(), [], 'agy never ran');
});

test('an unlocked Gemini chat starts as before: the owner\'s rules, its own folder, and the no-limits yes', async (t) => {
  const f = runner(t, { locked: false, mode: 'bypassPermissions', ask: [{ name: 'run_command' }] });
  assert.equal((await f.start().say('Hello')).is_error, false);
  const told = f.told();
  assert.deepEqual(told[0], { argv: ['acp'], cwd: fs.realpathSync(f.h) });
  assert.equal(byMethod(told, 'session/new')[0].params._meta.antigravity.systemPrompt.append, 'UNLOCKED RULES');
  assert.match(byMethod(told, 'session/prompt')[0].params.prompt[0].text, /LOCKED NOTE/, 'its launch note goes with the first message');
  assert.equal(told.find((e) => e.id === 'ask0').result.outcome.optionId, 'allow');
  assert.equal(fs.existsSync(path.join(f.h, '.gemini', 'antigravity-cli-locked')), false);
});

// ---------- the locked phone, over the real socket ----------
const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = tmp('hub');
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '', SB_LOCKED_ROUTINES: '/nonexistent' });
const { startServer, LOCKED_NOTE } = await import('../server/http.ts');
const { setups } = await import('../server/crew.ts');
const { meta, prefs } = await import('../server/db.ts');
const { statePath, readProviderState } = await import('../server/provider-state.ts');
const { config } = await import('../server/config.ts');
const { Engine } = await import('../server/engine.ts');
const { Registry } = await import('../server/registry.ts');

const views = new Map<string, object>();
const catalog = Object.assign(new EventEmitter(), {
  list: () => [...views.values()], open() { return null; }, close() {}, conv: async () => null, view: (id: string) => views.get(id) ?? null,
  transcriptPath: () => null, touch() {}, addDir() {}, cutFor: () => null, viewing: () => false,
});
const sends: { id: string; opts: any }[] = [], touched: string[] = [];
const engine = Object.assign(new EventEmitter(), {
  rate: null, runtimes: new Map<string, any>(), lastSlash: [], noteUser(id: string) { touched.push(id); }, isSettled: () => true,
  interrupt: async (id: string) => { touched.push(`interrupt ${id}`); }, stop: async (id: string) => { touched.push(`stop ${id}`); engine.runtimes.delete(id); },
  send: async (id: string, _m: object, opts: any) => { sends.push({ id, opts }); },
});
/** A process at rest, started with the locked phone's limits, without, or by a shim that does not say. */
const idle = (locked: boolean | null) => ({ locked, state: 'running', provider: 'claude', shimVersion: 4, conn: {}, turn: false, inFlight: 0, userCids: new Set(), pending: new Map(), bgTasks: [], acks: new Map(), slash: [] });
const open = new Set<WebSocket>();
let gateHeld: Promise<void> | null = null; // a test holds the session gate by setting this
const own = { exclusive: async (_id: string, fn: () => Promise<unknown>) => { await gateHeld; return fn(); }, takeover: async (id: string) => { touched.push(id); }, openInTerminal: async (id: string) => { touched.push(id); } };

/** A page's socket; `query`: what the phone app's page adds to the address. */
async function connect(query = '') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { origin: `http://127.0.0.1:${port}` });
  open.add(ws);
  const waits = new Map<number, (m: any) => void>();
  let rid = 0;
  const heard: any[] = [];
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); else heard.push(m); });
  await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
  const ask = (m: object) => new Promise<any>((done) => { const r = ++rid; waits.set(r, done); ws.send(JSON.stringify({ ...m, rid: r })); });
  return { ask, heard };
}
/** A page that has said whether its phone is locked, as the phone app's does on every connect. */
async function page(locked: boolean) {
  const p = await connect();
  assert.equal((await p.ask({ t: 'lock', on: locked })).ok, true);
  return p;
}
const spoken = (text: string) => `${text}\n\n(Sent by voice. The first lines of your reply are read aloud.)`;
const STOP = 'Unlock your phone to stop this chat.';

test('socket: the locked phone', async (t) => {
  const server = startServer(catalog as any, engine as any, own as any);
  await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
  t.after(() => { for (const ws of open) ws.terminate(); server.closeAllConnections(); server.close(); });

  await t.test('starts Claude and Gemini chats in either order, by name or by the switch, run locked and never stored so', async () => {
    const p = await page(true), made: [string, string][] = [];
    for (const [master, order] of [['claude', ['gemini', 'claude', null]], ['gemini', ['claude', 'gemini', null]]] as const) {
      meta.set('boss', master);
      for (const boss of order) {
        const id = randomUUID();
        assert.equal((await p.ask({ t: 'sub', id })).ok, true, 'the page opens the chat it is about to start');
        const r = await p.ask({ t: 'new', id, uuid: randomUUID(), text: spoken(`${boss === 'gemini' ? 'Gemini, ' : boss ? 'Claude, ' : ''}lights on`), mode: 'locked', ...(boss ? { boss } : {}) });
        assert.equal(r.ok, true, r.error);
        made.push([id, boss ?? master]);
        assert.equal(sends.at(-1)!.id, id);
        assert.equal(sends.at(-1)!.opts.launch.mode, 'locked');
        assert.match((await sends.at(-1)!.opts.extra()).note, /this turn is limited/);
        assert.equal((await p.ask({ t: 'send', id, uuid: randomUUID(), text: 'and the fan' })).ok, true, 'and goes on in it');
        assert.equal(sends.at(-1)!.opts.launch.mode, 'locked');
      }
    }
    // Read again by a process of its own, as after a restart.
    const again = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      const { prefs } = await import(${JSON.stringify(path.resolve(import.meta.dirname, '../server/db.ts'))});
      const { readProviderState } = await import(${JSON.stringify(path.resolve(import.meta.dirname, '../server/provider-state.ts'))});
      console.log(JSON.stringify(${JSON.stringify(made.map(([id]) => id))}.map((id) => [id, readProviderState(process.env.SB_DATA, id).provider, prefs.get(id).perm_mode])));`], { encoding: 'utf8', env: process.env }).trim().split('\n').at(-1)!);
    assert.deepEqual(again, made.map(([id, boss]) => [id, boss, null]));
  });

  await t.test('a name typed first picks who answers and nothing else: the limits hold, and a chat never changes hands', async () => {
    const p = await page(true);
    for (const [master, name, by] of [['claude', 'Gemini', 'gemini'], ['gemini', 'Claude', 'claude']] as const) {
      meta.set('boss', master);
      const id = randomUUID(), runs = () => readProviderState(process.env.SB_DATA!, id).provider;
      const r = await p.ask({ t: 'new', id, uuid: randomUUID(), text: `${name}, lights on`, mode: 'bypassPermissions', boss: master });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual([runs(), sends.at(-1)!.opts.launch.mode, prefs.get(id)?.perm_mode], [by, 'locked', null]);
      const other = name === 'Claude' ? 'Gemini' : 'Claude';
      assert.equal((await p.ask({ t: 'send', id, uuid: randomUUID(), text: `${other}, and the fan`, boss: master })).ok, true);
      assert.deepEqual([runs(), sends.at(-1)!.opts.launch.mode], [by, 'locked'], 'the other name in a chat that exists');
    }
  });

  await t.test('gets its limits whatever mode its page asks for, with no background, setup or command', async () => {
    const p = await page(true);
    meta.set('boss', 'gemini');
    const setup = setups.save({ name: 'Mine', boss: 'gemini', prompt: 'SETUP WORDS' });
    for (const mode of [undefined, 'bypassPermissions', 'plan']) {
      const id = randomUUID();
      const r = await p.ask({ t: 'new', id, uuid: randomUUID(), text: 'Lights on', contextId: 'client:1', setupId: setup.id, ...(mode ? { mode } : {}) });
      assert.equal(r.ok, true, r.error);
      assert.deepEqual([prefs.get(id)?.perm_mode, prefs.get(id)?.context_id, prefs.get(id)?.setup_prompt], [null, null, null], String(mode));
      assert.equal(sends.at(-1)!.opts.launch.mode, 'locked');
    }
    const id = randomUUID(), n = sends.length;
    assert.match((await p.ask({ t: 'new', id, uuid: randomUUID(), text: '/help' })).error, /Commands are off while your phone is locked/);
    assert.deepEqual([sends.length, prefs.get(id)], [n, undefined], 'and leaves no chat behind');
  });

  await t.test('sees, reads and talks to any chat; what it says there runs locked with none of the chat\'s background', async () => {
    const free = await page(false), p = await page(true);
    meta.set('boss', 'claude');
    const id = randomUUID();
    assert.equal((await free.ask({ t: 'new', id, uuid: randomUUID(), text: 'Work', mode: 'acceptEdits' })).ok, true);
    assert.equal(sends.at(-1)!.opts.launch.mode, 'acceptEdits');
    prefs.set(id, { context_id: 'client:9', context_name: 'Acme', setup_prompt: 'SETUP WORDS', branch_of: randomUUID() });
    const row = JSON.stringify({ ...prefs.get(id), seen_at: 0 });
    for (const m of [{ t: 'sub' }, { t: 'more', before: 9 }, { t: 'seen' }, { t: 'send', uuid: randomUUID(), text: 'Lights on', mode: 'bypassPermissions' }, { t: 'new', uuid: randomUUID(), text: 'And the fan' }]) {
      const r = await p.ask({ ...m, id });
      assert.equal(r.ok, true, `${m.t}: ${r.error}`);
    }
    for (const s of sends.slice(-2)) {
      assert.deepEqual([s.id, s.opts.launch.mode], [id, 'locked']);
      const extra = await s.opts.extra();
      assert.equal(extra.note, LOCKED_NOTE, 'its note and nothing beside it');
      assert.deepEqual(extra.env, {});
    }
    assert.equal(JSON.stringify({ ...prefs.get(id), seen_at: 0 }), row, 'the chat keeps its own settings');
    // From the desk it runs as it did, with its own notes (its background: a command this hub is not given).
    prefs.set(id, { context_id: null });
    assert.equal((await free.ask({ t: 'send', id, uuid: randomUUID(), text: 'x' })).ok, true);
    assert.equal(sends.at(-1)!.opts.launch.mode, 'acceptEdits');
    const { note } = await sends.at(-1)!.opts.extra();
    assert.match(note, /SETUP WORDS/); assert.doesNotMatch(note, /locked/);
  });

  await t.test('changes nothing else, and stops only what runs with its limits', async () => {
    const free = await page(false), p = await page(true), id = randomUUID();
    assert.equal((await free.ask({ t: 'new', id, uuid: randomUUID(), text: 'Work' })).ok, true);
    const outside = randomUUID(); // a terminal's chat: on the list, never started here
    views.set(outside, { id: outside, title: 'Terminal', where: 'terminal', cwd: dir, status: 'idle', provider: 'claude' });
    const row = JSON.stringify(prefs.get(id)), n = sends.length;
    touched.length = 0;
    const privileged: [object, RegExp][] = [[{ t: 'peek' }, /open a worker/], [{ t: 'branch', newId: randomUUID() }, /branch a chat/], [{ t: 'terminal' }, /open a terminal/], [{ t: 'takeover', force: true }, /take over a chat/],
      [{ t: 'takeoverAll' }, /take over chats/], [{ t: 'mode', mode: 'manual' }, /change permissions/], [{ t: 'mode', mode: 'plan' }, /change permissions/], [{ t: 'model', model: 'opus' }, /change the model/], [{ t: 'effort', effort: 'low' }, /change the effort/],
      [{ t: 'autoroute', on: true }, /change auto-pick/], [{ t: 'autocompact', on: false }, /change auto-compact/], [{ t: 'retryClaude' }, /try Claude again/], [{ t: 'respond', requestId: 'q', response: { behavior: 'allow', updatedInput: {} } }, /answer this/],
      [{ t: 'heartbeat' }, /end the heartbeat/], [{ t: 'stopTask', taskId: 'x' }, /stop a task/], [{ t: 'constructor' }, /do that/],
      [{ t: 'healthRetry', kind: 'heartbeat', key: 'x' }, /manage system health/], [{ t: 'healthCancelRetry', key: 'x' }, /manage system health/], [{ t: 'healthRefreshRules' }, /manage system health/]];
    for (const target of [id, outside]) {
      for (const [m, what] of privileged) {
        const r = await p.ask({ ...m, id: target });
        assert.equal(r.ok, false, JSON.stringify(m));
        assert.match(r.error, /^Unlock your phone to /); assert.match(r.error, what);
      }
      assert.match((await p.ask({ t: 'send', id: target, uuid: randomUUID(), text: ' /compact' })).error, /Commands are off/);
    }
    for (const path of ['health', 'rules/preview']) assert.equal((await fetch(`http://127.0.0.1:${port}/api/${path}?locked=1`)).status, 403, path);
    // No process here, one of the desk's, or one that does not say: left alone. One with the phone's limits: his to stop.
    for (const locked of [undefined, false, null]) {
      if (locked !== undefined) engine.runtimes.set(id, idle(locked));
      for (const t of ['interrupt', 'stop']) assert.equal((await p.ask({ t, id })).error, STOP, `${t}, ${locked}`);
    }
    assert.deepEqual([sends.length, touched.filter((x) => / /.test(x)), JSON.stringify(prefs.get(id))], [n, [], row], 'nothing was sent, stopped or changed');
    engine.runtimes.set(id, idle(true));
    for (const t of ['interrupt', 'stop']) assert.equal((await p.ask({ t, id })).ok, true, t);
    assert.ok(touched.includes(`stop ${id}`) && touched.includes(`interrupt ${id}`));
    engine.runtimes.delete(id);
    // Unlocked again, all of it is his as before.
    assert.equal((await p.ask({ t: 'lock', on: false })).ok, true);
    assert.equal((await p.ask({ t: 'mode', id, mode: 'manual' })).ok, true);
    assert.equal(prefs.get(id)?.perm_mode, 'manual');
  });

  await t.test('hears the news of every chat, and gets the limits and health it was not told once unlocked', async () => {
    meta.set('boss', 'claude');
    const free = await page(false), p = await page(true), work = randomUUID();
    assert.equal((await free.ask({ t: 'new', id: work, uuid: randomUUID(), text: 'Work' })).ok, true);
    assert.equal((await p.ask({ t: 'sub', id: work })).ok, true);
    for (const x of [free, p]) x.heard.length = 0;
    catalog.emit('session', work, { id: work, title: 'Work' });
    engine.emit('turn', work, { uuids: [randomUUID()], text: 'Done' });
    engine.emit('notice', work, 'info', 'A word');
    catalog.emit('conv', work, { append: [{ key: 'k', text: 'An item' }] });
    catalog.emit('conv', work, { reset: true });
    engine.emit('overlay', work, { mid: 'm' }); engine.emit('accepted', work, 'u'); engine.emit('interactions', work, [{ requestId: 'q' }]); engine.emit('bg', work, []);
    for (const x of [free, p]) await x.ask({ t: 'unpeek', id: work }); // answered after everything sent before it
    const of = (x: typeof p) => x.heard.filter((m) => m.id === work).map((m) => m.t);
    assert.deepEqual(of(p), ['session', 'turn', 'notice', 'items', 'reset', 'overlay', 'accepted', 'interactions', 'bg']);
    assert.deepEqual(of(free), ['session', 'turn', 'notice'], 'a page that has another chat open hears only the outline');
    assert.ok(!p.heard.some((m) => m.t === 'health' || m.t === 'policy' || m.t === 'guide'));

    p.heard.length = 0;
    await p.ask({ t: 'lock', on: true });
    assert.equal(p.heard.length, 0, 'still locked: nothing');
    await p.ask({ t: 'lock', on: false });
    assert.deepEqual(p.heard.map((m) => m.t), ['lock', 'policy', 'guide', 'sessions', 'health']);
    await p.ask({ t: 'lock', on: false });
    assert.equal(p.heard.length, 5, 'only when it was locked');
  });

  await t.test('is told every chat from the first word when it connects locked, but no health and no limits', async () => {
    const saved = new Map(views);
    views.clear();
    for (const title of ['Work', 'Lights']) { const id = randomUUID(); views.set(id, { id, title }); }
    try {
      const p = await connect('?locked=1'), hello = await waitFor(() => p.heard.find((m) => m.t === 'hello'));
      assert.deepEqual([hello.locked, hello.sessions, hello.health, hello.workerPolicy], [true, [...views.values()], null, null]);
    } finally { views.clear(); for (const [k, v] of saved) views.set(k, v); }
  });

  await t.test('locked while a new chat waits for its background: that chat is not made; sent again it runs locked without it', async () => {
    const flag = path.join(dir, 'asked'), cmd = path.join(dir, 'slow.mjs');
    // Names the background only once the test has locked the phone.
    fs.writeFileSync(cmd, `import fs from 'node:fs'; const f = ${JSON.stringify(flag)};
      if (process.argv[2] === 'list') console.log('{"items":[]}');
      else { fs.writeFileSync(f, ''); while (!fs.existsSync(f + '.go')) await new Promise((r) => setTimeout(r, 10)); console.log('Acme'); }`);
    config.contextCmd = [process.execPath, cmd];
    try {
      const p = await page(false), id = randomUUID(), n = sends.length;
      const asked = p.ask({ t: 'new', id, uuid: randomUUID(), text: 'Work', contextId: 'client:9' });
      await waitFor(() => fs.existsSync(flag));
      assert.equal((await p.ask({ t: 'lock', on: true })).ok, true);
      fs.writeFileSync(`${flag}.go`, '');
      const r = await asked;
      assert.deepEqual([r.ok, r.error], [false, 'Phone locked before this chat started. Send again to start it while locked.']);
      assert.equal(prefs.get(id), undefined, 'no row of any kind');
      assert.equal(sends.length, n);
      assert.equal((await p.ask({ t: 'new', id, uuid: randomUUID(), text: 'Work', contextId: 'client:9' })).ok, true);
      assert.deepEqual([prefs.get(id)?.perm_mode, prefs.get(id)?.context_id, sends.at(-1)!.opts.launch.mode], [null, null, 'locked']);
    } finally { config.contextCmd = []; fs.writeFileSync(`${flag}.go`, ''); }
  });

  await t.test('locked while something waits its turn: a change does not happen, a message runs locked', async () => {
    const p = await page(false), id = randomUUID();
    assert.equal((await p.ask({ t: 'new', id, uuid: randomUUID(), text: 'Work' })).ok, true);
    const row = JSON.stringify(prefs.get(id)), n = sends.length;
    touched.length = 0;
    let release!: () => void;
    gateHeld = new Promise((r) => { release = r; });
    try {
      const changes = [{ t: 'stop' }, { t: 'mode', mode: 'manual' }, { t: 'mode', mode: 'plan' }, { t: 'model', model: 'opus' }, { t: 'effort', effort: 'low' }, { t: 'retryClaude' }].map((m) => p.ask({ id, ...m }));
      const command = p.ask({ t: 'send', id, uuid: randomUUID(), text: '/compact' }), said = p.ask({ t: 'send', id, uuid: randomUUID(), text: 'x' });
      assert.equal((await p.ask({ t: 'lock', on: true })).ok, true); // handled after them: the socket keeps its order
      release();
      for (const r of await Promise.all(changes)) assert.match(r.error, /^Unlock your phone to /);
      assert.match((await command).error, /Commands are off/);
      assert.equal((await said).ok, true);
      assert.deepEqual([touched.filter((x) => x !== id), JSON.stringify({ ...prefs.get(id), seen_at: 0 })], [[], JSON.stringify({ ...JSON.parse(row), seen_at: 0 })], 'nothing stopped or changed');
      assert.deepEqual([sends.length, sends.at(-1)!.opts.launch.mode], [n + 1, 'locked']);
    } finally { gateHeld = null; }
  });

  await t.test('locked or unlocked while the chat\'s process starts, or while the message is on its way there: it never reaches it', async () => {
    const real = new Engine(new Registry()), wrote: any[] = [], stub = engine.send;
    let release!: () => void, starting = false;
    const acks = new Map<string, (ok: boolean) => void>();
    const rt: any = { ...idle(false), conn: { write: (l: string) => { const m = JSON.parse(l); wrote.push(m); queueMicrotask(() => acks.get(m.cid)?.(true)); } }, acks };
    real.start = async (id, opts) => { starting = true; await new Promise<void>((r) => { release = r; }); rt.id = id; rt.locked = opts.launch?.mode === 'locked'; engine.runtimes.set(id, rt); return rt; }; // the real one starts a systemd unit
    engine.send = (...a: any[]) => (real.send as any)(...a);
    try {
      for (const locked of [false, true]) {
        const p = await page(locked), id = randomUUID();
        starting = false;
        const asked = p.ask({ t: 'new', id, uuid: randomUUID(), text: 'Work' });
        await waitFor(() => starting);
        assert.equal((await p.ask({ t: 'lock', on: !locked })).ok, true);
        release();
        const r = await asked;
        assert.deepEqual([r.ok, r.error, wrote.length, rt.userCids.size], [false, 'Phone lock state changed before this message was sent. Send again.', 0, 0]);
        assert.equal(rt.locked, locked, 'it runs the way it was started');
        // The phone as it was, the same send goes through: the stand-in does take messages.
        await p.ask({ t: 'lock', on: locked });
        real.runtimes.set(id, rt);
        const uuid = randomUUID();
        const again = await p.ask({ t: 'send', id, uuid, text: 'Work' });
        assert.equal(again.ok, true, again.error);
        assert.deepEqual(wrote.splice(0).map((m) => m.cid), [uuid]);
        engine.runtimes.delete(id); rt.userCids.clear();
      }
      // Another process took over under the message: also refused at the last moment.
      const p = await page(false), id = randomUUID();
      real.start = async (sid) => { const other = { ...rt, locked: true }; engine.runtimes.set(sid, other); return other; };
      const r = await p.ask({ t: 'new', id, uuid: randomUUID(), text: 'Work' });
      assert.deepEqual([r.ok, r.error, wrote.length], [false, 'Chat runtime lock state changed. Send again.', 0]);
      engine.runtimes.delete(id);
    } finally { engine.send = stub; }
  });

  await t.test('locked during the last of "take over all": it says so instead of what it did', async () => {
    const p = await page(false), saved = new Map(views), take = own.takeover;
    views.clear();
    for (const [title, status] of [['Busy chat', 'busy'], ['Last chat', 'idle']]) { const id = randomUUID(); views.set(id, { id, title, status, where: 'terminal', cwd: dir, bgTasks: 0 }); }
    let release!: () => void, waiting = false;
    const held = new Promise<void>((r) => { release = r; });
    own.takeover = async () => { waiting = true; await held; throw new Error('did not exit'); };
    try {
      const asked = p.ask({ t: 'takeoverAll' });
      await waitFor(() => waiting);
      await p.ask({ t: 'lock', on: true });
      release();
      const r = await asked;
      assert.deepEqual([r.ok, r.error, r.skipped, r.taken], [false, 'Unlock your phone to take over chats.', undefined, undefined]);
    } finally { own.takeover = take; views.clear(); for (const [k, v] of saved) views.set(k, v); }
  });

  await t.test('a process at work is never swapped, either way or when it does not say how it runs', async () => {
    const free = await page(false), p = await page(true), id = randomUUID();
    assert.equal((await free.ask({ t: 'new', id, uuid: randomUUID(), text: 'Work' })).ok, true);
    touched.length = 0;
    const n = sends.length, send = (x: typeof p) => x.ask({ t: 'send', id, uuid: randomUUID(), text: 'x' });
    const busy = [{ turn: true }, { inFlight: 1 }, { userCids: new Set(['u']) }, { conn: null }];
    for (const [x, was] of [[p, false], [free, true], [p, null], [free, null]] as const) {
      for (const at of busy) {
        engine.runtimes.set(id, { ...idle(was), ...at });
        assert.equal((await send(x)).error, 'That chat is busy right now. Wait for the current reply to finish and send again.', `${was} ${Object.keys(at)}`);
      }
      engine.runtimes.set(id, { ...idle(was), bgTasks: [{ task_id: 't' }] });
      assert.match((await send(x)).error, /background tasks running/);
    }
    assert.deepEqual([touched.filter((x) => x.startsWith('stop')), sends.length], [[], n]);
    // The same way round, a message joins the running turn as ever.
    for (const [x, was] of [[p, true], [free, false]] as const) { engine.runtimes.set(id, { ...idle(was), turn: true, inFlight: 1 }); assert.equal((await send(x)).ok, true); }
    // At rest, it makes way: stopped first, then started as the message needs. Claude is told when the limits are gone.
    for (const [x, was, told] of [[p, false, false], [free, true, true], [p, null, false], [free, null, false]] as const) {
      engine.runtimes.set(id, idle(was)); touched.length = 0;
      assert.equal((await send(x)).ok, true);
      assert.deepEqual(touched.filter((y) => y.startsWith('stop')), [`stop ${id}`]);
      assert.equal(sends.at(-1)!.opts.launch.mode, x === p ? 'locked' : null);
      assert.equal(/The phone is now unlocked; full tools are available again\./.test((await sends.at(-1)!.opts.extra()).note ?? ''), told);
    }
  });

  await t.test('a chat Codex runs until the limit resets does not answer the locked phone, since Codex has no such limits', async () => {
    const p = await page(true), id = randomUUID();
    prefs.set(id, { created_by: 'ui', cwd: dir });
    fs.mkdirSync(path.dirname(statePath(dir, id)), { recursive: true });
    fs.writeFileSync(statePath(dir, id), JSON.stringify({ provider: 'codex', retryAt: Date.now() + 60_000 }));
    engine.runtimes.set(id, idle(false)); touched.length = 0;
    assert.match((await p.ask({ t: 'send', id, uuid: randomUUID(), text: 'x' })).error, /^Codex runs this chat until Claude's limit resets/);
    assert.deepEqual(touched.filter((x) => x.startsWith('stop')), [], 'its process is left as it is');
    fs.writeFileSync(statePath(dir, id), JSON.stringify({ provider: 'codex', retryAt: 1 }));
    assert.equal((await p.ask({ t: 'send', id, uuid: randomUUID(), text: 'x' })).ok, true, 'Claude is due to be tried again');
    engine.runtimes.delete(id);
  });

  await t.test('a chat stored as locked from before is an ordinary one: the first unlocked message says so for good', async () => {
    const free = await page(false), p = await page(true), id = randomUUID();
    prefs.set(id, { created_by: 'ui', cwd: dir, perm_mode: 'locked' });
    assert.equal((await p.ask({ t: 'send', id, uuid: randomUUID(), text: 'x' })).ok, true);
    assert.equal((await free.ask({ t: 'terminal', id })).ok, true);
    assert.equal((await free.ask({ t: 'mode', id, mode: 'locked' })).ok, false, 'no chat is put in that mode by hand');
    assert.equal(prefs.get(id)?.perm_mode, 'locked');
    assert.equal((await free.ask({ t: 'send', id, uuid: randomUUID(), text: '/compact' })).ok, true, 'commands work');
    assert.deepEqual([prefs.get(id)?.perm_mode, sends.at(-1)!.opts.launch.mode], [null, null]);
    assert.equal((await free.ask({ t: 'mode', id, mode: 'acceptEdits' })).ok, true);
    assert.equal(prefs.get(id)?.perm_mode, 'acceptEdits');
    // While its last process still has the limits, a mode is kept for the next one and never given to this one.
    let asked = 0; (engine as any).control = async () => { asked++; };
    engine.runtimes.set(id, idle(true));
    assert.equal((await free.ask({ t: 'mode', id, mode: 'manual' })).ok, true);
    assert.match((await free.ask({ t: 'mode', id, mode: 'plan' })).error, /last answered your locked phone/);
    assert.deepEqual([prefs.get(id)?.perm_mode, asked], ['manual', 0]);
    engine.runtimes.delete(id);
  });
});
