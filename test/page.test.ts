// The page's own code (web/src/store.ts and voice.ts) in a stand-in for the phone app's web view: how it gets its line back
// after a sleep, and what they hear and sees from holding the power button to the message going out.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { transformSync } from 'rolldown/utils';
import { MiniElement, all, click, furnish } from './mini-dom.ts';

// What Vite does for the page: './store' found without its ending, components turned into plain JS, a picture is its address.
// A `?fresh` on the first file goes on to all of the page's own files: a page of its own, as just opened.
registerHooks({
  resolve: (spec, ctx, next) => {
    if (!/\/web\/src\//.test(ctx.parentURL ?? '')) return next(spec, ctx);
    if (spec === 'dompurify') return next('data:text/javascript,export default { addHook() {}, sanitize: (s) => s }', ctx); // needs a real page
    if (!/^\.\/[\w-]+$/.test(spec)) return next(spec, ctx);
    return next(`${spec}.ts${fs.existsSync(new URL(`${spec}.tsx`, ctx.parentURL)) ? 'x' : ''}${new URL(ctx.parentURL!).search}`, ctx);
  },
  load: (url, ctx, next) => {
    const { pathname } = new URL(url);
    if (/\/web\/src\/.*\.png$/.test(pathname)) return { format: 'module', shortCircuit: true, source: 'export default "picture.png"' };
    if (!/\/web\/src\/.*\.tsx$/.test(pathname)) return next(url, ctx);
    return { format: 'module', shortCircuit: true, source: transformSync(pathname, fs.readFileSync(pathname, 'utf8'), { jsx: { runtime: 'automatic', development: false } }).code };
  },
});

// ---------- the web view ----------
const g = globalThis as any;
// The page's long waits (its own rounds, a toast, half an hour for an answer) do not keep the test alive.
const realInterval = setInterval, realTimeout = setTimeout;
g.setInterval = (...a: Parameters<typeof setInterval>) => realInterval(...a).unref();
g.setTimeout = (f: () => void, ms?: number) => { const t = realTimeout(f, ms); return (ms ?? 0) > 5000 ? t.unref() : t; };
class Target { on = new Map<string, Set<(e: any) => void>>(); addEventListener(t: string, f: any) { if (!this.on.has(t)) this.on.set(t, new Set()); this.on.get(t)!.add(f); } removeEventListener() {} fire(t: string, e: any = {}) { for (const f of this.on.get(t) ?? []) f(e); } }
const win = new Target(), doc = Object.assign(new Target(), { visibilityState: 'visible', hidden: false, hasFocus: () => true });
const loc = { protocol: 'https:', host: 'chat.test', origin: 'https://chat.test', pathname: '/', hash: '#/', href: '' };
const move = (_: unknown, __: string, to: string) => { loc.hash = to.slice(to.indexOf('#')); };
const store = new Map<string, string>([['sb.ui', JSON.stringify({ autoSeen: true, launch: { gmodel: 'gemini-4-carbon', geffort: 'low' } })]]);
class Line { // a WebSocket whose other end is the test
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3; static all: Line[] = [];
  readyState = 0; sent: any[] = []; onopen?: () => void; onclose?: (e: any) => void; onmessage?: (e: any) => void; url: string;
  constructor(url: string) { this.url = url; Line.all.push(this); }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close() { this.readyState = 2; } // the goodbye needs an answer: on a dead line none comes
  open() { this.readyState = 1; this.onopen?.(); }
  hear(m: object) { this.onmessage?.({ data: JSON.stringify(m) }); }
  shut(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  asked(t: string) { return this.sent.filter((m) => m.t === t); }
}
let notes: number[] = [], sound: 'ok' | 'none' | 'refused' = 'ok';
/** How long a new sound context takes to wake up: null, it is up already; Infinity, it never is. And how many were closed. */
let wake: number | null = null, shut = 0;
/** What happened, in order: each note, the mic let go of, the music held or let back, a recording sent to be written down. */
let events: string[] = [];
class Ctx {
  state = sound === 'ok' && wake === null ? 'running' : 'suspended'; currentTime = 0; destination = {};
  constructor() { if (sound === 'none') throw new Error('no audio'); }
  resume() { return sound === 'refused' ? Promise.reject(new Error('needs a tap')) : new Promise<void>((f) => { if (wake !== Infinity) setTimeout(() => { this.state = 'running'; f(); }, wake ?? 0); }); }
  close() { shut++; return Promise.resolve(); }
  createMediaStreamSource() { return { connect() {} }; }
  createAnalyser() { return { fftSize: 0, getFloatTimeDomainData(b: Float32Array) { b.fill(0); } }; }
  createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (x: unknown) => x }; }
  createOscillator() { const f = { value: 0 }; return { frequency: f, connect: (x: unknown) => x, start: () => { assert.equal(this.state, 'running', 'no note before the sound is up'); notes.push(f.value); events.push(`note ${f.value}`); }, stop() {} }; }
}
let mics = 0;
class Recorder { static isTypeSupported = () => true; state = 'inactive'; mimeType = 'audio/webm'; ondataavailable?: (e: any) => void; onstop?: () => void;
  start() { this.state = 'recording'; mics++; }
  stop() { this.state = 'inactive'; setTimeout(() => { this.ondataavailable?.({ data: new Blob(['x']) }); this.onstop?.(); }); } } // as a browser does: the last piece, then stop
const bridge = Object.assign(new Target(), { postMessage: (s: string) => { const m = JSON.parse(s); if (m.op === 'quiet') events.push(`quiet ${m.on}`); }, onmessage: null as any });
const app = (m: object) => bridge.onmessage({ data: JSON.stringify(m) });
let said = 'What time is it?', master = 'gemini', router = true, slow = 0;
Object.assign(g, {
  window: g, document: doc, location: loc, history: { replaceState: move, pushState: move }, WebSocket: Line, AudioContext: Ctx, MediaRecorder: Recorder, SwitchboardPhone: bridge,
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } },
  addEventListener: win.addEventListener.bind(win), removeEventListener() {},
  Audio: class { play() { return Promise.resolve(); } pause() {} load() {} removeAttribute() {} },
  fetch: async (url: string, o: any) => {
    if (url === '/api/voice/transcribe') { events.push('transcribe'); if (slow) await new Promise((r) => setTimeout(r, slow)); }
    const body = url === '/api/voice' ? { available: true, voices: [{ id: 'v', name: 'Claude', note: '' }], voice: 'v' } : url === '/api/voice/transcribe' ? { text: said } : url === '/api/boss' ? JSON.parse(o.body) : null;
    return { ok: !!body, status: body ? 200 : 404, json: async () => body };
  },
});
Object.defineProperty(g, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() { events.push('mic off'); } }] }) } } });

