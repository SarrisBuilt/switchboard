// One chat, a phone that locks and unlocks: its process is swapped for one with the locked phone's limits and back, and
// the conversation goes with it. End to end over the real socket, gate, engine and shim; only systemd-run, claude and agy are fake.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-swap-'));
const script = (name: string, body: string) => { const f = path.join(dir, name); fs.writeFileSync(f, `#!${process.execPath}\n${body}`, { mode: 0o700 }); return f; };
const LOG = path.join(dir, 'log.jsonl'), SLOW = path.join(dir, 'slow'), GO = path.join(dir, 'go');
fs.mkdirSync(path.join(dir, 'bin'));
// Runs what follows the options, detached, as systemd would; while SLOW is there it does not get to it.
script('bin/systemd-run', `const fs = require('node:fs'), a = process.argv.slice(2), i = a.findIndex((x) => !x.startsWith('--')), slow = ${JSON.stringify(SLOW)};
if (fs.existsSync(slow)) fs.writeFileSync(slow + '.seen', '');
while (fs.existsSync(slow)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
require('node:child_process').spawn(a[i], a.slice(i + 1), { detached: true, stdio: 'ignore' }).unref();`);
const HEAD = `const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const log = (e) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ pid: process.pid, ...e }) + '\\n');
const until = (f, then) => { const t = setInterval(() => { if (fs.existsSync(f)) { clearInterval(t); then(); } }, 10); };
const rl = require('node:readline').createInterface({ input: process.stdin });
`;
// Claude: keeps its transcript, answers each message, and at HANG only once GO is there.
const claude = script('claude.cjs', `${HEAD}
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n'), args = process.argv.slice(2), arg = (n) => args[args.lastIndexOf(n) + 1];
const id = args.includes('--resume') ? arg('--resume') : arg('--session-id');
const file = path.join(process.env.SB_CLAUDE_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
fs.mkdirSync(path.dirname(file), { recursive: true });
const keep = (e) => fs.appendFileSync(file, JSON.stringify({ sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), ...e }) + '\\n');
log({ claude: id, args, note: process.env.SB_LAUNCH_NOTE ?? null });
rl.on('line', (l) => { const e = JSON.parse(l);
  if (e.type === 'control_request') return out({ type: 'control_response', response: { request_id: e.request_id, subtype: 'success', response: {} } });
  if (e.type !== 'user') return;
  const said = e.message.content.at(-1).text; log({ said, id: e.uuid });
  keep(e); out({ type: 'system', subtype: 'init', model: 'claude-x', permissionMode: args.includes('--dangerously-skip-permissions') ? 'bypassPermissions' : 'default' });
  const end = () => { keep({ type: 'assistant', uuid: crypto.randomUUID(), message: { id: crypto.randomUUID(), content: [{ type: 'text', text: 'Re: ' + said }] } }); out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { output_tokens: 1 }, user_message_uuids: [e.uuid] }); };
  if (said === 'HANG') until(${JSON.stringify(GO)}, end); else end(); });`);
