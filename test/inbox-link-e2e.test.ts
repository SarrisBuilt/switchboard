// The phone's messages end to end with its app closed: a small command over loopback HTTP, the real server (server/http.ts), and
// a stand-in phone that keeps the background link open the way a phone app does (the phone link, fixtures/link-protocol.json).
// Everything is on this computer's loopback with its own data folder; WhatsApp is a script that writes to a file.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

/** What the phone answers when it is asked about itself (Controls.java): about what was asked, in its own words. */
const APPS = ['Spotify', 'Maps'];
const CONTROLS: Record<string, (a: any) => { err?: string; unknown?: boolean; data?: unknown }> = {
  status: () => ({ data: wire.answers.status }),
  setting: ({ key, value }) => ({ data: { setting: key, value, confirmed: key === 'flashlight' ? null : true, detail: `${key} is ${value}.` } }),
  navigate: ({ destination, mode }) => ({ data: { ...wire.answers.navigate, mode, destination, note: `Started ${mode} navigation to ${destination} in Google Maps.` } }),
  open_app: ({ name }) => { const app = APPS.find((x) => x.toLowerCase() === name.toLowerCase()); return app ? { data: { ...wire.answers.open_app, app, note: `Opened ${app}.` } } : { err: `No installed app matching "${name}".` }; },
  notifications: ({ limit }) => ({ data: { listening: true, items: wire.answers.notifications.items.slice(0, limit) } }),
};

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-link-e2e-'));
const PUB = 'chat.example.com', LOCAL = `http://127.0.0.1:${port}`;
const wa = path.join(dir, 'wa'), waFile = path.join(dir, 'wa.log');
fs.mkdirSync(wa);
fs.writeFileSync(path.join(wa, 'send.mjs'), `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(waFile)}, process.argv[process.argv.indexOf('--to') + 1] + ' ' + fs.readFileSync(0, 'utf8') + '\\n');
console.log('sent');`);
// Set before the server modules load: they read the environment once.
Object.assign(process.env, {
  SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_CLAUDE_DIR: path.join(dir, 'claude-home'), SB_CWD: dir, SB_PORT: String(port), SB_ROUTER_CMD: '',
  SB_PUBLIC_ORIGIN: `https://${PUB}`, SB_WHATSAPP_DIR: wa, SB_WHATSAPP_LOCK: path.join(dir, 'lock'),
});
const { startServer } = await import('../server/http.ts');
const { config } = await import('../server/config.ts');
const auth = await import('../server/auth.ts');
const inbox = await import('../server/inbox.ts');
const wire = JSON.parse(fs.readFileSync(new URL('./fixtures/link-protocol.json', import.meta.url), 'utf8'));
const MOM = '+15551234567';

const catalog = Object.assign(new EventEmitter(), {
  list: () => [], open() { return null; }, close() {}, conv: async () => null, view: () => null, ids: () => [], snapshot: async () => null,
  transcriptPath: () => null, touch() {}, addDir() {}, cutFor: () => null, viewing: () => false,
});
const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map(), lastSlash: [], noteUser() {}, isSettled: () => true, send: async () => {} });
const server = startServer(catalog as any, engine as any, { exclusive: (_: string, fn: () => unknown) => fn() } as any);
await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
const pairing = createHash('sha256').update(new URL(auth.createPairing().url).searchParams.get('pair')!).digest('hex');
const cookie = `${config.cookieName}=${auth.storePairing(pairing, { id: 'phone', publicKey: new Uint8Array([1]), counter: 0 }, 'Phone', { ip: 't', ua: 't' })}`;

let phone: ReturnType<typeof pocket> | null = null;
beforeEach(() => { phone?.off(); phone = null; inbox.reset(); fs.rmSync(waFile, { force: true }); });
after(async () => { phone?.off(); await server.shutdown(200); fs.rmSync(dir, { recursive: true, force: true }); });

type Reply = { status: number; body: any };
/** One plain request; `out` hands back the request, so a poll can be hung up. */
const ask = (method: string, route: string, headers: Record<string, string>, body?: object, out?: (r: http.ClientRequest) => void) => new Promise<Reply>((done, fail) => {
  const r = http.request({ host: '127.0.0.1', port, path: route, method, agent: false, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
    let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => done({ status: res.statusCode!, body: /json/.test(res.headers['content-type'] ?? '') ? JSON.parse(s) : s })); res.on('error', fail);
  });
  r.on('error', fail); r.end(body && JSON.stringify(body)); out?.(r);
});
const signedIn = { host: PUB, cookie, origin: `https://${PUB}` };