const load = (file: string): Promise<any> => import(new URL(`../web/src/${file}`, import.meta.url).href);
const S = await load('store.ts'), V = await load('voice.ts');
after(() => { for (const k of ['document', 'window']) delete g[k]; });

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => unknown, what: string) => { for (const end = Date.now() + 5000; !ok();) { if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`); await tick(5); } };
const line = () => Line.all.at(-1)!;
const hello = () => ({ t: 'hello', sessions: [], groups: [], rate: null, router, boss: master });
const show = (on: boolean) => { doc.hidden = !on; doc.visibilityState = on ? 'visible' : 'hidden'; doc.fire('visibilitychange'); };

test('a choice of Gemini\'s model from before Auto gives way to it once', () => {
  assert.equal(S.get().newDraft.gmodel, 'auto');
  S.setNewDraft({ gmodel: 'gemini-4-carbon' });
  assert.deepEqual([JSON.parse(store.get('sb.ui')!).launch.gmodel, JSON.parse(store.get('sb.ui')!).geminiAutoSeen], ['gemini-4-carbon', true], 'one made since is kept');
  S.setNewDraft({ gmodel: 'auto' });
});

// ---------- the line ----------
test('one line at a time, and it comes back by itself', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  S.connect(); S.connect();
  assert.equal(Line.all.length, 1, 'not a second one while the first is on its way');
  const a = line(); a.open(); a.hear(hello()); S.connect();
  assert.equal(Line.all.length, 1); assert.equal(S.get().connected, true);
  a.shut();
  assert.equal(S.get().connected, false);
  t.mock.timers.tick(499); assert.equal(Line.all.length, 1);
  t.mock.timers.tick(1); assert.equal(Line.all.length, 2);
  line().shut(); t.mock.timers.tick(999); assert.equal(Line.all.length, 2, 'waits longer each time');
  // Back on screen meanwhile: at once, and the try that was due does not open another.
  show(false); show(true);
  assert.equal(Line.all.length, 3); t.mock.timers.tick(60_000); assert.equal(Line.all.length, 3);
  line().shut(); win.fire('online'); assert.equal(Line.all.length, 4, 'back online too');
  line().open(); line().hear(hello());
});

test('back after a sleep: a line that answers stays, one that does not is replaced, and the old one has no say in the new one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  const a = line(), n = Line.all.length;
  const nap = (ms: number) => { show(false); t.mock.timers.tick(ms); show(true); };
  nap(4999); assert.equal(a.asked('ping').length, 0, 'a glance away asks nothing');
  nap(5000); assert.equal(a.asked('ping').length, 1);
  win.fire('online'); assert.equal(a.asked('ping').length, 1, 'one question at a time');
  a.hear({ t: 'res', rid: a.asked('ping')[0].rid, ok: true, pong: true });
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(10_000); assert.deepEqual([Line.all.length, a.readyState], [n, 1], 'it answered');

  // No answer in 3 s. What waited on the line hears so at once, and the new one does not wait for the old one's goodbye.
  win.fire('online');
  let told = false; void S.setAutoRoute('some chat', true).then(() => { told = true; });
  t.mock.timers.tick(2999); assert.equal(a.readyState, 1);
  t.mock.timers.tick(1); assert.deepEqual([a.readyState, S.get().connected], [2, false]);
  await Promise.resolve(); await Promise.resolve(); assert.ok(told);
  t.mock.timers.tick(500); assert.equal(Line.all.length, n + 1);
  const b = line(); b.open(); b.hear(hello()); assert.equal(S.get().connected, true);
  a.hear({ t: 'boss', boss: 'claude' }); assert.equal(S.get().boss, 'gemini', 'late words of the old line');
  for (const code of [1006, 4401]) {
    a.shut(code); t.mock.timers.tick(60_000);
    assert.deepEqual([S.get().connected, Line.all.length, loc.href], [true, n + 1, ''], `its late goodbye (${code})`);
  }

  // The line drops by itself while a question is out: that question's time running out does not touch the next line.
  win.fire('online'); assert.equal(b.asked('ping').length, 1);
  t.mock.timers.tick(1000); b.shut(); t.mock.timers.tick(500);
  const c = line(); assert.equal(Line.all.length, n + 2); c.open(); c.hear(hello());
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(10_000); assert.deepEqual([c.readyState, Line.all.length], [1, n + 2]);
  win.fire('online'); assert.equal(c.asked('ping').length, 1, 'and the new line can be asked too');
  c.hear({ t: 'res', rid: c.asked('ping')[0].rid, ok: true });
  await Promise.resolve();
});

test('a line closed because the sign-in ended goes to the sign-in page and opens no other', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const n = Line.all.length;
  line().shut(4401);
  assert.equal(loc.href, '/auth/'); t.mock.timers.tick(60_000); assert.equal(Line.all.length, n);
  win.fire('online'); line().open(); line().hear(hello()); // the tests go on
});

// ---------- the voice ----------
const READY = [784, 784], HOT = [660, 880], CLOSED = [660, 440], SENT = [880, 1320], FAILED = [220];
beforeEach(() => { notes = []; events = []; mics = 0; sound = 'ok'; wake = null; slow = 0; });
/** /talk as App.tsx opens it, on a page that starts locked as the phone app's does. */
const openTalk = (ptt: boolean) => { S.select(null); loc.hash = '#/'; const done = V.talk(ptt); S.routeFromHash(); return done; };
const answer = async (m: any, ok = true) => { line().hear({ t: 'res', rid: m.rid, ok, ...(ok ? {} : { error: 'no' }) }); await tick(); };
/** Holds the power button until the mic is hot, then lets go. */
const hold = async (ms = 650) => { app({ op: 'ptt', down: true }); await tick(ms); app({ op: 'ptt', down: false }); };
/** The same, with the closing sound's context taking `ms` to wake up (the mic's own was quick). Back once the words are on their way. */
const holdThenWake = async (ms: number | null) => {
  await openTalk(true); await tick(1000); app({ op: 'ptt', down: true }); await tick(650);
  events = []; wake = ms; app({ op: 'ptt', down: false });
  await until(() => events.includes('transcribe'), 'the trip to text'); wake = null;
};
const LET_GO = ['mic off', 'quiet false'];

test('holding the power button on a locked phone: New for both, a soft sound, and the mic shut', async () => {
  assert.equal(S.get().phoneLocked, true);
  await openTalk(true);
  assert.deepEqual([S.get().current, notes, mics], ['new', READY, 0]);
});

test('the same on an unlocked phone, which is sent back to its list first', async () => {
  const done = openTalk(true);
  app({ op: 'lock', locked: false }); line().hear({ t: 'sessions', sessions: [] });
  await done;
  assert.deepEqual([S.get().phoneLocked, S.get().current, notes, mics], [false, 'new', READY, 0]);
});

test('no sound to be had is no error', async () => {
  for (const how of ['none', 'refused'] as const) { sound = how; await openTalk(true); await tick(); assert.equal(S.get().current, 'new'); }
});

test('hold, talk, let go: hot, closed before it is written down, sent. No name is for the boss of the switch, Gemini', async () => {
  await openTalk(true); notes = [];
  said = 'What time is it?';
  await hold();
  await until(() => line().asked('new').length, 'the message');
  const m = line().asked('new').at(-1);
  assert.deepEqual([m.boss, m.model, m.effort], [undefined, 'auto', undefined]);
  assert.equal(S.get().current, m.id, 'the screen is that chat\'s now');
  await answer(m);
  assert.deepEqual(notes, [...HOT, ...CLOSED, ...SENT]);
});

test('the closing sound plays with the mic and the quiet still held; the words are on their way meanwhile', async () => {
  // 260 ms to wake up is longer than the sound itself, and still in time: the whole sound follows from there.
  for (const ms of [null, 100, 260]) {
    slow = 700;
    await holdThenWake(ms);
    const t0 = performance.now();
    assert.ok(!events.includes('mic off'));
    await until(() => events.includes('quiet false'), 'the music let back');
    const took = performance.now() - t0, least = 230 + (ms ?? 0);
    assert.ok(took >= least && took < least + 150, `${took} ms, woken after ${ms}`);
    assert.deepEqual(events.filter((e) => e !== 'transcribe'), ['note 660', 'note 440', ...LET_GO], `woken after ${ms}`);
    const before = line().asked('new').length;
    await until(() => line().asked('new').length > before, 'the message');
    await answer(line().asked('new').at(-1));
  }
});

test('a sound that wakes up too late, or never, holds the mic and the music no longer than its limit and is not played', async () => {
  for (const ms of [450, Infinity]) {
    slow = 900;
    await holdThenWake(ms);
    const t0 = performance.now(), closed = shut;
    await until(() => events.includes('quiet false'), 'the music let back');
    const took = performance.now() - t0;
    assert.ok(took >= 280 && took < 430, `${took} ms`);
    assert.equal(shut, closed + 2, 'its context is closed with the mic\'s');
    await tick(300); // past the late waking
    assert.deepEqual(events, ['transcribe', ...LET_GO], `woken after ${ms}`);
    const before = line().asked('new').length;
    await until(() => line().asked('new').length > before, 'the message');
    await answer(line().asked('new').at(-1));
  }
});

test('a closing sound still waking up when they mutes or records again is never played', async () => {
  slow = 400;
  await holdThenWake(150);
  let closed = shut;
  V.mute(); await tick();
  assert.deepEqual(events, ['transcribe', ...LET_GO]); assert.equal(shut, closed + 2, 'its context is closed at once');
  await tick(450); assert.deepEqual(events.filter((e) => e.startsWith('note')), []);
  V.setKeep(false);

  await holdThenWake(150); closed = shut;
  app({ op: 'newchat' });
  await until(() => events.filter((e) => e.startsWith('note')).length === 2, 'the new mic\'s own sound');
  await tick(200);
  assert.deepEqual(events, ['transcribe', 'mic off', 'note 660', 'note 880'], 'only that one; the new mic stays open and the music quiet');
  assert.equal(shut, closed + 2);
  V.cancelRecording(); await tick(300); V.setKeep(false);
});

test('a new recording, or Mute, does not wait for the closing sound to end', async () => {
  slow = 400;
  await openTalk(true); await hold();
  await until(() => events.includes('transcribe'), 'the trip to text'); events = [];
  app({ op: 'newchat' }); // three taps: those words are thrown away and a new chat listens
  await until(() => mics === 2, 'the new recording');
  assert.deepEqual(events, ['mic off'], 'the old mic first, and the music never came back between');
  await tick(400);
  assert.equal(events.filter((e) => e === 'mic off').length, 1, 'the new mic is not shut by the old one\'s timer');
  V.cancelRecording(); await until(() => events.at(-1) === 'quiet false', 'the end');

  await openTalk(true); await tick(1000); await hold();
  await until(() => events.at(-1) === 'note 440' || events.at(-1) === 'transcribe', 'the closing sound'); events = [];
  V.mute(); assert.deepEqual(events, ['mic off', 'quiet false']);
  await tick(slow + 50); V.setKeep(false);
});

test('Auto goes out as Auto with no judge set up either; a model picked by hand goes with its level', async () => {
  router = false; line().hear(hello());
  const send = async (gmodel: string) => {
    await openTalk(true); S.setNewDraft({ gmodel, geffort: 'high' }); said = 'Turn the lights off';
    const before = line().asked('new').length;
    await hold(); await until(() => line().asked('new').length > before, 'the message');
    const m = line().asked('new').at(-1); await answer(m);
    return [m.model, m.effort];
  };
  assert.equal(S.get().router, false);
  assert.deepEqual(await send('auto'), ['auto', undefined]);
  assert.deepEqual(await send('gemini-4-carbon'), ['gemini-4-carbon', 'high']);
  S.setNewDraft({ gmodel: 'auto' }); router = true; line().hear(hello());
});

test('"Claude, ..." from the same screen is a Claude chat', async () => {
  await openTalk(true); notes = [];
  const before = line().asked('new').length;
  said = 'Claude, what time is it?';
  await hold();
  await until(() => line().asked('new').length > before, 'the message');
  const m = line().asked('new').at(-1);
  assert.equal(m.boss, 'claude');
  await answer(m, false);
  assert.deepEqual(notes, [...HOT, ...CLOSED, ...FAILED], 'and one that did not go says so');
});

test('a hold that is too short, or called off, is dropped without the closing sound', async () => {
  await openTalk(true); notes = [];
  const before = line().asked('new').length;
  await hold(480);
  await tick(50);
  assert.ok(!notes.includes(440)); assert.equal(line().asked('new').length, before);
});

test('an earbud: one tap starts, two close and send', async () => {
  await openTalk(true); notes = [];
  await tick(1000); // a tap right behind a closing mic is the music's own
  const before = line().asked('new').length;
  said = 'Lights off';
  app({ op: 'tap' }); await until(() => notes.length === 2, 'the hot sound');
  app({ op: 'cut' }); await until(() => line().asked('new').length > before, 'the message');
  assert.deepEqual(notes, [...HOT, ...CLOSED]);
  await answer(line().asked('new').at(-1));
});

test('/talk by earbud opens the same screen with the mic open, and the switch leaves it there', async () => {
  await openTalk(false);
  assert.equal(mics, 1);
  V.cancelRecording(); await tick(5);
  S.select(null); await openTalk(true); assert.equal(S.get().current, 'new');
  master = 'claude'; await S.setBoss('claude');
  assert.deepEqual([S.get().current, S.get().boss], ['new', 'claude']);
});

test('the phone locks and unlocks: they stay in their chat, goes to any other, and talks there', async () => {
  const [work, other] = [crypto.randomUUID(), crypto.randomUUID()], row = (id: string) => ({ id, title: id, provider: 'claude', baseMode: 'bypassPermissions', where: 'closed', status: 'closed' });
  line().hear({ t: 'sessions', sessions: [row(work), row(other)] });
  S.select(work);
  app({ op: 'lock', locked: true });
  assert.deepEqual([S.get().phoneLocked, S.get().current, loc.hash], [true, work, `#/s/${work}`]);
  S.select(other); assert.equal(S.get().current, other);
  assert.equal(line().asked('sub').at(-1).id, other);
  loc.hash = `#/s/${work}`; S.routeFromHash(); assert.equal(S.get().current, work, 'also by address');
  const sent = S.sendMessage('Lights on', []);
  const m = line().asked('send').at(-1);
  assert.deepEqual([m.id, m.text, m.mode], [work, 'Lights on', undefined]);
  await answer(m); assert.equal(await sent, 'ok');
  // The list comes with the locked phone's first word too, and a late one is taken.
  line().hear({ ...hello(), sessions: [row(work)] }); assert.deepEqual(Object.keys(S.get().sessions), [work]);
  line().hear({ t: 'sessions', sessions: [row(work), row(other)] }); assert.equal(Object.keys(S.get().sessions).length, 2);
  // What stays shut.
  const asked = () => line().sent.length, n = asked();
  S.openDrawer(other); await S.setMode(work, 'manual'); await S.answer(work, 'q', { behavior: 'deny', message: 'no' }); await S.cancelWorkerRetry(other);
  assert.deepEqual([asked(), S.get().drawerId], [n, null]);
  app({ op: 'lock', locked: false }); assert.equal(S.get().current, work);
});

