// Leaving the voice page: the real web/src/voice.ts, with a stand-in browser, store and phone app. Once they have left, no late
// answer, play key or power button may speak over their music or open the mic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const g = globalThis as any;
// './store' is the stand-in below, 'react' only reads a value, and each `?n` is a page of its own, just opened.
registerHooks({
  resolve: (spec, ctx, next) => {
    if (!/\/web\/src\//.test(ctx.parentURL ?? '')) return next(spec, ctx);
    const page = new URL(ctx.parentURL!).search;
    if (spec === './store') return { url: `data:text/javascript,export const { ${STORE.join(', ')} } = globalThis.phonePage;//${page}`, shortCircuit: true };
    if (spec === 'react') return { url: 'data:text/javascript,export const useSyncExternalStore = (_, read) => read();', shortCircuit: true };
    return next(/^\.\/[\w-]+$/.test(spec) ? `${spec}.ts${page}` : spec, ctx);
  },
});
const STORE = ['get', 'heard', 'phoneSaid', 'routeFromHash', 'select', 'sendMessage', 'setDraft', 'toPhone', 'inPhoneApp', 'toast', 'voiceLock', 'voiceUnlock', 'cancelPasscodePrompt'];

let skew = 0; // the page's clock, ahead of the test's
const realNow = performance.now.bind(performance);
performance.now = () => realNow() + skew;
// The page's long waits (its own rounds, half an hour for an answer) do not keep the test alive.
const realTimeout = setTimeout, realInterval = setInterval;
g.setTimeout = (f: () => void, ms?: number) => { const t = realTimeout(f, ms); return (ms ?? 0) > 5000 ? t.unref() : t; };
g.setInterval = (...a: Parameters<typeof setInterval>) => realInterval(...a).unref();
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, is: () => boolean) => { for (let i = 0; !is(); i++) { if (i > 300) throw new Error(`waited for ${what}`); await wait(5); } };

let pages = 0;
/** A page in the app with voice ready, in a chat with Claude. `words`: what the server writes down of what they say. */
async function open(words = 'What time is it?') {
  const p = {
    mics: 0, live: 0, spoke: [] as string[], played: 0, sent: [] as { text: string; uuid: string }[], told: [] as any[], keys: new Map<string, () => void>(),
    st: { phoneLocked: false, voiceUntil: null as number | null, passcodePrompt: null as { id: string; sid: string; reason: string; expiresAt: number } | null, current: 'c1' as string | null, boss: 'claude', newId: 'n1', loaded: true, drafts: {}, sessions: { c1: { provider: 'claude' } } },
    drafts: [] as string[], boxes: [] as string[], toasts: [] as string[], unlocks: [] as string[], asks: [] as { promptId?: string; resumeUuid?: string; waits: string[] }[], cancels: [] as (string | undefined)[], verdict: async (): Promise<object> => ({ ok: false, error: 'That passcode is not right.' }), writing: null as Promise<void> | null,
    heard: new Set<(m: any) => void>(), phoneSaid: new Set<(m: any) => void>(), hold: null as Promise<void> | null, wake: null as Promise<void> | null, notes: 0, hz: [] as number[], shut: 0, sound: {} as { onended?: () => void }, deliver: null as Promise<string> | null,
  };
  g.phonePage = {
    get: () => p.st, heard: p.heard, phoneSaid: p.phoneSaid, routeFromHash() { p.st.current = 'new'; }, select(sid: string) { p.st.current = sid; }, setDraft(box: string, d: any) { p.boxes.push(box); p.drafts.push(d.text); }, toast(s: string) { p.toasts.push(s); }, inPhoneApp: true,
    voiceUnlock: async (phrase: string, promptId?: string, resumeUuid?: string) => { p.unlocks.push(phrase); p.asks.push({ promptId, resumeUuid, waits: v((s) => s.waits).map((w: any) => `${w.sid} ${w.boss} "${w.heard}"`) }); return p.verdict(); }, voiceLock: async () => true,
    cancelPasscodePrompt: async (id?: string) => { p.cancels.push(id); p.st.passcodePrompt = null; },
    sendMessage: async (text: string, _i: unknown, _f: unknown, uuid: string) => { p.sent.push({ text, uuid }); return p.deliver ?? 'ok'; }, toPhone: (m: any) => { p.told.push(m); },
  };
  class Recorder { static isTypeSupported = () => true; state = 'inactive'; mimeType = 'audio/webm'; ondataavailable?: (e: any) => void; onstop?: () => void;
    start() { this.state = 'recording'; } stop() { this.state = 'inactive'; setTimeout(() => { this.ondataavailable?.({ data: new Blob(['x']) }); this.onstop?.(); }); } }
  class Ctx { state = p.wake ? 'suspended' : 'running'; currentTime = 0; destination = {}; async resume() { await p.wake; this.state = 'running'; } async close() { p.shut++; }
    createMediaStreamSource() { return { connect() {} }; } createAnalyser() { return { fftSize: 0, getFloatTimeDomainData() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (x: unknown) => x }; }
    createOscillator() { const frequency = { value: 0 }; return { frequency, connect: (x: unknown) => x, start() { p.notes++; p.hz.push(frequency.value); }, stop() {} }; } }
  const stubs: Record<string, unknown> = {
    window: g, document: { hidden: false, addEventListener() {} }, location: { hash: '#/' }, history: { replaceState() {} }, localStorage: { getItem: () => null, setItem() {} },
    navigator: { mediaSession: { setActionHandler: (k: string, f: () => void) => { p.keys.set(k, f); } }, mediaDevices: { getUserMedia: async () => { p.mics++; await p.hold; p.live++; return { getTracks: () => [{ stop: () => { p.live--; } }] }; } } },
    MediaRecorder: Recorder, AudioContext: Ctx, MediaMetadata: class {}, Audio: class { onended?: () => void; constructor() { p.sound = this; } async play() { p.played++; } pause() {} load() {} removeAttribute() {} },
    fetch: async (url: string, o?: any) => { if (url === '/api/voice/speak') p.spoke.push(JSON.parse(o.body).text); if (url === '/api/voice/transcribe') await p.writing;
      return { ok: true, json: async () => (url === '/api/voice' ? { available: true, voices: [{ id: 'v', name: 'Claude' }], voice: 'v' } : url === '/api/voice/transcribe' ? { text: words } : { id: 's1' }) }; },
  };
  for (const [k, value] of Object.entries(stubs)) Object.defineProperty(g, k, { value, configurable: true, writable: true });
  const voice = await import(`../web/src/voice.ts?${++pages}`);
  const v = <T>(f: (s: any) => T) => voice.useVoice(f);
  await until('voice', () => v((s) => s.phase) === 'idle');
  const app = (m: object) => { for (const f of p.phoneSaid) f(m); };
  const hear = (m: object) => { for (const f of p.heard) f(m); };
  /** They say `words` in the open chat, and they are written down. */
  const talk = async (text?: string) => { if (text !== undefined) words = text; assert.equal(await voice.startRecording('c1'), true); await wait(5); app({ op: 'tap' }); await until('the words', () => v((s) => s.phase) === 'idle'); await wait(); };
  return Object.assign(p, { voice, v, app, hear, talk });
}
const LEAVE = { 'told by the app (2 taps)': (p: Awaited<ReturnType<typeof open>>) => p.app({ op: 'exit' }), 'as after "I\'m done"': (p: Awaited<ReturnType<typeof open>>) => p.voice.exitApp(true) };

