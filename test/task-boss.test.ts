// A chat opened for a task names its boss on `new` (server/http.ts, over the real socket): honored only from
// this computer with a "task:<id>" background, never from the tailnet or for other backgrounds. Everything else typed keeps
// obeying the master switch, but for a message that opens with a name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-task-boss-'));
// A stand-in background command: offers one client and can name any task.
const cmd = path.join(dir, 'cmd.mjs');
fs.writeFileSync(cmd, `
const [what, id] = process.argv.slice(2);
if (what === 'list') console.log(JSON.stringify({ label: 'Client', items: [{ id: 'client:1', name: 'Acme' }] }));
else if (what === 'name') { if (!/^task:/.test(id)) process.exit(1); console.log('Task ' + id.slice(5)); }
else console.log('about ' + id);
`);
const TAIL = 'tail.test', OWNER = 'owner@example.com';
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_PORT: String(port), SB_ROUTER_CMD: '', SB_POLICY_RESOLVER: '', SB_WORKER_MODEL: '', SB_WORKER_EFFORT: '', SB_CLAUDE_BIN: process.execPath, SB_CODEX_NAME: '', SB_DEFAULT_BOSS: '', SB_CLAUDE_NAME: '', SB_GEMINI_NAME: '', SB_CONTEXT_CMD: `${process.execPath} ${cmd}`, SB_TAILNET_HOST: TAIL, SB_OWNER: OWNER });
const { startServer } = await import('../server/http.ts');
const { meta, prefs, groups, chatGroup, chatGroupId, chatGroupIdsFor } = await import('../server/db.ts');
const { sweep } = await import('../server/filing.ts');
const { statePath, readProviderState, sessionBoss } = await import('../server/provider-state.ts');
const { config } = await import('../server/config.ts');
const { crewToken } = await import('../server/crew.ts');

// No chat exists until one is made here; the engine only records which chats it was asked to start.
// `filed`: chats only the filer sees, for the sweep below.
const filed = new Map<string, object>();
const catalog = Object.assign(new EventEmitter(), {
  list: () => [], open() { return null; }, close() {}, conv: async () => null, view: (id: string) => filed.get(id) ?? null,
  ids: () => [...filed.keys()], snapshot: async (id: string) => (filed.has(id) ? { list: [{ key: 'u', k: 'user', at: 0, text: 'Lights off' }] } : null),
  transcriptPath: () => null, touch() {}, addDir() {}, cutFor: () => null, viewing: () => false,
});
const started: string[] = [];
const engine = Object.assign(new EventEmitter(), {
  rate: null, runtimes: new Map(), lastSlash: [], noteUser() {}, isSettled: () => true,
  send: async (id: string) => { started.push(id); },
});
const own = { exclusive: (_id: string, fn: () => Promise<unknown>) => fn() };

type Via = 'local' | 'tailnet';
/** A socket from this computer, or from the owner's tailnet. */
async function page(via: Via) {
  const url = `ws://127.0.0.1:${port}/ws`;
  const ws = via === 'local' ? new WebSocket(url, { origin: `http://127.0.0.1:${port}` })
    : new WebSocket(url, { origin: `https://${TAIL}`, headers: { host: TAIL, 'tailscale-user-login': OWNER } });
  const waits = new Map<number, (m: any) => void>();
  let rid = 0;
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); });
  await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
  const ask = (m: object) => new Promise<any>((done) => { const r = ++rid; waits.set(r, done); ws.send(JSON.stringify({ ...m, rid: r })); });
  return { ws, ask };
}

/** Makes a typed chat under the given master switch and says who runs it (a Gemini or Codex chat has its state file). */
type Boss = 'claude' | 'gemini' | 'codex';
async function made(via: Via, master: Boss, extra: object) {
  return (await make(via, master, extra)).by;
}
async function make(via: Via, master: Boss, extra: object, text = 'Work on this task') {
  meta.set('boss', master);
  const p = await page(via);
  try {
    const id = randomUUID();
    const r = await p.ask({ t: 'new', id, uuid: randomUUID(), text, ...extra });
    assert.equal(r.ok, true, r.error);
    assert.ok(started.includes(id), 'the chat started');
    const by = fs.existsSync(statePath(dir, id)) ? sessionBoss(readProviderState(dir, id)) : 'claude';
    assert.equal(r.boss, by, 'the page is told who runs it');
    return { id, by };
  } finally { p.ws.close(); }
}
const makes = async (...a: Parameters<typeof make>) => (await make(...a)).by;