test('a new chat from a locked phone takes neither background nor setup along, and asks for no mode of its own', async () => {
  app({ op: 'lock', locked: true });
  S.select('new'); S.setNewDraft({ contextId: 'client:1', setupId: 'x', mode: 'manual' });
  void S.sendMessage('Lights on', []);
  const m = line().asked('new').at(-1);
  assert.deepEqual([m.contextId, m.setupId, m.mode], [undefined, undefined, 'manual'], 'the server decides how it runs');
  await answer(m);
  S.setNewDraft({ mode: 'bypassPermissions' });
});

test('a link followed while the page still takes the phone for locked attaches its background once it is unlocked', async () => {
  const was = g.fetch, asked: string[] = [];
  g.fetch = async (url: string) => { asked.push(url); return { ok: true, status: 200, json: async () => ({ context: { id: 'client:7', name: 'Acme' } }) }; };
  try {
    app({ op: 'lock', locked: true });
    loc.hash = '#/new?context=client:7'; S.routeFromHash();
    assert.deepEqual([S.get().current, asked], ['new', []]);
    app({ op: 'lock', locked: false });
    await until(() => S.get().linked, 'the background');
    assert.deepEqual([S.get().linked.name, S.get().newDraft.contextId, asked.length], ['Acme', 'client:7', 1]);
    app({ op: 'lock', locked: true }); app({ op: 'lock', locked: false }); await tick();
    assert.equal(asked.length, 1, 'once');
  } finally { g.fetch = was; S.unlink(); }
});