// Google's tool: its sessions live in the app folder it is started on, and one of the other folder does not exist for it.
const agy = script('agy.cjs', `${HEAD}
const out = (e) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...e }) + '\\n'), args = process.argv.slice(2);
const at = args.indexOf('--app-data-dir'), app = at < 0 ? 'antigravity-cli' : args[at + 1], store = path.join(process.env.HOME, '.gemini', app, 'sessions');
fs.mkdirSync(store, { recursive: true });
log({ agy: app });
rl.on('line', (l) => { const e = JSON.parse(l), p = e.params ?? {}, reply = (result) => out({ id: e.id, result });
  if (e.method === 'session/new') { const s = crypto.randomUUID(); fs.writeFileSync(path.join(store, s), ''); log({ made: s, app }); return reply({ sessionId: s }); }
  if (e.method === 'session/load') { const why = process.env.LOAD_ERROR || (fs.existsSync(path.join(store, p.sessionId)) ? '' : 'trajectory not found'); log({ load: p.sessionId, app, why }); return why ? out({ id: e.id, error: { code: -32000, message: why } }) : reply({}); }
  if (e.method !== 'session/prompt') return e.id !== undefined && reply({});
  const texts = p.prompt.map((b) => b.text), said = texts.at(-1), update = (u) => out({ method: 'session/update', params: { sessionId: p.sessionId, update: u } });
  log({ said, app, texts, session: p.sessionId });
  if (said === 'CRASH') process.exit(7);
  const id = crypto.randomUUID();
  update({ sessionUpdate: 'tool_call', toolCallId: id, name: 'run_command', rawInput: { CommandLine: 'do ' + said }, status: 'completed', rawOutput: 'did ' + said });
  update({ sessionUpdate: 'agent_message_chunk', messageId: 'm' + id, content: { type: 'text', text: 'Re: ' + said } });
  reply({ stopReason: { CANCEL: 'cancelled', MAX: 'max_tokens' }[said] ?? 'end_turn' }); });`);
const lockedMcp = path.join(dir, 'locked-mcp.json');
fs.writeFileSync(lockedMcp, JSON.stringify({ mcpServers: { hue: { command: 'hue' } } }));
fs.writeFileSync(path.join(dir, 'rules.md'), 'RULES');
// Set before the server modules load: they read the environment once.
Object.assign(process.env, {
  HOME: dir, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SB_DATA: path.join(dir, 'data'), SB_RUN: path.join(dir, 'run'), SB_LAUNCHER: 'systemd', SB_PORT: String(port), SB_CWD: dir, SB_CLAUDE_DIR: path.join(dir, '.claude'),
  SB_CLAUDE_BIN: claude, SB_CLAUDE_ARGS: '', SB_GEMINI_BIN: agy, SB_GEMINI_MODEL: '', SB_GEMINI_RULES: path.join(dir, 'rules.md'), SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '', SB_PUBLIC_ORIGIN: '',
  SB_LOCKED_MCP: lockedMcp, SB_LOCKED_ROUTINES: '/nonexistent',
});
const { config, projectDirFor } = await import('../server/config.ts');
const { meta, prefs } = await import('../server/db.ts');
const crew = await import('../server/crew.ts');
const { Registry } = await import('../server/registry.ts');
const { Engine } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { startServer, LOCKED_NOTE } = await import('../server/http.ts');
const { ProviderRunner } = await import('../server/provider.ts');
const { atomicJson, readProviderState, statePath, journalPath } = await import('../server/provider-state.ts');

const waitFor = async <T,>(f: () => T | undefined | false | null, what = 'it'): Promise<T> => {
  for (const end = Date.now() + 15_000; Date.now() < end;) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error(`Timed out waiting for ${what}`);
};
const log = (): any[] => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** A shim that lives on from before shims said how they run: its hello has no word of it. */
async function oldShim(busy: boolean) {
  const id = randomUUID(); let eof = false;
  prefs.set(id, { created_by: 'ui', cwd: dir });
  const server = net.createServer((c) => {
    c.setEncoding('utf8'); c.on('error', () => {});
    c.write(`H${JSON.stringify({ id, pid: null, seq: 0, minSeq: 1, inFlight: busy ? 1 : 0, turn: busy, bgTasks: [], pending: [], providerFallback: true, shimVersion: 4 })}\n`);
    c.on('data', (d) => { if (String(d).includes('"eof"')) { eof = true; c.write(`X${JSON.stringify({ code: 0, signal: null })}\n`); server.close(); } });
  });
  fs.mkdirSync(config.runDir, { recursive: true, mode: 0o700 });
  await new Promise<void>((r) => server.listen(path.join(config.runDir, `${id}.g1.sock`), r));
  return { id, eof: () => eof };
}
const oldIdle = await oldShim(false), oldBusy = await oldShim(true);

