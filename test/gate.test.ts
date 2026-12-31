// Who gets in (server/http.ts gate): this computer directly, or the owner over `tailscale serve`, for exactly the host it is set up
// on. Everything else is refused, on plain requests and on the socket alike, and every write names its own origin.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-gate-')), TAIL = 'box.example.ts.net', OWNER = 'owner@example.com';
// Set before the server modules load: they read the environment once. The host is written as somebody may type it.
Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '', SB_TAILNET_HOST: ' Box.Example.ts.net', SB_TAILNET_PORT: '', SB_OWNER: OWNER });
const { startServer } = await import('../server/http.ts');
const { config } = await import('../server/config.ts');
const { meta } = await import('../server/db.ts');
const catalog = Object.assign(new EventEmitter(), { list: () => [], open() { return null; }, close() {}, conv: async () => null, view: () => null, transcriptPath: () => null, touch() {}, cutFor: () => null, viewing: () => false });
const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], noteUser() {}, isSettled: () => true });
let server: ReturnType<typeof startServer>;
before(async () => { server = startServer(catalog as any, engine as any, { exclusive: (_: string, fn: () => unknown) => fn() } as any); if (!server.listening) await once(server, 'listening'); });
after(async () => { await server.shutdown(200); fs.rmSync(dir, { recursive: true, force: true }); });