test('an answer that comes after they left is not read, nor is a question; after a plain Mute both are', async () => {
  for (const [how, leave] of Object.entries(LEAVE)) {
    for (const late of ['turn', 'interactions']) {
      const p = await open();
      await p.talk();
      assert.equal(p.sent.length, 1);
      assert.deepEqual([p.v((s) => s.waiting), p.v((s) => s.waits.length), p.v((s) => s.waits[0]?.boss)], [true, 1, 'claude']);
      leave(p);
      assert.deepEqual([p.v((s) => s.waiting), p.v((s) => s.waits.length), p.v((s) => s.waits[0]?.boss ?? null), p.v((s) => s.muted), p.voice.isVoiceActive()], [false, 0, null, true, false], how);
      p.hear(late === 'turn' ? { t: 'turn', uuids: [p.sent[0].uuid], text: 'Nine.' } : { t: 'interactions', id: 'c1', list: [{}] });
      await wait(260); // a reply starts 200 ms after its sound is there
      assert.deepEqual([p.spoke, p.played, p.mics], [[], 0, 1], `${how}, ${late}`);
      assert.ok(!p.told.some((m) => m.op === 'speaking' && m.on));
    }
  }
  for (const [late, says] of [['turn', 'Nine.'], ['interactions', 'I have a question for you. It is on screen.']]) {
    const p = await open();
    await p.talk();
    p.voice.mute();
    p.hear(late === 'turn' ? { t: 'turn', uuids: [p.sent[0].uuid], text: 'Nine.' } : { t: 'interactions', id: 'c1', list: [{}] });
    await until('the reply', () => p.played === 1);
    assert.deepEqual(p.spoke, [says], `muted, ${late}`);
  }
});

test('answers behind the one being read, and one being fetched, stop too', async () => {
  const p = await open();
  await p.talk();
  await p.talk();
  p.hear({ t: 'turn', uuids: [p.sent[0].uuid], text: 'One.' });
  p.hear({ t: 'turn', uuids: [p.sent[1].uuid], text: 'Two.' });
  p.app({ op: 'exit' });
  await wait(260);
  assert.deepEqual([p.spoke, p.played, p.v((s) => s.phase)], [['One.'], 0, 'idle'], 'asked for before they left, never played');
});

test('they say they are done: nothing is sent, and the app is told to go, once', async () => {
  const p = await open("I'm done.");
  await p.talk();
  assert.deepEqual([p.sent, p.told.filter((m) => m.op === 'exit').length, p.v((s) => s.muted)], [[], 1, true]);
  p.app({ op: 'exit' }); // the app says it goes, as it does each time
  assert.equal(p.told.filter((m) => m.op === 'exit').length, 1);
  assert.deepEqual(['listeningState', 'speaking', 'quiet'].map((op) => p.told.filter((m) => m.op === op).at(-1)?.on ?? false), [false, false, false]);
  await until('the mic shut', () => p.live === 0);
});

test('a play key right after leaving is the music, not them; later it is them again', async () => {
  const p = await open();
  p.app({ op: 'exit' });
  p.keys.get('play')!();
  await wait();
  assert.deepEqual([p.mics, p.v((s) => s.muted), p.v((s) => s.phase)], [0, true, 'idle']);
  skew += 1600;
  p.keys.get('play')!();
  await until('the mic', () => p.v((s) => s.phase) === 'recording');
  assert.deepEqual([p.mics, p.v((s) => s.muted)], [1, false]);
  // And one that trails the mic closing by itself, with nobody leaving.
  p.voice.cancelRecording();
  await until('the mic shut', () => p.v((s) => s.phase) === 'idle');
  p.keys.get('play')!();
  await wait();
  assert.equal(p.mics, 1);
});

test('the power button pressed just before they leave opens nothing', async () => {
  const p = await open();
  p.app({ op: 'ptt', down: true });
  await wait(100);
  p.app({ op: 'exit' });
  await wait(350);
  assert.deepEqual([p.mics, p.v((s) => s.phase), p.v((s) => s.muted)], [0, 'idle', true]);
  p.app({ op: 'ptt', down: false });
  await wait();
  assert.equal(p.mics, 0);
  // Pressed again once they are back, it works.
  p.app({ op: 'ptt', down: true });
  await until('the mic', () => p.v((s) => s.phase) === 'recording');
  p.app({ op: 'exit' });
  await until('the mic shut', () => p.live === 0);
  assert.equal(p.sent.length, 0, 'and leaving while they hold it sends nothing');
});

test('leaving while the mic opens, or while the talk page is loading: it is shut at once, or never opened', async () => {
  const p = await open();
  let go!: () => void;
  p.hold = new Promise((r) => { go = r; });
  const opening = p.voice.startRecording('c1');
  await wait();
  p.app({ op: 'exit' });
  go();
  assert.equal(await opening, false);
  assert.deepEqual([p.live, p.told.filter((m) => m.op === 'listeningState').at(-1).on], [0, false]);
  const q = await open();
  Object.assign(q.st, { loaded: false, current: null });
  const talk = q.voice.talk();
  await wait();
  q.app({ op: 'exit' });
  q.st.loaded = true;
  await talk;
  await wait();
  assert.equal(q.mics, 0);
});