/**
 * What a command of the owner's own does (none is included): it asks /api/inbox over loopback, with this computer's own origin,
 * and says the answer on one line. code: 0 done, 2 refused, 3 unclear (never to be sent again without looking).
 */
async function command([cmd, arg]: readonly string[], text = ''): Promise<{ code: number; out: string }> {
  const [route, body] = ({
    messages: ['refresh', {}], contacts: ['contacts', { name: arg }], reply: ['reply', { id: arg, text }], agenda: ['agenda', {}],
    text: ['send', { channel: 'sms', number: arg, text }], whatsapp: ['send', { channel: 'whatsapp', number: arg, text }], call: ['call', { number: arg }],
  } as Record<string, [string, object]>)[cmd];
  const { status, body: r } = await ask('POST', `/api/inbox/${route}`, { origin: LOCAL }, body);
  if (status !== 200) return { code: 2, out: `NO: ${r.error}` };
  if (cmd === 'messages') {
    const door = `open=${r.connected} link=${r.link} caps=${r.linkCaps.length}`;
    return { code: r.refreshError && !r.items.length ? 2 : 0, out: [`${door}${r.refreshError ? ` stale: ${r.refreshError}` : ''}`, ...r.items.map((m: any) => `[${m.id}] ${m.app}, ${m.who}: ${m.text}`)].join('\n') };
  }
  const to = r.who ? ` to ${r.who} on ${r.app}` : '';
  const said = r.found ? r.found.map((c: any) => `${c.name}, ${c.type}, ${c.number}`).join('\n') : '';
  return { code: { handed: 0, refused: 2, unknown: 3 }[r.outcome as string]!, out: said || `${r.outcome.toUpperCase()}${to}${r.why ? `: ${r.why}` : ''}` };
}
const is = (r: { code: number; out: string }, code: number, out: RegExp) => { assert.match(r.out, out); assert.equal(r.code, code, r.out); };

/** The phone in a pocket, app closed: it polls the link and does what an app has to do with each request. One that comes
 *  with too little time left is not started, and not answered (a text needs 40 s, the rest 10; the time
 *  the server names counts from when it answered, at the earliest that can have been). */
