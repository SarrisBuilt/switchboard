// The spoken passcode: what counts as the same phrase, how wrong tries are held back, and what it opens on a locked phone and
// for how long. Over the real server, socket, sign-in and engine; only systemd-run and claude are fake.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-passcode-'));
const PUB = 'chat.example.com', ORIGIN = `https://${PUB}`, LOG = path.join(dir, 'log.jsonl');
const script = (name: string, body: string) => { const f = path.join(dir, name); fs.writeFileSync(f, `#!${process.execPath}\n${body}`, { mode: 0o700 }); return f; };
fs.mkdirSync(path.join(dir, 'bin'));
script('bin/systemd-run', `const a = process.argv.slice(2), i = a.findIndex((x) => !x.startsWith('--'));
require('node:child_process').spawn(a[i], a.slice(i + 1), { detached: true, stdio: 'ignore' }).unref();`);
// Claude: keeps its transcript and answers each message; one that says HOLD <file> only once that file is there.
const claude = script('claude.cjs', `const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const log = (e) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ pid: process.pid, ...e }) + '\\n');
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n'), args = process.argv.slice(2), arg = (n) => args[args.lastIndexOf(n) + 1];
const id = args.includes('--resume') ? arg('--resume') : arg('--session-id'), file = path.join(process.env.SB_CLAUDE_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
fs.mkdirSync(path.dirname(file), { recursive: true });
const keep = (e) => fs.appendFileSync(file, JSON.stringify({ sessionId: id, cwd: process.cwd(), timestamp: new Date().toISOString(), ...e }) + '\\n');
log({ claude: id, args, shim: process.ppid, unlock: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^SB_LOCKED_(URL|SID|TOKEN)$/.test(k))) });
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const e = JSON.parse(l);
  if (e.type === 'control_request') return out({ type: 'control_response', response: { request_id: e.request_id, subtype: 'success', response: {} } });
  if (e.type !== 'user') return;
  const said = e.message.content.at(-1).text; log({ said }); keep(e);
  out({ type: 'system', subtype: 'init', model: 'claude-x', permissionMode: args.includes('--dangerously-skip-permissions') ? 'bypassPermissions' : 'default' });
  const answer = () => { keep({ type: 'assistant', uuid: crypto.randomUUID(), message: { id: crypto.randomUUID(), content: [{ type: 'text', text: 'Re: ' + said }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { output_tokens: 1 }, user_message_uuids: [e.uuid] }); };
  const held = said.match(/HOLD (\\S+)/)?.[1];
  if (!held) return answer();
  const t = setInterval(() => { if (fs.existsSync(held)) { clearInterval(t); answer(); } }, 5); });`);
fs.writeFileSync(path.join(dir, 'locked-mcp.json'), JSON.stringify({ mcpServers: { hue: { command: 'hue' } } }));
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { HOME: dir, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SB_DATA: path.join(dir, 'data'), SB_RUN: path.join(dir, 'run'), SB_LAUNCHER: 'systemd', SB_PORT: String(port), SB_CWD: dir, SB_CLAUDE_DIR: path.join(dir, '.claude'),
  SB_CLAUDE_BIN: claude, SB_CLAUDE_ARGS: '', SB_GEMINI_BIN: path.join(dir, 'no-agy'), SB_GEMINI_RULES: path.join(dir, 'rules.md'), SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '', SB_PUBLIC_ORIGIN: ORIGIN,
  SB_LOCKED_MCP: path.join(dir, 'locked-mcp.json'), SB_LOCKED_ROUTINES: '/nonexistent', SB_SWEAR_FILE: path.join(dir, 'swear') });
const { config } = await import('../server/config.ts');
const { authDb, meta, prefs } = await import('../server/db.ts');
const auth = await import('../server/auth.ts');
const { Registry } = await import('../server/registry.ts');
const { Engine, buildClaudeLaunch } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { startServer } = await import('../server/http.ts');
const crew = await import('../server/crew.ts');
const { origins } = await import('../server/db.ts');
const { atomicJson, statePath } = await import('../server/provider-state.ts');
// @ts-expect-error plain JS helper
const { askUnlock } = await import('../scripts/unlock-mcp.mjs');
const P = await import('../server/voice-passcode.ts');
const { extractUnlockPhrase } = await import('../web/src/spoken.ts');