test('leaving, or Mute, while the sound context never wakes: the mic and the music are let go of at once', async () => {
  for (const [how, leave] of Object.entries({ ...LEAVE, Mute: (p: Awaited<ReturnType<typeof open>>) => p.voice.mute() })) {
    const p = await open();
    p.wake = new Promise(() => {}); // never
    const opening = p.voice.startRecording('c1');
    await wait();
    const last = (op: string) => p.told.filter((m) => m.op === op).at(-1)?.on;
    assert.deepEqual([p.live, p.v((s) => s.arming), last('listeningState'), last('quiet')], [1, true, true, true], how);
    leave(p);
    assert.deepEqual([p.live, p.shut, p.v((s) => s.arming), last('listeningState'), last('quiet'), p.voice.isVoiceActive()], [0, 1, false, false, false, false], `${how}: before anything is waited for`);
    assert.equal(await opening, false);
    // And the next one is not in its way.
    p.wake = null;
    assert.equal(await p.voice.startRecording('c1'), true, how);
    assert.deepEqual([p.live, last('listeningState')], [1, true]);
    p.voice.cancelRecording();
    await until('the mic shut', () => p.live === 0);
  }
});

test('what they said lands after they left: no sound for it, to one or to both; without leaving it chimes', async () => {
  for (const [words, n] of [['What time is it?', 1], ['Claude, turn the lights on, and Gemini, you turn the fan on.', 2]] as const) for (const outcome of ['ok', 'maybe', 'failed']) for (const leaves of [true, false]) {
    const p = await open(words);
    let land!: (o: string) => void;
    p.deliver = new Promise((r) => { land = r; });
    await p.talk();
    await wait(150); // the sounds of the mic itself are over
    assert.equal(p.sent.length, n);
    const before = p.notes;
    if (leaves) p.app({ op: 'exit' });
    land(outcome);
    await wait(30);
    const chime = outcome === 'ok' ? 2 : 1;
    assert.equal(p.notes - before, leaves ? 0 : chime, `${n} sent, ${outcome}, ${leaves ? 'left' : 'stayed'}`);
  }
  // It had landed, and its sound was only waiting for the sound context.
  const p = await open();
  let land!: (o: string) => void, up!: () => void;
  p.deliver = new Promise((r) => { land = r; });
  await p.talk();
  await wait(150);
  const before = p.notes;
  p.wake = new Promise((r) => { up = r; });
  land('ok');
  await wait();
  p.app({ op: 'exit' });
  up();
  await wait();
  assert.equal(p.notes, before);
});

test('leaving, or Mute, while the mic itself is still being asked for: over at once, and a mic that comes later is shut on arrival', async () => {
  for (const [how, leave] of Object.entries({ ...LEAVE, Mute: (p: Awaited<ReturnType<typeof open>>) => p.voice.mute() })) for (const again of [false, true]) {
    const p = await open();
    let give!: () => void;
    p.hold = new Promise((r) => { give = r; });
    p.wake = new Promise(() => {}); // the sound context never wakes either
    const opening = p.voice.startRecording('c1');
    await wait();
    const last = (op: string) => p.told.filter((m) => m.op === op).at(-1)?.on;
    assert.deepEqual([p.mics, p.live, last('listeningState'), last('quiet')], [1, 0, true, true], how);
    leave(p);
    assert.deepEqual([p.v((s) => s.arming), last('listeningState'), last('quiet'), p.voice.isVoiceActive()], [false, false, false, false], `${how}: before the mic came`);
    const first = p.hold;
    if (again) { p.hold = null; p.wake = null; assert.equal(await p.voice.startRecording('c1'), true); }
    give();
    await first;
    assert.equal(await opening, false, how);
    // The late one is shut, and one opened since goes on.
    assert.deepEqual([p.live, p.v((s) => s.phase), last('listeningState'), last('quiet')], again ? [1, 'recording', true, true] : [0, 'idle', false, false], how);
    p.voice.cancelRecording();
    await until('the mic shut', () => p.live === 0);
  }
});

test('2 taps while the mic is still being asked for: it is shut on arrival, without waiting for the sound context', async () => {
  const p = await open();
  let give!: () => void;
  p.hold = new Promise((r) => { give = r; });
  p.wake = new Promise(() => {});
  const opening = p.voice.startRecording('c1');
  await wait();
  p.app({ op: 'cut' });
  give();
  assert.equal(await opening, false);
  assert.deepEqual([p.live, p.v((s) => s.arming), p.told.filter((m) => m.op === 'listeningState').at(-1).on], [0, false, false]);
});

test('2 taps, 3 taps or the power button let go while the sound context never wakes: the mic is shut at once, and the next one works', async () => {
  const last = (p: Awaited<ReturnType<typeof open>>, op: string) => p.told.filter((m) => m.op === op).at(-1)?.on;
  for (const how of ['cut', 'power button']) {
    const p = await open();
    p.wake = new Promise(() => {});
    const opening = how === 'cut' ? p.voice.startRecording('c1') : p.app({ op: 'ptt', down: true });
    await until('the mic', () => p.live === 1);
    assert.deepEqual([p.v((s) => s.arming), last(p, 'listeningState'), last(p, 'quiet')], [true, true, true], how);
    p.app(how === 'cut' ? { op: 'cut' } : { op: 'ptt', down: false });
    assert.deepEqual([p.live, p.shut, p.v((s) => s.arming), last(p, 'listeningState'), last(p, 'quiet')], [0, 1, false, false, false], how);
    if (how === 'cut') assert.equal(await opening, false);
    p.wake = null;
    assert.equal(await p.voice.startRecording('c1'), true, how);
    assert.deepEqual([p.live, last(p, 'listeningState')], [1, true]);
    p.app({ op: 'cut' });
    await until('it was sent', () => p.sent.length === 1);
  }
  // 3 taps: that mic was for the old chat, and the new chat listens right away.
  const p = await open();
  p.wake = new Promise(() => {});
  const opening = p.voice.startRecording('c1');
  await until('the mic', () => p.live === 1);
  p.wake = null;
  p.app({ op: 'newchat' });
  assert.equal(p.live, 0);
  assert.equal(await opening, false);
  await until('the new chat', () => p.v((s) => s.phase) === 'recording');
  assert.deepEqual([p.live, p.mics, p.st.current, last(p, 'listeningState'), last(p, 'quiet')], [1, 2, 'new', true, true]);
  p.voice.cancelRecording();
  await until('the mic shut', () => p.live === 0);
});

