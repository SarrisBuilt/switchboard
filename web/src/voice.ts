// Voice: talk to a session and hear its reply. Tap the mic and speak; it stops by itself after a
// pause (or tap again). What was said goes out as a message, and when the turn that answers it
// ends, its final words are read aloud. One recording or one reply at a time; the owner's own
// voice always wins over a reply being read.
import { useSyncExternalStore } from 'react';
import { get, heard, isLockedSession, phoneSaid, routeFromHash, select, sendMessage, setDraft, toPhone, inPhoneApp, toast } from './store';
import { called, elsewhere, nameOf, parts, withoutCall, type Boss } from './called';
import { arming } from './arming';

export type Phase = 'off' | 'idle' | 'recording' | 'sending' | 'speaking' | 'blocked';
export type Voice = { id: string; name: string; note: string };
type VoiceState = { phase: Phase; level: number; waiting: boolean; voices: Voice[]; voice: string; keep: boolean; muted: boolean };

// Calibration for a phone mic with noise suppression on: speech sits well above 0.03 RMS,
// a quiet room near 0.003. A noisy place may never fall quiet: then the 2-minute cap or a tap ends it.
const LOUD = 0.02;
const HEARD_MS = 250; // this much loud sound before a pause can end the recording
const PAUSE_MS = 1800; // quiet after speech that ends it
const NOTHING_MS = 10_000; // no speech at all by then: give up
const KEEP_NOTHING_MS = 30_000; // in keep talking: then it mutes, and one tap carries on
const MAX_MS = 120_000;
// Talking over a reply stops it: louder than the reply's leftover echo, for this long.
const BARGE_LOUD = 0.04;
const BARGE_MS = 350;
// Spoken commands, never sent. Mute: the mic stays shut until Unmute or a tap. Drop: nothing sent, listen again.
const MUTE_SAID = /^(please )?(stop listening( to me)?|mute( the)?( mic(rophone)?| yourself)?|turn off the mic(rophone)?)( please)?$/;
const DROP_SAID = /^(stop|stop talking|never ?mind|cancel|be quiet|quiet|hold on|wait)$/;
const NOTE = '\n\n(Sent by voice. The first lines of your reply are read aloud.)';
const SAMPLE = 'Hello. This is how I sound when I read your replies.';

let vs: VoiceState = { phase: 'off', level: 0, waiting: false, voices: [], voice: localStorage.getItem('sb.voice') ?? '', keep: localStorage.getItem('sb.keepTalking') === '1', muted: false };
const subs = new Set<() => void>();
// In the phone app, other sound on the phone pauses while the owner talks and while a reply is read, and comes back
// while the boss thinks. Outside the app toPhone does nothing.
// Quiet from the press itself (arming), so the music is paused before the mic opens and the headset switches to call mode.
let quiet = false;
// The app lets go after 3 min unless told again: renew while held, so a page that dies never leaves music paused.
setInterval(() => { if (quiet) toPhone({ op: 'quiet', on: true }); }, 60_000);
const syncQuiet = () => {
  const q = isArming() || vs.phase === 'recording' || vs.phase === 'speaking';
  if (q !== quiet) { quiet = q; toPhone({ op: 'quiet', on: q }); }
};
// The app is told while a reply is read or fetched: only then do 2 headset taps hush it instead of skipping the song.
let speakingOut = false;
const syncSpeaking = (force = false) => {
  const s = vs.phase === 'speaking' || vs.phase === 'blocked' || isFetching();
  if (force || s !== speakingOut) { speakingOut = s; toPhone({ op: 'speaking', on: s }); }
};
const setV = (p: Partial<VoiceState>) => {
  vs = { ...vs, ...p };
  syncQuiet();
  syncSpeaking();
  for (const f of subs) f();
};
/** Recording, sending, fetching or reading a reply, or waiting on a spoken message's answer: a reload now would cut it off. */
export function isVoiceActive(): boolean {
  return isArming() || isFetching() || live().size > 0 || vs.phase === 'recording' || vs.phase === 'sending' || vs.phase === 'speaking' || vs.phase === 'blocked';
}
/** Called whenever voice state may have changed (the page's reload check listens). */
export function onVoiceChange(fn: () => void): () => void { subs.add(fn); return () => { subs.delete(fn); }; }
const ping = () => { for (const f of subs) f(); };
export function useVoice<T>(sel: (v: VoiceState) => T): T {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => sel(vs));
}

