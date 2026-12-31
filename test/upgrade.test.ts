// Data from a version that had sign-ins, alerts and a locked mode for phones opens and starts as it is: its tables stay untouched on
// disk, and a Gemini chat whose session lived in that mode's own app folder goes on in a new one in the normal folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-upgrade-')), data = path.join(dir, 'data'), dbFile = path.join(data, 'switchboard.sqlite'), LOG = path.join(dir, 'agy.jsonl');
fs.mkdirSync(path.join(data, 'provider'), { recursive: true });
const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });

// ---------- what that version left behind ----------
const LOCKED = randomUUID(), OPEN = randomUUID(), UNKNOWN = randomUUID(), CLAUDE = randomUUID();
const old = new DatabaseSync(dbFile);
old.exec(`
  CREATE TABLE prefs (session_id TEXT PRIMARY KEY, name TEXT, group_id TEXT, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, seen_at INTEGER, cwd TEXT, created_by TEXT, created_at INTEGER, perm_mode TEXT);
  CREATE TABLE credentials (id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT, name TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
  CREATE TABLE pairings (code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER);
  CREATE TABLE push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, auth_session_id TEXT, ua TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, credential_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen_at INTEGER, ip TEXT, ua TEXT, revoked_at INTEGER);
  INSERT INTO credentials VALUES ('cred', x'01', 3, 'internal', 'Tablet', 1, 2, NULL);
  INSERT INTO pairings VALUES ('hash', 5, NULL);
  INSERT INTO push_subs VALUES ('https://push.example/1', 'p', 'a', 'sess', 'ua', 1);
  INSERT INTO auth_sessions VALUES ('sess', 'token', 'cred', 1, 9999999999999, 1, 'ip', 'ua', NULL);`);
for (const [id, mode] of [[LOCKED, 'locked'], [OPEN, null], [UNKNOWN, 'acceptEdits'], [CLAUDE, 'locked']]) old.prepare("INSERT INTO prefs (session_id, name, created_by, created_at, cwd, perm_mode) VALUES (?, 'Old chat', 'ui', 1, ?, ?)").run(id, dir, mode);
const TABLES = ['credentials', 'pairings', 'push_subs', 'auth_sessions'], rows = (db: DatabaseSync) => TABLES.map((t) => db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r })));
const before = rows(old); old.close();
const state = (id: string) => JSON.parse(fs.readFileSync(path.join(data, 'provider', `${id}.json`), 'utf8'));
const leave = (id: string, st: object) => fs.writeFileSync(path.join(data, 'provider', `${id}.json`), JSON.stringify(st));
leave(LOCKED, { provider: 'gemini', threadId: 'locked-thread', locked: true, handoff: false, model: 'gemini-4-neon-high', accepted: ['x'] });
leave(OPEN, { provider: 'gemini', threadId: 'open-thread', locked: false, model: 'gemini-4-neon-high' });
leave(UNKNOWN, { provider: 'gemini', threadId: 'elsewhere-thread' }); // from before the folder was kept: it may be in either
const said = (id: string, text: string) => fs.writeFileSync(path.join(data, 'provider', `${id}.jsonl`), `${JSON.stringify({ type: 'user', uuid: randomUUID(), parentUuid: null, sessionId: id, isSidechain: false, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`);
for (const id of [LOCKED, OPEN, UNKNOWN]) said(id, `Remember the blue door of ${id}`);

// ---------- this version, on that data ----------
// Google's tool, which has only the one session of the normal folder.
const agy = path.join(dir, 'agy.cjs');
fs.writeFileSync(agy, `#!${process.execPath}
const fs = require('node:fs'); const out = (e) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...e }) + '\\n'); const log = (e) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(e) + '\\n');
log({ argv: process.argv.slice(2) });
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const e = JSON.parse(l); log({ method: e.method, params: e.params });
  if (e.method === 'session/load' && e.params.sessionId !== 'open-thread') out({ id: e.id, error: { message: 'session not found' } });
  else if (e.method === 'session/new') out({ id: e.id, result: { sessionId: 'new-thread' } });
  else if (e.id !== undefined) out({ id: e.id, result: e.method === 'session/prompt' ? { stopReason: 'end_turn' } : {} }); });`, { mode: 0o700 });
Object.assign(process.env, { HOME: dir, SB_DATA: data, SB_RUN: path.join(dir, 'run'), SB_LAUNCHER: 'detached', SB_PORT: String(port), SB_CWD: dir, SB_CLAUDE_DIR: path.join(dir, '.claude'), SB_CLAUDE_BIN: '/bin/false', SB_CODEX_BIN: '/bin/false', SB_GEMINI_BIN: agy, SB_GEMINI_MODEL: '', SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '' });
const { config } = await import('../server/config.ts');
const { prefs } = await import('../server/db.ts');
const { readProviderState } = await import('../server/provider-state.ts');
const { Registry } = await import('../server/registry.ts');
const { Engine, SHIM_VERSION, buildClaudeLaunch } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { startServer } = await import('../server/http.ts');