// ---------- the spoken passcode, whatever else is going on ----------
const CODE = /four|nine|4291/i;
/** Nothing of what they said was sent, kept in the message box, shown or put on the stage. */
const kept = (p: Awaited<ReturnType<typeof open>>) => [p.sent.length, p.drafts.length, p.toasts.filter((s) => CODE.test(s)).length, p.v((s) => s.waits.length)];

test('a phone that unlocks before they have finished saying the passcode, or while it is written down: it goes nowhere', async () => {
  for (const when of ['while they speak', 'while it is written down']) {
    const p = await open('Unlock four two nine one.');
    p.st.phoneLocked = true;
    let written!: () => void;
    p.writing = new Promise((r) => { written = r; });
    assert.equal(await p.voice.startRecording('c1'), true);
    await wait(5);
    if (when === 'while they speak') p.st.phoneLocked = false;
    p.app({ op: 'tap' });
    await wait();
    p.st.phoneLocked = false;
    written();
    await until('the words', () => p.v((s) => s.phase) === 'idle'); await wait();
    assert.deepEqual([kept(p), p.unlocks, p.toasts], [[0, 0, 0, 0], [], ['Already unlocked.']], when);
  }
  // Muted, or gone to another chat, meanwhile: other words are kept as a draft then, these are not.
  for (const how of ['mute', 'moved']) {
    const p = await open('Unlock four two nine one.');
    p.st.phoneLocked = true;
    let written!: () => void;
    p.writing = new Promise((r) => { written = r; });
    assert.equal(await p.voice.startRecording('c1'), true);
    await wait(5); p.app({ op: 'tap' }); await wait();
    if (how === 'mute') p.voice.mute(); else p.st.current = 'c2';
    written(); await until('the words', () => p.v((s) => s.phase) === 'idle'); await wait();
    assert.deepEqual([kept(p), p.unlocks], [[0, 0, 0, 0], how === 'mute' ? [] : ['four two nine one']], how);
  }
});

test('a passcode in one part of a message to both, or behind other words: none of it is sent, kept or shown', async () => {
  for (const words of ['Claude, lights on, and Gemini, unlock four two nine one', 'Gemini, unlock four two nine one, and Claude, lights on', 'Lights on, and Gemini, passcode 4291', 'Claude, lights on, and Gemini, fan off, and Claude, unlock 4291']) for (const locked of [true, false]) {
    const p = await open(words);
    p.st.phoneLocked = locked; if (!locked) p.st.voiceUntil = Date.now() + 60_000; // open by the passcode: it may be said again
    await p.talk();
    assert.deepEqual([kept(p), p.unlocks, p.toasts], [[0, 0, 0, 0], [], ['Say your unlock passcode by itself.']], `${words}, ${locked ? 'locked' : 'unlocked'}`);
  }
  // Locked when they began, and unlocked by hand before they were done.
  const u = await open('Claude, lights on, and unlock 4291');
  u.st.phoneLocked = true;
  assert.equal(await u.voice.startRecording('c1'), true);
  await wait(5);
  u.st.phoneLocked = false;
  u.app({ op: 'tap' });
  await until('the words', () => u.v((s) => s.phase) === 'idle'); await wait();
  assert.deepEqual([kept(u), u.unlocks, u.toasts], [[0, 0, 0, 0], [], ['Say your unlock passcode by itself.']]);
  // By itself it goes to the server, and what comes back is all that is shown. A message to both without one still goes to both.
  const p = await open('Gemini, unlock four two nine one');
  p.st.phoneLocked = true;
  await p.talk();
  assert.deepEqual([kept(p), p.unlocks, p.toasts], [[0, 0, 0, 0], ['four two nine one'], ['That passcode is not right.']]);
  const q = await open('Claude, lights on, and Gemini, fan off');
  q.st.phoneLocked = true;
  await q.talk();
  assert.equal(q.sent.length, 2);
});

test('on an unlocked phone or computer "unlock ..." is a message like any other', async () => {
  for (const words of ['Unlock the garage door', 'Claude, lights on, and unlock the front door']) {
    const p = await open(words);
    await p.talk();
    assert.deepEqual([p.sent.length, p.unlocks, p.toasts], [1, [], []], words);
    assert.ok(p.sent[0].text.startsWith(words));
  }
});

// ---------- a chat asked for the passcode ----------
const prompt = (id = 'p1', ms = 60_000) => ({ id, sid: 'c1', reason: 'Read email', expiresAt: Date.now() + ms });
/** The list's news of a chat, as the store takes it in. */
const session = (p: Awaited<ReturnType<typeof open>>, id: string, status: string) => { p.hear({ t: 'session', id, s: { provider: 'claude', status } }); p.st.sessions = { ...p.st.sessions, [id]: { provider: 'claude', status } } as any; };
const phase = (p: Awaited<ReturnType<typeof open>>) => p.v((s) => s.phase);
/** The mic open for the passcode in answer to prompt p1, and nothing sent yet. */
async function asked(words: string) {
  const p = await open(words);
  p.st.phoneLocked = true;
  p.st.passcodePrompt = prompt();
  return p;
}

test('asked for, the passcode alone goes to the server, waited for from before it is sent, and nowhere else', async () => {
  const p = await asked('4291');
  p.verdict = async () => ({ ok: true, resumed: true });
  await p.talk();
  const [a] = p.asks;
  assert.deepEqual([p.unlocks, a.promptId, a.waits], [['4291'], 'p1', ['c1 claude ""']]);
  assert.deepEqual([p.sent.length, p.drafts, p.toasts, p.v((s) => s.waits).map((w: any) => w.heard)], [0, [], ['Unlocked, continuing...'], ['']]);
  // The answer to what they had asked is read out by itself.
  p.hear({ t: 'turn', id: 'c1', uuids: [a.resumeUuid], text: 'Two emails.' });
  await until('the reply', () => p.played === 1);
  assert.deepEqual([p.spoke, p.v((s) => s.waits.length)], [['Two emails.'], 0]);
  // Out of habit with "unlock", or by name.
  for (const [words, phrase] of [['Unlock four two nine one.', 'four two nine one'], ['Claude, 4291', '4291'], ['Four, two, nine, one.', 'four two nine one']]) {
    const q = await asked(words);
    q.verdict = async () => ({ ok: true, resumed: true });
    await q.talk();
    assert.deepEqual([q.unlocks, q.sent.length], [[phrase], 0], words);
  }
});