// Messages sent by voice whose turn has not ended yet: uuid -> session. A turn missed while the
// page was disconnected would leave one forever, so they expire.
const WAIT_MS = 30 * 60_000;
const waitingFor = new Map<string, { sid: string; at: number }>();
const live = () => {
  const now = Date.now();
  let gone = false;
  for (const [u, w] of waitingFor) if (now - w.at > WAIT_MS) { waitingFor.delete(u); gone = true; }
  if (gone) queueMicrotask(ping); // after the caller's read, so a listener never runs inside it
  return waitingFor;
};
const wait = (uuid: string, sid: string) => { waitingFor.set(uuid, { sid, at: Date.now() }); ping(); };
const unwait = (uuid: string) => { if (waitingFor.delete(uuid)) ping(); };
// Bumped by every new reply, by Stop and by the mic: a reply still being fetched checks it after
// each wait, so it can never start over the owner's voice or after they stopped it.
let gen = 0;
// Between the tap and the microphone opening (a permission prompt can take a while), per attempt (arming.ts).
const opening = arming(() => { syncQuiet(); ping(); });
const isArming = () => opening.active();
// Keep talking: the chat whose reply is playing right now (null for a sample).
let playingSid: string | null = null;
// The chats whose replies have been read aloud since the mic last opened.
const read = new Set<string>();
// The reply playing now, by speech id: the server is told when it ends, so whatever waits for the last
// word goes then (server/afterspeech.ts). Stopped, failed or replaced counts as ended: nothing is being said any more.
let playingId: string | null = null;
function spoken() {
  const id = playingId;
  playingId = null;
  if (id) ended(id);
}
function ended(id: string) {
  void fetch('/api/voice/ended', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }), keepalive: true }).catch(() => {});
}
// The replies being fetched that may still be read, by gen (a reply ending while another is on its way opens nothing).
// Stop and the mic empty it at once, though the request itself runs on to its end.
const activeFetches = new Set<number>();
const isFetching = () => activeFetches.size > 0;
// Bumped by Mute: a mic still opening checks it after each wait.
let armGen = 0;
// Unmute tapped while a muted mic was still opening or closing: the chat to listen to once it has.
let resumeSid: string | null = null;
// Bumped by every Mute: finish() compares it across the trip to text, when there is no recorder left to cancel.
let muteGen = 0;
// Bumped by 3 headset taps, which throw away words still being written down: finish() then drops them without a word.
let dropGen = 0;
// The trip to text under way, so those taps can end it at once.
let transcribeAbort: AbortController | null = null;
/** Throws away the words being written down and frees the mic at once, without waiting for the server. */
function dropSending() {
  dropGen++;
  transcribeAbort?.abort();
  transcribeAbort = null;
  if (vs.phase === 'sending') setV({ phase: 'idle', level: 0 }); // a reply may have started meanwhile: that goes on
}
// 3 headset taps while the mic was still opening or recording: the new chat listens once that has closed.
let pendingNewChat = false;
function launchPendingNewChat() {
  if (!pendingNewChat) return;
  if (get().current !== 'new') { pendingNewChat = false; return; } // they went to another chat meanwhile
  if (rec || isArming() || vs.phase !== 'idle') return;
  pendingNewChat = false;
  void startRecording('new');
}
const resume = () => {
  const sid = resumeSid;
  resumeSid = null;
  if (sid && vs.keep && !vs.muted && vs.phase === 'idle' && !rec && !isArming() && !live().size && !isFetching() && get().current === sid) void startRecording(sid, true);
};

/** Keep talking: after each reply is read, the mic opens again by itself. */
export function setKeep(on: boolean) {
  localStorage.setItem('sb.keepTalking', on ? '1' : '0');
  setV({ keep: on, muted: false });
  overReply();
}
/** Keep talking stays on, but the mic closes (nothing is sent) and stays shut until Unmute or a tap on the mic. Replies are still read. */
export function mute() {
  armGen++;
  muteGen++;
  resumeSid = null;
  pendingNewChat = false;
  setV({ muted: true });
  cancelRecording();
}
/** Back on: listen now when nothing is on its way, else once the reply has been read. */
export function unmute(sid: string) {
  setV({ muted: false });
  if (rec || isArming()) resumeSid = sid;
  else if (vs.phase === 'idle' && !live().size && !isFetching()) void startRecording(sid);
  else overReply();
}
/** Words that could not be sent: added to that chat's message box, never over what is there. */
function keep(sid: string, text: string) {
  const cur = get().drafts[sid];
  setDraft(sid, { text: cur?.text.trim() ? `${cur.text.trimEnd()}\n${text}` : text, images: cur?.images ?? [], files: cur?.files ?? [] });
}
const audio = new Audio();
audio.preload = 'none';
const after = () => setV({ phase: rec ? 'recording' : 'idle', waiting: live().size > 0 });
// Only a reply's end counts: the short silence played to unlock sound ends too.
audio.onended = () => {
  if (vs.phase !== 'speaking') return;
  spoken();
  playingSid = null;
  if (next()) return; // another reply is waiting: it stays "speaking" while that one loads, so paused music stays paused
  after();
  if (live().size || isFetching()) return; // more is on its way: decided once that has been read
  // Keep talking: once the replies have been read, listen again in the open chat, if one of them was its own.
  const cur = get().current, mine = !!cur && read.has(cur);
  read.clear();
  if (vs.keep && !vs.muted && mine) void startRecording(cur!, true);
};
audio.onerror = () => { if (vs.phase === 'speaking') { spoken(); toast('Could not play the reply.', { level: 'error' }); if (!next()) after(); } };