function pocket(caps: string | null = wire.capsValue) {
  type Ask = { op: string; kind: string; args: any; ttlMs: number };
  const sent: { kind: string; to: string; text: string }[] = [], asks: Ask[] = [], expired: Ask[] = [];
  const ledger = new Map<string, { fp: string; err: string | null; unknown: boolean } | { fp: string; pending: true }>(); // on the phone's disk: outlives the app
  const me = { instance: wire.phone as string, contacts: true, mute: false, slow: 0, sms: { err: null as string | null, unknown: false }, call: { err: null as string | null, unknown: false },
    control: { ...CONTROLS } };
  let on = true, polling: http.ClientRequest | null = null;
  const once = (a: Ask, kind: string, to: string, how: { err: string | null; unknown: boolean }) => {
    const fp = JSON.stringify([kind, to, a.args.text]), old = ledger.get(a.op);
    if (old && old.fp !== fp) return { err: 'Operation id does not match its earlier request.' };
    if (old && 'pending' in old) return { err: 'The app restarted while sending. Check Messages before sending again.', unknown: true };
    if (old) return { err: old.err, unknown: old.unknown };
    ledger.set(a.op, { fp, pending: true });
    if (!how.err || how.unknown) sent.push({ kind, to, text: a.args.text });
    ledger.set(a.op, { fp, ...how });
    return how;
  };
  const handle = (a: Ask): { err?: string | null; unknown?: boolean; data?: unknown } => {
    const list = wire.answers.messages.valid;
    if (a.kind === 'agenda') return { data: { now: 'Mon 9:00', events: [] } };
    if (!caps) return { err: 'The phone takes only text reads over the link.' };
    if (a.kind === 'here') return {};
    if (a.kind === 'messages') return { data: { ...list, phone: me.instance } };
    if (a.kind === 'contacts') return me.contacts ? { data: wire.answers.contacts } : { err: 'Contacts access is off. Open the phone app and allow it.' };
    if (a.kind in me.control) return me.control[a.kind](a.args);
    if (a.kind === 'sms') return once(a, 'sms', a.args.number, me.sms);
    if (a.kind === 'call') return once(a, 'call', a.args.number, me.call);
    if (a.kind !== 'reply') return { err: 'The phone takes only text reads over the link.' };
    const stale = a.args.phone !== me.instance;
    if (stale && !ledger.has(a.op)) return { err: 'That message is from an earlier app session. Read the messages again.' };
    return once(a, 'reply', `${a.args.phone}.${a.args.item}`, { err: list.items.some((m: any) => m.id === a.args.item) ? null : 'That message is no longer on the phone.', unknown: false });
  };
  const answer = (a: Ask) => ask('POST', '/api/link/answer', signedIn, { op: a.op, err: null, ...handle(a) });
  const run = (async () => {
    let clock = 0;  // how far this phone's clock is ahead of the test's
    const now = () => performance.now() + clock;
    while (on) {
      const pollStart = now();
      const r = await ask('GET', '/api/link', { ...signedIn, ...(caps ? { [wire.capsHeader]: caps } : {}) }, undefined, (q) => { polling = q; }).catch(() => null);
      if (!r) { if (on) throw new Error('the link broke'); return; }
      assert.equal(r.status, 200);
      // slow: the answer takes that long to arrive. Half a second passes here, and the rest on the phone's clock.
      if (me.slow && r.body.asks.length) { await new Promise((ok) => setTimeout(ok, 500)); clock += me.slow; }
      const anchor = Math.min(now(), pollStart + r.body.heldMs);
      for (const a of r.body.asks as Ask[]) { asks.push(a); if (me.mute) continue; if (now() >= anchor + a.ttlMs - (a.kind === 'sms' ? 40_000 : 10_000)) { expired.push(a); continue; } assert.deepEqual((await answer(a)).body, { ok: true }); }
    }
  })();
  run.catch((e) => { console.error(e); process.exitCode = 1; });
  return {
    me, sent, asks, expired, ledger, answer, handle, kinds: () => asks.map((a) => a.kind),
    /** Its first poll has arrived. */
    up: async () => { for (let i = 0; !inbox.linkUp(); i++) { if (i > 400) throw new Error('no poll arrived'); await new Promise((r) => setTimeout(r, 5)); } },
    /** The app's process starts again: every message id is new, the ledger stays. */
    restart: () => { me.instance = 'ffee001122'; },
    off: () => { on = false; polling?.destroy(); },
  };
}
const link = async (caps?: string | null) => { phone = pocket(caps); await phone.up(); return phone; };

const CONTROL_ROUTES = ['status', 'setting', 'navigate', 'open', 'notifications'];

test('who may use which door', async () => {
  const p = await link();
  const refused = async (what: string, want: number, r: Promise<Reply>) => assert.equal((await r).status, want, what);
  // The messages are for this computer only, whoever is signed in.
  await refused('the list from outside', 403, ask('GET', '/api/inbox', signedIn));
  for (const route of ['refresh', 'contacts', 'reply', 'send', 'call', ...CONTROL_ROUTES]) await refused(`${route} from outside`, 403, ask('POST', `/api/inbox/${route}`, signedIn, {}));
  await refused('refresh from outside, not signed in', 401, ask('POST', '/api/inbox/refresh', { host: PUB, origin: `https://${PUB}` }, {}));
  // Another page on this computer may not either.
  for (const route of ['refresh', 'send', 'reply', 'contacts', 'call', ...CONTROL_ROUTES]) {
    for (const origin of ['http://localhost:9999', `https://${PUB}`, 'null']) await refused(`${route} from ${origin}`, 403, ask('POST', `/api/inbox/${route}`, { origin }, {}));
    await refused(`${route} with no origin`, 403, ask('POST', `/api/inbox/${route}`, {}, {}));
  }
  await refused('refresh is a write', 404, ask('GET', '/api/inbox/refresh', {}));
  await refused('refresh through a proxy', 403, ask('POST', '/api/inbox/refresh', { origin: LOCAL, 'x-forwarded-for': '1.2.3.4' }, {}));
  // The link is for the signed-in phone only.
  await refused('the link from this computer', 403, ask('GET', '/api/link', {}));
  await refused('an answer from this computer', 403, ask('POST', '/api/link/answer', { origin: LOCAL }, {}));
  await refused('the link, not signed in', 401, ask('GET', '/api/link', { host: PUB, [wire.capsHeader]: 'sms' }));
  await refused('the link with a made-up session', 401, ask('GET', '/api/link', { host: PUB, cookie: `${config.cookieName}=nope` }));
  await refused('an answer, not signed in', 401, ask('POST', '/api/link/answer', { host: PUB, origin: `https://${PUB}` }, {}));
  await refused('an answer from another page', 403, ask('POST', '/api/link/answer', { ...signedIn, origin: 'https://evil.example' }, {}));
  // None of it reached the phone, or changed what the phone says it takes.
  assert.deepEqual(p.asks, []);
  assert.deepEqual((await ask('GET', '/api/inbox', {})).body.linkCaps, wire.capsValue.split(','));
});