test('refused, or unlocked without going on: nothing is waited for any more; refused, the mic opens once more while it is still asked for', async () => {
  const wrong = await asked('four two nine two');
  await wrong.talk();
  assert.deepEqual([kept(wrong), wrong.asks[0].waits.length, wrong.toasts], [[0, 0, 0, 0], 1, ['That passcode is not right.']]);
  await until('the mic again', () => phase(wrong) === 'recording');
  // And that one is for the passcode too.
  wrong.verdict = async () => ({ ok: true, resumed: true });
  wrong.app({ op: 'tap' });
  await until('the second try', () => wrong.unlocks.length === 2);
  assert.equal(wrong.sent.length, 0);

  for (const [verdict, said, gone] of [[{ ok: false, error: 'Too many wrong tries. Try again in 5 minutes.' }, 'Too many wrong tries. Try again in 5 minutes.', false], [{ ok: false, error: 'That passcode is not right.' }, 'That passcode is not right.', true],
    [{ ok: true, resumed: false }, 'Unlocked.', true], [{ ok: true, resumed: false, resumeError: 'Unlocked, but the previous reply is still finishing. Ask again.' }, 'Unlocked, but the previous reply is still finishing. Ask again.', true]] as const) {
    const p = await asked('4291');
    p.verdict = async () => { if (gone) p.st.passcodePrompt = null; return verdict; };
    await p.talk();
    await wait(450);
    assert.deepEqual([kept(p), p.toasts, p.mics, p.v((s) => s.waiting)], [[0, 0, 0, 0], [said], 1, false]);
  }
});

test('"never mind" calls it off, and Mute sends nothing', async () => {
  for (const words of ['Never mind.', 'Cancel', 'stop', "I'm done", 'Stop listening']) {
    const p = await asked(words);
    await p.talk();
    assert.deepEqual([p.cancels, p.unlocks, p.sent, p.drafts, p.toasts], [['p1'], [], [], [], ['Cancelled.']], words);
    assert.ok(!p.told.some((m) => m.op === 'exit'), 'and they stay');
    assert.equal(p.v((s) => s.muted), words === 'Stop listening');
  }
  const p = await asked('4291');
  let written!: () => void;
  p.writing = new Promise((r) => { written = r; });
  await p.voice.startRecording('c1'); await wait(5); p.app({ op: 'tap' }); await wait();
  p.voice.mute(); written();
  await until('the words', () => phase(p) === 'idle'); await wait();
  assert.deepEqual([kept(p), p.unlocks], [[0, 0, 0, 0], []]);
});

test('the prompt goes, runs out or makes way for another while they speak: their words go nowhere, not to the new one either', async () => {
  for (const how of ['gone', 'run out', 'replaced', 'unlocked by hand']) {
    const p = await asked('4291');
    if (how === 'run out') p.st.passcodePrompt = prompt('p1', 30);
    assert.equal(await p.voice.startRecording('c1'), true);
    await wait(40);
    if (how === 'gone' || how === 'unlocked by hand') p.st.passcodePrompt = null;
    if (how === 'unlocked by hand') p.st.phoneLocked = false;
    if (how === 'replaced') p.st.passcodePrompt = prompt('p2');
    p.app({ op: 'tap' });
    await until('the words', () => phase(p) === 'idle'); await wait();
    assert.deepEqual([kept(p), p.unlocks, p.toasts], [[0, 0, 0, 0], [], ['Passcode prompt expired. Ask again.']], how);
  }
  // Told so while they speak: the mic shuts at once.
  const p = await asked('4291');
  assert.equal(await p.voice.startRecording('c1'), true);
  p.st.passcodePrompt = null;
  p.hear({ t: 'passcodePrompt', prompt: null });
  await until('the mic shut', () => p.live === 0); await wait();
  assert.deepEqual([kept(p), p.unlocks, phase(p)], [[0, 0, 0, 0], [], 'idle']);
});

test('the mic opens by itself once for each prompt, keep talking or not: after the reply that asks, or when there is none to read', async () => {
  for (const how of ['read aloud', 'silent']) {
    const p = await open('Check my unread emails');
    p.st.phoneLocked = true;
    if (how === 'read aloud') await p.talk();
    else p.st.sessions = { c1: { provider: 'claude', status: 'busy' } } as any; // typed
    const before = p.mics;
    p.st.passcodePrompt = prompt();
    p.hear({ t: 'passcodePrompt', prompt: p.st.passcodePrompt });
    await wait();
    assert.equal(p.mics, before, 'not while the reply that asks is on its way');
    p.hear({ t: 'turn', id: 'c1', uuids: [p.sent[0]?.uuid ?? 'typed'], text: 'Say your passcode.' });
    if (how === 'read aloud') {
      await until('the reply', () => p.played === 1);
      assert.equal(p.mics, before, 'nor over it');
      p.sound.onended!();
    } else {
      await wait();
      assert.equal(p.mics, before, 'its chat is still at work');
      session(p, 'c1', 'idle');
    }
    await until('the mic', () => phase(p) === 'recording');
    assert.equal(p.mics, before + 1, how);
    p.voice.cancelRecording();
    await until('the mic shut', () => phase(p) === 'idle');
    p.hear({ t: 'passcodePrompt', prompt: p.st.passcodePrompt }); p.hear({ t: 'turn', id: 'c1', uuids: ['other'], text: '' });
    await wait();
    assert.equal(p.mics, before + 1, `${how}: once`);
    // Another prompt is another time.
    p.st.passcodePrompt = prompt('p2');
    p.hear({ t: 'turn', id: 'c1', uuids: ['other'], text: '' });
    await until('the mic', () => phase(p) === 'recording');
    p.voice.cancelRecording();
    await until('the mic shut', () => p.live === 0);
  }
  // Hushed, by the earbuds or the button, muted, run out: it stays shut.
  for (const how of ['hushed', 'stopped', 'muted', 'run out']) {
    const p = await open('Check my unread emails');
    p.st.phoneLocked = true;
    await p.talk();
    p.st.passcodePrompt = prompt('p1', how === 'run out' ? 0 : 60_000);
    p.hear({ t: 'turn', id: 'c1', uuids: [p.sent[0].uuid], text: 'Say your passcode.' });
    await until('the reply', () => p.played === 1);
    if (how === 'hushed') p.app({ op: 'hush' });
    else if (how === 'stopped') p.voice.stopSpeaking();
    else { if (how === 'muted') p.voice.mute(); p.sound.onended!(); }
    await wait();
    assert.deepEqual([p.mics, phase(p)], [1, 'idle'], how);
    // And through whatever comes after; a tap still opens it, for the passcode.
    p.hear({ t: 'turn', id: 'c1', uuids: ['other'], text: '' }); session(p, 'c1', 'idle'); p.hear({ t: 'passcodePrompt', prompt: p.st.passcodePrompt });
    await wait();
    assert.deepEqual([p.mics, phase(p)], [1, 'idle'], `${how}, later`);
    if (how !== 'hushed') continue;
    skew += 1600; // a tap right after is taken for the music coming back
    p.verdict = async () => ({ ok: true, resumed: true });
    await p.talk('4291');
    assert.deepEqual([p.unlocks, p.sent.length], [['4291'], 1]);
  }
});