const registry = new Registry(), engine = new Engine(registry), catalog = new Catalog(registry, engine);
await engine.recover();
const server = startServer(catalog, engine, new Ownership(registry, engine));
if (!server.listening) await once(server, 'listening');
const sockets: WebSocket[] = [];
after(async () => {
  fs.rmSync(SLOW, { force: true }); fs.writeFileSync(GO, '');
  for (const id of [...engine.runtimes.keys()]) await engine.stop(id).catch(() => {});
  for (const ws of sockets) ws.close();
  await server.shutdown(500); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
/** A page, its phone locked or not. */
async function page(locked: boolean) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${locked ? '?locked=1' : ''}`, { origin: `http://127.0.0.1:${port}` });
  sockets.push(ws);
  const waits = new Map<number, (m: any) => void>(); let rid = 0;
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); });
  await once(ws, 'open');
  const ask = (m: object) => new Promise<any>((done) => { waits.set(++rid, done); ws.send(JSON.stringify({ ...m, rid })); });
  /** Sent and answered. */
  const say = async (id: string, text: string, t = 'send') => {
    const r = await ask({ t, id, uuid: randomUUID(), text });
    assert.equal(r.ok, true, r.error);
    await waitFor(() => log().some((e) => e.said === text) && engine.isSettled(id), `the answer to ${text}`);
    await catalog.refresh(id);
  };
  return { ask, say };
}
const phone = await page(true), desk = await page(false);
const BUSY = 'That chat is busy right now. Wait for the current reply to finish and send again.';
/** The process that was given these words, as it was started. */
const ran = (text: string) => { const l = log(), pid = l.find((e) => e.said === text)?.pid; return l.find((e) => e.pid === pid && e.claude); };
const isLockedLaunch = (l: any) => l.args.includes('--strict-mcp-config') && l.args[l.args.indexOf('--tools') + 1] === '' && !l.args.some((a: string) => /skip-permissions/.test(a));

test('Claude: unlocked, locked, unlocked in one chat, each in a process of its own that resumes the same conversation', async () => {
  meta.set('boss', 'claude');
  const id = randomUUID();
  await desk.say(id, 'Plan the week', 'new');
  await phone.say(id, 'Lights on');
  assert.deepEqual([engine.runtimes.get(id)!.locked, catalog.view(id)!.mode, catalog.view(id)!.baseMode], [true, 'locked', 'bypassPermissions']);
  await phone.say(id, 'Fan on');
  await desk.say(id, 'Back to the plan');
  const [work, lights, fan, back] = ['Plan the week', 'Lights on', 'Fan on', 'Back to the plan'].map(ran);
  assert.deepEqual([work, lights, back].map((l) => [l.args.includes('--resume'), isLockedLaunch(l)]), [[false, false], [true, true], [true, false]]);
  for (const l of [work, back]) assert.ok(l.args.includes('--dangerously-skip-permissions'));
  assert.equal(fan.pid, lights.pid, 'no swap while the phone stays locked');
  assert.deepEqual([work.note, lights.note], [null, LOCKED_NOTE]);
  assert.equal(back.note, 'The phone is now unlocked; full tools are available again.');
  assert.equal(new Set([work, lights, back].map((l) => l.claude)).size, 1);
  assert.deepEqual([prefs.get(id)!.perm_mode, engine.runtimes.get(id)!.locked, catalog.view(id)!.mode], [null, false, 'bypassPermissions']);
  assert.deepEqual((await catalog.conv(id))!.list.filter((i) => i.k === 'user').map((i) => i.text), ['Plan the week', 'Lights on', 'Fan on', 'Back to the plan']);
});

