// A locked phone's plain requests, over the real server and a real sign-in: it may talk, and it changes nothing. Every write
// the server knows is tried locked, with the whole database compared before and after.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-lockrest-'));
const PUB = 'chat.example.com', ORIGIN = `https://${PUB}`;
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '', SB_CLAUDE_DIR: path.join(dir, 'claude-home'), SB_CWD: dir,
  SB_PUBLIC_ORIGIN: ORIGIN, SB_GEMINI_BIN: path.join(dir, 'no-agy'), SB_GEMINI_RULES: path.join(dir, 'rules.md'), HOME: dir, SB_SWEAR_FILE: path.join(dir, 'swear') }); // the swear switch is a file of the owner's: never their here
const { startServer } = await import('../server/http.ts');
const { Registry } = await import('../server/registry.ts');
const { Engine } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { config } = await import('../server/config.ts');
const { authDb, groups, meta, mutate, prefs } = await import('../server/db.ts');
const crew = await import('../server/crew.ts');
const auth = await import('../server/auth.ts');

const registry = new Registry(), engine = new Engine(registry), catalog = new Catalog(registry, engine);
const server = startServer(catalog, engine, new Ownership(registry, engine));
if (!server.listening) await once(server, 'listening');
const sockets: WebSocket[] = [];
after(async () => { for (const ws of sockets) ws.terminate(); await server.shutdown(300); fs.rmSync(dir, { recursive: true, force: true }); });

