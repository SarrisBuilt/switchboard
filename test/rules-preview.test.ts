// The rules inspector's server side: the two texts of the Gemini rule sheet, how they stand, and that neither they nor the
// workers' limits reach a locked phone.
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { setupNote, withSetup, baseName } from '../web/src/rules-view.ts';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-preview-'));
const PUB = 'chat.example.com';
// Set before the server modules load: they read the environment once.
Object.assign(process.env, {
  SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CLAUDE_DIR: path.join(dir, 'claude-home'), SB_CWD: dir,
  SB_PUBLIC_ORIGIN: `https://${PUB}`, SB_GEMINI_RULES: path.join(dir, 'decoy-rules.md'), SB_GEMINI_BIN: path.join(dir, 'no-agy'),
});
const { startServer } = await import('../server/http.ts');
const { HealthBoard } = await import('../server/health.ts');
const { Effects } = await import('../server/effects.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { config } = await import('../server/config.ts');
const { previewGeminiRules, renderGeminiRules, writeGeminiRules, checkGeminiRules, rulesMonitor } = await import('../server/gemini-rules.ts');
const { WORKER_POLICY, WORKER_TOOLS } = await import('../server/worker-policy.ts');
const auth = await import('../server/auth.ts');
const crew = await import('../server/crew.ts');

const alive = setInterval(() => {}, 1000); // no timer under test holds a process open
after(() => { clearInterval(alive); fs.rmSync(dir, { recursive: true, force: true }); });

/** Sources and a place for the sheet, in a folder of their own. */
function sheet() {
  const here = fs.mkdtempSync(path.join(dir, 'rules-')), claudeMd = path.join(here, 'CLAUDE.md'), out = path.join(here, 'out', 'gemini-rules.md');
  fs.writeFileSync(path.join(here, 'boss.md'), '# Boss\n'); fs.writeFileSync(path.join(here, 'tools.md'), '## Tools\n'); fs.writeFileSync(claudeMd, 'Be brief é.\n');
  return { here, claudeMd, out, opts: { here, claudeMd } };
}

test('the preview has both texts and says how they stand: missing, current, stale', () => {
  const s = sheet(), look = () => previewGeminiRules(s.out, s.opts), said = () => { const { status, detail } = checkGeminiRules(s.out, s.opts); return { status, detail }; };
  const first = renderGeminiRules(s.opts), sources = ['boss.md', 'tools.md', 'CLAUDE.md'].map((f) => path.join(s.here, f));
  assert.deepEqual(look(), { ...said(), path: s.out, liveText: null, assembledText: first.text, chars: first.text.length, sources });
  assert.equal(look().status, 'missing');
  assert.ok(!fs.existsSync(s.out), 'looking writes nothing');
  writeGeminiRules(s.out, s.opts);
  assert.deepEqual(look(), { status: 'current', detail: 'Current', path: s.out, liveText: first.text, assembledText: first.text, chars: first.text.length, sources });
  fs.appendFileSync(s.claudeMd, 'And kind.\n');
  const now = renderGeminiRules(s.opts).text;
  assert.deepEqual(look(), { ...said(), path: s.out, liveText: first.text, assembledText: now, chars: now.length, sources });
  assert.equal(look().status, 'stale');
});

test('the preview never throws: what cannot be read is null, and named', () => {
  const s = sheet(), { text } = writeGeminiRules(s.out, s.opts) && renderGeminiRules(s.opts);
  fs.rmSync(s.claudeMd); fs.mkdirSync(s.claudeMd); // there, and not to be read
  const gone = previewGeminiRules(s.out, s.opts);
  assert.deepEqual([gone.status, gone.liveText, gone.assembledText, gone.chars, gone.sources], ['unreadable', text, null, 0, []]);
  assert.ok(gone.detail.includes(s.claudeMd));
  const t = sheet(); fs.mkdirSync(t.out, { recursive: true }); // a folder where the sheet should be
  const blocked = previewGeminiRules(t.out, t.opts);
  assert.deepEqual([blocked.status, blocked.liveText, blocked.assembledText], ['unreadable', null, renderGeminiRules(t.opts).text]);
  assert.ok(blocked.detail.includes(t.out));
});

test('the page words a setup as the server does, after the rules', () => {
  assert.equal(setupNote('Be brief.'), crew.setupNote('Be brief.'));
  assert.equal(withSetup('Rules', ' Be brief.\n'), `Rules\n\n${crew.setupNote('Be brief.')}`);
  assert.equal(withSetup('Rules', ' \n'), 'Rules');
  assert.equal(baseName('/a/b/CLAUDE.md'), 'CLAUDE.md');
});

// ---------- over the real server ----------
async function hub(t: TestContext, configured = true) {
  const s = sheet();
  const registry = Object.assign(new EventEmitter(), { rows: [], forSession: () => [], holders: () => [] }) as any;
  const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], noteUser() {} }) as any;
  const health = new HealthBoard(), effects = new Effects(undefined, health);
  const rules = rulesMonitor(health.claim('rules'), s.out, () => false, s.opts); // as main.ts does
  const server = startServer(new Catalog(registry, engine), engine, new Ownership(registry, engine), effects, health, configured ? rules : undefined);
  if (!server.listening) await once(server, 'listening');
  t.after(async () => { await server.shutdown(200); effects.dispose(); });
  return s;
}
/** A page's socket. `cookie`: a phone, signed in over the public hostname. */
async function page(query = '', cookie?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, cookie ? { origin: `https://${PUB}`, headers: { host: PUB, cookie } } : { origin: `http://127.0.0.1:${port}` });
  const heard: any[] = [], waits = new Map<number, (m: any) => void>(); let rid = 0;
  const hello = new Promise<any>((done) => ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.t === 'res') { waits.get(m.rid)?.(m); return; }
    heard.push(m); if (m.t === 'hello') done(m);
  }));
  await once(ws, 'open');
  const ask = (m: object) => new Promise<any>((done) => { const r = ++rid; waits.set(r, done); ws.send(JSON.stringify({ ...m, rid: r })); });
  return { hello: await hello, heard, ask, policies: () => heard.filter((m) => m.t === 'policy').map((m) => m.workerPolicy) };
}
const signIn = () => {
  const code = createHash('sha256').update(new URL(auth.createPairing().url).searchParams.get('pair')!).digest('hex');
  return `${config.cookieName}=${auth.storePairing(code, { id: randomUUID(), publicKey: new Uint8Array([1]), counter: 0 }, 'Phone', { ip: 't', ua: 't' })}`;
};
/** GET /api/rules/preview, by default from the box itself. */
const read = (cookie?: string, query = '') => new Promise<{ status: number; body: any }>((done, fail) => {
  http.get({ host: '127.0.0.1', port, path: `/api/rules/preview${query}`, agent: false, headers: cookie === undefined ? {} : { host: PUB, cookie } }, (res) => {
    let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => done({ status: res.statusCode!, body: JSON.parse(s) }));
  }).on('error', fail);
});
const REFUSED = { status: 403, body: { error: 'Unlock your phone to view rules.' } };
const POLICY = { version: WORKER_POLICY, tools: [...WORKER_TOOLS], mcpServers: 0 };