async function load() {
  if (!('mediaDevices' in navigator) || typeof MediaRecorder === 'undefined') return;
  const j = await fetch('/api/voice').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!j?.available) return;
  setV({ phase: 'idle', voices: j.voices, voice: j.voices.some((v: Voice) => v.id === vs.voice) ? vs.voice : j.voice });
  launchPendingNewChat(); // 3 taps while this was loading
  // A headset tap is play or pause for the page that last played sound: pause stops, play talks.
  // Best effort: it only reaches the page while it is in front.
  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('pause', () => { if (rec) stopRecording(); else stopSpeaking(); });
    navigator.mediaSession.setActionHandler('play', () => {
      const cur = get().current;
      if (vs.phase === 'blocked') playBlocked();
      else if (vs.phase === 'idle' && cur && cur !== 'fleet') void startRecording(cur);
    });
  }
}
void load();

export function setVoice(id: string) {
  localStorage.setItem('sb.voice', id);
  setV({ voice: id });
}

// ---------- listening ----------
const MIC: MediaStreamConstraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
const newRecorder = (stream: MediaStream) => {
  const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported(t));
  return new MediaRecorder(stream, type ? { mimeType: type } : undefined);
};
type Rec = { mr: MediaRecorder; stream: MediaStream; ctx: AudioContext; chunks: Blob[]; sid: string; cancelled: boolean; timer: number; auto: boolean; hold: boolean };
let rec: Rec | null = null;
// The chat of each boss they last spoke to on this page: where a message called by name goes back to.
const lastBy: Partial<Record<Boss, string>> = {};

/** Start listening for a message to session `sid` (or 'new'). From a tap, or `auto` after a reply in keep talking. True once it listens.
 *  `hold`: the phone's power button is held (walkie-talkie): only its release ends it, never a pause. */
type Open = { stream: MediaStream; ctx: AudioContext; mr: MediaRecorder; chunks: Blob[] };
export async function startRecording(sid: string, auto = false, open?: Open, hold = false): Promise<boolean> {
  const drop = () => { if (open) { open.mr.onstop = null; if (open.mr.state !== 'inactive') open.mr.stop(); open.stream.getTracks().forEach((t) => t.stop()); void open.ctx.close().catch(() => {}); } };
  if (rec || isArming() || vs.phase === 'off' || vs.phase === 'sending') { drop(); return false; }
  if (auto && vs.muted) return false;
  if (!auto) setV({ muted: false }); // a tap on the mic is also Unmute
  const myArm = ++armGen;
  pendingNewChat = false; // whatever starts now is the newer wish
  // Arming from the press until the phase is 'recording' (no idle moment between); only this attempt's mark is cleared,
  // on every way out, a throw included, so a replacement started by resume() keeps its own.
  return opening.run(myArm, (release) => openMic(sid, auto, open, hold, drop, myArm, release));
}