// ---------- the spoken passcode ----------
const until_ = () => Date.now() + 10 * 60_000;
/** Everything the page has kept or shown so far, as text. */
const traces = () => JSON.stringify([S.get().drafts, S.get().outbox, S.get().toasts, [...store], line().sent.filter((m) => m.t !== 'voiceUnlock')]);
/** Says `words` into chat `sid` and waits until they are written down. */
const speakTo = async (sid: string, words: string) => {
  S.select(sid); said = words; notes = [];
  await tick(1000);
  assert.equal(await V.startRecording(sid), true);
  await tick(20); V.stopRecording();
  await until(() => events.includes('transcribe'), 'the trip to text'); await tick(20);
};

test('"unlock ..." to a locked phone goes to the server alone: never sent, never a draft, never shown', async () => {
  app({ op: 'lock', locked: true }); for (const m of line().asked('lock')) line().hear({ t: 'res', rid: m.rid, ok: true }); await tick();
  const sid = crypto.randomUUID(); line().hear({ t: 'sessions', sessions: [{ id: sid, title: 'x', provider: 'claude', status: 'idle' }] });
  const talked = () => line().asked('new').length + line().asked('send').length, before = talked(), asks = () => line().asked('voiceUnlock');
  V.setKeep(false);

  // Refused: a low note and the server's own words, nothing of their.
  await speakTo(sid, 'Claude, unlock seven seven zebra');
  assert.equal(asks().at(-1).phrase, 'seven seven zebra');
  line().hear({ t: 'res', rid: asks().at(-1).rid, ok: false, error: 'That passcode is not right.' });
  await until(() => notes.includes(220), 'the low note');
  assert.equal(S.get().toasts.at(-1).text, 'That passcode is not right.');
  assert.equal(S.get().phoneLocked, true);

  // Nothing after "unlock", or only what to unlock: not even asked.
  const n = asks().length;
  for (const words of ['Unlock.', 'unlock my phone']) { await speakTo(sid, words); await until(() => notes.includes(220), 'the low note'); assert.equal(S.get().toasts.at(-1).text, 'Say unlock followed by your passcode.'); }
  assert.equal(asks().length, n);

  // Mute, or another chat, while it is being written down: these keep any other words as a draft.
  slow = 100;
  await speakTo(sid, 'Unlock seven seven zebra'); V.mute(); await tick(150);
  assert.equal(asks().length, n);
  V.unmute(sid); V.cancelRecording(); await tick(20);
  await speakTo(sid, 'Passcode seven seven zebra'); S.select('new'); await tick(150);
  assert.equal(asks().length, n + 1); await answer(asks().at(-1), false);
  // The phone is unlocked by hand meanwhile: still no message.
  await speakTo(sid, 'Unlock seven seven zebra'); app({ op: 'lock', locked: false }); await tick(150);
  assert.equal(asks().length, n + 1); assert.equal(S.get().toasts.at(-1).text, 'Already unlocked.');
  assert.equal(talked(), before);
  assert.doesNotMatch(traces(), /zebra/);
  app({ op: 'lock', locked: true }); await tick();
  for (const m of line().asked('lock')) line().hear({ t: 'res', rid: m.rid, ok: true }); await tick();
});

test('the right one opens the page and, in keep talking, the mic; "lock claude" shuts it, and "time to lock in" is a message', async () => {
  const sid = crypto.randomUUID(); line().hear({ t: 'sessions', sessions: [{ id: sid, title: 'x', provider: 'claude', status: 'idle' }] });
  const sends = () => line().asked('send').length, before = sends();
  V.exitApp(); V.setKeep(true); // no answer to an earlier test's message is waited for
  await speakTo(sid, 'Unlock seven seven zebra');
  const had = mics, m = line().asked('voiceUnlock').at(-1), end = until_();
  line().hear({ t: 'lock', on: false, voiceUntil: end }); line().hear({ t: 'policy', workerPolicy: { version: 1, tools: [], mcpServers: 0 } });
  await answer(m);
  assert.deepEqual([S.get().phoneLocked, S.get().voiceUntil, !!S.get().workerPolicy, S.get().toasts.at(-1).text], [false, end, true, 'Unlocked by voice.']);
  await until(() => mics === had + 1, 'the mic, for what they say next');
  assert.ok(notes.includes(1320));
  V.cancelRecording(); await tick(20); V.setKeep(false);

  await speakTo(sid, 'Time to lock in');
  await until(() => sends() === before + 1, 'the message'); await answer(line().asked('send').at(-1));
  assert.equal(line().asked('voiceLock').length, 0);

  // Said again while it is open: the time starts anew, and it is still no message.
  await speakTo(sid, 'Unlock seven seven zebra');
  line().hear({ t: 'lock', on: false, voiceUntil: end + 1 }); await answer(line().asked('voiceUnlock').at(-1));
  assert.equal(S.get().voiceUntil, end + 1);

  await speakTo(sid, 'Lock Claude.');
  const l = line().asked('voiceLock').at(-1);
  line().hear({ t: 'lock', on: true, voiceUntil: null }); await answer(l);
  assert.deepEqual([S.get().phoneLocked, S.get().voiceUntil, S.get().workerPolicy, S.get().toasts.at(-1).text], [true, null, null, 'Locked.']);
  assert.equal(sends(), before + 1);
  assert.doesNotMatch(traces(), /zebra/);
});