test('the preview is served as the monitor gives it, and from the configured place without one', async (t) => {
  const s = await hub(t);
  assert.deepEqual(await read(), { status: 200, body: previewGeminiRules(s.out, s.opts) });
  assert.equal((await read()).body.status, 'missing');
  assert.equal((await (await page()).ask({ t: 'healthRefreshRules' })).ok, true);
  assert.equal((await read()).body.status, 'current');
});

test('a hub given no monitor looks at the configured sheet', async (t) => {
  await hub(t, false);
  const r = await read();
  assert.deepEqual([r.status, r.body.path], [200, config.geminiRules]);
});

test('no rules for a locked phone: by its own word, by its sign-in, and again after each lock', async (t) => {
  await hub(t);
  const cookie = signIn(), elsewhere = signIn();
  assert.deepEqual(await read(undefined, '?locked=1'), REFUSED);
  assert.deepEqual(await read(cookie, '?locked=1'), REFUSED);
  assert.equal((await read('')).status, 401, 'not signed in');
  assert.equal((await read(cookie)).status, 200);
  const p = await page('?locked=1', cookie);
  assert.deepEqual(await read(cookie), REFUSED);
  assert.equal((await read(elsewhere)).status, 200, 'another device is not locked by it');
  for (const round of [1, 2]) {
    await p.ask({ t: 'lock', on: false });
    assert.equal((await read(cookie)).status, 200, `unlocked ${round}`);
    await p.ask({ t: 'lock', on: true });
    assert.deepEqual(await read(cookie), REFUSED, `locked again ${round}`);
  }
});