test('only the chat that asks opens the mic, and only once it is at rest; one they stopped does not', async () => {
  const p = await open();
  p.st.phoneLocked = true;
  p.st.sessions = { c1: { provider: 'claude', status: 'busy' }, c2: { provider: 'gemini', status: 'idle' } } as any;
  p.st.passcodePrompt = prompt();
  p.hear({ t: 'passcodePrompt', prompt: p.st.passcodePrompt });
  p.hear({ t: 'turn', id: 'c2', uuids: ['x'], text: 'Done.' }); session(p, 'c2', 'idle');
  p.hear({ t: 'turn', id: 'c1', uuids: ['y'], text: '' }); session(p, 'c1', 'busy');
  await wait();
  assert.deepEqual([p.mics, phase(p)], [0, 'idle'], 'at work');
  // Another chat's reply read to its end changes nothing either.
  await p.voice.preview(); await until('the sound', () => phase(p) === 'speaking'); p.sound.onended!(); await wait();
  assert.equal(p.mics, 0);
  session(p, 'c1', 'idle');
  await until('the mic', () => phase(p) === 'recording');
  p.voice.cancelRecording(); await until('the mic shut', () => p.live === 0);

  const q = await open();
  q.st.phoneLocked = true;
  q.st.passcodePrompt = prompt();
  q.hear({ t: 'turn', id: 'c1', uuids: ['y'], text: '', stopped: true }); session(q, 'c1', 'idle');
  await wait();
  assert.equal(q.mics, 0, 'they pressed Stop');
});

test('asked for while the mic opens, records or has something else written down: that goes nowhere, and the mic opens anew for the passcode', async () => {
  const NOT_SENT = 'Not sent: say your passcode first.';
  // In its own word, or with hello when the line comes back.
  const tell = (p: Awaited<ReturnType<typeof open>>, by: string, status: string) => { p.hear(by === 'hello' ? { t: 'hello', sessions: [], passcodePrompt: prompt() } : { t: 'passcodePrompt', prompt: prompt() });
    p.st.passcodePrompt = prompt(); p.st.sessions = { c1: { provider: 'claude', status } } as any; }; // the store takes it in right after
  for (const by of ['passcodePrompt', 'hello']) for (const at of ['opening', 'opening, the mic itself still asked for', 'recording', 'just stopped', 'written down', 'the power button held']) {
    const p = await open('4291');
    p.st.phoneLocked = true;
    p.verdict = async () => ({ ok: true, resumed: true });
    let go!: () => void;
    const held = new Promise<void>((r) => { go = r; });
    if (at === 'opening') p.wake = held; else if (at.startsWith('opening,')) p.hold = held; else if (at === 'written down') p.writing = held;
    if (at === 'the power button held') { p.app({ op: 'ptt', down: true }); await until('the mic', () => phase(p) === 'recording'); }
    else { const started = p.voice.startRecording('c1'); if (at.startsWith('opening')) await wait(); else assert.equal(await started, true); }
    if (at === 'written down') { await wait(5); p.app({ op: 'tap' }); await until('the trip to text', () => phase(p) === 'sending'); await wait(); }
    if (at === 'just stopped') p.voice.stopRecording();
    const had = p.mics;
    p.wake = p.hold = null;
    if (by === 'hello') p.st.sessions = { c1: { provider: 'claude', status: 'busy' } } as any; // as last known before the line was lost
    tell(p, by, 'idle');
    await until('the mic for the passcode', () => phase(p) === 'recording' && p.mics === had + 1);
    go();
    await wait(30);
    if (at === 'the power button held') { p.app({ op: 'ptt', down: false }); await wait(); }
    assert.deepEqual([kept(p), p.unlocks, phase(p), p.live], [[0, 0, 0, 0], [], 'recording', 1], `${by}, ${at}`);
    assert.deepEqual(p.toasts, at.startsWith('opening') ? [] : [NOT_SENT], at);
    p.writing = null;
    p.app({ op: 'tap' });
    await until('the passcode', () => p.unlocks.length === 1); await wait();
    assert.deepEqual([p.unlocks, p.sent.length, p.drafts, p.asks[0].promptId, p.toasts.at(-1)], [['4291'], 0, [], 'p1', 'Unlocked, continuing...'], at);
  }
  // Its chat still at work: shut at once all the same, and opened once the reply that asks is over.
  const p = await open('4291');
  p.st.phoneLocked = true;
  await p.voice.startRecording('c1');
  tell(p, 'hello', 'busy');
  await until('the mic shut', () => p.live === 0); await wait();
  assert.deepEqual([kept(p), p.mics, phase(p)], [[0, 0, 0, 0], 1, 'idle']);
  session(p, 'c1', 'idle');
  await until('the mic', () => phase(p) === 'recording');
  // One that is for this very prompt is left alone when it is told again.
  p.hear({ t: 'passcodePrompt', prompt: p.st.passcodePrompt }); tell(p, 'hello', 'idle'); await wait();
  assert.deepEqual([phase(p), p.mics, p.toasts], ['recording', 2, [NOT_SENT]]);
  // Back on the line, and it is not asked for any more: shut. Any other recording goes on.
  p.hear({ t: 'hello', sessions: [], passcodePrompt: null }); p.st.passcodePrompt = null;
  await until('the mic shut', () => p.live === 0); await wait();
  assert.deepEqual([kept(p), p.unlocks, phase(p)], [[0, 0, 0, 0], [], 'idle']);
  await p.voice.startRecording('c1');
  p.hear({ t: 'hello', sessions: [], passcodePrompt: null }); await wait();
  assert.equal(phase(p), 'recording');
  p.voice.cancelRecording(); await until('the mic shut', () => p.live === 0);
});