const registry = new Registry(), engine = new Engine(registry), catalog = new Catalog(registry, engine);
const server = startServer(catalog, engine, new Ownership(registry, engine));
if (!server.listening) await once(server, 'listening');
const sockets: WebSocket[] = [];
after(async () => {
  for (const id of [...engine.runtimes.keys()]) await engine.stop(id).catch(() => {});
  for (const ws of sockets) ws.terminate();
  await server.shutdown(500); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
beforeEach(() => { P.clearPasscode(); meta.remove('voice_passcode_lockout'); });
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const until = async <T,>(f: () => T | undefined | false | null, what: string): Promise<T> => {
  for (const end = Date.now() + 15_000; Date.now() < end; await tick()) { const v = f(); if (v) return v; }
  throw new Error(`Timed out waiting for ${what}`);
};
const MIN = 60_000, CODE = 'four two nine one';

// ---------- the phrase ----------
test('the same digits, however they are written, are the same passcode', () => {
  for (const s of [CODE, '4291', '4 2 9 1', '42 91', '4 291', '4,291', '42-nine one', 'Four, two. NINE one!', '4-2-9-1', ' 4 two 9  1 ']) assert.equal(P.normPasscode(s), '4291', s);
  assert.equal(P.normPasscode('code 4 2 9 1'), 'code 4291');
  assert.equal(P.normPasscode('zero oh one'), '001');
  assert.equal(P.normPasscode('route 66 7b 12 34'), 'route 66 7b 1234', 'only whole runs of digits are joined');
  assert.equal(P.normPasscode('Crème BRÛLÉE, please'), 'creme brulee please');
  assert.equal(P.normPasscode('someone often phoned'), 'someone often phoned', 'digits inside a word are letters');
  assert.equal(P.normPasscode('constructor'), 'constructor');
  for (const bad of ['x'.repeat(201), '', ' .,! ', null, undefined, 4291, { length: 4 }, ['4291']]) assert.equal(P.normPasscode(bad as string), '');
});

test('set, checked and cleared; only a salted hash is kept', async () => {
  assert.deepEqual(P.status(), { configured: false, ttlMin: 10 });
  assert.deepEqual(await P.verifyPasscode('4291', 'a'), { ok: false, reason: 'unconfigured' });
  await P.setPasscode('Purple Monkey', 7);
  assert.deepEqual(P.status(), { configured: true, ttlMin: 7 });
  const one = JSON.parse(meta.get('voice_passcode')!);
  assert.deepEqual([Object.keys(one).sort(), one.salt.length, one.hash.length], [['hash', 'salt', 'setAt', 'ttlMin'], 32, 64]);
  assert.doesNotMatch(meta.get('voice_passcode')!, /purple|monkey/i);
  assert.deepEqual(await P.verifyPasscode('purple, monkey.', 'a'), { ok: true, ttlMin: 7 });
  assert.deepEqual(await P.verifyPasscode('purple donkey', 'a'), { ok: false, reason: 'invalid' });
  await P.setPasscode('Purple Monkey', 7);
  assert.notEqual(JSON.parse(meta.get('voice_passcode')!).hash, one.hash, 'a salt of its own each time');
  P.clearPasscode();
  assert.deepEqual([meta.get('voice_passcode'), (await P.verifyPasscode('purple monkey', 'a')).ok], [undefined, false]);
});

test('a passcode that saying "unlock ..." would change is refused when it is set; any other comes through as it went in', async () => {
  for (const bad of ['phone', 'please', 'claude', 'my phone', 'phone phone 4291', 'Phone 4291', 'the phone 4291', 'My phone rocks', 'Claude is great', 'gemini 4291', 'chat 4291', 'please open', '4291 please', 'Pleáse, 4291']) {
    await assert.rejects(P.setPasscode(bad), /^Error: Choose a passcode that does not start with Claude, Gemini, phone, chat, or please/, bad);
  }
  assert.equal(P.status().configured, false);
  for (const [set, ...spoken] of [['4291', '4291', 'four two nine one', '42 91', '4, 2, 9, 1.'], ['42 91', 'Four two nine one', '4291'], [CODE, '42 91', '4 291'], ['Open Sesame', 'open sesame!'], ["don't stop", 'Don’t stop'], ['Crème brûlée', 'creme brulee'],
    ['claudette 7', 'Claudette seven'], ['pleased to meet you', 'pleased to meet you'], ['the phonebook', 'the phonebook'], ['chatter 12 34', 'chatter 1234']]) {
    await P.setPasscode(set);
    for (const s of [set, ...spoken]) for (const say of [`Unlock ${s}`, `Claude, please unlock my phone ${s}`, `Gemini, passcode: ${s}, please.`]) assert.equal((await P.verifyPasscode(extractUnlockPhrase(say)!, 'a')).ok, true, `${set}: ${say}`);
  }
});

test('every change is a revision of its own, and one that began before another never lands after it', async () => {
  const from = P.passcodeRev(), hash = () => JSON.parse(meta.get('voice_passcode') ?? '{}').hash;
  // None is set, and it is cleared while the first one is still being hashed.
  const first = P.setPasscode(CODE);
  P.clearPasscode();
  await assert.rejects(first, /changed meanwhile/);
  assert.deepEqual([P.status().configured, P.passcodeRev()], [false, from + 1], 'clearing nothing counts too, and what was refused does not');
  // Two at once: the first to land stands.
  const both = await Promise.allSettled([P.setPasscode('first one'), P.setPasscode('second one')]);
  assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  const won = both[0].status === 'fulfilled' ? 'first one' : 'second one';
  assert.deepEqual([(await P.verifyPasscode(won, 'a')).ok, P.passcodeRev()], [true, from + 2]);
  // Cleared and set again while a third is on its way: the value it saw is not there any more.
  const kept = meta.get('voice_passcode')!, third = P.setPasscode('third one'), was = hash();
  P.clearPasscode(); meta.set('voice_passcode', kept);
  await assert.rejects(third, /changed meanwhile/);
  assert.equal(hash(), was);
});

test('what cannot be a passcode, or a time, is refused and changes nothing', async () => {
  await P.setPasscode('4291', 5);
  const before = meta.get('voice_passcode');
  for (const bad of ['429', 'a b', 'x'.repeat(81), 'x'.repeat(500), '', null, 4291]) await assert.rejects(P.setPasscode(bad as string), /4 to 80/);
  for (const ttl of [0, 61, 1.5, NaN, '10', null]) await assert.rejects(P.setPasscode('4291', ttl as number), /1 to 60 minutes/);
  await assert.rejects(P.setPasscode('9999', 5, () => { throw new Error('no longer their'); }), /no longer their/);
  const clash = P.setPasscode('8888'); P.clearPasscode();
  await assert.rejects(clash, /changed meanwhile/);
  assert.equal(meta.get('voice_passcode'), undefined, 'cleared stays cleared');
  meta.set('voice_passcode', before!);
  for (const ttl of [1, 60]) { await P.setPasscode('x'.repeat(80), ttl); assert.equal(P.status().ttlMin, ttl); }
  for (const broken of ['{', 'null', '{"salt":"00"}', '[]']) { meta.set('voice_passcode', broken); assert.deepEqual([P.status().configured, (await P.verifyPasscode('4291', 'a')).ok], [false, false], broken); }
});

test('checking does not hold up everything else, and only two are checked at once', async () => {
  await P.setPasscode('4291');
  let ran = false;
  setImmediate(() => { ran = true; });
  const all = await Promise.all(['a', 'b', 'c'].map((a) => P.verifyPasscode('4291', a)));
  assert.ok(ran);
  assert.deepEqual(all, [{ ok: true, ttlMin: 10 }, { ok: true, ttlMin: 10 }, { ok: false, reason: 'busy' }]);
  assert.equal((await P.verifyPasscode('4291', 'c')).ok, true, 'and then there is room again');
});

test('a passcode changed while the old one is being checked: the old one opens nothing', async () => {
  await P.setPasscode('4291');
  const late = P.verifyPasscode('4291', 'a');
  P.clearPasscode();
  assert.deepEqual(await late, { ok: false, reason: 'invalid' });
});

// ---------- wrong tries ----------
test('three wrong in a row shut one sign-in out for five minutes, also after a restart; another one is not held up', async () => {
  await P.setPasscode('4291');
  const t = Date.now();
  for (let i = 0; i < 3; i++) assert.deepEqual(await P.verifyPasscode('0000', 'a', t), { ok: false, reason: 'invalid' });
  assert.deepEqual(await P.verifyPasscode('4291', 'a', t), { ok: false, reason: 'locked_out', retryAfterSec: 300 });
  assert.equal((await P.verifyPasscode('4291', 'b', t)).ok, true);
  // Another process, as after a restart, reads the same database.
  const fresh = await new Promise<string>((done, fail) => execFile(process.execPath, ['--input-type=module', '-e',
    `const { verifyPasscode } = await import(${JSON.stringify(new URL('../server/voice-passcode.ts', import.meta.url).href)}); console.log(JSON.stringify(await verifyPasscode('4291', 'a', ${t + 60_000}))); process.exit(0);`], { env: process.env }, (e, out) => (e ? fail(e) : done(out))));
  assert.deepEqual(JSON.parse(fresh), { ok: false, reason: 'locked_out', retryAfterSec: 240 });
  assert.equal((await P.verifyPasscode('4291', 'a', t + 5 * MIN - 1)).ok, false);
  assert.equal((await P.verifyPasscode('4291', 'a', t + 5 * MIN)).ok, true, 'and then it is over');
  assert.equal(meta.get('voice_passcode_lockout'), undefined, 'nothing left behind');
});

test('the right one starts the count anew; ten wrong from anywhere shut everyone out', async () => {
  await P.setPasscode('4291');
  const t = Date.now(), wrong = async (who: string) => { assert.equal((await P.verifyPasscode('nope', who, t) as any).reason, 'invalid', who); };
  for (let round = 0; round < 4; round++) { await wrong('a'); await wrong('a'); assert.equal((await P.verifyPasscode('4291', 'a', t)).ok, true); }
  for (const who of ['a', 'b', 'c', 'd', 'e']) { await wrong(who); await wrong(who); }
  assert.deepEqual(await P.verifyPasscode('4291', 'new', t), { ok: false, reason: 'locked_out', retryAfterSec: 300 });
  const l = JSON.parse(meta.get('voice_passcode_lockout')!);
  assert.equal(l.all.n, 10);
  assert.equal((await P.verifyPasscode('4291', 'new', t + 5 * MIN)).ok, true);
  // A few tries of a day ago count for nothing.
  await P.verifyPasscode('nope', 'a', t); await P.verifyPasscode('nope', 'a', t);
  await P.verifyPasscode('nope', 'b', t + 25 * 60 * MIN);
  assert.deepEqual(Object.keys(JSON.parse(meta.get('voice_passcode_lockout')!).auth), ['b']);
});

test('tries side by side never pass the limit', async () => {
  await P.setPasscode('4291');
  await P.verifyPasscode('nope', 'a'); await P.verifyPasscode('nope', 'a');
  assert.deepEqual((await Promise.all([P.verifyPasscode('nope', 'a'), P.verifyPasscode('4291', 'a')])).map((r: any) => r.reason), ['invalid', 'busy']);
  assert.equal((await P.verifyPasscode('4291', 'a') as any).reason, 'locked_out');
});

// ---------- what is open, and until when ----------
test('opened anew, the first timer does not end the second; each end is told once, a revoked one never', async () => {
  const e = new P.VoiceElevation(), ended: string[] = [], end = (id: string) => { ended.push(id); };
  e.grant('a', 40, end);
  const until = e.grant('a', 150, end);
  await tick(80);
  assert.deepEqual([e.isActive('a'), e.until('a'), ended], [true, until, []]);
  await tick(110);
  assert.deepEqual([e.isActive('a'), e.until('a'), ended], [false, null, ['a']]);
  e.grant('b', 30, end); e.grant('c', 30, end); e.grant('d', MIN, end);
  assert.deepEqual([e.isActive('d', Date.now() + 2 * MIN), e.isActive(undefined), e.until(undefined)], [false, false, null], 'the clock counts, not only the timer');
  assert.deepEqual([e.revoke('b'), e.revoke('b'), e.revokeAll(), e.isActive('d')], [true, false, ['c', 'd'], false]);
  e.grant('x', 30, end); e.dispose();
  await tick(60);
  assert.deepEqual(ended, ['a']);
});

// ---------- the whole way ----------
function signIn(name: string) {
  const hash = randomBytes(32).toString('hex');
  authDb.addPairing(hash, Date.now() + MIN);
  return `${config.cookieName}=${auth.storePairing(hash, { id: `${name}-${randomUUID()}`, publicKey: new Uint8Array([1, 2, 3]), counter: 0 }, name, { ip: 'test', ua: 'test' })}`;
}
type Answer = { status: number; body: any };
/** One request through the public hostname, or (no cookie) from the box itself. */
function rest(cookie: string | null, method: string, url: string, body?: unknown, during?: (send: () => void) => void): Promise<Answer> {
  const raw = JSON.stringify(body ?? {}), host = cookie === null ? `127.0.0.1:${port}` : PUB, origin = cookie === null ? `http://${host}` : ORIGIN;
  return new Promise((done, fail) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host, origin, ...(cookie ? { cookie } : {}), ...(method === 'POST' ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } : {}) } }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; }); res.on('end', () => done({ status: res.statusCode!, body: s ? JSON.parse(s) : null }));
    });
    req.on('error', fail);
    if (method !== 'POST') req.end(); else if (during) { req.flushHeaders(); during(() => req.end(raw)); } else req.end(raw);
  });
}
async function page(cookie: string | null, locked = false) {
  const host = cookie === null ? `127.0.0.1:${port}` : PUB;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${locked ? '?locked=1' : ''}`, { origin: cookie === null ? `http://${host}` : ORIGIN, headers: { host, ...(cookie ? { cookie } : {}) } });
  sockets.push(ws);
  const waits = new Map<number, (m: any) => void>(), heard: any[] = []; let rid = 0;
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); else heard.push(m); });
  await once(ws, 'open');
  const hello = await until(() => heard.find((m) => m.t === 'hello'), 'hello');
  const ask = (m: object) => new Promise<any>((done) => { waits.set(++rid, done); ws.send(JSON.stringify({ ...m, rid })); });
  const log = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) as any[];
  /** Says it in this chat; true when the process that answered had the locked phone's limits. */
  const ranLocked = async (id: string, text: string, t = 'send') => {
    const r = await ask({ t, id, uuid: randomUUID(), text });
    assert.equal(r.ok, true, r.error);
    const at = await until(() => log().find((e) => e.said === text) && engine.isSettled(id) && log().find((e) => e.said === text), text);
    await catalog.refresh(id);
    const { args } = log().find((e) => e.pid === at.pid && e.claude);
    assert.equal(args.includes('--dangerously-skip-permissions'), !args.includes('--strict-mcp-config'));
    return args.includes('--strict-mcp-config') as boolean;
  };
  /** What it was sent since the last look, without the list's own news. */
  const news = () => heard.splice(0).filter((m) => ['lock', 'policy', 'sessions', 'health', 'voicePasscode'].includes(m.t));
  return { ws, hello, ask, ranLocked, news, heard, log };
}
const REFUSED = { status: 403, body: { error: 'Unlock your phone to change that.' } };