test('the workers\' limits come with hello, or with the unlock, and never while locked', async (t) => {
  await hub(t);
  const desk = await page();
  assert.deepEqual([desk.hello.workerPolicy, desk.policies()], [POLICY, []]);
  const cookie = signIn(), p = await page('?locked=1', cookie), beside = await page('', cookie);
  assert.deepEqual([p.hello.workerPolicy, beside.hello.workerPolicy], [null, null], 'nor to another page of the same phone');
  await p.ask({ t: 'lock', on: true });
  assert.deepEqual(p.policies(), []);
  await p.ask({ t: 'lock', on: false });
  await beside.ask({ t: 'lock', on: false }); // answered behind whatever the unlock sent it
  assert.deepEqual([p.policies(), beside.policies()], [[POLICY], [POLICY]]);
  await p.ask({ t: 'lock', on: true });
  assert.equal(p.policies().length, 1, 'a lock says nothing of them');
  assert.equal((await page('', cookie)).hello.workerPolicy, null);
  assert.deepEqual(desk.policies(), [], 'the desk already has them');
});

test('locking one page of a sign-in pushes a lock invalidation to every already-unlocked sibling page', async (t) => {
  await hub(t);
  const cookie = signIn(), otherCookie = signIn();
  const a = await page('', cookie), b = await page('', cookie), other = await page('', otherCookie);
  assert.deepEqual([a.hello.workerPolicy, b.hello.workerPolicy, other.hello.workerPolicy], [POLICY, POLICY, POLICY]);
  for (const x of [a, b, other]) x.heard.length = 0;
  // Only page A receives the native lock callback and tells the server.
  await a.ask({ t: 'lock', on: true });
  // Flush sibling socket B and unrelated device socket so any server push arrives before assertions.
  await b.ask({ t: 'unpeek', id: randomUUID() });
  await other.ask({ t: 'unpeek', id: randomUUID() });
  assert.deepEqual(a.heard.filter((m) => m.t === 'lock'), [{ t: 'lock', on: true, voiceUntil: null }]);
  assert.deepEqual(b.heard.filter((m) => m.t === 'lock'), [{ t: 'lock', on: true, voiceUntil: null }], 'sibling page hears the lock immediately');
  assert.deepEqual(other.heard.filter((m) => m.t === 'lock'), [], 'other devices stay unlocked');
  // Unlocking page A pushes unlock and policy back to both A and B.
  for (const x of [a, b]) x.heard.length = 0;
  await a.ask({ t: 'lock', on: false });
  await b.ask({ t: 'unpeek', id: randomUUID() });
  assert.deepEqual(b.heard.filter((m) => m.t === 'lock'), [{ t: 'lock', on: false, voiceUntil: null }]);
  assert.deepEqual(b.policies(), [POLICY]);
});

test('a sibling page that disconnects before a lock learns locked=true in its reconnect hello', async (t) => {
  await hub(t);
  const cookie = signIn();
  const a = await page('', cookie);
  assert.deepEqual([a.hello.locked, a.hello.workerPolicy], [false, POLICY]);
  // Sibling B was disconnected when page A locked the sign-in, then reconnects without ?locked=1.
  await a.ask({ t: 'lock', on: true });
  const b = await page('', cookie);
  assert.deepEqual([b.hello.locked, b.hello.workerPolicy, b.hello.health], [true, null, null]);
  // Once A unlocks again, a newly reconnecting sibling gets locked=false and full policy.
  await a.ask({ t: 'lock', on: false });
  const c = await page('', cookie);
  assert.deepEqual([c.hello.locked, c.hello.workerPolicy], [false, POLICY]);
});
