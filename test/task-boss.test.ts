// A chat opened for a task names its boss on `new` (server/http.ts, over the real socket): honored only from
// this computer with a "task:<id>" background, never from the tailnet, the signed-in phone app, for other backgrounds or for a
// chat started from a locked phone. Everything else typed keeps obeying the master switch.
// Also who a push-to-talk key is told it is speaking to (/api/voice/viewing and /api/voice/route).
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
const TAIL = 'tail.test', OWNER = 'owner@example.com', PUB = 'chat.example.com';
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_PORT: String(port), SB_ROUTER_CMD: '', SB_POLICY_RESOLVER: '', SB_WORKER_MODEL: '', SB_WORKER_EFFORT: '', SB_CLAUDE_BIN: process.execPath, SB_CODEX_NAME: '', SB_DEFAULT_BOSS: '', SB_CLAUDE_NAME: '', SB_GEMINI_NAME: '', SB_CLAUDE_VOICE_ID: 'voiceClaude01', SB_GEMINI_VOICE_ID: 'voiceGemini01', SB_CONTEXT_CMD: `${process.execPath} ${cmd}`, SB_TAILNET_HOST: TAIL, SB_OWNER: OWNER, SB_PUBLIC_ORIGIN: `https://${PUB}` });
const { startServer } = await import('../server/http.ts');
const { meta, authDb, prefs, groups, voiceGroupId, voiceGroupIdsFor } = await import('../server/db.ts');
const { sweep } = await import('../server/filing.ts');
const { statePath, readProviderState, sessionBoss, atomicJson } = await import('../server/provider-state.ts');
const auth = await import('../server/auth.ts');
const { config } = await import('../server/config.ts');
const { crewToken } = await import('../server/crew.ts');
const { GEMINI_VOICE } = await import('../server/voice.ts');

// A paired phone with a live session, made the way pairing makes one: its cookie opens the public socket.
const pairHash = 'a'.repeat(64);
authDb.addPairing(pairHash, Date.now() + 60_000);
const phoneCookie = `${config.cookieName}=${auth.storePairing(pairHash, { id: 'phone', publicKey: new Uint8Array([1, 2, 3]), counter: 0 }, 'Phone', { ip: 'test', ua: 'test' })}`;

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