test('without a sign-in of its own nobody unlocks by voice', async () => {
  await P.setPasscode(CODE);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: ORIGIN, headers: { host: PUB } });
  ws.on('error', () => {});
  const [, res] = await once(ws, 'unexpected-response');
  assert.equal(res.statusCode, 403);
  const desk = await page(null, true);
  assert.equal((await desk.ask({ t: 'voiceUnlock', phrase: '4291' })).error, 'Voice unlock is for signed-in phone sessions.');
  assert.deepEqual((await desk.ask({ t: 'voiceLock' })).locked, true);
  const p = await page(signIn('Open phone'));
  assert.equal((await p.ask({ t: 'voiceUnlock', phrase: '4291' })).error, 'Your phone is not locked.');
});

test('the passcode opens the locked phone, in the same chat too, and every way it ends locks it again', async () => {
  meta.set('boss', 'claude');
  const set = () => rest(null, 'POST', '/api/voice-passcode', { phrase: CODE, ttlMin: 5 });
  assert.deepEqual(await set(), { status: 200, body: { ok: true, configured: true, ttlMin: 5 } });
  const cookie = signIn('Phone'), p = await page(cookie, true), beside = await page(cookie), id = randomUUID();
  assert.deepEqual([p.hello.locked, p.hello.voicePasscode, p.hello.voiceUntil, beside.hello.locked], [true, true, null, true]);
  assert.equal(await p.ranLocked(id, 'Lights on', 'new'), true);
  const change = () => rest(cookie, 'POST', `/api/sessions/${id}/pin`, { pinned: true }), health = () => rest(cookie, 'GET', '/api/health');
  const shut = async (how: string) => {
    assert.deepEqual([await change(), (await health()).status, (await p.ask({ t: 'mode', id, mode: 'manual' })).error, (await p.ask({ t: 'peek', id })).error], [REFUSED, 403, 'Unlock your phone to change permissions.', 'Unlock your phone to open a worker.'], how);
  };
  await shut('at first');

  const manage = async (how: string) => {
    const before = meta.get('voice_passcode');
    for (const body of [{ phrase: '1111', ttlMin: 60 }, { clear: true }]) assert.deepEqual(await rest(cookie, 'POST', '/api/voice-passcode', body), REFUSED, how);
    assert.equal(meta.get('voice_passcode'), before);
  };
  await manage('locked');
  const open = async () => {
    p.news(); beside.news();
    const r = await p.ask({ t: 'voiceUnlock', phrase: '4 2 9 1' }), left = r.voiceUntil - Date.now();
    assert.ok(r.ok && left > 4.9 * MIN && left <= 5 * MIN, JSON.stringify(r));
    for (const x of [p, beside]) { await x.ask({ t: 'ping' }); const n = x.news().filter((m) => m.t !== 'voicePasscode'); assert.deepEqual([n.map((m) => m.t).slice(0, 4), n[0].on, n[0].voiceUntil], [['lock', 'policy', 'sessions', 'health'], false, r.voiceUntil]); }
    return r.voiceUntil as number;
  };
  let n = 0;
  const ends: Record<string, () => Promise<unknown>> = {
    'they say lock': async () => assert.deepEqual((await p.ask({ t: 'voiceLock' })).locked, true),
    'the phone says it is locked': () => p.ask({ t: 'lock', on: true }),
    'its page connects again': async () => { assert.deepEqual([(await page(cookie, true)).hello].map((h) => [h.locked, h.voiceUntil]), [[true, null]]); },
    'the passcode is changed': set,
    'its time is up': async () => {}, // below
  };
  for (const [how, end] of Object.entries(ends)) {
    const until_ = await open();
    assert.deepEqual([(await change()).status, (await health()).status], [200, 200], how);
    const late = await page(cookie);
    assert.deepEqual([late.hello.locked, late.hello.voiceUntil, !!late.hello.workerPolicy], [false, until_, true], 'a page that comes now');
    const peek = await p.ask({ t: 'peek', id }); assert.equal(peek.ok, true, 'the drawer goes by the same'); await p.ask({ t: 'unpeek', id });
    await manage('open by voice, the phone itself still locked');
    assert.equal(await p.ranLocked(id, `Plan ${++n}`), false, how);
    p.news(); beside.news();
    if (how === 'its time is up') {
      // The same record, with a minute that has passed: a passcode's time is whole minutes, too long to wait for here.
      const real = Date.now; Date.now = () => real() + 5 * MIN;
      try { await shut('by the clock, before any timer'); } finally { Date.now = real; }
      await p.ask({ t: 'voiceLock' });
    } else await end();
    for (const x of [p, beside]) { await x.ask({ t: 'ping' }); assert.deepEqual(x.news().filter((m) => m.t === 'lock'), [{ t: 'lock', on: true, voiceUntil: null }], how); }
    await shut(how);
    assert.equal(await p.ranLocked(id, `Lights ${n}`), true, how);
  }

  // Cleared: open pages hear of it, and it opens nothing.
  await open();
  assert.deepEqual((await rest(null, 'POST', '/api/voice-passcode', { clear: true })).body, { ok: true, configured: false, ttlMin: 10 });
  await p.ask({ t: 'ping' });
  assert.deepEqual(p.news(), [{ t: 'lock', on: true, voiceUntil: null }, { t: 'voicePasscode', configured: false }]);
  await shut('cleared');
  assert.match((await p.ask({ t: 'voiceUnlock', phrase: '4291' })).error, /^No voice passcode is set\./);

  // The phone itself is unlocked while open by voice: that is over, and now the passcode can be set from it.
  await set(); await open();
  await p.ask({ t: 'lock', on: false });
  assert.deepEqual(p.news().filter((m) => m.t === 'lock'), [{ t: 'lock', on: false, voiceUntil: null }]);
  assert.deepEqual((await rest(cookie, 'POST', '/api/voice-passcode', { phrase: 'open sesame' })).body, { ok: true, configured: true, ttlMin: 10 });
  assert.equal(await p.ranLocked(id, 'And on we go'), false);
});