test('a mic they opened for the passcode and shut again stays shut for that prompt; another prompt opens it', async () => {
  for (const how of ['cancelled', '2 taps while it opens']) {
    const p = await asked('4291');
    p.st.sessions = { c1: { provider: 'claude', status: 'busy' } } as any;
    if (how === 'cancelled') { await p.voice.startRecording('c1'); p.voice.cancelRecording(); }
    else { let go!: () => void; p.hold = new Promise((r) => { go = r; }); const opening = p.voice.startRecording('c1'); await wait(); p.app({ op: 'cut' }); go(); assert.equal(await opening, false); p.hold = null; }
    await until('the mic shut', () => p.live === 0);
    session(p, 'c1', 'idle'); p.hear({ t: 'turn', id: 'c1', uuids: ['x'], text: '' });
    await wait();
    assert.deepEqual([p.mics, phase(p), p.unlocks], [1, 'idle', []], how);
    p.hear({ t: 'passcodePrompt', prompt: prompt('p2') }); p.st.passcodePrompt = prompt('p2');
    await until('the mic', () => phase(p) === 'recording');
    assert.equal(p.mics, 2);
    p.voice.cancelRecording(); await until('the mic shut', () => p.live === 0);
  }
});

test('delivery not confirmed: the answer is still waited for, and read when it comes', async () => {
  for (const [resumeError, says] of [['Delivery not confirmed.', 'Delivery not confirmed.'], [undefined, 'Unlocked. Delivery not confirmed; check the chat before asking again.']]) {
    const p = await asked('4291');
    p.voice.setKeep(true);
    p.verdict = async () => ({ ok: true, resumed: false, resumeUnknown: true, sid: 'c1', resumeUuid: p.asks[0].resumeUuid, resumeError });
    await p.voice.startRecording('c1'); await wait(150); p.app({ op: 'tap' }); // the sound of the open mic is over
    await until('the words', () => p.unlocks.length === 1);
    await wait(500);
    assert.deepEqual([p.toasts, p.v((s) => s.waits.length), p.v((s) => s.waiting), p.mics, phase(p)], [[says], 1, true, 1, 'idle'], 'and the mic stays shut');
    assert.equal(p.hz.at(-1), 440, 'the sound for perhaps');
    p.st.passcodePrompt = null;
    p.hear({ t: 'turn', id: 'c1', uuids: [p.asks[0].resumeUuid], text: 'Two emails.' });
    await until('the reply', () => p.played === 1);
    assert.deepEqual([p.spoke, p.v((s) => s.waits.length), p.sent.length], [['Two emails.'], 0, 0]);
  }
});

test('said on another page first: that one reads the answer, this one only says it goes on', async () => {
  const p = await asked('4291');
  p.voice.setKeep(true);
  p.verdict = async () => ({ ok: true, resumed: true, sid: 'c1', resumeUuid: 'theirs' });
  await p.talk();
  await wait(450);
  assert.deepEqual([p.toasts, p.v((s) => s.waits.length), p.v((s) => s.waiting), p.mics], [['Unlocked, continuing...'], 0, false, 1]);
  p.hear({ t: 'turn', id: 'c1', uuids: ['theirs'], text: 'Two emails.' });
  await wait(20);
  assert.deepEqual(p.spoke, []);
});

test('leaving, or a new chat, calls the prompt off', async () => {
  for (const [how, go] of Object.entries({ ...LEAVE, '3 taps': (p: Awaited<ReturnType<typeof open>>) => p.app({ op: 'newchat' }) })) {
    const p = await asked('Lights on');
    go(p);
    assert.deepEqual([p.cancels, p.st.passcodePrompt], [['p1'], null], how);
    p.voice.cancelRecording();
    await wait();
    assert.equal(p.unlocks.length, 0);
  }
});

// ---------- Unmute while their words are written down ----------
/** Keep talking on, and what they said is on its way to text; `done` brings it back (`lost`: it never comes). */
const writing = async (words: string, sid = 'c1', locked = false) => {
  const p = await open(words);
  p.st.phoneLocked = locked; p.st.current = sid;
  p.voice.setKeep(true);
  let back!: () => void, lose!: (e: Error) => void;
  p.writing = new Promise((r, no) => { back = r; lose = no; });
  assert.equal(await p.voice.startRecording(sid), true);
  await wait(5); p.app({ op: 'tap' });
  await until('the trip to text', () => p.v((s) => s.phase) === 'sending');
  return { p, done: async (lost = false) => { if (lost) lose(new Error('gone')); else back(); await wait(); } };
};

test('Mute, then Unmute, while their words are written down: they are not sent, and the mic opens again', async () => {
  const { p, done } = await writing('What time is it?');
  p.voice.mute(); p.voice.unmute('c1');
  assert.equal(p.mics, 1, 'not before the words are back');
  await done();
  assert.deepEqual([p.sent.length, p.drafts, p.mics, p.v((s) => s.phase), p.v((s) => s.muted)], [0, ['What time is it?'], 2, 'recording', false]);
  // Also when nothing came of them, once the low note is over, or when they were the passcode, which still goes nowhere.
  for (const [words, lost, locked] of [['', false, false], ['Hello', true, false], ['Unlock four two nine one', false, true], ['Lights on, and unlock 4291', false, true]] as const) {
    const w = await writing(words, 'c1', locked);
    w.p.voice.mute(); w.p.voice.unmute('c1');
    await w.done(lost);
    await until(`the mic after "${words}"`, () => w.p.v((s) => s.phase) === 'recording');
    assert.deepEqual([w.p.mics, kept(w.p), w.p.unlocks], [2, [0, 0, 0, 0], []], words);
  }
});