test('the phone locking, or the line dropping, ends it on the page at once; the server is told the phone is locked, not open', async () => {
  const told = () => line().asked('lock').at(-1);
  line().hear({ t: 'lock', on: false, voiceUntil: until_() }); assert.equal(S.get().phoneLocked, false);
  app({ op: 'lock', locked: true });
  assert.deepEqual([S.get().phoneLocked, S.get().voiceUntil, told().on], [true, null, true]);
  line().hear({ t: 'lock', on: false, voiceUntil: until_() });
  assert.equal(S.get().phoneLocked, true, 'sent before the server heard of the lock');
  await answer(told());
  line().hear({ t: 'lock', on: false, voiceUntil: until_() }); assert.equal(S.get().phoneLocked, false);
  const n = Line.all.length;
  line().shut();
  assert.deepEqual([S.get().phoneLocked, S.get().voiceUntil], [true, null]);
  win.fire('online'); assert.equal(Line.all.length, n + 1);
  line().open(); assert.deepEqual(line().sent[0].t === 'lock' && line().sent[0].on, true, 'before anything else');
  line().hear({ ...hello(), locked: true, voicePasscode: true, voiceUntil: null });
  assert.equal(S.get().voicePasscodeConfigured, true);
  line().hear({ t: 'voicePasscode', configured: false }); assert.equal(S.get().voicePasscodeConfigured, false);
  await answer(told());
});

test('"Unlock phone" asks the app, which says when it was called off', async () => {
  const was = bridge.postMessage, asked: any[] = [];
  bridge.postMessage = (s: string) => { asked.push(JSON.parse(s)); };
  try { S.requestDeviceUnlock(); } finally { bridge.postMessage = was; }
  assert.deepEqual(asked, [{ op: 'unlock' }]);
  const n = S.get().toasts.at(-1).id;
  app({ op: 'unlockResult', ok: true }); assert.equal(S.get().toasts.at(-1).id, n);
  app({ op: 'unlockResult', ok: false }); assert.equal(S.get().toasts.at(-1).text, 'Unlock cancelled.');
  app({ op: 'lock', locked: false });
});

// ---------- what is on the screen, drawn by the page's own components: a page just opened, with a phone that locks ----------
const CHAT = crypto.randomUUID(), OTHER = crypto.randomUUID(), WORKER = crypto.randomUUID(), TERM = crypto.randomUUID();
const chat = (id: string, title: string, over: object = {}) => ({ id, title, name: null, claudeTitle: '', liveName: '', firstPrompt: '', lastPrompt: '', groupId: null, pinned: false, archived: false, cwd: '/', firstAt: 1, lastAt: Date.now(), lastAsstAt: 0, nPrompts: 1,
  provider: 'claude', where: 'here', status: 'idle', pid: 1, unread: false, error: null, automation: false, createdHere: true, hasTranscript: true, model: 'opus', mode: 'bypassPermissions', baseMode: 'bypassPermissions', effort: 'high', bgTasks: 0, asking: null,
  ctx: 10, ctxUsed: 1, ctxMax: 10, compacting: false, autoCompact: true, context: null, branchOf: null, branchAt: null, autoRoute: true, routeNote: null, progress: null, markedDone: false, workerOf: null, heartbeat: null, settling: false, retrying: null, ...over });
const OLD = Date.now() - 20 * 86400_000;
const LIST = [chat(CHAT, 'Plan the launch', { groupId: 'g1', bgTasks: 1, heartbeat: { every: 10, until: Date.now() + 3600_000 }, progress: { state: 'stalled', line: 'Left: the rest' } }),
  chat(OTHER, 'Lights and fans', { where: 'closed', status: 'closed', lastAt: OLD }), chat(WORKER, 'Fix the parser', { workerOf: CHAT }), chat(TERM, 'In a terminal', { where: 'terminal' })];
const ITEMS = [{ key: 'u1', k: 'user', at: 1, text: 'What is left to do?' }, { key: 'a1:0', k: 'text', at: 2, text: 'Two things are left.' }];