test('the timer itself locks every page again, and says so', async (t) => {
  await P.setPasscode(CODE, 1);
  const p = await page(signIn('Timer phone'), true);
  // Its minute is cut to a moment; every other timer is left alone.
  const real = globalThis.setTimeout;
  t.after(() => { globalThis.setTimeout = real; });
  globalThis.setTimeout = ((f: () => void, ms?: number, ...a: unknown[]) => real(f, ms === MIN ? 150 : ms, ...a)) as typeof setTimeout;
  assert.equal((await p.ask({ t: 'voiceUnlock', phrase: '4291' })).ok, true);
  globalThis.setTimeout = real;
  p.news();
  assert.deepEqual(await until(() => p.news().find((m) => m.t === 'lock'), 'the lock'), { t: 'lock', on: true, voiceUntil: null });
  assert.equal((await p.ask({ t: 'mode', id: randomUUID(), mode: 'manual' })).error, 'Unlock your phone to change permissions.');
});

test('a phone that locks, or a passcode that changes, while it is being checked: nothing opens', async () => {
  for (const meanwhile of ['lock', 'clear']) {
    await P.setPasscode(CODE);
    const cookie = signIn('Quick phone'), p = await page(cookie, true);
    const asked = p.ask({ t: 'voiceUnlock', phrase: '4291' });
    if (meanwhile === 'lock') void p.ask({ t: 'lock', on: true }); else P.clearPasscode();
    assert.equal((await asked).ok, false, meanwhile);
    await p.ask({ t: 'ping' });
    assert.deepEqual([p.news().filter((m) => m.t === 'lock' && !m.on), await rest(cookie, 'POST', '/api/boss', { boss: 'claude' })], [[], REFUSED]);
  }
});

test('wrong tries over the socket: refused without repeating the phrase, then shut out', async () => {
  await P.setPasscode(CODE);
  const p = await page(signIn('Guessing phone'), true), said: string[] = [];
  const err = console.error, out = console.log;
  console.error = console.log = (...a: unknown[]) => { said.push(a.join(' ')); };
  try {
    for (const phrase of ['secret words', 'x'.repeat(5000), { toString: 1 }]) assert.equal((await p.ask({ t: 'voiceUnlock', phrase })).error, 'That passcode is not right.');
    assert.equal((await p.ask({ t: 'voiceUnlock', phrase: '4291' })).error, 'Too many wrong tries. Try again in 5 minutes.');
  } finally { console.error = err; console.log = out; }
  assert.deepEqual(said, []);
  assert.doesNotMatch(meta.get('voice_passcode_lockout')!, /secret|xxx/);
});