async function openMic(sid: string, auto: boolean, open: Open | undefined, hold: boolean, drop: () => void, myArm: number, release: () => void): Promise<boolean> {
  stopSpeaking();
  syncQuiet();
  // Inside the tap: lets this page play the reply later without another tap (needed on iOS),
  // and starts the context that hears the pauses (one made after a wait may stay suspended).
  // Not in the phone app: it plays without a tap, and the silence would duck the music just paused.
  if (!inPhoneApp) { audio.src = '/silence.mp3'; audio.play().catch(() => {}); }
  const ctx = open?.ctx ?? new AudioContext();
  void ctx.resume().catch(() => {});
  let stream: MediaStream;
  try {
    stream = open?.stream ?? await navigator.mediaDevices.getUserMedia(MIC);
  } catch (e: any) {
    release();
    void ctx.close().catch(() => {});
    toast(e?.name === 'NotAllowedError' ? 'The microphone is blocked for this app. Allow it in the browser’s site settings.' : `Microphone: ${e?.message ?? e}`, { level: 'error' });
    launchPendingNewChat();
    return false;
  }
  await ctx.resume().catch(() => {});
  // Muted, or (opened by itself) keep talking turned off or another chat opened, while it was opening.
  if (myArm !== armGen || rec || (auto && (!vs.keep || vs.muted || get().current !== sid))) {
    if (open) drop();
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close().catch(() => {});
    release(); // first: the replacement resume() may start must not see this attempt as still opening
    resume();
    launchPendingNewChat();
    return false;
  }
  // Without a running context nothing can hear a pause: then only a tap (or the cap) ends it.
  const hearsPauses = ctx.state === 'running';
  // Opened by itself, it must be able to close by itself: otherwise leave the mic shut.
  if (auto && !hearsPauses) { if (open) drop(); stream.getTracks().forEach((t) => t.stop()); void ctx.close().catch(() => {}); release(); return false; }
  const mr = open?.mr ?? newRecorder(stream);
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(an);
  const r: Rec = { mr, stream, ctx, chunks: open?.chunks ?? [], sid, cancelled: false, timer: 0, auto, hold };
  rec = r;
  read.clear();
  mr.ondataavailable = (e) => { if (e.data.size) r.chunks.push(e.data); };
  mr.onstop = () => void finish(r);
  if (mr.state === 'inactive') mr.start(250);
  setV({ phase: 'recording', level: 0 });
  release(); // after the phase is set: no idle gap for the reload check to land in

  const buf = new Float32Array(an.fftSize);
  const t0 = performance.now();
  // Taken over from talking over a reply: they are already mid-sentence.
  let last = t0, loudMs = 0, heardSpeech = !!open, quietSince = 0;
  // In the app a short sound says the mic is hot. Until it has died away nothing counts, as speech or as quiet: the mic hears it too.
  let cueIgnoreUntil = 0;
  if (inPhoneApp && !hold) setTimeout(() => {
    if (rec !== r || mr.state !== 'recording') return;
    cueIgnoreUntil = performance.now() + 260;
    earCue('hot');
  }, 120);
  const tick = () => {
    if (rec !== r || mr.state !== 'recording') return;
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const x of buf) sum += x * x;
    const rms = Math.sqrt(sum / buf.length);
    const now = performance.now();
    const dt = now - last;
    last = now;
    if (now < cueIgnoreUntil) { /* our own sound */ } else if (rms > LOUD) {
      loudMs += dt;
      quietSince = 0;
      if (loudMs >= HEARD_MS) heardSpeech = true;
    } else {
      loudMs = Math.max(0, loudMs - dt);
      quietSince ||= now;
    }
    setV({ level: hearsPauses ? Math.min(1, rms * 12) : 0.5 });
    if (now - t0 > MAX_MS) return stopRecording();
    if (!hold && hearsPauses && heardSpeech && quietSince && now - quietSince > PAUSE_MS) return stopRecording();
    if (!hold && hearsPauses && !heardSpeech) {
      // Keep talking never ends by itself: a long quiet only mutes it.
      if (vs.keep && now - t0 > KEEP_NOTHING_MS) { toast('Muted: I did not hear anything. Tap Unmute or the mic to talk.'); return mute(); }
      if (!vs.keep && now - t0 > NOTHING_MS) return cancelRecording('I did not hear anything, so nothing was sent.');
    }
    r.timer = window.setTimeout(tick, 50);
  };
  tick();
  return true;
}

export function stopRecording() {
  if (rec?.mr.state === 'recording') rec.mr.stop();
}
export function cancelRecording(why?: string) {
  if (!rec) return;
  rec.cancelled = true;
  stopRecording();
  if (why) toast(why);
}