test('on screen: a locked page has every chat to read and talk to and no control that changes one, from the start and from the moment it locks', async (t) => {
  furnish(doc, g); g.navigator.userAgent = 'test';
  const wasFetch = g.fetch, posts: string[] = [];
  g.fetch = async (url: string, o: any) => { if (o?.method === 'POST') posts.push(url);
    const body = url.startsWith('/api/fleet') ? { fleet: { tape: null, at: Date.now(), failed: false } } : url === '/api/swear' ? { on: true, available: true } : url === '/api/voice' ? { available: false, voices: [] } : o?.method === 'POST' ? { ok: true, undo: 't' } : null;
    return { ok: !!body, status: body ? 200 : 404, json: async () => body }; };
  loc.hash = '#/fleet'; // where they were when the page was last open
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
  const { App } = await load('App.tsx?fresh'), P = await load('store.ts?fresh');
  const lines = Line.all.length, root = new MiniElement(doc, 'div'), app1 = createRoot(root as any);
  t.after(async () => { app1.unmount(); await tick(20); g.fetch = wasFetch; });
  app1.render(createElement(App, null)); await until(() => Line.all.length > lines, 'its line');
  const wire = Line.all.at(-1)!;
  /** Answers all the page asks: the open chat's conversation, and yes to the rest. */
  const answerAll = () => { for (const m of wire.sent.splice(0)) wire.hear({ t: 'res', rid: m.rid, ok: true, ...(m.t === 'sub' ? { items: m.id === CHAT ? ITEMS : [], start: 0, overlay: null, arrived: [], found: false, cut: null, interactions: m.id === CHAT ? [{ requestId: 'q', tool: 'Bash', input: { command: 'ls' }, at: 1 }] : [], bg: [{ task_id: 'b1', description: 'dev server' }], commands: ['compact'] } : {}) }); };
  const settle = async () => { for (let i = 0; i < 6; i++) { await tick(5); answerAll(); } };
  const lock = async (on: boolean) => { app({ op: 'lock', locked: on }); if (!on) { wire.hear({ t: 'sessions', sessions: LIST }); wire.hear({ t: 'health', health: null }); } await settle(); };
  /** The names of everything on screen that can be used: its words, its label or its hint. */
  const usable = () => all(root).filter((e) => /^(BUTTON|SELECT|TEXTAREA|INPUT)$/.test(e.tagName) && !(() => { for (let x: any = e; x; x = x.parentNode) if (x.attrs?.has('disabled')) return true; return false; })())
    .map((e) => [e.tagName === 'SELECT' ? '' : e.textContent, e.getAttribute('aria-label'), e.getAttribute('title')].filter(Boolean).join(' | '));
  const has = (what: RegExp) => usable().some((n) => what.test(n));
  const button = (what: RegExp) => all(root).find((e) => e.tagName === 'BUTTON' && what.test(`${e.textContent} | ${e.getAttribute('aria-label')}`))!;
  const says = (what: string) => root.textContent.includes(what);

  const SIDE = { devices: /Phone and other devices/, fleet: /fleet in its own app|What your agents/, switch: /runs every new chat/, 'take over all': /^Take over 1 idle/, 'group menu': /Group menu/, 'chat menu': /Session menu/, 'new group': /^\s*New group$/, 'archive old': /idle over 7 days/ };
  const HEAD = { rename: /Rename \(F2\)/, group: /^Group$/, heartbeat: /End the heartbeat/, 'mark done': /^Mark done/, stop: /Stop the claude process/, branch: /Branch from here/, answer: /^(Allow|Deny)$/, swear: /^Swear/ };
  const MENU = { model: /^Model:/, effort: /^Effort:/, permissions: /^Permissions:/, plan: /^Plan mode/, 'auto-pick': /Auto-pick/, 'auto-compact': /Auto-compact/, compact: /^Compact now/, branch: /^Branch from now/, terminal: /^Open in terminal/, stop: /^Stop process/, pin: /^Pin to top/, archive: /^Archive▸?$|^Archive$/, move: /^Move to/ };
  const NEW = { setup: /edit or delete setups/ };
  const shown = (xs: Record<string, RegExp>) => Object.entries(xs).filter(([, re]) => has(re)).map(([k]) => k);
  const readable = () => { for (const s of ['Plan the launch', 'Lights and fans', 'In a terminal']) assert.ok(says(s), s); };

  // Opened, and nobody has said yet how the phone stands: taken for locked.
  wire.open(); wire.hear({ ...hello(), locked: true, sessions: LIST, groups: [{ id: 'g1', name: 'Work', sort: 1, n: 0 }], compact: { pct: 80, tokens: 0, quietMin: 5 } });
  await settle();
  assert.deepEqual([P.get().phoneLocked, P.get().current, loc.hash], [true, 'new', '#/new'], 'not the fleet');
  assert.ok(!says('How far back') && !button(/Read again/));
  assert.deepEqual([shown(SIDE), shown(NEW)], [[], []]);
  readable(); assert.ok(says('Phone locked:'));
  assert.ok(has(/^Unlock phone$/) && !says('your passcode'));
  wire.hear({ t: 'voicePasscode', configured: true }); await settle(); assert.ok(says('or say “unlock” and your passcode'));
  // A chat asks for it: just that, and a way to call it off.
  const asks = { id: 'p1', sid: CHAT, reason: 'Read email', expiresAt: Date.now() + 90_000 };
  wire.hear({ t: 'passcodePrompt', prompt: asks }); await settle();
  assert.ok(says('Say your passcode to continue') && !says('Phone locked:'));
  wire.sent.length = 0; click(button(/^Cancel \|/)); await tick(5);
  assert.deepEqual([wire.sent.map((m: any) => [m.t, m.promptId]), P.get().passcodePrompt], [[['passcodeCancel', 'p1']], null]);
  assert.ok(!says('Say your passcode') && says('Phone locked:'));
  wire.hear({ t: 'passcodePrompt', prompt: asks }); wire.hear({ t: 'passcodePrompt', prompt: null }); await settle(); assert.ok(!says('Say your passcode'));

  // It turns out to be unlocked: the page they had asked for, and everything on it.
  await lock(false);
  assert.deepEqual([P.get().current, loc.hash, !!button(/Read again/)], ['fleet', '#/fleet', true]);
  assert.deepEqual(shown(SIDE), Object.keys(SIDE));

  assert.ok(!says('Phone locked:') && !says('Voice unlocked'));
  // Locked with the fleet open: closed at once, and not opened again by any way in.
  await lock(true);
  assert.deepEqual([P.get().current, loc.hash, !!button(/Read again/)], ['new', '#/new', false]);
  P.select('fleet'); loc.hash = '#/fleet'; P.routeFromHash(); await settle();
  assert.deepEqual([P.get().current, loc.hash], ['new', '#/new']);
  await lock(false);
  assert.equal(P.get().current, 'new', 'nor by the unlock, once they have seen it close');
  assert.deepEqual(shown(NEW), ['setup']);

  // Open by the spoken passcode: for how long, and a way back; the passcode itself is not their to change there.
  await lock(true);
  wire.hear({ t: 'lock', on: false, voiceUntil: Date.now() + 9.5 * 60_000 }); await settle();
  assert.ok(says('Voice unlocked (expires in 10m)') && !says('Phone locked:') && !has(/^Unlock phone$/));
  click(button(/Phone and other devices/)); await settle();
  assert.ok(says('Voice passcode') && says('Unlock the phone itself to change this.') && !has(/Minutes unlocked/));
  wire.sent.length = 0; click(button(/^Lock now/)); await tick(5);
  assert.deepEqual(wire.sent.map((m: any) => m.t), ['voiceLock']);
  await lock(false);
  click(button(/Phone and other devices/)); await settle();
  assert.ok(has(/Voice passcode/) && has(/Minutes unlocked/));
  click(button(/^Close|\| Close/)); await settle();

  // Their chat, with its menu open, when the phone locks. Nothing but the lock happens in between.
  P.select(CHAT); await settle();
  click(button(/Session actions/)); await settle();
  assert.deepEqual([shown(SIDE), shown(HEAD), shown(MENU)], [Object.keys(SIDE), Object.keys(HEAD), Object.keys(MENU)]);
  await lock(true);
  assert.equal(P.get().current, CHAT);
  assert.deepEqual([shown(SIDE), shown(HEAD), shown(MENU)], [[], [], []]);
  assert.ok(has(/^Copy session id/), 'the menu is still there with what changes nothing');
  readable(); for (const s of ['What is left to do?', 'Two things are left.', 'Unlock your phone to answer.']) assert.ok(says(s), s);
  assert.ok(all(root).some((e) => e.tagName === 'TEXTAREA') && all(root).some((e) => e.getAttribute('aria-label') === 'Send'));
  loc.hash = '#/fleet'; P.routeFromHash(); await settle();
  assert.deepEqual([P.get().current, loc.hash], [CHAT, `#/s/${CHAT}`], 'they stay in their chat');

  // A chat in a terminal is not taken over, and a worker opens as a chat of its own, with no drawer.
  P.select(TERM); await settle(); assert.ok(!has(/Take over/));
  P.openSession(WORKER); await settle(); assert.deepEqual([P.get().current, P.get().drawerId], [WORKER, null]);

  // Only a reply to the locked phone itself can be stopped from it.
  P.select(CHAT);
  for (const [mode, stop] of [['bypassPermissions', false], ['locked', true]] as const) {
    wire.hear({ t: 'session', id: CHAT, s: chat(CHAT, 'Plan the launch', { status: 'busy', mode }) }); await settle();
    assert.equal(has(/Stop this reply/), stop, mode);
  }

  // No helper behind any of those controls asks the server for anything.
  posts.length = 0; wire.sent.length = 0;
  for (const f of [() => P.rename(CHAT, 'x'), () => P.setPinned(CHAT, true), () => P.setArchived(CHAT, true), () => P.setDone(CHAT, true), () => P.moveToGroup(CHAT, null), () => P.archiveIdle(7), () => P.createGroup('x'), () => P.renameGroup('g1', 'x'), () => P.deleteGroup('g1'), () => P.reorderGroups(['g1']),
    () => P.undo('t'), () => P.setBoss('claude'), () => P.saveSetup({ name: 'x' }), () => P.deleteSetup('x'), () => P.pairDevice(), () => P.removeDevice('x'), () => P.attachFile(CHAT, new File(['x'], 'x.txt')), () => P.post('/api/swear', { on: false }),
    () => P.setModel(CHAT, 'opus'), () => P.setEffort(CHAT, 'low'), () => P.setMode(CHAT, 'manual'), () => P.setAutoRoute(CHAT, true), () => P.setAutoCompact(CHAT, true), () => P.stopTask(CHAT, 'b1'), () => P.branch(CHAT), () => P.retryClaude(CHAT), () => P.clearHeartbeat(CHAT), () => P.openInTerminal(CHAT),
    () => P.takeOver(TERM), () => P.takeOverAll(), () => P.answer(CHAT, 'q', { behavior: 'deny', message: 'x' }), () => P.retryHealthEffect('heartbeat', 'x'), () => P.cancelWorkerRetry(WORKER), () => P.dismissHealthCrash('x'), () => P.refreshHealthRules()]) await f();
  assert.deepEqual([posts, wire.sent.map((m: any) => m.t).filter((x: string) => x !== 'seen')], [[], []]);
  assert.match(P.get().toasts.at(-1).text, /^Unlock your phone to /);

  await lock(false);
  assert.deepEqual([shown(SIDE).length, shown(MENU).length], [Object.keys(SIDE).length, Object.keys(MENU).length], 'and all of it back, once unlocked');
});