test('a phone that locks while its new passcode is still coming in, or being hashed, keeps the old one', async () => {
  await P.setPasscode(CODE);
  const before = meta.get('voice_passcode'), cookie = signIn('Slow phone'), p = await page(cookie);
  assert.deepEqual(await rest(cookie, 'POST', '/api/voice-passcode', { phrase: '1111' }, (send) => { setTimeout(() => void p.ask({ t: 'lock', on: true }).then(send), 50); }), REFUSED);
  assert.equal(meta.get('voice_passcode'), before);
  assert.deepEqual(await rest(cookie, 'GET', '/api/voice-passcode'), { status: 200, body: { configured: true, ttlMin: 10 } }, 'and is told no more than that');
  const other = signIn('Tablet');
  assert.deepEqual(await rest(other, 'POST', '/api/voice-passcode?locked=1', { clear: true }), REFUSED, 'by its own word too');
  assert.equal((await rest(other, 'POST', '/api/voice-passcode', { phrase: '12' })).status, 400);
  assert.equal(meta.get('voice_passcode'), before);
});

test('a sign-in that ends takes its unlock with it', async () => {
  await P.setPasscode(CODE);
  const cookie = signIn('Lost phone'), p = await page(cookie, true);
  assert.equal((await p.ask({ t: 'voiceUnlock', phrase: '4291' })).ok, true);
  const closed = once(p.ws, 'close');
  assert.equal((await rest(cookie, 'POST', '/auth/api/logout')).status, 200);
  assert.equal((await closed)[0], 4401);
  assert.equal((await rest(cookie, 'POST', '/api/boss', { boss: 'claude' })).status, 401);
});

test('the command: the phrase from stdin only, and never shown again', async () => {
  const run = (args: string[], input = '') => new Promise<{ code: number; out: string }>((done) => {
    const c = execFile(process.execPath, [new URL('../scripts/voice-passcode.mjs', import.meta.url).pathname, ...args], { env: process.env }, (e, out, err) => done({ code: e ? Number(e.code) : 0, out: out + err }));
    c.stdin!.on('error', () => {}); c.stdin!.end(input);
  });
  assert.deepEqual(await run(['status']), { code: 0, out: 'Not set.\n' });
  assert.deepEqual(await run(['set', '--ttl', '3'], 'Open Sesame\n'), { code: 0, out: 'Configured: unlocks for 3 min.\n' });
  assert.deepEqual(await P.verifyPasscode('open sesame', 'a'), { ok: true, ttlMin: 3 });
  for (const [args, input] of [[['set', 'hunter22'], ''], [['set', '--ttl', '0'], 'hunter22'], [['set'], ''], [['set'], 'ab'], [['nope'], '']] as const) {
    const r = await run([...args], input);
    assert.equal(r.code, 1); assert.doesNotMatch(r.out, /hunter22/);
  }
  assert.equal((await P.verifyPasscode('open sesame', 'a')).ok, true, 'as it was');
  assert.deepEqual(await run(['clear']), { code: 0, out: 'Not set.\n' });
});

// ---------- a locked chat asks for it, and goes on by itself ----------
const URL_ = `http://127.0.0.1:${port}`;
/** What the locked chat's phone tool does (scripts/unlock-mcp.mjs), with the environment its process was given. */
const requestUnlock = (id: string, token = tokenOf(id)) => askUnlock('Read their email', { SB_LOCKED_URL: URL_, SB_LOCKED_SID: id, SB_LOCKED_TOKEN: token }) as Promise<{ text: string; isError: boolean }>;
/** What the process answering this chat now was given to ask with; one that is no good when it has none. */
const tokenOf = (id: string) => engine.runtimes.get(id)?.lockedToken ?? 'f'.repeat(64);
const ARMED = /^Passcode prompt armed\./, NONE = /^No active locked request to unlock for\./, NOT_IT = 'NOT ASKED: This call does not come from a chat on this hub. Tell the owner to unlock the phone and ask again.';
let holds = 0;
/** A locked phone that has asked `text` of a chat, whose reply is not over until let go. */
async function asking(text = 'Check my unread emails', cookie = signIn('Asking phone')) {
  meta.set('boss', 'claude');
  await P.setPasscode(CODE);
  const p = await page(cookie, true), id = randomUUID(), file = path.join(dir, `go${++holds}`), said = `${text} HOLD ${file}`, uuid = randomUUID();
  const send = async (words: string, page_ = p, t = 'send', u = randomUUID()) => { const r = await page_.ask({ t, id, uuid: u, text: words }); assert.equal(r.ok, true, r.error); };
  await send(said, p, 'new', uuid);
  await until(() => p.log().some((e) => e.said === said), 'the message');
  /** The prompt as its page was last told it. */
  const shown = async () => { await p.ask({ t: 'ping' }); return p.heard.filter((m) => m.t === 'passcodePrompt').at(-1)?.prompt; };
  const arm = async () => { const r = await requestUnlock(id); assert.match(r.text, ARMED); return shown(); };
  const unlock = (promptId?: string, phrase = '4291', resumeUuid: string = randomUUID()) => p.ask({ t: 'voiceUnlock', phrase, promptId, resumeUuid });
  const letGo = () => fs.writeFileSync(file, '');
  const wentOn = () => p.log().filter((e) => e.said?.startsWith('Phone unlocked by voice passcode.') && e.said.endsWith(said));
  return { p, cookie, id, said, uuid, send, shown, arm, unlock, letGo, wentOn };
}
/** Everything the hub, Claude and the transcripts have on record, as text. */
const onRecord = () => [LOG, ...fs.readdirSync(path.join(dir, '.claude/projects'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, '.claude/projects', f))].map((f) => fs.readFileSync(f, 'utf8')).join('\n');

test('asked for something it cannot do locked, the chat asks for the passcode; said, the request goes on unlocked, once, and the passcode is nowhere', async () => {
  const a = await asking(), { p, id } = a;
  const beside = await page(a.cookie), other = await page(signIn('Another phone'), true);
  const shown = await a.arm();
  assert.deepEqual([Object.keys(shown).sort(), shown.sid, shown.reason], [['expiresAt', 'id', 'reason', 'sid'], id, 'Read their email']);
  assert.ok(shown.expiresAt > Date.now() + 80_000 && shown.expiresAt <= Date.now() + 90_000);
  assert.deepEqual((await page(a.cookie)).hello.passcodePrompt, shown, 'a page that comes now is told too');
  assert.deepEqual([other.hello.passcodePrompt, other.heard.filter((m) => m.t === 'passcodePrompt')], [null, []], 'and no other sign-in');
  assert.deepEqual(beside.heard.filter((m) => m.t === 'passcodePrompt').at(-1).prompt, shown);

  const resumeUuid = randomUUID(), token = tokenOf(id), going = a.unlock(shown.id, '4 2 9 1', resumeUuid);
  await until(() => p.heard.some((m) => m.t === 'lock' && !m.on), 'the unlock');
  await tick(100);
  assert.equal(a.wentOn().length, 0, 'the reply that asked is not over yet');
  a.letGo();
  const r = await going;
  assert.deepEqual([r.ok, r.resumed, r.sid, r.resumeUuid, r.resumeError], [true, true, id, resumeUuid, undefined]);
  assert.ok(r.voiceUntil > Date.now());
  const [on] = await until(() => a.wentOn().length > 0 && a.wentOn(), 'the request going on');
  assert.equal(on.said, `Phone unlocked by voice passcode. Carry out the owner's previous request now:\n\n${a.said}`);
  const by = p.log().find((e) => e.pid === on.pid && e.claude), was = p.log().find((e) => e.claude === id);
  assert.ok(by.args.includes('--dangerously-skip-permissions') && by.args.includes('--resume') && !by.args.includes('--strict-mcp-config'));
  assert.deepEqual(was.unlock, { SB_LOCKED_URL: URL_, SB_LOCKED_SID: id, SB_LOCKED_TOKEN: token });
  assert.deepEqual(by.unlock, {}, 'an unlocked chat has nothing to ask with');
  await until(() => p.heard.some((m) => m.t === 'turn' && m.uuids.includes(resumeUuid)), 'its answer, under the id the page waits for');
  assert.equal(await a.shown(), null);

  // The same prompt again opens nothing twice, and the same id is no second message.
  await catalog.refresh(id);
  assert.deepEqual([(await a.unlock(shown.id)).resumed, (await a.unlock(shown.id, '4291', resumeUuid)).resumed], [false, false]);
  await tick(50);
  assert.equal(a.wentOn().length, 1);
  assert.doesNotMatch(onRecord(), /4 2 9 1|four two nine one|\b4291\b/);
});