test('the mic stays shut after Mute alone, a second Mute, another chat, or with nothing pressed', async () => {
  const ways: Record<string, (p: Awaited<ReturnType<typeof open>>) => void> = {
    'Mute': (p) => p.voice.mute(),
    'Mute, Unmute, Mute': (p) => { p.voice.mute(); p.voice.unmute('c1'); p.voice.mute(); },
    'another chat': (p) => { p.voice.mute(); p.voice.unmute('c1'); p.st.current = 'c2'; },
    'keep talking off': (p) => { p.voice.mute(); p.voice.unmute('c1'); p.voice.setKeep(false); },
    'nothing': () => {},
  };
  for (const [how, press] of Object.entries(ways)) for (const words of ['What time is it?', '']) {
    const { p, done } = await writing(words);
    press(p); await done(); await wait(450);
    assert.deepEqual([p.mics, p.v((s) => s.phase)], [1, 'idle'], `${how}, "${words}"`);
  }
});

test('a reply that starts while their words are written down is read to its end, and then the mic opens', async () => {
  const p = await open('One.');
  p.voice.setKeep(true);
  await p.talk();
  let back!: () => void;
  p.writing = new Promise((r) => { back = r; });
  assert.equal(await p.voice.startRecording('c1'), true);
  await wait(5); p.app({ op: 'tap' }); await until('the trip to text', () => p.v((s) => s.phase) === 'sending');
  p.voice.mute(); p.voice.unmute('c1');
  p.hear({ t: 'turn', uuids: [p.sent[0].uuid], text: 'Nine.' });
  await until('the reply', () => p.played === 1);
  back(); await wait();
  assert.deepEqual([p.mics, p.v((s) => s.phase)], [2, 'speaking']);
  p.sound.onended!();
  await until('the mic', () => p.v((s) => s.phase) === 'recording');
  assert.equal(p.mics, 3);
});

/** They talk, and presses Mute and Unmute while that is written down. */
const again = async (p: Awaited<ReturnType<typeof open>>) => {
  let back!: () => void;
  p.writing = new Promise((r) => { back = r; });
  assert.equal(await p.voice.startRecording('c1'), true);
  await wait(5); p.app({ op: 'tap' }); await until('the trip to text', () => p.v((s) => s.phase) === 'sending');
  p.voice.mute(); p.voice.unmute('c1');
  return back;
};

test('an older recording that ends in nothing, or late, does not use up the Unmute of a newer one', async () => {
  // Nothing came of the first, and its low note is not over yet when they talk again.
  const { p, done } = await writing('');
  p.voice.mute(); p.voice.unmute('c1');
  await done();
  const back = await again(p);
  await wait(450);
  assert.deepEqual([p.mics, p.v((s) => s.phase)], [2, 'sending']);
  back();
  await until('the mic', () => p.v((s) => s.phase) === 'recording');
  assert.equal(p.mics, 3);

  // The first is still being written down: a reply came in between, and they talked over it.
  const q = await open('One.');
  q.voice.setKeep(true);
  await q.talk();
  const first = await again(q);
  q.hear({ t: 'turn', uuids: [q.sent[0].uuid], text: 'Nine.' });
  await until('the reply', () => q.v((s) => s.phase) === 'speaking');
  const second = await again(q);
  first(); await wait(50);
  assert.deepEqual([q.mics, q.v((s) => s.phase)], [3, 'sending']);
  second();
  await until('the mic', () => q.v((s) => s.phase) === 'recording');
  assert.deepEqual([q.mics, q.sent.length, q.drafts], [4, 1, ['One.', 'One.']]);
});

test('an older passcode or unlock that comes back late leaves what goes on by then alone, and the newer Unmute to its own end', async () => {
  const CASES = {
    'asked for': { words: '4291', locked: true, says: 'Not unlocked: you pressed Mute.' },
    'unlock': { words: 'Unlock 4291', locked: true, says: 'Not unlocked: you pressed Mute.' },
    'unlock, unlocked by hand meanwhile': { words: 'Unlock 4291', locked: false, says: 'Already unlocked.' },
  };
  for (const [how, { words, locked, says }] of Object.entries(CASES)) for (const now of ['speaking', 'recording', 'sending']) {
    const p = await open(words), at = `${how}, ${now}`, phase = () => p.v((s) => s.phase);
    p.st.phoneLocked = true;
    if (how === 'asked for') p.st.passcodePrompt = { id: 'p1', sid: 'c1', reason: 'x', expiresAt: Date.now() + 60_000 };
    p.voice.setKeep(true);
    const first = await again(p);
    p.voice.preview(); await until('something read aloud', () => phase() === 'speaking'); // they can talk over it
    const second = now === 'sending' ? await again(p) : null;
    if (now === 'recording') assert.equal(await p.voice.startRecording('c1'), true);
    p.st.phoneLocked = locked;
    first(); await until('its word', () => p.toasts.length > 0); await wait(450);
    assert.deepEqual([phase(), p.mics, p.toasts, p.unlocks], [now, now === 'speaking' ? 1 : 2, [says], []], at);
    if (!second) continue;
    second(); await until('the mic', () => phase() === 'recording');
    assert.deepEqual([p.mics, kept(p).slice(0, 2), p.unlocks], [3, [0, 0], []], at);
  }
});

test('an Unmute that a new chat has overtaken does not open the mic later', async () => {
  const { p } = await writing('What time is it?', 'new');
  p.voice.mute(); p.voice.unmute('new');
  p.app({ op: 'newchat' }); // 3 taps
  await until('the new chat', () => p.v((s) => s.phase) === 'recording');
  p.voice.cancelRecording(); await wait(450);
  assert.deepEqual([p.mics, p.v((s) => s.phase)], [2, 'idle']);
});

test('words for New that were not sent: in the locked phone\'s own box only when it was locked all along', async () => {
  for (const [before, after, box] of [[true, true, 'new-locked'], [false, true, 'new'], [true, false, 'new'], [false, false, 'new']] as const) {
    const { p, done } = await writing('What time is it?', 'new', before);
    p.voice.mute(); p.st.phoneLocked = after;
    await done();
    assert.deepEqual([p.boxes, p.drafts], [[box], ['What time is it?']], `${before}, ${after}`);
  }
  const { p, done } = await writing('What time is it?', 'c1', true);
  p.voice.mute(); await done();
  assert.deepEqual(p.boxes, ['c1'], 'a chat has one box');
});