test('on screen: New belongs to nobody, a name typed first picks who and brings their own settings, and the list can show one boss\'s chats', async (t) => {
  furnish(doc, g); loc.hash = '#/new';
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
  const { App } = await load('App.tsx?typed'), P = await load('store.ts?typed');
  const lines = Line.all.length, root = new MiniElement(doc, 'div'), app1 = createRoot(root as any);
  t.after(async () => { app1.unmount(); await tick(20); });
  app1.render(createElement(App, null)); await until(() => Line.all.length > lines, 'its line');
  const wire = Line.all.at(-1)!, GEM = crypto.randomUUID(), look = (doc as any).documentElement.dataset;
  let ok = true;
  const settle = async () => { for (let i = 0; i < 6; i++) { await tick(5); for (const m of wire.sent.splice(0)) { if (m.t === 'new') sent.push(m); wire.hear({ t: 'res', rid: m.rid, ok: m.t !== 'new' || ok, ...(ok ? {} : { error: 'no' }), ...(m.t === 'sub' ? { items: [], start: 0, overlay: null } : {}) }); } } };
  const sent: any[] = [], says = (what: string) => root.textContent.includes(what);
  const list = [...LIST, chat(GEM, 'Pantry for the week', { provider: 'gemini' }), chat(crypto.randomUUID(), 'Ask about the shelf', { workerOf: GEM, status: 'waiting' })];
  const setups = [{ id: 's1', name: 'Quick Gemini', boss: 'gemini', model: null, effort: null, mode: null, prompt: '', notes: '' }];
  wire.open(); app({ op: 'lock', locked: false }); wire.hear({ ...hello(), boss: 'gemini', locked: false, setups, sessions: list, groups: [{ id: 'g1', name: 'Work', sort: 1, n: 0 }, { id: 'g2', name: 'Empty one', sort: 2, n: 1 }] });
  wire.hear({ t: 'sessions', sessions: list }); await settle();
  /** What the setting called this shows, and what it offers. */
  const field = (label: string) => { const l = all(root).find((e) => e.tagName === 'LABEL' && e.textContent.startsWith(label))!; return l.options.map((o) => o.textContent); };

  // New, under Gemini's switch.
  P.select('new'); P.setNewDraft({ gmodel: 'gemini-4-carbon', geffort: 'low', model: 'opus', effort: 'high', setupId: 's1' }); await settle();
  const kept = () => { const { gmodel, geffort, model, effort, setupId } = P.get().newDraft; return [gmodel, geffort, model, effort, setupId]; }, was = kept();
  assert.equal(look.boss, 'neutral');
  assert.ok(says('Hello') && says('Default: Gemini') && !says('Routing to'));
  assert.ok(field('Model').includes('Carbon') && field('Setup').includes('Quick Gemini'));
  P.setDraft('new', { text: 'Claude, fix it', images: [], files: [] }); await settle();
  assert.ok(says('Routing to Claude') && says('Default: Gemini'));
  assert.ok(field('Model').includes('opus') && !field('Model').includes('Carbon') && !field('Setup').includes('Quick Gemini'));
  assert.equal(look.boss, 'neutral');
  P.setDraft('new', { text: 'Claudette', images: [], files: [] }); await settle();
  assert.ok(!says('Routing to') && field('Model').includes('Carbon') && field('Setup').includes('Quick Gemini'));
  assert.deepEqual(kept(), was, 'nothing of either boss was lost on the way');

  // The list: one boss's chats, their workers with them, and no empty groups but those of All.
  const pill = (name: string) => all(root).find((e) => e.tagName === 'BUTTON' && e.hasAttribute('aria-pressed') && new RegExp(`^${name} \\d+$`).test(e.textContent))!;
  assert.deepEqual(['All', 'Gemini', 'Claude', 'Codex'].map((n) => pill(n).textContent), ['All 4', 'Gemini 1', 'Claude 3', 'Codex 0']);
  const group = (name: string) => all(root).some((e) => e.tagName === 'BUTTON' && new RegExp(`${name} ?\\d+$`).test(e.textContent)); // its heading in the list, not its place in New's own choices
  assert.ok(group('Empty one') && says('Plan the launch') && says('Pantry for the week'));
  click(pill('Gemini')); await settle();
  assert.ok(says('Pantry for the week') && says('Ask about the shelf') && !says('Plan the launch') && !group('Empty one'));
  assert.ok(says('Take over 1 idle terminal'), 'what acts on every chat does not follow the filter');
  assert.equal(JSON.parse(store.get('sb.ui')!).bossFilter, 'gemini');
  P.setQuery('launch'); await settle(); assert.ok(says('No Gemini chats match that search.') || says('Searching'));
  P.setQuery(''); await settle();

  // A new chat with Claude: one that did not start leaves the filter alone, one that did is not hidden by it.
  const send = async () => { P.select('new'); P.setDraft('new', { text: 'Claude, fix it', images: [], files: [] }); P.setNewDraft({ setupId: 's1' }); await settle(); click(all(root).find((e) => e.getAttribute('aria-label') === 'Send')!); await settle(); return sent.at(-1); };
  ok = false; await send(); assert.equal(P.get().bossFilter, 'gemini');
  ok = true; const m = await send();
  assert.deepEqual([m.boss, m.model, m.effort, m.setupId, m.text], ['claude', 'opus', 'high', undefined, 'Claude, fix it']);
  assert.equal(P.get().bossFilter, 'all');

  // Nobody named, and the switch moves before the answer: who runs the chat is what the server says, not where the switch is now.
  for (const [by, now, filter] of [['claude', 'gemini', 'all'], ['gemini', 'claude', 'gemini']]) {
    wire.hear({ t: 'boss', boss: by }); P.setBossFilter('gemini');
    P.select('new'); P.setDraft('new', { text: 'fix it', images: [], files: [] }); await settle();
    click(all(root).find((e) => e.getAttribute('aria-label') === 'Send')!); await until(() => wire.asked('new').length, 'the new chat');
    const asked = wire.asked('new')[0]; wire.sent.splice(wire.sent.indexOf(asked), 1);
    assert.equal(asked.boss, undefined, 'nobody named');
    wire.hear({ t: 'boss', boss: now }); await settle();
    assert.equal(P.get().bossFilter, 'gemini', 'not answered yet');
    wire.hear({ t: 'res', rid: asked.rid, ok: true, boss: by }); await settle();
    assert.equal(P.get().bossFilter, filter, `${by}'s chat, the switch now on ${now}`);
  }
});