type Via = 'local' | 'tailnet' | 'public';
/** A socket from this computer, from the owner's tailnet, or from the signed-in phone app through the public hostname. */
async function page(via: Via, locked = false) {
  const url = `ws://127.0.0.1:${port}/ws${locked ? '?locked=1' : ''}`;
  const ws = via === 'local' ? new WebSocket(url, { origin: `http://127.0.0.1:${port}` })
    : via === 'tailnet' ? new WebSocket(url, { origin: `https://${TAIL}`, headers: { host: TAIL, 'tailscale-user-login': OWNER } })
    : new WebSocket(url, { origin: `https://${PUB}`, headers: { host: PUB, cookie: phoneCookie } });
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
async function make(via: Via, master: Boss, extra: object, text = 'Work on this task', locked = false) {
  meta.set('boss', master);
  const p = await page(via, locked);
  try {
    if (!locked) assert.equal((await p.ask({ t: 'lock', on: false })).ok, true); // a sign-in stays locked until it says otherwise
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
const SPOKEN = 'Turn the lights off.\n\n(Sent by voice. The first lines of your reply are read aloud.)';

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
  await t.test('a task chat from the tailnet obeys the switch', async () => {
    assert.equal(await made('tailnet', 'claude', { contextId: 'task:42', boss: 'gemini' }), 'claude');
  });
  await t.test('a task chat from the signed-in phone app obeys the switch either way', async () => {
    assert.equal(await made('public', 'claude', { contextId: 'task:42', boss: 'gemini' }), 'claude');
    assert.equal(await made('public', 'gemini', { contextId: 'task:42', boss: 'claude' }), 'gemini');
  });
  await t.test('a chat typed on a locked phone obeys the switch whatever a task asks for; a voice name is still heard', async () => {
    for (const via of ['local', 'public'] as const) {
      assert.equal((await make(via, 'gemini', { contextId: 'task:42', boss: 'claude' }, undefined, true)).by, 'gemini', via);
      assert.equal((await make(via, 'claude', { contextId: 'task:42', boss: 'gemini' }, undefined, true)).by, 'claude', via);
      assert.equal((await make(via, 'claude', { boss: 'gemini' }, SPOKEN, true)).by, 'gemini', `${via}: "Gemini, ..."`);
    }
    // Asking for the mode is not being locked: the page of an unlocked computer gets its task, in the default mode.
    const c = await make('local', 'claude', { contextId: 'task:42', boss: 'gemini', mode: 'locked' });
    assert.deepEqual([c.by, prefs.get(c.id)?.perm_mode], ['gemini', null]);
  });
  await t.test('a voice chat Gemini runs lands in Chatting with Gemini', async () => {
    for (const [master, extra] of [['gemini', {}], ['claude', { boss: 'gemini' }]] as const) {
      const c = await make('local', master, extra, SPOKEN);
      assert.equal(c.by, 'gemini');
      assert.ok(voiceGroupId('gemini'));
      assert.equal(prefs.get(c.id)?.group_id, voiceGroupId('gemini'), `${master} switch`);
    }
  });
  await t.test('a voice chat Claude runs lands in Chatting with Claude', async () => {
    for (const [master, extra] of [['claude', {}], ['gemini', { boss: 'claude' }]] as const) {
      const c = await make('local', master, extra, SPOKEN);
      assert.equal(c.by, 'claude');
      assert.ok(voiceGroupId('claude'));
      assert.equal(prefs.get(c.id)?.group_id, voiceGroupId('claude'), `${master} switch`);
    }
  });
  await t.test('a typed message that opens with a name starts that boss\'s chat, whatever the switch and the request say', async () => {
    for (const via of ['local', 'tailnet', 'public'] as const) {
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
    const said = await make('local', 'claude', { boss: 'codex' }, SPOKEN);
    assert.deepEqual([said.by, prefs.get(said.id)?.group_id], ['codex', voiceGroupId('codex')]);
    const p = await page('local');
    try {
      meta.set('boss', 'codex');
      for (const [extra, why] of [[{ mode: 'auto' }, /Auto permissions exist only in a Claude chat/], [{ model: 'gpt 6; x' }, /Unknown model/], [{ model: 'gpt-5.5', effort: 'max' }, /gpt-5\.5 has no max effort/], [{ effort: 'huge' }, /Unknown effort/]] as const) {
        const id = randomUUID(), r = await p.ask({ t: 'new', id, uuid: randomUUID(), text: 'x', ...extra });
        assert.match(r.error, why);
        assert.deepEqual([prefs.get(id), fs.existsSync(statePath(dir, id))], [undefined, false], 'and nothing of it is made');
      }
    } finally { p.ws.close(); }
  });
  await t.test('a locked phone never starts a Codex chat, nor talks into one, and neither leaves a trace', async () => {
    for (const via of ['local', 'public'] as const) {
      const before = prefs.all().length, groupsWere = groups.all().length;
      const p = await page(via, true);
      try {
        for (const [master, extra, text] of [['codex', {}, 'Lights on'], ['claude', { boss: 'codex' }, SPOKEN], ['gemini', {}, 'Codex, lights on']] as const) {
          meta.set('boss', master);
          const id = randomUUID(), r = await p.ask({ t: 'new', id, uuid: randomUUID(), text, ...extra });
          assert.match(r.error, /Codex cannot be held to a locked phone's limits\. Unlock your phone, or switch to Claude or Gemini\./, `${via}: ${text}`);
          assert.deepEqual([prefs.get(id), fs.existsSync(statePath(dir, id)), started.includes(id)], [undefined, false, false]);
        }
        assert.deepEqual([prefs.all().length, groups.all().length], [before, groupsWere]);
        // The switch is on Codex, a name still reaches another boss.
        meta.set('boss', 'codex');
        const id = randomUUID();
        assert.equal((await p.ask({ t: 'new', id, uuid: randomUUID(), text: 'Gemini, lights on' })).boss, 'gemini');
        prefs.set(id, { archived: 1 });
      } finally { p.ws.close(); }
    }
    // Chats that are there already: one Codex runs, and one it stands in on until Claude's limit resets.
    const own = await make('local', 'codex', {}), standIn = await make('local', 'claude', {});
    atomicJson(statePath(dir, standIn.id), { provider: 'codex', retryAt: Date.now() + 60_000, hadCodex: true });
    const p = await page('local', true), sent = started.length;
    try {
      for (const [id, why] of [[own.id, /Codex cannot be held to a locked phone's limits/], [standIn.id, /Codex runs this chat until Claude's limit resets, and it cannot be held/]] as const) {
        const state = fs.readFileSync(statePath(dir, id), 'utf8'), row = prefs.get(id);
        const r = await p.ask({ t: 'send', id, uuid: randomUUID(), text: 'Lights on' });
        assert.match(r.error, why);
        assert.deepEqual([started.length, fs.readFileSync(statePath(dir, id), 'utf8'), prefs.get(id)], [sent, state, row], 'not started, changed or put away');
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
  await t.test('the chatting groups are apart', () => {
    assert.ok(voiceGroupId('claude') && voiceGroupId('gemini') && voiceGroupId('codex'));
    assert.equal(new Set([voiceGroupId('claude'), voiceGroupId('gemini'), voiceGroupId('codex')]).size, 3);
  });
  // What the desktop talk keys ask, from this computer. A failure answer fails the test whatever its body says.
  const origin = `http://127.0.0.1:${port}`;
  const viewing = async () => {
    const res = await fetch(`${origin}/api/voice/viewing`);
    assert.equal(res.status, 200, 'viewing');
    return res.json();
  };
  const route = async (body: object) => {
    const res = await fetch(`${origin}/api/voice/route`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, 'route');
    return (await res.json() as any).parts;
  };
  const ASK = 'what time is it';
  /** The one part of a message that names nobody, as routed: Gemini's carries its voice. */
  const unnamed = (by: 'claude' | 'gemini', to: string | null) => [{ boss: null, who: by, text: ASK, ...(by === 'gemini' ? { voice: GEMINI_VOICE } : {}), to }];
  await t.test('the desktop talk keys hear who runs the open chat, who runs a new one and who answers each part', async () => {
    const gemini = await make('local', 'gemini', {}), claude = await make('local', 'claude', {});
    assert.deepEqual([gemini.by, claude.by], ['gemini', 'claude']);
    filed.set(gemini.id, { id: gemini.id, name: 'Heater', archived: false });
    filed.set(claude.id, { id: claude.id, title: 'Lights', archived: false });
    const p = await page('local');
    try {
      for (const master of ['claude', 'gemini'] as const) {
        meta.set('boss', master);
        assert.equal((await p.ask({ t: 'unsub', id: claude.id })).ok, true);
        assert.deepEqual(await viewing(), { id: null, name: null, boss: null, master });
        assert.equal((await p.ask({ t: 'sub', id: gemini.id })).ok, true);
        assert.deepEqual(await viewing(), { id: gemini.id, name: 'Heater', boss: 'gemini', master });
        assert.equal((await p.ask({ t: 'sub', id: claude.id })).ok, true);
        assert.deepEqual(await viewing(), { id: claude.id, name: 'Lights', boss: 'claude', master });
      }
      // The switch is on Gemini from here.
      assert.deepEqual(await route({ text: 'what time is it', here: claude.id }), [{ boss: null, who: 'claude', text: 'what time is it', to: claude.id }]);
      assert.deepEqual(await route({ text: 'what time is it' }), [{ boss: null, who: 'gemini', text: 'what time is it', voice: GEMINI_VOICE, to: null }]);
      assert.deepEqual(await route({ text: 'Gemini, heater on, and Claude, you get the lights', here: claude.id, last: { gemini: gemini.id } }), [
        { boss: 'gemini', who: 'gemini', text: 'Gemini, heater on', voice: GEMINI_VOICE, to: gemini.id },
        { boss: 'claude', who: 'claude', text: 'Claude, you get the lights', to: claude.id },
      ]);
      meta.set('boss', 'claude');
      assert.deepEqual(await route({ text: 'what time is it', here: gemini.id }), [{ boss: null, who: 'gemini', text: 'what time is it', voice: GEMINI_VOICE, to: gemini.id }]);
    } finally { p.ws.close(); filed.delete(gemini.id); filed.delete(claude.id); }
  });
  await t.test('a chat that does not exist has no boss, even with a Gemini state file left behind', async () => {
    const { id, by } = await make('local', 'gemini', {});
    assert.equal(by, 'gemini', 'the state file is there');
    assert.equal(catalog.view(id), null, 'the chat is not');
    const p = await page('local');
    try {
      assert.equal((await p.ask({ t: 'sub', id })).ok, true);
      for (const master of ['claude', 'gemini'] as const) {
        meta.set('boss', master);
        assert.deepEqual(await viewing(), { id, name: null, boss: null, master });
        assert.deepEqual(await route({ text: ASK, here: id }), unnamed(master, null));
      }
    } finally { p.ws.close(); }
  });
  await t.test('a closed or archived chat on screen keeps its boss and its words; an archived one is not gone back to', async () => {
    const { id } = await make('local', 'gemini', {});
    meta.set('boss', 'claude');
    const p = await page('local');
    try {
      for (const archived of [false, true]) {
        filed.set(id, { id, name: 'Heater', status: 'closed', where: 'closed', archived });
        assert.equal((await p.ask({ t: 'sub', id })).ok, true);
        assert.deepEqual(await viewing(), { id, name: 'Heater', boss: 'gemini', master: 'claude' });
        assert.deepEqual(await route({ text: ASK, here: id }), unnamed('gemini', id));
        // Not on screen, only the last one of its spoken to: a closed one is resumed, an archived one is left alone.
        assert.deepEqual(await route({ text: 'Gemini, heater on', last: { gemini: id } }), [{ boss: 'gemini', who: 'gemini', text: 'Gemini, heater on', voice: GEMINI_VOICE, to: archived ? null : id }]);
      }
    } finally { p.ws.close(); filed.delete(id); }
  });
  await t.test('a damaged state file leaves the chat with no boss, and the switch decides', async () => {
    const { id } = await make('local', 'gemini', {});
    filed.set(id, { id, name: 'Heater', archived: false });
    const p = await page('local');
    try {
      assert.equal((await p.ask({ t: 'sub', id })).ok, true);
      for (const damaged of ['{"provider":"gem', 'null']) {
        fs.writeFileSync(statePath(dir, id), damaged);
        for (const master of ['claude', 'gemini'] as const) {
          meta.set('boss', master);
          assert.deepEqual(await viewing(), { id, name: 'Heater', boss: null, master }, damaged);
          assert.deepEqual(await route({ text: ASK, here: id }), unnamed(master, null), damaged);
          assert.deepEqual(await route({ text: 'Claude, lights off', last: { claude: id } }), [{ boss: 'claude', who: 'claude', text: 'Claude, lights off', to: null }], damaged);
        }
      }
    } finally { p.ws.close(); filed.delete(id); fs.rmSync(statePath(dir, id), { force: true }); }
  });
  await t.test('an open page sees Chatting with Gemini when a sweep makes it again', async () => {
    for (const g of voiceGroupIdsFor('gemini')) groups.update(g, { deleted: 1 });
    assert.equal(voiceGroupId('gemini'), null);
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
      assert.ok(m.groups.some((g: any) => g.name === 'Chatting with Gemini' && g.id === voiceGroupId('gemini')));
      assert.equal(prefs.get(id)?.group_id, voiceGroupId('gemini'));
    } finally { p.ws.close(); filed.delete(id); }
  });
  await t.test('the page is told what each boss is called', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
    try {
      const hello = await new Promise<any>((done, fail) => { ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'hello') done(m); }); ws.once('error', fail); });
      assert.deepEqual(hello.names, { claude: 'Claude', gemini: 'Gemini', codex: 'Codex', heard: { claude: '', gemini: '', codex: '' } });
    } finally { ws.close(); }
  });
  await t.test('with no model sheet set, a worker is offered on the two settings\' defaults', async () => {
    const { id } = await make('local', 'gemini', {});
    const origin = `http://127.0.0.1:${port}`;
    const r = await fetch(`${origin}/api/crew`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ sid: id, token: crewToken(id), tool: 'list_setups', args: {} }) });
    const { result } = await r.json() as any;
    assert.deepEqual([result.claude_available, result.workers[0].who, result.workers[0].model, result.workers[0].effort], [true, 'claude', 'opus', 'high']);
    // With no Claude here: said where the boss looks, and a worker is refused at once instead of failing in its own chat.
    const bin = config.claudeBin;
    config.claudeBin = path.join(dir, 'no-claude');
    try {
      const call = async (tool: string, args: object) => (await fetch(`${origin}/api/crew`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ sid: id, token: crewToken(id), tool, args }) })).json() as any;
      const none = (await call('list_setups', {})).result;
      assert.equal(none.claude_available, false);
      assert.match(none.workers[0].unavailable, /Claude Code is not installed/);
      assert.match(none.also, /write the code yourself or with your own subagents\..*scripts\/fresh-review\.mjs --provider gemini$/);
      assert.match((await call('start_worker', { who: 'claude', task: 'x' })).error, /no Claude worker can be started/);
    } finally { config.claudeBin = bin; }
  });
  await t.test('the swear switch is not offered without a persona hook', async () => {
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/swear`)).json() as any).available, false);
  });
});