type Headers = Record<string, string>;
const request = (method: string, at: string, headers: Headers, body?: object) => new Promise<{ code: number; headers: http.IncomingHttpHeaders; body: string }>((done, fail) => {
  const r = http.request({ port, host: '127.0.0.1', method, path: at, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
    let s = ''; res.setEncoding('utf8').on('data', (d) => { s += d; }).on('end', () => done({ code: res.statusCode!, headers: res.headers, body: s }));
  });
  r.on('error', fail); r.end(body ? JSON.stringify(body) : undefined);
});
/** The status line a socket asked for this way gets: 101 is in. */
const upgrade = (headers: Headers, at = '/ws') => new Promise<number>((done, fail) => {
  const r = http.request({ port, host: '127.0.0.1', path: at, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
  r.on('upgrade', (res, socket) => { socket.destroy(); done(res.statusCode!); });
  r.on('response', (res) => { res.resume(); done(res.statusCode!); });
  r.on('error', fail); r.end();
});
const LOCAL = `127.0.0.1:${port}`, login = { 'tailscale-user-login': OWNER };
/** What tailscale serve adds to a request of the owner's. */
const serve: Headers = { ...login, 'tailscale-user-name': 'Owner', 'tailscale-user-profile-pic': 'https://example.com/p.png', 'x-forwarded-for': '100.64.0.2', 'x-forwarded-host': TAIL, 'x-forwarded-proto': 'https' };
/** A read, a write and the socket, asked for the same way; `origin` goes with the two that need one. */
const all = async (host: string, headers: Headers, origin: string) => [
  (await request('GET', '/api/boss', { host, ...headers })).code,
  (await request('POST', '/api/boss', { host, ...headers, origin }, { boss: 'claude' })).code,
  await upgrade({ host, ...headers, origin }),
];

test('this computer gets in on either of its own names, and no other', async () => {
  for (const host of [LOCAL, `localhost:${port}`]) assert.deepEqual(await all(host, {}, `http://${host}`), [200, 200, 101], host);
  for (const host of ['evil.test', `evil.test:${port}`, '127.0.0.1', 'localhost', `127.0.0.1:${port + 1}`, `[::1]:${port}`]) assert.deepEqual(await all(host, {}, `http://${host}`), [421, 421, 403], host);
});

test('the tailnet: the exact host and the owner\'s login together', async () => {
  assert.deepEqual(await all(TAIL, serve, `https://${TAIL}`), [200, 200, 101]);
  assert.deepEqual(await all(TAIL.toUpperCase(), serve, `https://${TAIL}`), [200, 200, 101], 'a host name has no case');
});

test('the owner\'s login with any other host is refused', async () => {
  for (const host of ['evil.test', `other.example.ts.net`, `${TAIL}:8443`, `${TAIL}.evil.test`, `x.${TAIL}`, `${TAIL}.`, LOCAL, `localhost:${port}`]) {
    for (const headers of [login, serve]) assert.deepEqual(await all(host, headers, `https://${host}`), [403, 403, 403], host);
    assert.equal(await upgrade({ host, ...login, origin: `http://${host}` }), 403, host);
  }
});

test('the tailnet host without the owner\'s login is refused', async () => {
  const { 'tailscale-user-login': _, ...none } = serve;
  for (const headers of [{}, none, { ...serve, 'tailscale-user-login': 'guest@example.com' }, { ...serve, 'tailscale-user-login': '' }, { ...serve, 'tailscale-user-login': OWNER.toUpperCase() }, { ...serve, 'tailscale-user-login': `${OWNER}, guest@example.com` }]) {
    assert.deepEqual(await all(TAIL, headers, `https://${TAIL}`), [403, 403, 403], JSON.stringify(headers));
  }
});

test('with no owner set, or no tailnet host, nobody comes in that way', async () => {
  const was = { owner: config.owner, tailnetHost: config.tailnetHost };
  try {
    config.owner = '';
    for (const headers of [serve, {}, { 'tailscale-user-login': '' }]) assert.deepEqual(await all(TAIL, headers, `https://${TAIL}`), [403, 403, 403]);
    Object.assign(config, was, { tailnetHost: '' });
    assert.deepEqual(await all(TAIL, serve, `https://${TAIL}`), [403, 403, 403]);
    assert.deepEqual(await all('', serve, 'https://'), [403, 403, 403]);
  } finally { Object.assign(config, was); }
});

test('a tailnet port of its own is part of the host', async () => {
  const was = config.tailnetPort;
  try {
    config.tailnetPort = 8443;
    assert.deepEqual(await all(`${TAIL}:8443`, serve, `https://${TAIL}:8443`), [200, 200, 101]);
    assert.deepEqual(await all(TAIL, serve, `https://${TAIL}`), [403, 403, 403]);
    assert.deepEqual(await all(`${TAIL}:443`, serve, `https://${TAIL}:443`), [403, 403, 403]);
  } finally { config.tailnetPort = was; }
});

test('what came through a proxy is refused, whoever it names', async () => {
  for (const [name, value] of [['x-forwarded-for', '10.0.0.1'], ['x-forwarded-host', LOCAL], ['x-forwarded-proto', 'https'], ['forwarded', 'for=10.0.0.1'], ['via', '1.1 proxy'], ['x-real-ip', '10.0.0.1'], ['cf-connecting-ip', '10.0.0.1'], ['cf-ray', 'x'], ['tailscale-user-name', 'Owner']]) {
    assert.deepEqual(await all(LOCAL, { [name]: value }, `http://${LOCAL}`), [403, 403, 403], `this computer, ${name}`);
  }
  for (const name of ['forwarded', 'via', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'x-forwarded-server', 'x-original-host']) {
    assert.deepEqual(await all(TAIL, { ...serve, [name]: 'x' }, `https://${TAIL}`), [403, 403, 403], `the tailnet, ${name}`);
  }
});

test('a write and the socket name exactly the origin they came in on', async () => {
  meta.set('boss', 'gemini');
  for (const [host, headers, origins] of [
    [LOCAL, {}, ['', 'null', 'http://evil.test', `https://${LOCAL}`, `http://localhost:${port}`, `http://127.0.0.1:${port + 1}`, `https://${TAIL}`]],
    [TAIL, serve, ['', 'null', 'https://evil.test', `http://${TAIL}`, `https://${TAIL}:8443`, `http://${LOCAL}`]],
  ] as [string, Headers, string[]][]) {
    for (const origin of [undefined, ...origins]) {
      const o: Headers = origin === undefined ? {} : { origin };
      assert.equal((await request('POST', '/api/boss', { host, ...headers, ...o }, { boss: 'codex' })).code, 403, `${host} from ${origin}`);
      assert.equal(await upgrade({ host, ...headers, ...o }), 403, `${host} from ${origin}`);
    }
    assert.equal((await request('GET', '/api/boss', { host, ...headers, 'sec-fetch-site': 'cross-site' })).code, 403, 'a read another site makes the browser send');
  }
  assert.equal(meta.get('boss'), 'gemini', 'none of them changed anything');
  assert.equal(await upgrade({ host: LOCAL, origin: `http://${LOCAL}` }, '/other'), 403, 'and there is one socket');
});

test('every answer has the security headers, a refusal too, and what is gone is gone', async () => {
  for (const [r, kept] of [[await request('GET', '/api/boss', { host: LOCAL }), 'no-store'], [await request('GET', '/', { host: 'evil.test' }), 'no-store']] as const) {
    assert.match(String(r.headers['content-security-policy']), /default-src 'self'/);
    assert.deepEqual([r.headers['x-frame-options'], r.headers['x-content-type-options'], r.headers['referrer-policy'], r.headers['cache-control']], ['DENY', 'nosniff', 'no-referrer', kept]);
  }
  for (const at of ['/api/devices', '/api/link', '/api/inbox', '/api/voice', '/api/voice/viewing', '/api/voice-passcode']) assert.equal((await request('GET', at, { host: LOCAL })).code, 405, at);
  for (const at of ['/api/devices/pair', '/api/link/answer', '/api/inbox/send', '/api/push/subscribe', '/api/voice/speak', '/api/voice-passcode', '/api/locked/request-unlock']) assert.equal((await request('POST', at, { host: LOCAL, origin: `http://${LOCAL}` }, {})).code, 404, at);
  assert.equal((await request('POST', '/auth/api/login/options', { host: LOCAL, origin: `http://${LOCAL}` }, {})).code, 405);
  assert.equal((await request('GET', '/sw.js', { host: LOCAL })).code, 404);
  assert.equal((await request('GET', '/.well-known/assetlinks.json', { host: LOCAL })).code, 404);
});