test('Gemini: each swap starts a session in the other app folder, handed everything said and done so far, in order', async () => {
  meta.set('boss', 'gemini');
  const id = randomUUID(), state = () => readProviderState(config.dataDir, id), prompt = (text: string) => log().find((e) => e.said === text);
  await desk.say(id, 'Plan the month', 'new');
  assert.deepEqual([prompt('Plan the month').app, state().locked], ['antigravity-cli', false]);
  await phone.say(id, 'Kitchen on');
  await phone.say(id, 'Kitchen off');
  await desk.say(id, 'Back to the month');
  const [a, b, c, d] = ['Plan the month', 'Kitchen on', 'Kitchen off', 'Back to the month'].map(prompt);
  assert.deepEqual([b, c, d].map((e) => e.app), ['antigravity-cli-locked', 'antigravity-cli-locked', 'antigravity-cli']);
  assert.deepEqual([b.session === c.session, b.session === a.session, d.session === a.session], [true, false, false]);
  const handed = (e: any) => e.texts.filter((x: string) => x.startsWith('Conversation handoff'));
  assert.deepEqual([a, b, c, d].map((e) => handed(e).length), [0, 1, 0, 1]);
  const rows = (e: any) => handed(e)[0].split('\n').filter((l: string) => l.startsWith('{')).map((l: string) => JSON.parse(l)).filter((r: any) => r.role !== 'info' && r.role !== 'sys')
    .map((r: any) => (r.role === 'tool' ? `${r.name} ${/do [\w ]+/.exec(JSON.stringify(r.input))} = ${r.result}` : `${r.role}: ${r.content}`));
  const turn = (x: string) => [`user: ${x}`, `Bash do ${x} = did ${x}`, `assistant: Re: ${x}`];
  assert.deepEqual(rows(b), turn('Plan the month'), 'the message itself is not in it');
  assert.deepEqual(rows(d), ['Plan the month', 'Kitchen on', 'Kitchen off'].flatMap(turn));
  assert.ok(!log().some((e) => e.load), 'a session of the other folder is never asked for');
  assert.deepEqual([state().locked, state().handoff, state().threadId, prefs.get(id)!.perm_mode], [false, false, d.session, null]);
  // A process that ends and starts again the same way goes on in its own session.
  await engine.stop(id);
  await desk.say(id, 'And the year');
  assert.deepEqual([prompt('And the year').session, handed(prompt('And the year')).length], [d.session, 0]);
});

test('a reply under way is not cut short from the other side, whichever way round', async () => {
  meta.set('boss', 'claude');
  for (const [mine, other, locked] of [[desk, phone, false], [phone, desk, true]] as const) {
    fs.rmSync(GO, { force: true });
    const id = randomUUID(), uuid = randomUUID();
    assert.equal((await mine.ask({ t: 'new', id, uuid, text: 'HANG' })).ok, true);
    await waitFor(() => engine.runtimes.get(id)?.turn, 'the turn');
    const rt = engine.runtimes.get(id);
    assert.equal((await other.ask({ t: 'send', id, uuid: randomUUID(), text: 'Never said' })).error, BUSY);
    if (!locked) for (const t of ['interrupt', 'stop']) assert.equal((await phone.ask({ t, id })).error, 'Unlock your phone to stop this chat.');
    assert.deepEqual([engine.runtimes.get(id) === rt, rt!.turn, rt!.locked], [true, true, locked], 'it goes on');
    fs.writeFileSync(GO, '');
    await waitFor(() => engine.isSettled(id));
    await catalog.refresh(id);
    assert.ok((await catalog.conv(id))!.list.some((i) => i.k === 'text' && i.text === 'Re: HANG'));
    await other.say(id, `After the wait ${locked}`);
    assert.equal(isLockedLaunch(ran(`After the wait ${locked}`)), !locked);
  }
  assert.ok(!log().some((e) => e.said === 'Never said'));
});