test('nobody looked up: no text, no WhatsApp, and the phone hears nothing', async () => {
  const p = await link();
  is(await command(['text', MOM], 'hi'), 2, /^REFUSED: Only numbers from a contacts lookup/);
  is(await command(['whatsapp', MOM], 'hi'), 2, /^REFUSED: Only numbers from a contacts lookup/);
  assert.deepEqual(p.asks, []);
  assert.equal(fs.existsSync(waFile), false);
});

test('app closed: read the messages, answer one, and after the app restarts its old id is refused', async () => {
  const p = await link();
  const id = `${wire.phone}.m1`;
  const list = await command(['messages']);
  is(list, 0, new RegExp(`^open=false link=true caps=${wire.capsValue.split(',').length}\\n`));
  assert.ok(list.out.includes(`[${id}] WhatsApp, Sample Contact`) && list.out.includes('Where are you?'));
  is(await command(['reply', id], ' On my way \n'), 0, /^HANDED to Sample Contact on WhatsApp$/);
  assert.deepEqual(p.sent, [{ kind: 'reply', to: id, text: 'On my way' }]);
  is(await command(['reply', `${wire.phone}.m2`], 'hi'), 2, /^REFUSED to 72975 on Messages: .*no reply box/);

  // Restarted, and nobody has read the list since: the phone itself refuses the id.
  p.restart();
  assert.deepEqual(p.handle(p.asks.at(-1)!), { err: null, unknown: false }, 'the reply that went out, delivered again: its own outcome');
  is(await command(['reply', id], 'late'), 2, /^REFUSED to Sample Contact on WhatsApp: That message is from an earlier app session/);
  is(await command(['messages']), 0, /\[ffee001122\.m1\]/);
  const asked = p.asks.length;
  is(await command(['reply', id], 'late'), 2, /^REFUSED: That message is not on the list any more/);
  assert.equal(p.asks.length, asked, 'the old id is refused before the phone is asked');
  is(await command(['reply', 'ffee001122.m1'], 'fresh'), 0, /^HANDED/);
  assert.deepEqual(p.sent.map((s) => s.text), ['On my way', 'fresh']);
});

test('app closed: look Mom up, text her, a text that went out in part, and WhatsApp', async () => {
  const p = await link();
  is(await command(['contacts', 'Mom']), 0, /^Mom, Mobile, \+15551234567\nMom Work, Work, \+15557654321$/);
  assert.deepEqual(p.asks[0].args, { name: 'Mom' });
  is(await command(['text', MOM], 'On my way'), 0, /^HANDED to Mom on Text message$/);
  const ttl = p.asks.at(-1)!.ttlMs;
  assert.ok(ttl > 50_000 && ttl <= inbox.SMS_LINK_WAIT_MS, `the phone is told how long it has: ${ttl}`);

  // The same request twice (or changed under the same id) is not sent twice, and a second answer changes nothing.
  const again = p.asks.at(-1)!;
  assert.deepEqual(p.handle(again), { err: null, unknown: false });
  assert.match(p.handle({ ...again, args: { ...again.args, text: 'other words' } }).err!, /does not match/);
  assert.equal((await p.answer(again)).status, 200);
  assert.equal(p.sent.length, 1);
  // One the app was sending when it died is unclear, and not sent again either.
  const died = { ...again, op: 'died-halfway' };
  p.ledger.set(died.op, { fp: JSON.stringify(['sms', MOM, 'On my way']), pending: true });
  p.restart();
  assert.deepEqual(p.handle(died), { err: 'The app restarted while sending. Check Messages before sending again.', unknown: true });
  assert.equal(p.sent.length, 1);

  p.me.sms = { err: 'Part of the text went out and part failed: check Messages before sending it again.', unknown: true };
  is(await command(['text', MOM], 'a long one'), 3, /^UNKNOWN to Mom on Text message: Part of the text went out/);
  p.me.sms = { err: 'The phone could not send the text (error 4).', unknown: false };
  is(await command(['text', MOM], 'no signal'), 2, /^REFUSED to Mom on Text message: The phone could not send/);
  assert.deepEqual(p.sent.map((s) => s.text), ['On my way', 'a long one']);

  is(await command(['whatsapp', MOM], 'See you at 6'), 0, /^HANDED to Mom on WhatsApp$/);
  assert.equal(p.kinds().at(-1), 'here');
  assert.equal(fs.readFileSync(waFile, 'utf8'), '15551234567 See you at 6\n');
  is(await command(['text', MOM], '  '), 2, /^NO: No message text/);
  assert.deepEqual(p.kinds(), ['contacts', 'sms', 'sms', 'sms', 'here']);
});