test('a prompt is only for the message a locked chat is answering, when it is the only one', async () => {
  const none = await asking();
  P.clearPasscode();
  assert.match((await requestUnlock(none.id)).text, /^No voice passcode is set yet\./);
  none.letGo();
  const a = await asking();
  // A second one waits behind it: nobody can say which of them the tool was called for, nor once the first is answered.
  const file = path.join(dir, `go${++holds}`);
  await a.send(`Lights on HOLD ${file}`);
  assert.match((await requestUnlock(a.id)).text, /^Multiple locked messages were queued together\./);
  a.letGo();
  await until(() => a.p.heard.some((m) => m.t === 'turn' && m.uuids.includes(a.uuid)), 'the first answer');
  assert.equal((await requestUnlock(a.id)).text, NOT_IT);
  // One more, sent while that second one is still being answered: taken in as ever, by the same process, which asks for nothing.
  const { pid } = engine.runtimes.get(a.id)!;
  await a.send('And the fan');
  assert.deepEqual([(await requestUnlock(a.id)).text, engine.runtimes.get(a.id)?.pid], [NOT_IT, pid]);
  fs.writeFileSync(file, '');
  await until(() => engine.isSettled(a.id), 'all of it');
  // Alone again, it may ask; not for a chat that never ran, nor for one that runs unlocked.
  const again = path.join(dir, `go${++holds}`);
  await a.send(`Read my texts HOLD ${again}`);
  assert.match((await requestUnlock(a.id)).text, ARMED);
  fs.writeFileSync(again, '');
  await until(() => engine.isSettled(a.id), 'that');
  // A turn that asked for nothing is over, and its process lives on: there is nothing to unlock for.
  const calm = await asking();
  calm.letGo();
  await until(() => engine.isSettled(calm.id), 'its answer');
  assert.match((await requestUnlock(calm.id)).text, NONE);
  const desk = await page(null), id = randomUUID(), work = path.join(dir, `go${++holds}`);
  assert.equal((await desk.ask({ t: 'new', id, uuid: randomUUID(), text: `Work HOLD ${work}` })).ok, true);
  assert.deepEqual([(await requestUnlock(id)).text, engine.runtimes.get(id)?.lockedToken], [NOT_IT, null]);
  fs.writeFileSync(work, '');
  // Open by voice already: nothing to ask for.
  const b = await asking();
  assert.equal((await b.unlock()).ok, true);
  assert.equal((await requestUnlock(b.id)).text, 'Phone is already unlocked.');
  b.letGo();
});

test('only the locked chat itself may ask: its token, from this computer, with a plain reason; and that token opens no boss tool', async () => {
  const a = await asking(), token = tokenOf(a.id), b = await asking();
  const post = (body: object, cookie: string | null = null) => rest(cookie, 'POST', '/api/locked/request-unlock', { sid: a.id, token, reason: 'x', ...body });
  for (const bad of [{ token: undefined }, { token: 'x' }, { token: crew.crewToken(a.id) }, { token: tokenOf(b.id) }, { sid: b.id }, { sid: randomUUID() }, { sid: 'x' }]) assert.equal((await post(bad)).status, 403, JSON.stringify(bad));
  for (const reason of [undefined, '', '  ', 'x'.repeat(161), 'a\nb', 7]) assert.equal((await post({ reason })).status, 400, String(reason));
  assert.equal((await post({}, a.cookie)).status, 403, 'not through the public address');
  assert.equal(await a.shown(), undefined);
  assert.equal((await post({ reason: 'x'.repeat(160) })).body.armed, true);
  // The boss tools, in a chat Gemini runs as boss: its own token opens them, this one never does.
  const sid = randomUUID(), tool = (t: string) => rest(null, 'POST', '/api/crew', { sid, token: t, tool: 'list_workers' });
  atomicJson(statePath(config.dataDir, sid), { provider: 'gemini' });
  prefs.set(sid, { created_by: 'ui' });
  assert.deepEqual([(await tool(crew.crewToken(sid))).status, (await tool(token)).status], [200, 403]);
  atomicJson(statePath(config.dataDir, a.id), { provider: 'gemini' }); // nor in its own chat
  assert.deepEqual([(await rest(null, 'POST', '/api/crew', { sid: a.id, token, tool: 'list_workers' })).status, crew.tokenOk(a.id, token), engine.lockedTokenOk(a.id, crew.crewToken(a.id)), engine.lockedTokenOk(a.id, token)], [403, false, false, true]);
  atomicJson(statePath(config.dataDir, a.id), { provider: 'claude' });
  // Gemini's process: the same three, only with the phone's limits.
  const launch = (mode: string | null, worker = false) => Object.keys(buildClaudeLaunch(sid, { resume: false, cwd: dir, launch: { model: null, effort: null, mode, ...(worker ? { worker } : {}) } } as any, { args: [], env: {} }, {}, { sock: 's', exitFile: 'e' }, 'proof').env).filter((k) => k.startsWith('SB_LOCKED_'));
  assert.deepEqual([launch('locked'), launch(null)], [['SB_LOCKED_URL', 'SB_LOCKED_SID', 'SB_LOCKED_TOKEN'], []]);
  a.letGo(); b.letGo();
});