let micShutAt = -Infinity;
// Until then a play key is the music coming back, not a tap.
let ignoreTapUntil = 0;
async function finish(r: Rec) {
  micShutAt = performance.now();
  clearTimeout(r.timer);
  r.stream.getTracks().forEach((t) => t.stop());
  void r.ctx.close().catch(() => {});
  if (rec === r) rec = null;
  const myMute = muteGen, myDrop = dropGen;
  if (r.cancelled || !r.chunks.length) { setV({ phase: 'idle', level: 0 }); resume(); launchPendingNewChat(); return; }
  setV({ phase: 'sending', level: 0 });
  const blob = new Blob(r.chunks, { type: r.mr.mimeType || 'audio/webm' });
  let text = '';
  const ac = new AbortController();
  transcribeAbort = ac;
  try {
    const res = await fetch('/api/voice/transcribe', { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob, signal: ac.signal });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
    text = String(j.text ?? '').trim();
  } catch (e: any) {
    if (dropGen !== myDrop) return; // see below
    toast(`Could not turn that into text: ${e.message}`, { level: 'error' });
    setV({ phase: 'idle' });
    chime(false);
    return;
  } finally { if (transcribeAbort === ac) transcribeAbort = null; }
  // Dropped by headset taps meanwhile: no draft, no message, no sound. The phase is not ours any more either: a new
  // recording may be running already.
  if (dropGen !== myDrop) return;
  if (!text) { toast('I did not catch any words, so nothing was sent.'); setV({ phase: 'idle' }); chime(false); return; }
  const cmd = withoutCall(text);
  if (MUTE_SAID.test(cmd)) {
    setV({ phase: 'idle' });
    mute();
    toast('Muted. Tap Unmute or the mic to talk again.');
    void speak('Okay, I stopped listening.');
    return;
  }
  if (DROP_SAID.test(cmd)) {
    setV({ phase: 'idle' });
    if (vs.keep && !vs.muted && get().current === r.sid && !live().size && !isFetching()) void startRecording(r.sid, true);
    return;
  }
  if (muteGen !== myMute) {
    // Mute pressed while it was being written down: Mute means nothing is sent.
    keep(r.sid, text);
    toast('Not sent: you pressed Mute. The words are in the message box.');
    setV({ phase: 'idle' });
    return;
  }
  const st = get();
  if (st.current !== r.sid) {
    // Moved to another chat while it was being written down: never send it somewhere else.
    keep(r.sid, text);
    toast('Not sent: you opened another chat. The words are in the message box of the one you spoke to.');
    setV({ phase: 'idle' });
    return;
  }
  const here: Boss = r.sid === 'new' ? st.boss : st.sessions[r.sid]?.provider === 'gemini' ? 'gemini' : 'claude';
  // The chat of that boss they last spoke to here, while it is still that boss's and still there. On the locked phone only one started locked.
  const known = (b: Boss) => {
    const last = lastBy[b], was = last ? st.sessions[last] : null;
    if (!was || was.archived || (was.provider === 'gemini') !== (b === 'gemini')) return null;
    return st.phoneLocked && !isLockedSession(last!) ? null : last!;
  };
  // Both called in one breath ("Claude, fix the build, and Gemini, you check the calendar"): each gets its own part in its own chat,
  // at once. The one who runs the chat spoken to answers here; the other works without the screen moving.
  const both = parts(text);
  if (both.length > 1) {
    setV({ phase: 'idle', waiting: true });
    const sent = await Promise.all(both.map((p) => {
      const boss = p.boss!, mine = boss === here, old = mine ? null : known(boss);
      const to = mine ? (r.sid === 'new' ? st.newId : r.sid) : old ?? crypto.randomUUID();
      const uuid = crypto.randomUUID();
      wait(uuid, to);
      lastBy[boss] = to;
      return sendMessage(p.text + NOTE, [], [], uuid, boss, mine ? undefined : to).then((outcome) => {
        if (outcome === 'failed') {
          unwait(uuid);
          // Kept in the message box of the chat it was for; a chat that was never started has none, so the words are shown.
          if (mine || old) keep(mine ? r.sid : to, p.text);
          else toast(`Not sent, and no chat was started for it: "${p.text}"`, { level: 'error' });
        }
        return outcome;
      });
    }));
    chime(sent.every((o) => o === 'ok') ? true : sent.every((o) => o === 'failed') ? false : 'maybe');
    if (sent.includes('failed')) setV({ waiting: live().size > 0 });
    else toast(`Sent to ${nameOf('claude')} and to ${nameOf('gemini')}.`);
    return;
  }
  // Called by name ("Gemini, ..." or "Claude, ...") in a chat the other one runs: it goes to that one's chat instead.
  const want = called(text);
  const dest = elsewhere(want, here, want && known(want)) ?? r.sid;
  if (dest !== r.sid) select(dest);
  const uuid = crypto.randomUUID();
  const to = dest === 'new' ? st.newId : dest;
  wait(uuid, to);
  // Noted as they speak, not as sends land: who runs the chat this goes to (a new one: the named boss, else the switch).
  lastBy[dest !== r.sid ? want! : r.sid !== 'new' ? here : want ?? st.boss] = to;
  setV({ phase: 'idle', waiting: true });
  // A new chat for a named boss is made for that boss whatever the master switch says by the time it arrives.
  const outcome = await sendMessage(text + NOTE, [], [], uuid, dest === 'new' && want ? want : undefined);
  chime(outcome === 'ok' ? true : outcome === 'failed' ? false : 'maybe');
  if (outcome === 'failed') {
    unwait(uuid);
    keep(dest, text);
    setV({ waiting: live().size > 0 });
  }
}

/**
 * A sound the moment spoken words reach the chat, queued
 * behind a reply or not: two quick rising notes. One low note when they did not go (the reason is on screen). One middle
 * note when the line dropped mid-send and they may have arrived, so a locked phone does not say "failed" and get a repeat.
 */