test('a locked phone and an unlocked desk talking into one chat at once: each message runs under its own side\'s rules, once', async () => {
  meta.set('boss', 'claude');
  const id = randomUUID();
  await desk.say(id, 'Start', 'new');
  const words = (who: string) => [1, 2, 3].map((n) => `${who} ${n}`);
  let refused = 0;
  const all = (p: typeof desk, who: string) => Promise.all(words(who).map(async (text) => {
    const uuid = randomUUID(); // the same id each time, as the page sends a refused message again
    for (;;) {
      const r = await p.ask({ t: 'send', id, uuid, text });
      if (r.ok) return;
      assert.equal(r.error, BUSY); refused++;
      await new Promise((f) => setTimeout(f, 20));
    }
  }));
  await Promise.all([all(phone, 'phone'), all(desk, 'desk')]);
  await waitFor(() => engine.isSettled(id));
  for (const who of ['phone', 'desk']) for (const text of words(who)) {
    assert.equal(log().filter((e) => e.said === text).length, 1, text);
    assert.equal(isLockedLaunch(ran(text)), who === 'phone', text);
  }
  assert.ok(log().filter((e) => e.claude === id).length >= 2, `it was swapped (${refused} refused while busy)`);
});

test('the phone locks while the process is slow to start: the message never reaches it, and goes out locked when sent again', async () => {
  meta.set('boss', 'claude');
  const p = await page(false), id = randomUUID(), uuid = randomUUID(), m = { t: 'new', id, uuid, text: 'My secret plan' };
  fs.writeFileSync(SLOW, '');
  const asked = p.ask(m);
  await waitFor(() => fs.existsSync(`${SLOW}.seen`), 'the start');
  assert.equal((await p.ask({ t: 'lock', on: true })).ok, true);
  fs.rmSync(SLOW);
  assert.equal((await asked).error, 'Phone lock state changed before this message was sent. Send again.');
  assert.equal(engine.runtimes.get(id)!.locked, false);
  await waitFor(() => log().some((e) => e.claude === id));
  assert.ok(!log().some((e) => e.said === m.text));
  assert.equal((await p.ask(m)).ok, true);
  await waitFor(() => log().some((e) => e.said === m.text));
  assert.deepEqual([isLockedLaunch(ran(m.text)), log().filter((e) => e.said === m.text).length], [true, 1]);
});

test('a process from before shims said how they run is taken for neither: replaced when idle, left alone at work', async () => {
  assert.deepEqual([oldIdle, oldBusy].map((s) => engine.runtimes.get(s.id)?.locked), [null, null]);
  for (const p of [phone, desk]) assert.equal((await p.ask({ t: 'send', id: oldBusy.id, uuid: randomUUID(), text: 'x' })).error, BUSY);
  assert.equal((await phone.ask({ t: 'stop', id: oldBusy.id })).error, 'Unlock your phone to stop this chat.');
  assert.deepEqual([oldBusy.eof(), engine.runtimes.get(oldBusy.id)?.turn], [false, true]);
  await phone.say(oldIdle.id, 'Hall light on');
  assert.deepEqual([oldIdle.eof(), engine.runtimes.get(oldIdle.id)?.locked, isLockedLaunch(ran('Hall light on'))], [true, true, true]);
});

test('what the hub sends by itself, a worker\'s report, runs unlocked also into a chat that last answered the locked phone', async () => {
  meta.set('boss', 'claude');
  const id = randomUUID(), worker = randomUUID(), uuid = randomUUID();
  await phone.say(id, 'Desk lamp on', 'new');
  assert.equal(engine.runtimes.get(id)!.locked, true);
  prefs.set(worker, { created_by: 'ui', cwd: dir, worker_of: id });
  crew.dues.add({ worker, parent: id, uuid, at: Date.now() });
  engine.emit('turn', worker, { uuids: [uuid], text: 'Parser fixed.' });
  const got = await waitFor(() => log().find((e) => /Parser fixed\./.test(e.said ?? '')), 'the report');
  assert.equal(isLockedLaunch(ran(got.said)), false);
  assert.equal(engine.runtimes.get(id)!.locked, false);
});