test('app closed: a phone that may not read contacts says so', async () => {
  const p = await link();
  p.me.contacts = false;
  is(await command(['contacts', 'Mom']), 2, /^REFUSED: Contacts access is off\. Open the phone app and allow it\./);
  p.me.contacts = true;
  await command(['contacts', 'Mom']);
  is(await command(['call', MOM]), 0, /^HANDED to Mom on Phone call$/);
  assert.deepEqual(p.kinds(), ['contacts', 'contacts', 'call']);
});

test('an older app on the link, app closed: refused cleanly, and nothing it does not know is queued for it', async () => {
  const p = await link(null);
  is(await command(['messages']), 0, /^open=false link=true caps=0$/);
  is(await command(['contacts', 'Mom']), 2, /^REFUSED: The phone app is not open/);
  is(await command(['text', MOM], 'hi'), 2, /^REFUSED: Only numbers from a contacts lookup/);
  // Mom was looked up while the app was open, and the app has been closed since.
  const page = {};
  inbox.fromPhone(page, (m: any) => { queueMicrotask(() => inbox.result({ op: m.op, err: null, data: wire.answers.contacts })); return true; }, wire.answers.messages.valid);
  is(await command(['contacts', 'Mom']), 0, /\+15551234567/);
  is(await command(['messages']), 0, /^open=true /);
  inbox.gone(page);
  is(await command(['messages']), 0, /^open=false link=true caps=0\n\[/);
  is(await command(['text', MOM], 'hi'), 2, /^REFUSED to Mom on Text message: The phone app is not open/);
  is(await command(['whatsapp', MOM], 'hi'), 2, /^REFUSED to Mom on WhatsApp: The phone app is not open/);
  is(await command(['reply', `${wire.phone}.m1`], 'hi'), 2, /^REFUSED to Sample Contact on WhatsApp: The phone app is not open/);
  assert.deepEqual(p.asks, []);
  assert.equal(fs.existsSync(waFile), false);
  is(await command(['agenda']), 0, /^HANDED$/);
  assert.deepEqual(p.kinds(), ['agenda'], 'what it knew still works');
});

test('app closed: call Mom, once; a no, an unclear answer and no answer each say so', async () => {
  const p = await link(), page = {}, asked: any[] = [];
  is(await command(['call', MOM]), 2, /^REFUSED: Only numbers from a contacts lookup in the last hour can be called/);
  await command(['contacts', 'Mom']);
  is(await command(['call', MOM]), 0, /^HANDED to Mom on Phone call$/);
  // Delivered again: its own outcome, and no second call.
  assert.deepEqual(p.handle(p.asks.at(-1)!), { err: null, unknown: false });
  assert.equal(p.sent.length, 1);
  // With the app open too, none of it is tried through the page.
  inbox.fromPhone(page, (m) => { asked.push(m); return true; }, wire.answers.messages.valid);
  p.me.call = { err: 'The phone would not start the call.', unknown: false };
  is(await command(['call', MOM]), 2, /^REFUSED to Mom on Phone call: The phone would not start the call/);
  p.me.call = { err: 'The app restarted.', unknown: true };
  is(await command(['call', MOM]), 3, /^UNKNOWN to Mom/);
  p.me.mute = true;
  inbox.setTimeoutsForTest({ quick: 150 });
  is(await command(['call', MOM]), 3, /^UNKNOWN to Mom on Phone call: The phone did not answer in time\. The call may have started/);
  assert.deepEqual([p.kinds(), asked], [['contacts', 'call', 'call', 'call', 'call'], []], 'each asked once');
});

/** One of the phone's own controls, as a tool of the owner's would ask for it. */
const control = async (route: string, body: object = {}) => { const r = await ask('POST', `/api/inbox/${route}`, { origin: LOCAL }, body); return r.status === 200 ? r.body : { outcome: 'error', why: r.body.error }; };

test('app closed: the phone itself. What was asked reaches it once; an answer that is not whole, or not what was asked, is never "handed"', async () => {
  const p = await link(), last = () => [p.asks.at(-1)!.kind, p.asks.at(-1)!.args];
  assert.deepEqual((await control('status')).data, wire.answers.status);
  assert.equal((await control('setting', { key: 'media_volume', value: 40 })).outcome, 'handed');
  assert.deepEqual(last(), ['setting', { key: 'media_volume', value: '40' }]);
  assert.equal((await control('navigate', { destination: ' Penn Station ' })).outcome, 'handed');
  assert.deepEqual(last(), ['navigate', { destination: 'Penn Station', mode: 'driving' }]);
  assert.equal((await control('open', { name: 'maps' })).outcome, 'handed');
  assert.match((await control('open', { name: 'google maps' })).why, /No installed app matching/);
  assert.deepEqual((await control('notifications', { limit: 1 })).items.map((n: any) => n.app), ['Gmail']);
  const asked = p.asks.length;
  for (const [route, body, why] of [['setting', { key: 'wifi', value: 'on' }, /Not a phone setting/], ['setting', { key: 'brightness', value: 101 }, /0 to 100/], ['navigate', { destination: 'home', mode: 'flying' }, /Travel mode/],
    ['navigate', {}, /No destination/], ['open', { name: 'x'.repeat(81) }, /too long/], ['notifications', { limit: 26 }, /1 to 25/]] as const) assert.match((await control(route, body)).why, why);
  assert.equal(p.asks.length, asked, 'refused here: the phone hears nothing');
  const half = { setting: ['setting', { key: 'dnd', value: 'on' }], navigate: ['navigate', { destination: 'home' }], open_app: ['open', { name: 'Maps' }], status: ['status', {}], notifications: ['notifications', {}] } as const;
  for (const [kind, [route, body]] of Object.entries(half)) {
    p.me.control[kind] = () => ({ data: {} });
    const r = await control(route, body);
    assert.deepEqual([r.outcome, /incomplete .* reply/.test(r.why)], ['unknown', true], kind);
  }
  p.me.control.setting = () => ({ data: { setting: 'dnd', value: 'off', confirmed: true, detail: 'Do Not Disturb is off.' } });
  assert.equal((await control('setting', { key: 'dnd', value: 'on' })).outcome, 'unknown', 'confirmed, but not what was asked');
  p.me.control.navigate = () => ({ data: { ok: false, note: 'No route there.' } });
  assert.deepEqual(await control('navigate', { destination: 'home' }), { outcome: 'refused', why: 'No route there.' });
});

test('an app on the link without the phone controls: its open page is asked, and with it closed the answer says so', async () => {
  const p = await link(wire.capsValue.replace(',status,setting,navigate,open_app,notifications', '')), page = {}, asked: string[] = [];
  const all = [['status', {}], ['setting', { key: 'dnd', value: 'on' }], ['navigate', { destination: 'home' }], ['open', { name: 'Maps' }], ['notifications', {}]] as const;
  for (const [route, body] of all) assert.match((await control(route, body)).why, /The phone app is not open/, route);
  inbox.fromPhone(page, (m: any) => { asked.push(m.kind); queueMicrotask(() => inbox.result({ op: m.op, err: null, ...CONTROLS[m.kind](m.args) })); return true; }, wire.answers.messages.valid);
  for (const [route, body] of all) assert.equal((await control(route, body)).outcome, 'handed', route);
  assert.deepEqual([asked, p.asks], [['status', 'setting', 'navigate', 'open_app', 'notifications'], []]);
});

test('no phone at all: it says so and sends nothing', async () => {
  is(await command(['messages']), 0, /^open=false link=false caps=0$/);
  is(await command(['contacts', 'Mom']), 2, /not open on the phone/);
});

test('a phone that cannot give its list: an error with nothing to show, the last list with a note otherwise', async () => {
  const p = await link();
  const good = wire.answers.messages.valid.items;
  try {
    wire.answers.messages.valid.items = 'nonsense';
    is(await command(['messages']), 2, / stale: The phone sent an unreadable message list\./);
    wire.answers.messages.valid.items = good;
    is(await command(['messages']), 0, /\.m1\]/);
    wire.answers.messages.valid.items = 'nonsense';
    is(await command(['messages']), 0, / stale: The phone sent an unreadable message list\.\n[^]*\.m1\]/);
  } finally { wire.answers.messages.valid.items = good; }
  assert.deepEqual(p.kinds(), ['messages', 'messages', 'messages']);
});