/** A paired device with a live sign-in, made the way pairing makes one. */
function signIn(name: string) {
  const hash = randomBytes(32).toString('hex');
  authDb.addPairing(hash, Date.now() + 60_000);
  return `${config.cookieName}=${auth.storePairing(hash, { id: name, publicKey: new Uint8Array([1, 2, 3]), counter: 0 }, name, { ip: 'test', ua: 'test' })}`;
}
type Answer = { status: number; body: any };
/** One request through the public hostname. `body`: a Buffer goes as it is, anything else as JSON. */
function post(cookie: string, url: string, body: unknown = {}, during?: (send: () => void) => void): Promise<Answer> {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  return new Promise((done, fail) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: url, headers: { host: PUB, origin: ORIGIN, cookie, 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json', 'content-length': raw.length } }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; }); res.on('end', () => done({ status: res.statusCode!, body: s ? JSON.parse(s) : null }));
    });
    req.on('error', fail);
    if (during) { req.flushHeaders(); during(() => req.end(raw)); } else req.end(raw);
  });
}
async function page(cookie: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: ORIGIN, headers: { host: PUB, cookie } });
  sockets.push(ws);
  const waits = new Map<number, (m: any) => void>(); let rid = 0;
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); });
  await once(ws, 'open');
  const lock = async (on: boolean) => { const r = await new Promise<any>((f) => { waits.set(++rid, f); ws.send(JSON.stringify({ t: 'lock', on, rid })); }); assert.equal(r.ok, true); };
  return { lock };
}
/** Every row of every table, but for when a sign-in was last seen: asking is being seen. */
function everything() {
  const db = new DatabaseSync(path.join(dir, 'switchboard.sqlite'), { readOnly: true });
  try {
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    return Object.fromEntries(names.map((n) => [n, JSON.stringify(db.prepare(`SELECT * FROM "${n}"`).all(), (k, v) => (k === 'last_seen_at' ? undefined : v))]));
  } finally { db.close(); }
}
const REFUSED = { status: 403, body: { error: 'Unlock your phone to change that.' } };
const sub = () => { const k = createECDH('prime256v1'); k.generateKeys(); return { endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, keys: { p256dh: k.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }; };

test('a locked phone changes nothing by plain request, and the same requests work once it is unlocked', async () => {
  const cookie = signIn('Phone'), other = signIn('Tablet'), p = await page(cookie);
  signIn('laptop');
  const id = randomUUID(), idle = randomUUID();
  prefs.set(id, { created_by: 'ui', cwd: dir, created_at: Date.now(), name: 'Work' });
  prefs.set(idle, { created_by: 'ui', cwd: dir, created_at: 1000 });
  for (const g of ['g1', 'g2', 'g3']) groups.insert(g, g);
  const setup = crew.setups.save({ name: 'Mine', boss: 'claude' });
  const token = mutate('Renamed', [['prefs', id, ['name']]], () => prefs.set(id, { name: 'Renamed' }));
  meta.set('boss', 'claude');
  // In an order in which each works after the ones before it.
  const writes: [string, unknown][] = [['/api/undo', { token }], [`/api/sessions/${id}/name`, { name: 'x' }], [`/api/sessions/${id}/group`, { groupId: 'g1' }], [`/api/sessions/${id}/pin`, { pinned: true }],
    [`/api/sessions/${id}/done`, { done: true }], [`/api/sessions/${id}/archive`, { archived: true }], ['/api/sessions/archive-idle', { days: 1 }], [`/api/sessions/${id}/files?name=a.txt`, Buffer.from('hello')],
    ['/api/groups', { name: 'New' }], ['/api/groups/order', { ids: ['g3', 'g2', 'g1'] }], ['/api/groups/g2/name', { name: 'y' }], ['/api/groups/g3/delete', {}],
    ['/api/boss', { boss: 'gemini' }], ['/api/setups', { setup: { name: 'Another', boss: 'claude' } }], ['/api/setups/delete', { id: setup.id }], ['/api/swear', { on: true }],
    ['/api/push/unsubscribe', { endpoint: 'x' }], ['/api/devices/laptop/remove', {}]];
  await p.lock(true);
  const before = everything(), swear = (await get(cookie, '/api/swear')).on;
  for (const [url, body] of [...writes, ['/api/devices/pair', {}], ['/api/push/test', { endpoint: 'x' }], ['/api/no-such-thing', {}], ['/api//boss', { boss: 'gemini' }]] as [string, unknown][]) {
    assert.deepEqual(await post(cookie, url, body), REFUSED, url);
  }
  // By its own word alone, from a sign-in that is not locked.
  for (const [url, body] of writes) assert.deepEqual(await post(other, `${url}${url.includes('?') ? '&' : '?'}locked=1`, body), REFUSED, url);
  assert.deepEqual(everything(), before, 'not one row of any table');
  assert.ok(Object.keys(before).length > 8 && before.prefs.includes('Renamed'), 'and the tables were read');
  assert.equal(fs.existsSync(path.join(dir, 'files')), false, 'nor a file');
  assert.equal((await get(cookie, '/api/swear')).on, swear);

  await p.lock(false);
  for (const [url, body] of writes) { const r = await post(cookie, url, body); assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.body)}`); }
  await post(cookie, '/api/swear', { on: swear });
  assert.deepEqual([prefs.get(id)?.name, prefs.get(id)?.archived, prefs.get(idle)?.archived, meta.get('boss'), groups.get('g2')?.name, authDb.devices().some((d) => d.name === 'laptop')], ['x', 1, 1, 'gemini', 'y', false]);
});
/** What a page reads. */
function get(cookie: string, url: string): Promise<any> {
  return new Promise((done, fail) => http.get({ host: '127.0.0.1', port, path: url, headers: { host: PUB, cookie } }, (res) => { let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => done(JSON.parse(s))); }).on('error', fail));
}

test('another device is not held up by it', async () => {
  const phone = signIn('Phone 2'), desk = signIn('Desk 2'), id = randomUUID();
  prefs.set(id, { created_by: 'ui', cwd: dir, created_at: Date.now() });
  await (await page(phone)).lock(true);
  assert.deepEqual(await post(phone, `/api/sessions/${id}/pin`, { pinned: true }), REFUSED);
  assert.equal((await post(desk, `/api/sessions/${id}/pin`, { pinned: true })).status, 200);
});

test('a phone that locks while its request is still coming in changes nothing; a big upload is refused with an answer', async () => {
  const cookie = signIn('Phone 3'), p = await page(cookie), id = randomUUID();
  prefs.set(id, { created_by: 'ui', cwd: dir, created_at: Date.now(), name: 'Before' });
  const r = await post(cookie, `/api/sessions/${id}/name`, { name: 'After' }, (send) => { setTimeout(() => void p.lock(true).then(send), 100); });
  assert.deepEqual([r, prefs.get(id)?.name], [REFUSED, 'Before']);
  for (let i = 0; i < 5; i++) assert.deepEqual(await post(cookie, `/api/sessions/${id}/files?name=big.bin`, Buffer.alloc(20 << 20)), REFUSED);
});

test('an upload still coming in when the phone locks, or its sign-in ends, is refused and leaves no file, staged or saved', async () => {
  const root = path.join(dir, 'files'), body = Buffer.alloc(300_000, 'x');
  const onDisk = () => (fs.existsSync(root) ? fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort() : []);
  const before = onDisk();
  /** Half the body, then `during` once that half is on disk, then the rest. */
  const upload = (cookie: string, id: string, during: () => Promise<unknown>) => new Promise<Answer>((done, fail) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/sessions/${id}/files?name=plan.txt`, headers: { host: PUB, origin: ORIGIN, cookie, 'content-length': body.length } }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; }); res.on('end', () => done({ status: res.statusCode!, body: JSON.parse(s) }));
    });
    req.on('error', fail);
    req.write(body.subarray(0, 150_000));
    void (async () => {
      const staged = () => onDisk().find((f) => f.includes(id) && f.endsWith('.part') && fs.statSync(f).size > 0);
      for (const end = Date.now() + 5000; !staged();) { if (Date.now() > end) throw new Error('nothing was staged'); await new Promise((r) => setTimeout(r, 5)); }
      await during();
      req.end(body.subarray(150_000));
    })().catch(fail);
  });
  const cookie = signIn('Phone 5'), p = await page(cookie), id = randomUUID();
  assert.deepEqual(await upload(cookie, id, () => p.lock(true)), REFUSED);
  assert.deepEqual(onDisk(), before);
  await p.lock(false);
  const gone = signIn('Phone 6');
  assert.deepEqual(await upload(gone, id, () => post(gone, '/auth/api/logout')), { status: 401, body: { error: 'Sign in first' } });
  assert.deepEqual(onDisk(), before);
  // Left alone, the same upload is saved, whole; and one locked and unlocked again by its end is too.
  for (const during of [async () => {}, async () => { await p.lock(true); await p.lock(false); }]) assert.equal((await upload(cookie, id, during)).status, 200);
  const saved = onDisk().filter((f) => !before.includes(f));
  assert.deepEqual(saved.map((f) => [path.basename(f), fs.statSync(f).size]), [['plan.txt', body.length], ['plan.txt', body.length]]);
});

test('what a locked phone needs still works: its voice, its background link, its alerts and its sign-out', async () => {
  const cookie = signIn('Phone 4'), p = await page(cookie);
  await p.lock(true);
  const works = async (url: string, body: unknown = {}) => { const r = await post(cookie, url, body); assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.body)}`); return r.body; };
  assert.equal((await works('/api/voice/route', { text: 'Gemini, lights on' })).parts.length, 1);
  await works('/api/voice/ended', { id: 'x' });
  await works('/api/link/answer', { op: randomUUID(), data: {} });
  await works('/api/push/subscribe', sub());
  // These two are let through to their own answers.
  assert.deepEqual(await post(cookie, '/api/voice/transcribe', Buffer.from('x')), { status: 400, body: { error: 'Not audio' } });
  assert.equal((await post(cookie, '/api/voice/speak', { text: '' })).status, 400);
  await works('/auth/api/logout');
  assert.equal((await post(cookie, '/api/voice/ended', {})).status, 401, 'signed out');
});