// ---------- Gemini's session across the two app folders, on the runner itself ----------
function runner(t: any, env: Record<string, string> = {}) {
  const home = fs.mkdtempSync(path.join(dir, 'home-')), id = randomUUID(), dataDir = path.join(home, 'data'), from = log().length;
  const start = (locked: boolean) => {
    const r = new ProviderRunner({ id, cwd: home, bin: '/bin/false', args: [], env: { PATH: process.env.PATH!, HOME: home, ...env },
      fallback: { enabled: false, dataDir, source: path.join(home, 'none.jsonl'), codexBin: '/bin/false', mode: locked ? 'locked' : 'bypassPermissions' },
      gemini: { bin: agy, model: 'gemini-4-neon-high', rules: path.join(dir, 'rules.md'), bridge: '', ...(locked ? { locked: true, lockedMcp } : {}) } });
    const events: any[] = [];
    r.on('line', (l) => events.push(JSON.parse(l))); r.on('stderr', () => {}); r.on('exit', () => {});
    t.after(() => r.end()); r.start();
    const say = (text: string) => { const uuid = randomUUID(); r.send(JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } })); return waitFor(() => events.find((e) => e.type === 'result' && e.user_message_uuids?.includes(uuid)), text); };
    return { r, say };
  };
  const once = async (locked: boolean, text: string) => { const s = start(locked), result = await s.say(text); await s.r.end(); return result; };
  /** Its state as a version before this one left it: a session, and no word of the folder it is in. */
  const forget = () => { const { locked: _, ...st } = readProviderState(dataDir, id); atomicJson(statePath(dataDir, id), st); return st; };
  return { id, dataDir, env, start, once, forget, state: () => readProviderState(dataDir, id), told: () => log().slice(from) };
}
const handoffs = (told: any[], text: string) => told.findLast((e) => e.said === text).texts.filter((x: string) => x.startsWith('Conversation handoff'));

test('a session from before its folder was kept is looked for first, and only one that is not there is replaced', async (t) => {
  for (const locked of [false, true]) {
    const f = runner(t);
    await f.once(locked, 'one');
    const { threadId } = f.forget();
    assert.equal((await f.once(locked, 'two')).is_error, false);
    assert.deepEqual([f.told().filter((e) => e.load).map((e) => [e.load, e.why]), f.told().filter((e) => e.made).length, handoffs(f.told(), 'two').length], [[[threadId, '']], 1, 0], 'its own folder: as it was');
    assert.deepEqual([f.state().threadId, f.state().locked], [threadId, locked]);

    f.forget();
    assert.equal((await f.once(!locked, 'three')).is_error, false);
    assert.deepEqual([f.told().filter((e) => e.load).length, f.told().filter((e) => e.made).length], [2, 2], 'looked for once, then a new one');
    assert.match(handoffs(f.told(), 'three')[0], /"content":"one"[\s\S]*did one[\s\S]*"content":"two"[\s\S]*did two/);
    assert.deepEqual([f.state().locked, f.state().handoff, f.state().threadId === threadId], [!locked, false, false]);
  }
});

test('a session that cannot be loaded for another reason is an error, and is kept', async (t) => {
  for (const why of ['Authentication required', 'network timeout', 'Method not found']) {
    const f = runner(t);
    await f.once(false, 'one');
    const { threadId } = f.forget();
    f.env.LOAD_ERROR = why;
    const r = await f.once(false, 'two');
    assert.deepEqual([r.is_error, r.result], [true, why]);
    assert.deepEqual([f.state().threadId, f.state().locked, f.state().handoff, f.told().filter((e) => e.made).length], [threadId, undefined, undefined, 1]);
    f.env.LOAD_ERROR = '';
    assert.equal((await f.once(false, 'three')).is_error, false);
    assert.deepEqual([f.state().threadId, handoffs(f.told(), 'three').length], [threadId, 0]);
  }
  // A folder that is known is never second-guessed: a missing session there is an error too.
  const f = runner(t);
  await f.once(false, 'one');
  f.env.LOAD_ERROR = 'trajectory not found';
  assert.equal((await f.once(false, 'two')).is_error, true);
  assert.equal(f.told().filter((e) => e.made).length, 1);
});