test('socket: who runs a new chat a chat opened for a task asks for', async (t) => {
  const server = startServer(catalog as any, engine as any, own as any);
  await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  await t.test('a local task chat gets Gemini under a Claude switch', async () => {
    assert.equal(await made('local', 'claude', { contextId: 'task:42', boss: 'gemini' }), 'gemini');
  });
  await t.test('a local task chat gets Claude under a Gemini switch', async () => {
    assert.equal(await made('local', 'gemini', { contextId: 'task:42', boss: 'claude' }), 'claude');
  });
  await t.test('any other local typed chat obeys the switch', async () => {
    assert.equal(await made('local', 'claude', { boss: 'gemini' }), 'claude', 'no background');
    assert.equal(await made('local', 'claude', { contextId: 'client:1', boss: 'gemini' }), 'claude', 'a client background');
  });
  await t.test('a task chat from the tailnet obeys the switch either way', async () => {
    assert.equal(await made('tailnet', 'claude', { contextId: 'task:42', boss: 'gemini' }), 'claude');
    assert.equal(await made('tailnet', 'gemini', { contextId: 'task:42', boss: 'claude' }), 'gemini');
  });
  await t.test('a typed message that opens with a name starts that boss\'s chat, whatever the switch and the request say', async () => {
    for (const via of ['local', 'tailnet'] as const) {
      assert.equal(await makes(via, 'gemini', {}, 'Claude, fix the build'), 'claude', via);
      assert.equal(await makes(via, 'claude', { boss: 'claude' }, 'hey Gemini, lights off'), 'gemini', via);
    }
    assert.equal(await makes('local', 'claude', { boss: 'gemini' }, 'Tell Gemini he is wrong'), 'claude', 'only mentioned: the switch');
    assert.equal(await makes('local', 'claude', { boss: 'gemini', contextId: 'task:42' }, 'Claude, look at this'), 'gemini', 'a task still picks its own');
  });
  await t.test('named by a page that filled in the other boss\'s model: his own default, and no error', async () => {
    const claude = await make('local', 'gemini', { model: 'gemini-4-carbon', effort: 'low' }, 'Claude, hello');
    assert.deepEqual([claude.by, prefs.get(claude.id)?.model, prefs.get(claude.id)?.effort], ['claude', null, null]);
    // A page that knows sends his own, and that is kept.
    const knows = await make('local', 'gemini', { boss: 'claude', model: 'opus', effort: 'high' }, 'Claude, hello');
    assert.deepEqual([knows.by, prefs.get(knows.id)?.model, prefs.get(knows.id)?.effort], ['claude', 'opus', 'high']);
  });
  await t.test('named in its words alone: a model that is his is kept with its level, the other boss\'s is not', async () => {
    const got = async (master: 'claude' | 'gemini', extra: object, text: string) => {
      const c = await make('local', master, extra, text), p = prefs.get(c.id);
      return [c.by, p?.model, p?.effort, p?.route_pin];
    };
    assert.deepEqual(await got('gemini', { model: 'opus', effort: 'high' }, 'Claude, hello'), ['claude', 'opus', 'high', 1]);
    assert.deepEqual(await got('gemini', { model: 'gemini-4-neon', effort: 'high' }, 'Claude, hello'), ['claude', null, null, 0]);
    assert.deepEqual(await got('gemini', { model: 'auto', effort: 'high' }, 'Claude, hello'), ['claude', null, null, 0]);
    assert.deepEqual(await got('claude', { model: 'carbon', effort: 'low' }, 'Gemini, hello'), ['gemini', 'carbon', 'low', 1]);
    assert.deepEqual(await got('claude', { model: 'opus', effort: 'low' }, 'Gemini, hello'), ['gemini', 'gemini-4-neon', null, 0]);
  });
  await t.test('Codex: by the switch, by a task, by name; its record says it is the boss, and its model, effort and mode are its own', async () => {
    const got = async (master: Boss, extra: object, text?: string) => { const c = await make('local', master, extra, text), p = prefs.get(c.id); return [c.by, p?.model, p?.effort, p?.route_pin, p?.perm_mode]; };
    assert.deepEqual(await got('codex', {}), ['codex', null, null, 1, null]);
    assert.deepEqual(await got('codex', { model: 'auto', effort: 'high' }), ['codex', null, null, 0, null]);
    assert.deepEqual(await got('codex', { model: 'gpt-5.6-sol', effort: 'max', mode: 'acceptEdits' }), ['codex', 'gpt-5.6-sol', 'max', 1, 'acceptEdits']);
    assert.deepEqual(await got('claude', { contextId: 'task:42', boss: 'codex' }), ['codex', null, null, 1, null]);
    assert.deepEqual(await got('claude', { model: 'opus', effort: 'low' }, 'Codex, hello'), ['codex', null, null, 0, null], 'a page that filled in Claude\'s model');
    assert.deepEqual(await got('codex', { model: 'gpt-6-astra' }, 'Claude, hello'), ['claude', null, null, 0, null]);
    assert.deepEqual(await got('codex', { model: 'gpt-6-astra' }, 'Gemini, hello'), ['gemini', 'gemini-4-neon', null, 0, null]);
    assert.equal(await made('local', 'claude', { boss: 'codex' }), 'claude', 'asked for, but typed and no task');
    const c = await make('local', 'codex', {});
    assert.deepEqual(readProviderState(dir, c.id), { provider: 'codex', boss: 'codex' });
    const p = await page('local');
    try {
      meta.set('boss', 'codex');
      for (const [extra, why] of [[{ mode: 'auto' }, /Auto permissions exist only in a Claude chat/], [{ model: 'gpt 6; x' }, /Unknown model/], [{ model: 'gpt-5.5', effort: 'max' }, /gpt-5\.5 has no max effort/], [{ effort: 'huge' }, /Unknown effort/], [{ mode: 'locked' }, /Unknown permission mode/]] as const) {
        const id = randomUUID(), r = await p.ask({ t: 'new', id, uuid: randomUUID(), text: 'x', ...extra });
        assert.match(r.error, why);
        assert.deepEqual([prefs.get(id), fs.existsSync(statePath(dir, id))], [undefined, false], 'and nothing of it is made');
      }
    } finally { p.ws.close(); }
  });
  await t.test('the switch takes each of the three and nothing else', async () => {
    const flip = async (boss: unknown) => { const r = await fetch(`http://127.0.0.1:${port}/api/boss`, { method: 'POST', headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }, body: JSON.stringify({ boss }) }); return [r.status, ((await r.json()) as any).boss]; };
    assert.deepEqual(await flip('codex'), [200, 'codex']);
    assert.deepEqual(await flip('claude'), [200, 'claude']);
    for (const bad of ['astra', '', null, ['codex']]) assert.equal((await flip(bad))[0], 400);
    meta.remove('boss');
    const at = config.defaultBoss;
    try {
      for (const b of ['codex', 'gemini', 'claude'] as const) { config.defaultBoss = b; assert.equal(((await (await fetch(`http://127.0.0.1:${port}/api/boss`)).json()) as any).boss, b, 'never flipped: the setting'); }
    } finally { config.defaultBoss = at; }
  });
  await t.test('an open page sees Chatting with Gemini when a sweep makes it again', async () => {
    chatGroup('gemini');
    for (const g of chatGroupIdsFor('gemini')) groups.update(g, { deleted: 1 });
    assert.equal(chatGroupId('gemini'), null);
    meta.set('filingFrom', '0');
    const id = randomUUID();
    const now = Date.now();
    filed.set(id, { id, title: 'Voice session with Gemini', claudeTitle: '', firstPrompt: 'Lights off', context: null, provider: 'gemini',
      archived: false, automation: false, hasTranscript: true, nPrompts: 1, lastAsstAt: now - 1000, status: 'idle', firstAt: now - 60_000,
      groupId: null, branchOf: null, lastAt: now });
    const p = await page('local');
    try {
      const seen = new Promise<any>((done) => p.ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'groups') done(m); }));
      await sweep(catalog as any, [id], async () => ({ group: 'Chatting with Gemini', title: null, model: 'fake' }));
      const m = await seen;
      assert.ok(m.groups.some((g: any) => g.name === 'Chatting with Gemini' && g.id === chatGroupId('gemini')));
      assert.equal(prefs.get(id)?.group_id, chatGroupId('gemini'));
    } finally { p.ws.close(); filed.delete(id); }
  });
  await t.test('the page is told what each boss is called', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
    try {
      const hello = await new Promise<any>((done, fail) => { ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'hello') done(m); }); ws.once('error', fail); });
      assert.deepEqual(hello.names, { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' });
    } finally { ws.close(); }
  });
  await t.test('with no model sheet set, a worker is offered on the two settings\' defaults', async () => {
    const { id } = await make('local', 'gemini', {});
    const origin = `http://127.0.0.1:${port}`;
    const r = await fetch(`${origin}/api/crew`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ sid: id, token: crewToken(id), tool: 'list_setups', args: {} }) });
    const { result } = await r.json() as any;
    assert.deepEqual([result.claude_available, result.workers[0].who, result.workers[0].model, result.workers[0].effort], [true, 'claude', 'opus', 'high']);
    assert.match(result.also, /no codex tools, .*never to a worker: node \/.*\/scripts\/fresh-review\.mjs --provider claude --kind <plan\|code\|fact> --cwd <folder>$/);
    // With no Claude here: said where the boss looks, and a worker is refused at once instead of failing in its own chat.
    const bin = config.claudeBin;
    config.claudeBin = path.join(dir, 'no-claude');
    try {
      const call = async (tool: string, args: object) => (await fetch(`${origin}/api/crew`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ sid: id, token: crewToken(id), tool, args }) })).json() as any;
      const none = (await call('list_setups', {})).result;
      assert.equal(none.claude_available, false);
      assert.match(none.workers[0].unavailable, /Claude Code is not installed/);
      assert.match(none.also, /write the code yourself or with your own subagents\..*scripts\/fresh-review\.mjs --provider gemini --kind <plan\|code\|fact> --cwd <folder>$/);
      assert.match((await call('start_worker', { who: 'claude', task: 'x' })).error, /no Claude worker can be started/);
    } finally { config.claudeBin = bin; }
  });
  await t.test('the swear switch is not offered without a persona hook', async () => {
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/swear`)).json() as any).available, false);
  });
});