test('on screen: Codex on the switch, in New with models and efforts of its own, and in the menu of a chat it runs, never in one it stands in on', async (t) => {
  furnish(doc, g); loc.hash = '#/new';
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
  const { App } = await load('App.tsx?codex'), P = await load('store.ts?codex');
  const lines = Line.all.length, root = new MiniElement(doc, 'div'), app1 = createRoot(root as any);
  t.after(async () => { app1.unmount(); await tick(20); });
  app1.render(createElement(App, null)); await until(() => Line.all.length > lines, 'its line');
  const wire = Line.all.at(-1)!, OWN = crypto.randomUUID(), STAND = crypto.randomUUID(), look = (doc as any).documentElement.dataset, sent: any[] = [];
  const settle = async () => { for (let i = 0; i < 6; i++) { await tick(5); for (const m of wire.sent.splice(0)) { if (!['sub', 'unsub', 'seen', 'ping', 'lock'].includes(m.t)) sent.push(m); wire.hear({ t: 'res', rid: m.rid, ok: true, ...(m.t === 'sub' ? { items: [], start: 0, overlay: null } : {}) }); } } };
  const says = (what: string) => root.textContent.includes(what), buttons = () => all(root).filter((e) => e.tagName === 'BUTTON');
  const list = [chat(OWN, 'Rename the parser', { provider: 'codex', boss: 'codex', model: 'gpt-5.5', effort: 'low', codexThreadId: 'th' }), chat(STAND, 'Carry on for Claude', { provider: 'codex', boss: 'claude', retryAt: Date.now() + 3600_000 })];
  const setups = [{ id: 'x1', name: 'Deep Codex', boss: 'codex', model: 'gpt-5.6-sol', effort: 'max', mode: 'manual', prompt: '', notes: '' }, { id: 'c1', name: 'Claude one', boss: 'claude', model: null, effort: null, mode: null, prompt: '', notes: '' }];
  const codexModels = [{ id: 'gpt-6-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, { id: 'gpt-5.6-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, { id: 'gpt-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] }];
  wire.open(); app({ op: 'lock', locked: false });
  wire.hear({ ...hello(), boss: 'codex', names: { claude: 'Claude', gemini: 'Gemini', codex: 'Dex' }, codexModels, locked: false, setups, sessions: list, groups: [] }); wire.hear({ t: 'sessions', sessions: list }); await settle();
  assert.deepEqual([P.get().boss, P.get().names.codex], ['codex', 'Dex']);

  // The switch and the pills, each in the name the owner gave.
  const radios = () => buttons().filter((e) => e.getAttribute('role') === 'radio');
  assert.deepEqual(radios().map((e) => [e.textContent, e.getAttribute('aria-checked')]), [['Gemini', 'false'], ['Claude', 'false'], ['Dex', 'true']]);
  assert.ok(buttons().some((e) => e.textContent === 'Dex 1') && buttons().some((e) => e.textContent === 'Claude 1'));

  // New: its own model, effort and permissions, none of the others'.
  P.select('new'); await settle();
  const labels = () => all(root).filter((e) => e.tagName === 'LABEL'), field = (l: string) => labels().find((e) => e.textContent.startsWith(l))!.options.map((o) => o.textContent);
  assert.deepEqual(field('Model'), ['Auto', 'Default', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.5']);
  assert.ok(!field('Permissions').some((x) => /^Auto/.test(x)) && field('Permissions').includes('Manual approvals'));
  assert.ok(field('Setup').includes('Deep Codex') && !field('Setup').includes('Claude one'));
  assert.ok(says('Default: Dex') && says('"Dex," to route by name'));
  P.setNewDraft({ cmodel: 'gpt-5.5', ceffort: 'max' }); await settle();
  assert.deepEqual(field('Effort'), ['Default', 'low', 'medium', 'high', 'xhigh'], 'only those this model has');
  const send = async (text: string) => { P.select('new'); P.setDraft('new', { text, images: [], files: [] }); await settle(); click(all(root).find((e) => e.getAttribute('aria-label') === 'Send')!); await settle(); return sent.findLast((m) => m.t === 'new'); };
  const first = await send('Fix it');
  assert.deepEqual([first.model, first.effort, first.boss], ['gpt-5.5', undefined, undefined], 'a level it does not have is not sent');
  P.setNewDraft({ mode: 'auto', cmodel: 'auto', ceffort: 'high' });
  const auto = await send('Dex, fix it');
  assert.deepEqual([auto.model, auto.effort, auto.mode, auto.boss], ['auto', undefined, 'manual', 'codex']);
  P.select('new'); P.applySetup('x1'); await settle();
  assert.deepEqual((({ cmodel, ceffort, mode, setupId }) => [cmodel, ceffort, mode, setupId])(P.get().newDraft), ['gpt-5.6-sol', 'max', 'manual', 'x1']);
  assert.equal(JSON.parse(store.get('sb.ui')!).launch.cmodel, 'gpt-5.6-sol', 'kept on this device');

  // A chat it runs: green, no word of a fallback, and a menu that is its own.
  P.select(OWN); await settle();
  assert.equal(look.boss, 'codex');
  assert.ok(!says('Continuing with Codex') && !says('This chat started with') && says('low'));
  click(all(root).find((e) => e.getAttribute('aria-label') === 'Session actions')!); await settle();
  const items = () => all((doc as any).body).concat(all(root)).filter((e) => e.tagName === 'BUTTON').map((e) => e.textContent.trim());
  for (const s of ['Model: gpt-5.5', 'Effort: low', 'Permissions: Skip permissions']) assert.ok(items().some((x) => x.startsWith(s)), `${s}: ${items().join(' | ').slice(0, 900)}`);
  assert.ok(!items().some((x) => /plan mode|Compact now/i.test(x)));

  // One it only stands in on: Claude's, and says so.
  P.select(STAND); await settle();
  assert.equal(look.boss, 'claude');
  assert.ok(says('Continuing with Codex.') && says('Try Claude next message') && says('This chat started with Claude'));
  P.setBossFilter('codex'); await settle();
  assert.ok(says('Rename the parser') && !buttons().some((e) => e.textContent.includes('Carry on for Claude') && e.hasAttribute('data-sid')));
  P.setBossFilter('all');

  // Locked: said before they try, with who can answer instead.
  app({ op: 'lock', locked: true }); wire.hear({ t: 'lock', on: true, voiceUntil: null }); P.select('new'); await settle();
  assert.ok(says("Dex cannot be held to a locked phone's limits.") && says('Dex cannot answer a locked phone.'));
  app({ op: 'lock', locked: false }); wire.hear({ t: 'lock', on: false, voiceUntil: null }); await settle();
});