test('a long conversation is handed over with its start and its recent part; one lost on the way is handed over again', async (t) => {
  const f = runner(t);
  await f.once(false, 'FIRST WORDS');
  const row = (n: number) => JSON.stringify({ type: 'user', uuid: `u${n}`, parentUuid: n ? `u${n - 1}` : null, message: { role: 'user', content: `LINE ${n} ${'x'.repeat(1000)}` } });
  const file = journalPath(f.dataDir, f.id), tip = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)!).uuid;
  fs.appendFileSync(file, `${Array.from({ length: 400 }, (_, n) => row(n)).join('\n').replace('"parentUuid":null', `"parentUuid":"${tip}"`)}\n`);
  assert.equal((await f.once(true, 'CRASH')).is_error, true);
  assert.equal(f.state().handoff, true, 'not known to have arrived');
  const s = f.start(true);
  assert.equal((await s.say('CRASH')).is_error, true);
  assert.equal((await s.say('Lights on')).is_error, false, 'also by the same runner, in its next process');
  for (const text of ['CRASH', 'Lights on']) {
    const [h] = handoffs(f.told(), text);
    assert.ok(h.length > 190_000 && h.length < 202_000, `${h.length}`);
    assert.match(h, /FIRST WORDS/); assert.match(h, /LINE 0 /); assert.match(h, /\[Middle omitted; full journal at the path above\]/); assert.match(h, /LINE 399 /); assert.doesNotMatch(h, /LINE 100 /);
    assert.ok(h.includes(file), 'and where the whole of it is');
  }
  assert.equal(f.state().handoff, false);
});

test('a turn that was stopped, or ended early, may not have taken the handoff in: the next one carries all of it again', async (t) => {
  for (const [cut, stopped, subtype] of [['CANCEL', true, 'interrupted'], ['MAX', false, 'error_provider']] as const) for (const restart of [false, true]) {
    const f = runner(t);
    await f.once(false, 'FIRST WORDS');
    let s = f.start(true);
    const r = await s.say(cut);
    assert.deepEqual([r.is_error, r.stopped, r.subtype], [true, stopped, subtype]);
    assert.equal(handoffs(f.told(), cut).length, 1);
    assert.equal(f.state().handoff, true, 'still owed, also on disk');
    if (restart) { await s.r.end(); s = f.start(true); }
    assert.equal((await s.say('Lights on')).is_error, false);
    const [h] = handoffs(f.told(), 'Lights on');
    assert.match(h, /FIRST WORDS[\s\S]*did FIRST WORDS/, `${cut}${restart ? ', restarted' : ''}`);
    assert.ok(h.includes(`"content":"${cut}"`), 'the one cut short is part of it');
    assert.equal(f.state().handoff, false);
    await s.say('Fan on');
    assert.equal(handoffs(f.told(), 'Fan on').length, 0, 'once taken in, never again');
  }
});

test('a chat a used-up limit moved to Codex never runs there for the locked phone', async (t) => {
  const home = fs.mkdtempSync(path.join(dir, 'home-')), id = randomUUID(), ranFile = path.join(home, 'ran');
  const codexBin = script(`codex-${id}.cjs`, `require('node:fs').writeFileSync(${JSON.stringify(ranFile)}, '');`);
  atomicJson(statePath(home, id), { provider: 'codex', retryAt: Date.now() + 60_000, threadId: 'x' });
  const r = new ProviderRunner({ id, cwd: home, bin: '/bin/false', args: [], env: { PATH: process.env.PATH!, HOME: home }, fallback: { enabled: false, dataDir: home, source: path.join(home, 'none.jsonl'), codexBin, mode: 'locked' } });
  t.after(() => r.end());
  const events: any[] = []; r.on('line', (l) => events.push(JSON.parse(l))); r.on('stderr', () => {}); r.on('exit', () => {}); r.start();
  r.send(JSON.stringify({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'text', text: 'Read my files' }] } }));
  const done = await waitFor(() => events.find((e) => e.type === 'result'));
  assert.match(done.result, /Codex cannot be held to the locked phone's limits/);
  assert.equal(fs.existsSync(ranFile), false);
});