function chime(sent: boolean | 'maybe') {
  tones(sent === true ? [880, 1320] : sent === 'maybe' ? [440] : [220], 0.12, 0.3, sent === true ? 0.2 : 0.4);
}
/** In the owner's ears, in the app only: two soft rising notes when the mic is hot. */
function earCue(kind: 'hot') {
  if (kind === 'hot') tones([660, 880], 0.08, 0.22, 0.14);
}
/** Notes one after the other, `gap` seconds apart, each fading out over `decay` seconds. */
function tones(notes: number[], gap: number, peak: number, decay: number) {
  try {
    const ctx = new AudioContext();
    notes.forEach((hz, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime + i * gap;
      o.frequency.value = hz;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(peak, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, t + decay);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + decay + 0.05);
    });
    setTimeout(() => void ctx.close().catch(() => {}), 1000);
  } catch { /* no sound here: the screen still shows it */ }
}

// ---------- the reply ----------
heard.add((m) => {
  if (m.t === 'turn' && Array.isArray(m.uuids) && m.uuids.some((u: string) => live().has(u))) {
    const sid = live().get(m.uuids.find((u: string) => waitingFor.has(u)))?.sid ?? null;
    for (const u of m.uuids) unwait(u);
    setV({ waiting: waitingFor.size > 0 });
    if (m.stopped) return; // they pressed Stop: nothing to read
    say(m.error ? 'That stopped with an error. The details are on screen.' : m.text || 'Done.', m.error ? null : sid);
  } else if (m.t === 'interactions' && m.list?.length && [...live().values()].some((w) => w.sid === m.id)) {
    say('I have a question for you. It is on screen.', null);
  }
});

// Replies wait their turn: a message that called both bosses brings two answers, and the second must not cut
// off the first. Stop and the mic empty the line: what was not read stays on screen.
const line: { text: string; sid: string | null }[] = [];
function say(text: string, sid: string | null) {
  if (isFetching() || vs.phase === 'speaking' || vs.phase === 'blocked') line.push({ text, sid });
  else void speak(text, sid);
}
/** Reads the next waiting reply, if there is one. */
function next(): boolean {
  const l = line.shift();
  if (l) void speak(l.text, l.sid);
  return !!l;
}
/** A reply that arrived behind one Stop has since thrown away: read it now that nothing else is on its way. */
const drain = () => { if (!rec && !isArming() && !isFetching() && vs.phase !== 'speaking' && vs.phase !== 'blocked') next(); };

async function speak(text: string, sid: string | null = null) {
  if (rec || isArming()) return; // they are talking: their words win, the reply stays on screen
  const my = ++gen;
  activeFetches.add(my);
  syncSpeaking();
  ping();
  try {
    let j: any;
    try {
      const res = await fetch('/api/voice/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, voice: vs.voice, sid }) });
      j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
    } finally { activeFetches.delete(my); syncSpeaking(); ping(); }
    if (my !== gen || rec || isArming()) { ended(j.id); drain(); return; } // stopped, replaced, or they started talking: their words win
    spoken(); // a reply cut off by this one has ended
    playingSid = sid;
    if (sid) read.add(sid);
    playingId = j.id;
    audio.src = `/api/voice/audio/${j.id}`;
    setV({ phase: 'speaking' });
    // In the app, give it a moment to pause the music first: the reply player takes the sound for good when it
    // starts, and music it knocks out that way is not one the app paused, so it would not come back after.
    if (inPhoneApp) { await new Promise((f) => setTimeout(f, 200)); if (my !== gen) return; }
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: 'Reply', artist: 'Switchboard' });
    await audio.play();
    overReply();
  } catch (e: any) {
    if (my !== gen) { drain(); return; }
    // The browser wants a tap before it plays sound: the page shows a Play button.
    if (e?.name === 'NotAllowedError') { setV({ phase: 'blocked' }); return; }
    spoken(); // it will not play: nothing is being said
    toast(`Could not read the reply aloud: ${e?.message ?? e}`, { level: 'error' });
    if (!next()) after();
  }
}

/** One talk-over listener at a time, for the reply playing now (keep talking on, not muted). */
// The reply (by gen) a listener is for: a new reply or Stop bumps gen, so one stuck listener never blocks the next.
let overGen = -1;
// Off: an open mic during a reply put Android in call mode and garbled the sound.
const TALK_OVER = false;
function overReply() {
  if (TALK_OVER && overGen !== gen && vs.phase === 'speaking' && playingSid && vs.keep && !vs.muted) void listenOver(playingSid, gen);
}
/**
 * While a reply plays in keep talking, the mic listens too. The first loud sound starts a recording
 * (so their first words are kept); if it lasts, the reply stops and that recording carries on as their
 * message. A short noise is thrown away.
 */