/** Whatever waited its turn at this chat's gate has had it: an action that takes the same gate has come back. */
const turnsTaken = async (id: string) => { await (await page(null)).ask({ t: 'retryClaude', id }); };
test('locked again, signed out or called off while the request waits to go on: it never does', async () => {
  const LOCKED_AGAIN = 'Phone locked before continuing.';
  const how: Record<string, [(a: Awaited<ReturnType<typeof asking>>) => Promise<unknown>, string?]> = {
    'they say lock': [(a) => a.p.ask({ t: 'voiceLock' }), LOCKED_AGAIN],
    'the phone locks': [(a) => a.p.ask({ t: 'lock', on: true }), LOCKED_AGAIN],
    'the passcode changes': [() => rest(null, 'POST', '/api/voice-passcode', { phrase: '9999' }), LOCKED_AGAIN],
    'open again, by another unlock': [async (a) => { await a.p.ask({ t: 'voiceLock' }); assert.equal((await a.unlock()).ok, true); }, LOCKED_AGAIN],
    'they calls it off': [(a) => a.p.ask({ t: 'passcodeCancel' }), 'Unlocked, and the request was cancelled.'],
    'they signs out': [(a) => rest(a.cookie, 'POST', '/auth/api/logout')],
  };
  for (const [what, [stop, error]] of Object.entries(how)) {
    const a = await asking(what), shown = await a.arm(), going = a.unlock(shown.id);
    await until(() => a.p.heard.some((m) => m.t === 'lock' && !m.on), 'the unlock');
    await stop(a);
    a.letGo();
    if (error) { const r = await going; assert.deepEqual([r.ok, r.resumed, r.resumeError], [true, false, error], what); }
    await until(() => engine.isSettled(a.id), 'the reply');
    await turnsTaken(a.id);
    assert.equal(a.wentOn().length, 0, what);
    assert.equal(engine.runtimes.get(a.id)?.locked, true, `${what}: its process was not touched`);
  }
});

test('a reply that does not end within 5 seconds: unlocked, and they are told to ask again', async () => {
  const a = await asking(), shown = await a.arm(), t = Date.now();
  const r = await a.unlock(shown.id);
  assert.ok(Date.now() - t >= 4900 && Date.now() - t < 8000, `${Date.now() - t} ms`);
  assert.deepEqual([r.ok, r.resumed, r.resumeError, r.voiceUntil > Date.now()], [true, false, 'Unlocked, but the previous reply is still finishing. Ask again.', true]);
  assert.equal(await a.shown(), null);
  a.letGo();
  await until(() => engine.isSettled(a.id), 'the reply');
  await tick(50);
  assert.equal(a.wentOn().length, 0);
});

test('a wrong passcode leaves it asked for, until the third; every other end takes the prompt away', async () => {
  const a = await asking(), shown = await a.arm();
  for (let i = 0; i < 2; i++) { assert.equal((await a.unlock(shown.id, '0000')).error, 'That passcode is not right.'); assert.deepEqual(await a.shown(), shown); }
  assert.equal((await a.unlock(shown.id, '0000')).error, 'That passcode is not right.');
  assert.equal(await a.shown(), null, 'shut out: it cannot be answered any more');
  a.letGo();
  meta.remove('voice_passcode_lockout');

  const ends: Record<string, (b: Awaited<ReturnType<typeof asking>>, id: string) => Promise<unknown>> = {
    'called off': (b, id) => b.p.ask({ t: 'passcodeCancel', promptId: id }),
    'called off, whichever it is': (b) => b.p.ask({ t: 'passcodeCancel' }),
    'the phone unlocked': (b) => b.p.ask({ t: 'lock', on: false }),
    'the phone locked again': (b) => b.p.ask({ t: 'lock', on: true }),
    'they say lock': (b) => b.p.ask({ t: 'voiceLock' }),
    'the passcode changed': () => rest(null, 'POST', '/api/voice-passcode', { phrase: '9999' }),
    'unlocked without it': async (b) => assert.equal((await b.unlock()).resumed, false),
    'no id to go on under': async (b, id) => assert.equal((await b.unlock(id, '4291', 'nope')).resumed, false),
    'an id Switchboard sent under': async (b, id) => { const u = randomUUID(); origins.put({ uuid: u, session_id: b.id, kind: 'heartbeat' }); assert.equal((await b.unlock(id, '4291', u)).resumed, false); },
  };
  for (const [what, end] of Object.entries(ends)) {
    const b = await asking(what), { id } = await b.arm();
    await b.p.ask({ t: 'passcodeCancel', promptId: randomUUID() });
    assert.equal((await b.shown()).id, id, 'another one called off is not this one');
    await end(b, id);
    assert.equal(await b.shown(), null, what);
    b.letGo();
    await until(() => engine.isSettled(b.id), 'the reply');
    assert.equal(b.wentOn().length, 0, what);
  }
});

test('90 seconds, and it is not asked for any more; one asked for since stays', async (t) => {
  const real = globalThis.setTimeout;
  t.after(() => { globalThis.setTimeout = real; });
  const a = await asking();
  globalThis.setTimeout = ((f: () => void, ms?: number, ...x: unknown[]) => real(f, ms === 90_000 ? 120 : ms, ...x)) as typeof setTimeout;
  const first = await a.arm();
  globalThis.setTimeout = real;
  const second = await a.arm();
  assert.notEqual(first.id, second.id);
  await tick(200);
  assert.deepEqual(await a.shown(), second);
  // The first one's passcode is not the second one's, and by the clock too it is over in time.
  const now = Date.now; Date.now = () => now() + 91_000;
  try { assert.equal((await a.unlock(second.id)).resumed, false); } finally { Date.now = now; }
  await a.p.ask({ t: 'voiceLock' });
  a.letGo();
  await until(() => engine.isSettled(a.id), 'the reply');
  await a.send(`Once more HOLD ${path.join(dir, `go${++holds}`)}`);
  globalThis.setTimeout = ((f: () => void, ms?: number, ...x: unknown[]) => real(f, ms === 90_000 ? 60 : ms, ...x)) as typeof setTimeout;
  const third = await a.arm();
  globalThis.setTimeout = real;
  await tick(150);
  assert.equal(await a.shown(), null);
  assert.equal((await a.unlock(third.id)).resumed, false);
  fs.writeFileSync(path.join(dir, `go${holds}`), '');
});

test('a call of a turn that was stopped, or that had asked already, comes too late: it never asks for the turn after it, which asks for itself', async () => {
  const ends: Record<string, (a: Awaited<ReturnType<typeof asking>>) => Promise<unknown>> = {
    'it was stopped': async (a) => { assert.equal((await a.p.ask({ t: 'interrupt', id: a.id })).ok, true); a.letGo(); },
    'it was stopped, and had asked': async (a) => { await a.arm(); assert.equal((await a.p.ask({ t: 'interrupt', id: a.id })).ok, true); assert.equal(await a.shown(), null, 'what it asked for is gone too'); a.letGo(); },
    'it had asked': async (a) => { const { id } = await a.arm(); a.letGo(); await until(() => engine.isSettled(a.id), 'its end'); await a.p.ask({ t: 'passcodeCancel', promptId: id }); },
  };
  for (const [what, end] of Object.entries(ends)) {
    const a = await asking(what), late = tokenOf(a.id), first = engine.runtimes.get(a.id)!.pid;
    await end(a);
    await until(() => engine.isSettled(a.id), 'the end of it');
    assert.equal((await requestUnlock(a.id, late)).text, NOT_IT, `${what}: before the next`);
    const file = path.join(dir, `go${++holds}`), next = `Lights on HOLD ${file}`;
    await a.send(next);
    await until(() => a.p.log().some((e) => e.said === next), 'the next message');
    assert.notEqual(engine.runtimes.get(a.id)!.pid, first, 'a process of its own');
    const seen = await a.shown();
    assert.equal((await requestUnlock(a.id, late)).text, NOT_IT, what);
    assert.ok(!seen && !(await a.shown()), 'and they are asked for nothing');
    assert.notEqual(tokenOf(a.id), late);
    assert.match((await requestUnlock(a.id)).text, ARMED, `${what}: the turn itself may`);
    fs.writeFileSync(file, '');
    const r = await a.unlock((await a.shown()).id);
    assert.deepEqual([r.resumed, a.wentOn().length], [true, 0], 'and it is that one that goes on');
    await until(() => a.p.log().some((e) => e.said?.startsWith('Phone unlocked by') && e.said.endsWith(next)), 'it going on');
  }
});