const registry = new Registry(), engine = new Engine(registry), catalog = new Catalog(registry, engine);
const server = startServer(catalog, engine, new Ownership(registry, engine));
if (!server.listening) await once(server, 'listening');
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` }), heard: any[] = [];
ws.on('message', (d) => heard.push(JSON.parse(String(d)))); await once(ws, 'open');
after(async () => {
  for (const id of [...engine.runtimes.keys()]) await engine.stop(id).catch(() => {});
  ws.close(); await server.shutdown(500); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const waitFor = async <T>(f: () => T | undefined | false | null, what: string): Promise<T> => { for (const end = Date.now() + 10_000; ;) { const v = f(); if (v) return v; if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); } };
/** Sends a message, waits for its turn, and gives back what Google's tool was started with and told for it. */
const say = async (id: string, text: string) => {
  fs.rmSync(LOG, { force: true });
  const rid = randomUUID(), uuid = randomUUID();
  ws.send(JSON.stringify({ t: 'send', id, uuid, text, rid }));
  const r = await waitFor(() => heard.find((m) => m.rid === rid), 'the answer'); assert.equal(r.ok, true, r.error);
  const turn = await waitFor(() => heard.find((m) => m.t === 'turn' && m.uuids.includes(uuid)), 'the turn'); assert.equal(turn.error, false, turn.text);
  await waitFor(() => engine.isSettled(id), 'quiet');
  const log = fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { argv: log.find((e) => e.argv)?.argv, loaded: log.filter((e) => e.method === 'session/load').map((e) => e.params.sessionId), made: log.filter((e) => e.method === 'session/new').length,
    prompt: log.find((e) => e.method === 'session/prompt').params as { sessionId: string; prompt: { text: string }[] }, all: JSON.stringify(log) };
};

test('the old database opens: its chats are there, and the tables this version has no use for are as they were', () => {
  assert.equal(prefs.get(LOCKED)?.name, 'Old chat');
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { assert.deepEqual(rows(db), before); } finally { db.close(); }
});

test('a chat stored in the old locked mode runs in the default one', () => {
  for (const id of [LOCKED, CLAUDE]) {
    const v = catalog.view(id)!;
    assert.deepEqual([v.mode, v.baseMode], ['bypassPermissions', 'bypassPermissions']);
  }
  assert.equal(catalog.view(UNKNOWN)!.mode, 'acceptEdits', 'a mode there is stays');
  const c = buildClaudeLaunch(CLAUDE, { resume: false, cwd: dir, launch: { model: null, effort: null, mode: null } }, { args: [], env: {} }, {}, { sock: 's', exitFile: 'e' });
  assert.ok(!JSON.stringify(c).includes('locked'));
});

test('a locked session is dropped as the record is read, and nothing else of the chat', () => {
  assert.deepEqual(readProviderState(config.dataDir, LOCKED), { provider: 'gemini', handoff: true, model: 'gemini-4-neon-high', accepted: ['x'] });
  assert.deepEqual(readProviderState(config.dataDir, OPEN), { provider: 'gemini', threadId: 'open-thread', model: 'gemini-4-neon-high' });
  assert.equal(catalog.view(LOCKED)!.codexThreadId, null, 'nor is it shown');
});

test('its next message starts a new session in the normal app folder, handed the chat so far; the old one is never asked for', async () => {
  const r = await say(LOCKED, 'Go on');
  assert.deepEqual([r.argv, r.loaded, r.made, r.prompt.sessionId], [['acp'], [], 1, 'new-thread']);
  assert.match(r.prompt.prompt[0].text, new RegExp(`^Conversation handoff[\\s\\S]*Remember the blue door of ${LOCKED}`));
  assert.equal(r.prompt.prompt.at(-1)!.text, 'Go on');
  assert.ok(!r.all.includes('locked-thread'));
  assert.equal(engine.runtimes.get(LOCKED)!.shimVersion, SHIM_VERSION);
  await waitFor(() => state(LOCKED).threadId === 'new-thread' && state(LOCKED).handoff === false, 'the record');
  assert.ok(!('locked' in state(LOCKED)));
  const next = await say(LOCKED, 'And again');
  assert.deepEqual([next.argv, next.made, next.prompt.sessionId, next.prompt.prompt.map((b) => b.text)], [undefined, 0, 'new-thread', ['And again']], 'the same process, told once');
});

test('a session of the normal folder is taken up as before; one that is in neither starts anew with what was said', async () => {
  const kept = await say(OPEN, 'Go on');
  assert.deepEqual([kept.loaded, kept.made, kept.prompt.sessionId, kept.prompt.prompt.map((b) => b.text)], [['open-thread'], 0, 'open-thread', ['Go on']]);
  const lost = await say(UNKNOWN, 'Go on');
  assert.deepEqual([lost.loaded, lost.made, lost.prompt.sessionId], [['elsewhere-thread'], 1, 'new-thread']);
  assert.match(lost.prompt.prompt[0].text, /^Conversation handoff[\s\S]*Remember the blue door/);
});

test('in the browser, the old service worker goes only when its registration holds no other', async () => {
  const { retireServiceWorker } = await import('../web/src/retire-sw.ts');
  const g = globalThis as any, at = 'https://chat.test', old = { scriptURL: `${at}/sw.js` }, replacement = { scriptURL: `${at}/replacement.js` }, other = { scriptURL: `${at}/other.js` };
  const run = async (workers: object) => {
    const did: string[] = [];
    g.navigator.serviceWorker = { getRegistrations: async () => [{ active: null, waiting: null, installing: null, ...workers, unregister: async () => { did.push('unregistered'); return true; },
      pushManager: { getSubscription: async () => ({ unsubscribe: async () => { did.push('unsubscribed'); return true; } }) } }] };
    await retireServiceWorker(); return did;
  };
  const hadLocation = Object.getOwnPropertyDescriptor(g, 'location');
  Object.defineProperty(g, 'location', { value: { origin: at }, configurable: true });
  try {
    for (const workers of [{ active: old }, { waiting: old }, { installing: old }, { active: old, waiting: old }]) assert.deepEqual(await run(workers), ['unsubscribed', 'unregistered'], JSON.stringify(workers));
    for (const workers of [{ active: old, waiting: replacement }, { active: old, installing: replacement }, { active: other }, {}]) assert.deepEqual(await run(workers), [], JSON.stringify(workers));
  } finally {
    delete g.navigator.serviceWorker;
    if (hadLocation) Object.defineProperty(g, 'location', hadLocation); else delete g.location;
  }
});