// ---- the line itself ----

/** One poll by hand: what it was given, once it ends. */
function poll() {
  let req!: http.ClientRequest;
  const got = ask('GET', '/api/link', { ...signedIn, [wire.capsHeader]: wire.capsValue }, undefined, (r) => { req = r; });
  got.catch(() => {}); // hung up on purpose
  return { got, hangUp: () => req.destroy() };
}
const until = async (what: string, is: () => boolean | Promise<boolean>) => { for (let i = 0; !await is(); i++) { if (i > 400) throw new Error(`waited for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const lines = () => new Promise<number>((done, fail) => server.getConnections((e, n) => (e ? fail(e) : done(n))));
const reply = (a: { op: string }, more: object = {}) => ask('POST', '/api/link/answer', signedIn, { op: a.op, err: null, ...more });

test('a poll hung up before anything was asked: the next one gets the request, once', async () => {
  await until('no lines', async () => await lines() === 0);
  const first = poll();
  await until('the first poll', () => inbox.linkUp());
  first.hangUp();
  await assert.rejects(first.got);
  await until('the server to notice', async () => await lines() === 0);
  const out = command(['contacts', 'Mom']);
  const { body } = await poll().got;
  assert.deepEqual(body.asks.map((a: any) => [a.kind, a.args]), [['contacts', { name: 'Mom' }]]);
  await reply(body.asks[0], { data: wire.answers.contacts });
  is(await out, 0, /^Mom, Mobile/);
  const text = command(['text', MOM], 'hi');
  const next = (await poll().got).body.asks;
  assert.deepEqual(next.map((a: any) => a.kind), ['sms'], 'and the first request is not in it again');
  await reply(next[0]);
  is(await text, 0, /^HANDED/);
});

test('a second poll while the first is held: the first ends empty, the second gets the request', async () => {
  const first = poll();
  await until('the first poll', () => inbox.linkUp());
  const second = poll();
  const ended = await first.got;
  assert.deepEqual([ended.status, ended.body.asks], [200, []]);
  const out = command(['contacts', 'Mom']);
  const { body } = await second.got;
  assert.deepEqual(body.asks.map((a: any) => a.kind), ['contacts']);
  await reply(body.asks[0], { data: wire.answers.contacts });
  is(await out, 0, /^Mom/);
  const third = poll();
  assert.equal(await Promise.race([third.got.then(() => 'answered'), new Promise((r) => setTimeout(() => r('held'), 100))]), 'held', 'nothing is delivered twice');
  third.hangUp();
});

test('answered twice and delivered twice: one text, the first answer stands, and the open page is never used', async () => {
  const p = await link();
  const asked: any[] = [], page = {};
  inbox.fromPhone(page, (m) => { asked.push(m); return true; }, wire.answers.messages.valid);
  await command(['contacts', 'Mom']);
  is(await command(['text', MOM], 'once'), 0, /^HANDED/);
  is(await command(['reply', `${wire.phone}.m1`], 'once too'), 0, /^HANDED/);
  for (const a of p.asks.filter((x) => x.kind !== 'contacts')) {
    for (let i = 0; i < 2; i++) assert.deepEqual([(await p.answer(a)).status, p.sent.length], [200, 2]);
    assert.equal((await reply(a, { err: 'a late no' })).status, 200);
  }
  p.me.sms = { err: 'The phone could not send the text (error 4).', unknown: false };
  is(await command(['text', MOM], 'refused'), 2, /^REFUSED/);
  p.me.mute = true;
  inbox.setTimeoutsForTest({ smsLink: 150 });
  is(await command(['text', MOM], 'silent'), 3, /^UNKNOWN/);
  assert.deepEqual([asked, p.sent.map((s) => s.text)], [[], ['once', 'once too']]);
});

test('a phone that takes a request and never answers: each request says what that means', async () => {
  const p = await link();
  const short = { quick: 150, wait: 150, smsLink: 150 };
  p.me.mute = true;
  inbox.setTimeoutsForTest(short);
  is(await command(['messages']), 2, / stale: No answer from the phone in time/);
  is(await command(['contacts', 'Mom']), 3, /^UNKNOWN: No answer from the phone in time/);
  p.me.mute = false;
  inbox.setTimeoutsForTest({ quick: inbox.QUICK_WAIT_MS });
  is(await command(['messages']), 0, /\.m1\]/);
  is(await command(['contacts', 'Mom']), 0, /^Mom/);
  p.me.mute = true;
  inbox.setTimeoutsForTest(short);
  is(await command(['messages']), 0, / stale: No answer from the phone in time[^\n]*\n[^]*\.m1\]/);
  is(await command(['reply', `${wire.phone}.m1`], 'hi'), 3, /^UNKNOWN to Sample Contact on WhatsApp: The phone did not answer in time\. The reply may have gone out/);
  is(await command(['text', MOM], 'hi'), 3, /^UNKNOWN to Mom on Text message: The phone did not answer in time\. The text may have gone out/);
  is(await command(['whatsapp', MOM], 'hi'), 2, /^REFUSED to Mom on WhatsApp: No answer from the phone in time/);
  assert.equal(fs.existsSync(waFile), false);
  assert.deepEqual(p.kinds(), ['messages', 'contacts', 'messages', 'contacts', 'messages', 'reply', 'sms', 'here'], 'each asked once');
});

test('a text that reaches the phone with less time left than the network may need is never sent', async () => {
  const p = await link();
  await command(['contacts', 'Mom']);
  inbox.setTimeoutsForTest({ smsLink: 300 });
  is(await command(['text', MOM], 'too late'), 3, /^UNKNOWN to Mom on Text message/);
  assert.ok(p.asks.at(-1)!.ttlMs <= 40_000);
  assert.deepEqual([p.kinds(), p.expired.length, p.sent], [['contacts', 'sms'], 1, []], 'it arrived, and did not go out');
  inbox.setTimeoutsForTest({ smsLink: inbox.SMS_LINK_WAIT_MS });
  is(await command(['text', MOM], 'in time'), 0, /^HANDED/);
  assert.ok(p.asks.at(-1)!.ttlMs > 40_000);
  assert.deepEqual(p.sent.map((s) => s.text), ['in time']);
});

test('each answer to a poll says how long the poll was held', async () => {
  const t0 = performance.now(), p = poll();
  await until('the poll', () => inbox.linkUp());
  await new Promise((r) => setTimeout(r, 120));
  const out = command(['contacts', 'Mom']);
  const { body } = await p.got, whole = performance.now() - t0;
  assert.ok(Number.isInteger(body.heldMs) && body.heldMs >= 100 && body.heldMs <= Math.ceil(whole), `held ${body.heldMs} of ${whole} ms`);
  await reply(body.asks[0], { data: wire.answers.contacts });
  is(await out, 0, /^Mom/);
  // One that gets what was already waiting is not held at all.
  const queued = command(['contacts', 'Mom']);
  await new Promise((r) => setTimeout(r, 300));
  const next = (await poll().got).body;
  assert.ok(Number.isInteger(next.heldMs) && next.heldMs >= 0 && next.heldMs < 100, `held ${next.heldMs} ms`);
  await reply(next.asks[0], { data: wire.answers.contacts });
  is(await queued, 0, /^Mom/);
});

test('a text or a reply whose delivery took longer than the server waits is never sent, though it names the full time', async (t) => {
  const p = await link();
  await command(['contacts', 'Mom']);
  await command(['messages']);
  // The server's own two waits end after 0.3 s here, and still tell the phone the full 55 and 20 s.
  const real = globalThis.setTimeout;
  const mock = t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number) => real(fn, ms === 55_000 || ms === 20_000 ? 300 : ms)) as typeof setTimeout);
  const id = `${wire.phone}.m1`;
  for (const [args, kind, full, slow] of [
    [['text', MOM], 'sms', 55_000, 60_000], [['text', MOM], 'sms', 55_000, 20_000], // later than the server waits, and too late to start
    [['reply', id], 'reply', 20_000, 24_000], [['reply', id], 'reply', 20_000, 11_000],
  ] as const) {
    p.me.slow = slow;
    const n: number = p.expired.length;
    is(await command([...args], 'late'), 3, /^UNKNOWN to (Mom|Sample Contact) /);
    await until('the slow answer', () => p.expired.length > n);
    const a = p.expired.at(-1)!;
    assert.ok(a.kind === kind && a.ttlMs > full - 1000 && a.ttlMs <= full, `${a.kind} names ${a.ttlMs} ms`);
    assert.equal(p.sent.length, 0, `${kind}, ${slow} ms under way`);
  }
  mock.mock.restore();
  p.me.slow = 0;
  is(await command(['text', MOM], 'in time'), 0, /^HANDED/);
  is(await command(['reply', id], 'in time too'), 0, /^HANDED/);
  assert.deepEqual(p.sent.map((s) => s.text), ['in time', 'in time too']);
});