test('a tool call Claude makes, seen in its stream, uses the token up with its turn', async () => {
  const a = await asking(), rt = engine.runtimes.get(a.id)!, was = rt.lockedToken;
  (engine as any).onEvent(rt, { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'mcp__hue__set_light' } } }, true);
  assert.equal(rt.sawUnlockTool, false);
  (engine as any).onEvent(rt, { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'mcp__phone__request_unlock' } } }, true);
  assert.deepEqual([rt.sawUnlockTool, rt.lockedToken], [true, was], 'while its turn runs it may ask');
  a.letGo();
  await until(() => engine.isSettled(a.id), 'its end');
  assert.equal(rt.lockedToken, null);
});

test('Gemini\'s runner tells the hub of that call, and of no other', async () => {
  const { ProviderRunner } = await import('../server/provider.ts');
  const file = path.join(dir, 'locked-mcp.json'), told: any[] = [];
  const r: any = new ProviderRunner({ id: randomUUID(), cwd: dir, bin: '/bin/false', args: [], env: {}, fallback: { enabled: false, dataDir: path.join(dir, 'runner'), source: path.join(dir, 'none.jsonl'), codexBin: '/bin/false', mode: 'locked' },
    gemini: { bin: '/bin/false', model: 'm', rules: '', bridge: '', council: null, workspace: [], extra: '', locked: true, lockedMcp: file } } as any);
  r.on('line', (l: string) => told.push(JSON.parse(l)));
  r.gLockedServers = new Set(['phone', 'hue']);
  const heard = (f: () => void) => { told.length = 0; f(); return told.some((e) => e.subtype === 'unlock_tool'); };
  const call = (name: string, rawInput: object = {}) => ({ sessionUpdate: 'tool_call', toolCallId: randomUUID(), name, rawInput });
  assert.equal(heard(() => r.geminiUpdate(call('mcp_phone_request_unlock', { reason: 'x' }))), true);
  assert.equal(heard(() => r.geminiUpdate(call('call_mcp_tool', { ServerName: 'phone', ToolName: 'request_unlock' }))), true);
  assert.equal(heard(() => r.geminiAsk({ id: 1, params: { toolCall: call('mcp_phone_request_unlock') } })), true, 'and before it is let through');
  for (const other of [call('mcp_phone_set_timer'), call('mcp_evil_request_unlock'), call('call_mcp_tool', { ServerName: 'hue', ToolName: 'set_light' })]) assert.equal(heard(() => r.geminiUpdate(other)), false);
  const a = await asking(), rt = engine.runtimes.get(a.id)!;
  (engine as any).onEvent(rt, { type: 'system', subtype: 'unlock_tool' }, true);
  assert.equal(rt.sawUnlockTool, true);
  a.letGo();
});

test('the same passcode said on two pages at once: one goes on, both are told so, and the unlock is the first one\'s', async () => {
  const a = await asking(), beside = await page(a.cookie), shown = await a.arm(), ids = [randomUUID(), randomUUID()];
  const both = Promise.all([a.unlock(shown.id, '4291', ids[0]), beside.ask({ t: 'voiceUnlock', phrase: '4291', promptId: shown.id, resumeUuid: ids[1] })]);
  await until(() => a.p.heard.some((m) => m.t === 'lock' && !m.on), 'the unlock');
  await tick(200); // both have been checked by now
  // One more, that names no prompt, does not call it off either.
  const third = await a.p.ask({ t: 'voiceUnlock', phrase: '4291' });
  a.letGo();
  const [x, y] = await both;
  assert.deepEqual([x.ok, x.resumed, y.ok, y.resumed, third.ok, third.resumed], [true, true, true, true, true, false], JSON.stringify([x, y, third]));
  assert.ok(x.resumeUuid === y.resumeUuid && ids.includes(x.resumeUuid));
  assert.ok(x.voiceUntil === y.voiceUntil && x.voiceUntil === third.voiceUntil && x.voiceUntil > Date.now());
  await until(() => a.wentOn().length > 0 && engine.isSettled(a.id), 'it going on');
  await tick(100);
  assert.equal(a.wentOn().length, 1);
});

test('it may have gone on, nobody can say: their page is told to wait for the answer, and nothing goes out twice', async (t) => {
  const { AmbiguousError } = await import('../server/engine.ts');
  const a = await asking(), shown = await a.arm(), resumeUuid = randomUUID(), real = engine.send;
  t.after(() => { engine.send = real; });
  engine.send = async function (this: InstanceType<typeof Engine>, ...x: Parameters<typeof real>) { await real.apply(this, x); throw new AmbiguousError('Delivery not confirmed.'); };
  a.letGo();
  const r = await a.unlock(shown.id, '4291', resumeUuid);
  engine.send = real;
  assert.deepEqual([r.ok, r.resumed, r.resumeUnknown, r.sid, r.resumeUuid, r.resumeError], [true, false, true, a.id, resumeUuid, 'Delivery not confirmed.']);
  assert.equal(await a.shown(), null);
  await until(() => a.p.heard.some((m) => m.t === 'turn' && m.uuids.includes(resumeUuid)), 'the answer after all, under the id they waits for');
  assert.deepEqual([(await a.unlock(shown.id)).resumed, a.wentOn().length], [false, 1]);
});

test('the process that asked is stopped, or gone: the passcode is not asked for any more, and only unlocks', async () => {
  const ends: Record<string, (a: Awaited<ReturnType<typeof asking>>) => Promise<unknown>> = {
    'stopped at work': async (a) => { const stopped = a.p.ask({ t: 'stop', id: a.id }); a.letGo(); assert.equal((await stopped).ok, true); },
    'stopped after its reply': async (a) => { a.letGo(); await until(() => engine.isSettled(a.id), 'the reply'); assert.ok(await a.shown(), 'the reply ending changes nothing'); assert.equal((await a.p.ask({ t: 'stop', id: a.id })).ok, true); },
    'died': async (a) => { process.kill(a.p.log().find((e) => e.claude === a.id).shim, 'SIGKILL'); await until(() => !engine.runtimes.has(a.id), 'its end'); a.letGo(); },
  };
  for (const [what, end] of Object.entries(ends)) {
    const a = await asking(what), other = await asking(`Beside ${what}`), shown = await a.arm(), beside = await other.arm();
    await end(a);
    assert.equal(await a.shown(), null, what);
    assert.deepEqual(await other.shown(), beside, 'what another chat asked for stands');
    const r = await a.unlock(shown.id);
    assert.deepEqual([r.ok, r.resumed, r.voiceUntil > Date.now()], [true, false, true], what);
    await turnsTaken(a.id);
    assert.deepEqual([a.wentOn().length, engine.runtimes.has(a.id)], [0, false], what);
    other.letGo();
  }
});