async function listenOver(sid: string, my: number) {
  overGen = my;
  const still = () => my === gen && vs.phase === 'speaking' && vs.keep && !vs.muted && !rec && !isArming() && get().current === sid;
  let stream: MediaStream | null = null, ctx: AudioContext | null = null, mr: MediaRecorder | null = null, handed = false;
  const close = () => {
    if (overGen === my) overGen = -1;
    if (handed) return;
    try { if (mr) { mr.ondataavailable = null; if (mr.state !== 'inactive') mr.stop(); } } catch { /* already stopped */ }
    stream?.getTracks().forEach((t) => t.stop());
    void ctx?.close().catch(() => {});
  };
  let an: AnalyserNode;
  try {
    stream = await navigator.mediaDevices.getUserMedia(MIC);
    if (!still()) return close();
    ctx = new AudioContext();
    // A browser that wants a tap may never finish this: give up rather than hold the mic.
    await Promise.race([ctx.resume().catch(() => {}), new Promise((f) => setTimeout(f, 500))]);
    if (!still() || ctx.state !== 'running') return close();
    an = ctx.createAnalyser();
    an.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(an);
  } catch { return close(); }
  const buf = new Float32Array(an.fftSize);
  let chunks: Blob[] = [];
  let last = performance.now(), loudMs = 0;
  const tick = () => { try { step(); } catch { close(); } };
  const step = () => {
    if (!still()) return close();
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const x of buf) sum += x * x;
    const now = performance.now();
    const loud = Math.sqrt(sum / buf.length) > BARGE_LOUD;
    loudMs = loud ? loudMs + (now - last) : Math.max(0, loudMs - (now - last));
    last = now;
    if (loud && !mr) {
      chunks = [];
      mr = newRecorder(stream!);
      const mine = chunks;
      mr.ondataavailable = (e) => { if (e.data.size) mine.push(e.data); };
      mr.start(250);
    } else if (!loudMs && mr) {
      mr.ondataavailable = null;
      mr.stop();
      mr = null;
    }
    if (loudMs < BARGE_MS || !mr) { window.setTimeout(tick, 50); return; }
    handed = true;
    close();
    stopSpeaking();
    void startRecording(sid, true, { stream: stream!, ctx: ctx!, mr, chunks });
  };
  tick();
}

export function playBlocked() {
  setV({ phase: 'speaking' });
  audio.play().then(overReply, () => { spoken(); toast('Could not play the reply.', { level: 'error' }); if (!next()) after(); });
}

export function stopSpeaking() {
  gen++;
  activeFetches.clear();
  line.length = 0;
  playingSid = null;
  spoken();
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (vs.phase === 'speaking' || vs.phase === 'blocked') after();
  syncSpeaking(); // stopped while still being fetched: the phase did not change
}

/** A few words in the chosen voice, for picking one. */
export const preview = () => { stopSpeaking(); void speak(SAMPLE); };

/**
 * The phone app (opened at /talk): keep talking on, a new chat, and the mic open.
 * A browser that wants a tap first gets a toast.
 */
export async function talk(ptt = false) {
  if (ptt) setKeep(false); // walkie-talkie: the mic opens only while the power button is held, never by itself
  const until = Date.now() + 10_000;
  const wait = async (ok: () => boolean) => { while (!ok() && Date.now() < until) await new Promise((f) => setTimeout(f, 100)); return ok(); };
  const loaded = await wait(() => get().loaded);
  await wait(() => vs.phase !== 'off');
  if (location.hash !== '#/' || get().current !== null || rec || isArming()) return; // they went somewhere else meanwhile
  if (!loaded) { toast('Switchboard is slow to load. Open a chat and tap the mic.'); return; }
  history.replaceState(null, '', '/#/new');
  routeFromHash();
  if (ptt) return;
  if (vs.phase === 'off') return;
  setKeep(true);
  if (!(await startRecording('new', true)) && !rec && !isArming()) toast('Tap the mic to talk.');
}

// ---------- one tap on the headset, with the phone app on screen ----------
// Listening: the tap sends it. Otherwise it starts the mic, over a reply too. A play key that trails the mic closing
// (some headsets send one when sound comes back) must not reopen it, hence the second of deafness.
phoneSaid.add((m) => {
  if (m?.op !== 'tap') return;
  if (performance.now() < ignoreTapUntil) return; // first: it must not end a new recording either
  if (rec) return stopRecording();
  if (isArming() || performance.now() - micShutAt < 1000) return;
  const cur = get().current;
  const sid = cur && cur !== 'fleet' ? cur : 'new';
  if (cur !== sid) select(sid);
  void startRecording(sid);
});
// The app is about to play the music it had paused: the player or the headset may send a play key of their own.
phoneSaid.add((m) => { if (m?.op === 'resumed') ignoreTapUntil = Math.max(ignoreTapUntil, performance.now() + 1000); });

// 2 taps while the mic is open: the recording stops and is sent at once, with the usual chime. They arrive as 'cut',
// because a headset sends a call hang-up then, which the app passes on. Still opening: nothing was recorded yet and the
// headset has left call mode, so that mic is shut as soon as it opens. Already sending: that goes on. Nothing else changes:
// 2 taps during a reply still hush it ('hush' below), elsewhere they skip the song.
phoneSaid.add((m) => {
  if (m?.op !== 'cut' || (!rec && !isArming())) return;
  resumeSid = null;
  pendingNewChat = false;
  if (!rec) { armGen++; return; }
  if (rec.hold) { ptt = null; pttGen++; rec.hold = false; } // sent already: letting go of the power button or hiding the page later does nothing
  stopRecording();
});

// 2 taps while a reply is read or fetched: it stops, the mic stays shut and the music comes back.
phoneSaid.add((m) => {
  if (m?.op !== 'hush') return;
  ignoreTapUntil = Math.max(ignoreTapUntil, performance.now() + 1500); // the music coming back may send a play key
  if (vs.phase === 'speaking' || vs.phase === 'blocked' || isFetching()) stopSpeaking();
  syncSpeaking(true); // the app took "speaking" for off when it passed the taps on: tell it how things stand
});

// 3 taps with the app on screen: a clean new chat that listens, keep talking on, without loading the page again.
phoneSaid.add((m) => {
  if (m?.op !== 'newchat') return;
  stopSpeaking();
  setKeep(true); // also Unmute
  select('new');
  if (vs.phase === 'off') { pendingNewChat = true; return; } // voice is still loading: load() starts it
  // What was being said goes nowhere, also when a reply had taken over the phase meanwhile.
  if (vs.phase === 'sending' || transcribeAbort !== null) { muteGen++; dropSending(); }
  if (!rec && !isArming()) { void startRecording('new'); return; }
  // The new chat listens as soon as that mic has closed.
  pendingNewChat = true;
  resumeSid = null;
  armGen++;
  muteGen++;
  cancelRecording();
});

// The app says 'lock' on every hello, lock? and return to the screen: a good moment to repeat whether a reply is being
// read. store.ts keeps that message to itself (it never reaches phoneSaid), so this listens on the bridge directly.
type PhoneEvents = { addEventListener?(type: 'message', fn: (e: { data: string }) => void): void };
(window as unknown as { SwitchboardPhone?: PhoneEvents }).SwitchboardPhone?.addEventListener?.('message', (e) => {
  try { if (JSON.parse(e.data)?.op === 'lock') syncSpeaking(true); } catch { /* not ours */ }
});

// ---------- walkie-talkie: the phone app's power button ----------
// Hold to talk, let go to send. Android turns the screen off on a press shorter than its long-press time,
// so only a hold of HOLD_MS or more is sent; a shorter one, or a release before the mic opened, is dropped.
// A release with no press seen (the hold that opened the app) is ignored. Each press has its own number, so
// a mic still opening for an earlier press is shut instead of recording.
const HOLD_MS = 600;
// A press that only locks the phone is over well inside this, so nothing is touched until it has passed: before, every
// lock with the app in front opened the mic and paused their music for about 3 s.
const TAP_MS = 300;
let ptt: { at: number } | null = null;
let pttGen = 0;
const dropHold = () => { pttGen++; armGen++; if (rec?.hold) cancelRecording(); };
phoneSaid.add((m) => {
  if (m?.op !== 'ptt') return;
  if (m.down) {
    if (ptt) return;
    ptt = { at: performance.now() };
    const my = ++pttGen;
    void (async () => {
      await new Promise((f) => setTimeout(f, TAP_MS));
      if (my !== pttGen) return;
      const cur = get().current;
      const sid = cur && cur !== 'fleet' ? cur : 'new';
      if (cur !== sid) select(sid);
      // A mic still opening for an earlier, dropped press is shut as soon as it opens: wait for that first.
      for (let i = 0; i < 40 && (isArming() || rec) && my === pttGen; i++) await new Promise((f) => setTimeout(f, 50));
      if (my !== pttGen) return;
      const ok = await startRecording(sid, false, undefined, true);
      if (my !== pttGen) { if (ok && rec?.hold) cancelRecording(); return; }
      if (ok) toPhone({ op: 'listening' });
    })();
    return;
  }
  if (!ptt) return;
  const held = performance.now() - ptt.at;
  ptt = null;
  if (held >= HOLD_MS && rec?.hold) { pttGen++; stopRecording(); return; }
  if (held >= HOLD_MS) toast('Hold the button until it buzzes, then talk.');
  dropHold();
});
document.addEventListener('visibilitychange', () => { if (document.hidden && (ptt || rec?.hold)) { ptt = null; dropHold(); } });
