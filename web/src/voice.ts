// Voice: talk to a session and hear its reply. Tap the mic and speak; it stops by itself after a
// pause (or tap again). What was said goes out as a message, and when the turn that answers it
// ends, its final words are read aloud. One recording or one reply at a time; the owner's own
// voice always wins over a reply being read.
import { useSyncExternalStore } from 'react';
import { get, heard, phoneSaid, routeFromHash, select, sendMessage, setDraft, toPhone, inPhoneApp, toast, voiceLock, voiceUnlock, cancelPasscodePrompt } from './store';
import { BOSSES, called, chatBoss, elsewhere, nameOf, parts, type Boss } from './called';
import { arming } from './arming';
import { said, barePasscode, extractUnlockPhrase, hidesUnlock, isExitPhrase, isLockPhrase, isUnlockAttempt, MUTE_SAID, DROP_SAID } from './spoken';

export type Phase = 'off' | 'idle' | 'recording' | 'sending' | 'speaking' | 'blocked';
export type Voice = { id: string; name: string; note: string };
/** A spoken message whose answer has not come: where it went, whose it is, what was said. */
type Wait = { sid: string; boss: Boss; at: number; heard: string };
type VoiceState = {
  phase: Phase; level: number; waiting: boolean; voices: Voice[]; voice: string; keep: boolean; muted: boolean;
  // Only for the status line on screen (SessionView.tsx VoiceLine); nothing here acts on them. Worked out in lineFields().
  arming: boolean; // the mic is opening
  waits: readonly Wait[]; // the spoken messages still waited on, oldest first, each with its own words
  fetchingWho: Boss | null; // whose reply is being turned into sound
  speakingWho: Boss | null; // whose reply is playing, or waits for a tap to play
};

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
const NOTE = '\n\n(Sent by voice. The first lines of your reply are read aloud.)';
const SAMPLE = 'Hello. This is how I sound when I read your replies.';

let vs: VoiceState = { phase: 'off', level: 0, waiting: false, voices: [], voice: localStorage.getItem('sb.voice') ?? '', keep: localStorage.getItem('sb.keepTalking') === '1', muted: false,
  arming: false, waits: [], fetchingWho: null, speakingWho: null };
const subs = new Set<() => void>();
// In the phone app, other sound on the phone pauses while the owner talks and while a reply is read, and comes back
// while the boss thinks. Outside the app toPhone does nothing.
// Quiet from the press itself (arming), so the music is paused before the mic opens and the headset switches to call mode.
let quiet = false;
// The app lets go after 3 min unless told again: renew while held, so a page that dies never leaves music paused.
setInterval(() => { if (quiet) toPhone({ op: 'quiet', on: true }); }, 60_000);
// The closing sound is playing: the mic it follows is still held, and so is the music. Called, it lets go of both.
let closing: (() => void) | null = null;
const syncQuiet = () => {
  const q = closing !== null || isArming() || vs.phase === 'recording' || vs.phase === 'speaking';
  if (q !== quiet) { quiet = q; toPhone({ op: 'quiet', on: q }); }
};
// The app is told while a reply is read or fetched: only then do 2 headset taps hush it instead of skipping the song.
let speakingOut = false;
const syncSpeaking = (force = false) => {
  const s = vs.phase === 'speaking' || vs.phase === 'blocked' || isFetching();
  if (force || s !== speakingOut) { speakingOut = s; toPhone({ op: 'speaking', on: s }); }
};
// And while the mic is opening, on, or its words are being written down: only outside that (and a reply) do 2 taps leave the app (0.34).
let listeningOut = false;
const syncListening = (force = false) => {
  const l = !!rec || isArming() || vs.phase === 'recording' || vs.phase === 'sending';
  if (force || l !== listeningOut) { listeningOut = l; toPhone({ op: 'listeningState', on: l }); }
};
type LineField = 'arming' | 'waits' | 'fetchingWho' | 'speakingWho';
const setV = (p: Partial<Omit<VoiceState, LineField>>) => {
  vs = { ...vs, ...p };
  syncQuiet();
  syncListening();
  syncSpeaking();
  ping();
};
/** The status line's fields, read off what is really going on each time anyone is told of a change, so no way out can leave one behind. */
const lineFields = (): Pick<VoiceState, LineField> => {
  const waits = [...live().values()];
  return {
    arming: isArming(),
    waits: waits.length === vs.waits.length && waits.every((w, i) => w === vs.waits[i]) ? vs.waits : waits, // the same list while nothing changed: no redraw
    fetchingWho: [...activeFetches.values()].at(-1) ?? null,
    speakingWho: vs.phase === 'speaking' || vs.phase === 'blocked' ? playingWho : null,
  };
};
/** Recording, sending, fetching or reading a reply, or waiting on a spoken message's answer: a reload now would cut it off. */
export function isVoiceActive(): boolean {
  return isArming() || isFetching() || live().size > 0 || vs.phase === 'recording' || vs.phase === 'sending' || vs.phase === 'speaking' || vs.phase === 'blocked';
}
/** Called whenever voice state may have changed (the page's reload check listens). */
export function onVoiceChange(fn: () => void): () => void { subs.add(fn); return () => { subs.delete(fn); }; }
const ping = () => {
  const f = lineFields();
  if ((Object.keys(f) as LineField[]).some((k) => f[k] !== vs[k])) vs = { ...vs, ...f };
  for (const fn of subs) fn();
};
export function useVoice<T>(sel: (v: VoiceState) => T): T {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => sel(vs));
}

// Messages sent by voice whose turn has not ended yet: uuid -> session. A turn missed while the
// page was disconnected would leave one forever, so they expire.
const WAIT_MS = 30 * 60_000;
const waitingFor = new Map<string, Wait>();
const live = () => {
  const now = Date.now();
  let gone = false;
  for (const [u, w] of waitingFor) if (now - w.at > WAIT_MS) { waitingFor.delete(u); gone = true; }
  if (gone) queueMicrotask(ping); // after the caller's read, so a listener never runs inside it
  return waitingFor;
};
/** `words`: what was said, for the status line. They live and go with this entry, so words never sent are never shown. */
const wait = (uuid: string, sid: string, boss: Boss, words: string) => {
  waitingFor.set(uuid, { sid, boss, at: Date.now(), heard: words });
  setTimeout(live, WAIT_MS + 1000); // an answer that never came leaves the line by itself
  ping();
};
const unwait = (uuid: string) => { if (waitingFor.delete(uuid)) ping(); };
// Bumped by every new reply, by Stop and by the mic: a reply still being fetched checks it after
// each wait, so it can never start over the owner's voice or after they stopped it.
let gen = 0;
// Between the tap and the microphone opening (a permission prompt can take a while), per attempt (arming.ts).
const opening = arming(() => { syncQuiet(); syncListening(); ping(); });
const isArming = () => opening.active();
// Keep talking: the chat whose reply is playing right now (null for a sample).
let playingSid: string | null = null;
// The chats whose replies have been read aloud since the mic last opened.
const read = new Set<string>();
// The reply playing now, by speech id: the server is told when it ends, so whatever waits for the last
// word goes then (server/afterspeech.ts). Stopped, failed or replaced counts as ended: nothing is being said any more.
let playingId: string | null = null;
let playingWho: Boss | null = null; // whose reply that is
function spoken() {
  const id = playingId;
  playingId = null;
  playingWho = null;
  if (id) ended(id);
}
function ended(id: string) {
  void fetch('/api/voice/ended', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }), keepalive: true }).catch(() => {});
}
// The replies being fetched that may still be read, by gen (a reply ending while another is on its way opens nothing).
// Stop and the mic empty it at once, though the request itself runs on to its end.
const activeFetches = new Map<number, Boss>();
const isFetching = () => activeFetches.size > 0;
// Bumped by Mute: a mic still opening checks it after each wait.
let armGen = 0;
// A mic asked for but not recording yet (the permission, or its sound context waking, may take long or never come): called, it is given up at once.
let abortArm: (() => void) | null = null;
// Bumped each time they leave (exitApp): a sound still due from before then is not made over their music.
let exitGen = 0;
// Unmute tapped while a muted mic was still opening or closing, or its words were being written down: the chat to listen to after that.
let resumeSid: string | null = null;
// Bumped by every new recording and every Mute: a resume() still waiting for its low note to end is for the Unmute before it, and does nothing.
let resumeGen = 0;
// Bumped by every Mute: finish() compares it across the trip to text, when there is no recorder left to cancel.
let muteGen = 0;
// Bumped by 3 headset taps, which throw away words still being written down: finish() then drops them without a word.
let dropGen = 0;
// The trip to text under way, so those taps can end it at once.
let transcribeAbort: AbortController | null = null;
// The prompt whose passcode is being written down there; null for any other words.
let transcribingPromptId: string | null = null;
/** Throws away the words being written down and frees the mic at once, without waiting for the server. */
function dropSending() {
  dropGen++;
  transcribeAbort?.abort();
  transcribeAbort = null;
  transcribingPromptId = null;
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
// ---------- the passcode a chat asked for ----------
/** What a recording was opened to hear: the passcode for this prompt. Its words go to the server alone, whatever becomes of the prompt meanwhile. */
type Capture = { id: string; sid: string; expiresAt: number };
const promptNow = (): Capture | null => {
  const p = get().passcodePrompt;
  return p && Date.now() < p.expiresAt ? { id: p.id, sid: p.sid, expiresAt: p.expiresAt } : null;
};
// The prompt the mic has nothing more to do for by itself: it opened for it once, they shut one they had opened for it, or they hushed or stopped the reply that asks. Then only a tap, or a wrong try, opens it.
let promptedAutoId: string | null = null;
const stayShut = () => { promptedAutoId = promptNow()?.id ?? promptedAutoId; };
// The prompt the mic now opening is for; null for any other recording.
let armingPromptId: string | null = null;
/** Opens the mic for the passcode, also with keep talking off, once the reply that asks for it has been read (or there is none to read). */
function maybeCapturePasscode() {
  const p = promptNow();
  if (!p || p.id === promptedAutoId || vs.muted || rec || isArming() || isFetching() || vs.phase !== 'idle') return;
  // The reply that asks them is still on its way, or its chat is still at work.
  if ([...live().values()].some((w) => w.sid === p.sid) || get().sessions[p.sid]?.status === 'busy') return;
  promptedAutoId = p.id;
  void startRecording(p.sid, true);
}
/**
 * A chat asks for the passcode while the mic opens, records or has words written down for something else: that ends here, unsent.
 * They may be saying the passcode into it by now, and it must not become a message. The mic then opens anew, for the passcode.
 */
function makeWay(id: string) {
  const opens = isArming() && armingPromptId !== id, taken = !!rec && rec.passcodeCapture?.id !== id;
  const writing = (transcribeAbort !== null || vs.phase === 'sending') && transcribingPromptId !== id;
  if (ptt && (opens || (taken && rec!.hold))) { ptt = null; pttGen++; } // letting go of the power button must not shut the new one
  if (opens) { armGen++; abortArm?.(); }
  if (taken) cancelRecording();
  if (writing) dropSending();
  if (taken || writing) toast('Not sent: say your passcode first.');
}
/** They have gone on to something else: nothing is asked for any more. */
function dropPrompt() {
  promptedAutoId = null;
  const p = get().passcodePrompt;
  if (p) void cancelPasscodePrompt(p.id);
}

const resume = () => {
  if (rec || isArming() || vs.phase === 'sending') return; // a newer recording is under way: the Unmute is left for its end
  const sid = resumeSid;
  resumeSid = null;
  if (sid && vs.keep && !vs.muted && vs.phase === 'idle' && !live().size && !isFetching() && get().current === sid) void startRecording(sid, true);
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
  resumeGen++;
  resumeSid = null;
  pendingNewChat = false;
  abortArm?.();
  setV({ muted: true });
  cancelRecording();
}
/**
 * Leaves the voice page: nothing is read, recorded or sent any more, and the mic stays shut until a
 * tap. An answer still on its way is not called off, but it only goes on screen, never over their music. `spokenExit`: they
 * said so ("I'm done"), so the app is told to go; otherwise it is the app that says it goes (2 earbud taps with nothing going on).
 */
export function exitApp(spokenExit = false) {
  ignoreTapUntil = Math.max(ignoreTapUntil, performance.now() + 1500); // the music coming back may send a play key
  exitGen++;
  ptt = null; // a power button pressed just now opens nothing once its short wait is over
  pttGen++;
  waitingFor.clear();
  setV({ waiting: false });
  mute();
  dropPrompt();
  dropSending();
  silence();
  syncListening(true); // the app took both for off as it went: tell it how things stand
  syncSpeaking(true);
  if (spokenExit && inPhoneApp) toPhone({ op: 'exit' });
}
/** Back on: listen now when nothing is on its way, else once the reply has been read. */
export function unmute(sid: string) {
  setV({ muted: false });
  if (rec || isArming() || vs.phase === 'sending') resumeSid = sid; // still closing, or its words are being written down
  else if (vs.phase === 'idle' && !live().size && !isFetching()) void startRecording(sid);
  else overReply();
}
/** Words that could not be sent: added to that chat's message box, never over what is there. New has a box of its own on a locked
 *  phone (SessionView.tsx NewSession): only words also begun there (`locked`) go in it. */
function keep(sid: string, text: string, locked: boolean) {
  const box = sid === 'new' && locked && get().phoneLocked ? 'new-locked' : sid;
  const cur = get().drafts[box];
  setDraft(box, { text: cur?.text.trim() ? `${cur.text.trimEnd()}\n${text}` : text, images: cur?.images ?? [], files: cur?.files ?? [] });
}
const audio = new Audio();
audio.preload = 'none';
const rest = () => setV({ phase: rec ? 'recording' : 'idle', waiting: live().size > 0 });
/** A reply has been read, or could not be. Not when they hushed it: then the mic stays shut. */
const after = () => { rest(); maybeCapturePasscode(); };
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
      if (performance.now() < ignoreTapUntil || performance.now() - micShutAt < 1000) return; // the music or the headset, not a tap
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
type Rec = { mr: MediaRecorder; stream: MediaStream; ctx: AudioContext; chunks: Blob[]; sid: string; cancelled: boolean; timer: number; auto: boolean; hold: boolean;
  startedLocked: boolean; // the phone was locked, or open by the passcode, when they began
  pageLocked: boolean; // locked, and not open by the passcode either
  passcodeCapture: Capture | null };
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
  resumeGen++;
  resumeSid = null;
  // As things stand on the press: what they say is judged by this, also when the phone unlocks or the prompt goes while they speak.
  const from = { startedLocked: get().phoneLocked || !!get().voiceUntil, pageLocked: get().phoneLocked, passcodeCapture: promptNow() };
  armingPromptId = from.passcodeCapture?.id ?? null;
  // Arming from the press until the phase is 'recording' (no idle moment between); only this attempt's mark is cleared,
  // on every way out, a throw included, so a replacement started by resume() keeps its own.
  return opening.run(myArm, (release) => openMic(sid, auto, open, hold, drop, myArm, release, from));
}

async function openMic(sid: string, auto: boolean, open: Open | undefined, hold: boolean, drop: () => void, myArm: number, release: () => void, from: Pick<Rec, 'startedLocked' | 'pageLocked' | 'passcodeCapture'>): Promise<boolean> {
  closing?.(); // the last mic, still held for its closing sound; arming already keeps the music quiet
  silence();
  syncQuiet();
  // Inside the tap: lets this page play the reply later without another tap (needed on iOS),
  // and starts the context that hears the pauses (one made after a wait may stay suspended).
  // Not in the phone app: it plays without a tap, and the silence would duck the music just paused.
  if (!inPhoneApp) { audio.src = '/silence.mp3'; audio.play().catch(() => {}); }
  const ctx = open?.ctx ?? new AudioContext();
  void ctx.resume().catch(() => {});
  let stream = open?.stream;
  // Mute and leaving wait for neither the mic nor the sound context: they give up this attempt right away.
  let aborted = false;
  const gaveUp = new Promise<void>((f) => {
    abortArm = () => {
      abortArm = null;
      aborted = true;
      if (open) drop();
      stream?.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => {});
      release();
      f();
    };
  });
  try {
    stream ??= await navigator.mediaDevices.getUserMedia(MIC);
  } catch (e: any) {
    if (aborted) return false;
    abortArm = null;
    release();
    void ctx.close().catch(() => {});
    toast(e?.name === 'NotAllowedError' ? 'The microphone is blocked for this app. Allow it in the browser’s site settings.' : `Microphone: ${e?.message ?? e}`, { level: 'error' });
    launchPendingNewChat();
    return false;
  }
  if (aborted) { stream.getTracks().forEach((t) => t.stop()); return false; } // it came too late; a newer attempt may be under way by now
  if (myArm === armGen) await Promise.race([ctx.resume().catch(() => {}), gaveUp]);
  if (aborted) return false;
  abortArm = null;
  // Muted, or (opened by itself) keep talking turned off or another chat opened, while it was opening. For the passcode neither matters, only that it is still asked for.
  const { passcodeCapture } = from;
  if (myArm !== armGen || rec || (auto && (vs.muted || (passcodeCapture ? promptNow()?.id !== passcodeCapture.id : !vs.keep || get().current !== sid)))) {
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
  const r: Rec = { mr, stream, ctx, chunks: open?.chunks ?? [], sid, cancelled: false, timer: 0, auto, hold, ...from };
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
  // In the app a short sound says the mic is hot, also while the power button is held (beside its buzz). Until it has died away nothing counts, as speech or as quiet: the mic hears it too.
  let cueIgnoreUntil = 0;
  if (inPhoneApp) setTimeout(() => {
    if (rec !== r || mr.state !== 'recording') return;
    const deaf = () => { cueIgnoreUntil = performance.now() + 260; };
    deaf();
    void earCue('hot').then((played) => { if (played) deaf(); }); // from when it really starts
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
  closing?.();
  if (!rec) return;
  rec.cancelled = true;
  if (rec.passcodeCapture) promptedAutoId = rec.passcodeCapture.id; // it does not open again by itself for that one; another prompt is another time
  stopRecording();
  if (why) toast(why);
}

// Letting go of the mic takes a headset out of call mode, which cuts off whatever plays, and lets the music back in. So the
// closing sound (0.2 s) goes first. Nothing waits for this: the words are on their way to text meanwhile.
const CLOSING_MS = 240;
const CLOSING_WAKE_MS = 300; // how long the sound may take to start: past it the mic is let go of in silence
function releaseMic(r: Rec) {
  micShutAt = performance.now(); // a headset may send a play key now
  r.stream.getTracks().forEach((t) => t.stop());
  void r.ctx.close().catch(() => {});
}
function closeWithCue(r: Rec) {
  let timer = 0;
  const off = new AbortController(); // let go of early: a sound that has not started by then never does
  const done = () => { if (closing !== done) return; clearTimeout(timer); off.abort(); closing = null; releaseMic(r); syncQuiet(); };
  closing = done;
  void earCue('closed', CLOSING_WAKE_MS, off.signal).then((playing) => {
    if (closing !== done) return;
    if (playing) timer = window.setTimeout(done, CLOSING_MS); else done();
  });
}

let micShutAt = -Infinity;
// Until then a play key is the music coming back, not a tap.
let ignoreTapUntil = 0;
/** The words are written down and go nowhere. A reply that has started meanwhile goes on, and so does the writing down of a newer recording (`own`: this one's trip, when it is not marked as over yet). */
const written = (own?: AbortController) => { if (vs.phase === 'sending' && (!transcribeAbort || transcribeAbort === own)) setV({ phase: 'idle' }); };
/** An Unmute pressed while they were written down opens the mic, once the low note is over. */
const resumeAfterChime = () => { const my = resumeGen; if (resumeSid) void chimed().then(() => { if (my === resumeGen) resume(); }); };
async function finish(r: Rec) {
  micShutAt = performance.now();
  clearTimeout(r.timer);
  if (rec === r) rec = null;
  const myMute = muteGen, myDrop = dropGen;
  if (r.cancelled || !r.chunks.length) { releaseMic(r); setV({ phase: 'idle', level: 0 }); resume(); launchPendingNewChat(); maybeCapturePasscode(); return; }
  closeWithCue(r); // before the phase changes, so the music stays quiet under it
  setV({ phase: 'sending', level: 0 });
  const blob = new Blob(r.chunks, { type: r.mr.mimeType || 'audio/webm' });
  let text = '';
  const ac = new AbortController();
  transcribeAbort = ac;
  transcribingPromptId = r.passcodeCapture?.id ?? null;
  try {
    const res = await fetch('/api/voice/transcribe', { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob, signal: ac.signal });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
    text = String(j.text ?? '').trim();
  } catch (e: any) {
    if (dropGen !== myDrop) return; // see below
    toast(`Could not turn that into text: ${e.message}`, { level: 'error' });
    written(ac);
    chime(false);
    resumeAfterChime();
    return;
  } finally { if (transcribeAbort === ac) { transcribeAbort = null; transcribingPromptId = null; } }
  // Dropped by earbud taps meanwhile: no draft, no message, no sound. The phase is not ours any more either: a new
  // recording may be running already.
  if (dropGen !== myDrop) return;
  if (!text) { toast('I did not catch any words, so nothing was sent.'); written(); chime(false); resumeAfterChime(); return; }
  if (r.passcodeCapture) return finishPasscode(r.passcodeCapture, text, muteGen !== myMute);
  // The passcode, or something like it, goes to the server alone and only when it is all they said, on a phone that was locked at
  // any point since they began. Before anything below, since that may keep their words as a draft, show them or send them.
  if ((r.startedLocked || get().phoneLocked || !!get().voiceUntil) && hidesUnlock(text)) {
    if (isUnlockAttempt(text) && parts(text).length === 1) return unlockByVoice(r.sid, extractUnlockPhrase(text), muteGen !== myMute);
    written();
    toast('Say your unlock passcode by itself.');
    chime(false);
    resumeAfterChime();
    return;
  }
  if (get().voiceUntil && isLockPhrase(text)) {
    setV({ phase: 'idle' });
    if (await voiceLock()) toast('Locked.');
    chime(false);
    resumeAfterChime();
    return;
  }
  const cmd = said(text);
  if (MUTE_SAID.test(cmd)) {
    setV({ phase: 'idle' });
    mute();
    toast('Muted. Tap Unmute or the mic to talk again.');
    void speak('Okay, I stopped listening.');
    return;
  }
  if (isExitPhrase(text)) {
    exitApp(true);
    if (!inPhoneApp) toast('Stopped listening. Tap the mic to talk again.');
    return;
  }
  if (DROP_SAID.test(cmd)) {
    setV({ phase: 'idle' });
    if (vs.keep && !vs.muted && get().current === r.sid && !live().size && !isFetching()) void startRecording(r.sid, true);
    return;
  }
  if (muteGen !== myMute) {
    // Mute pressed while it was being written down: Mute means nothing is sent.
    keep(r.sid, text, r.pageLocked);
    toast('Not sent: you pressed Mute. The words are in the message box.');
    written();
    resume(); // Unmute since then
    return;
  }
  const st = get();
  if (st.current !== r.sid) {
    // Moved to another chat while it was being written down: never send it somewhere else.
    keep(r.sid, text, r.pageLocked);
    toast('Not sent: you opened another chat. The words are in the message box of the one you spoke to.');
    setV({ phase: 'idle' });
    return;
  }
  const here: Boss = r.sid === 'new' ? st.boss : bossOf(r.sid);
  // The chat of that boss they last spoke to here, while it is still that boss's and still there.
  const known = (b: Boss) => {
    const last = lastBy[b], was = last ? st.sessions[last] : null;
    if (!was || was.archived || chatBoss(was) !== b) return null;
    return last!;
  };
  // Two or all three called in one breath ("Claude, fix the build, and Gemini, you check the calendar"): each gets its own part in its own chat,
  // at once. The one who runs the chat spoken to answers here; the others work without the screen moving.
  const both = parts(text);
  if (both.length > 1) {
    setV({ phase: 'idle', waiting: true });
    const myExit = exitGen;
    const sent = await Promise.all(both.map((p) => {
      const boss = p.boss!, mine = boss === here, old = mine ? null : known(boss);
      const to = mine ? (r.sid === 'new' ? st.newId : r.sid) : old ?? crypto.randomUUID();
      const uuid = crypto.randomUUID();
      wait(uuid, to, boss, text);
      lastBy[boss] = to;
      return sendMessage(p.text + NOTE, [], [], uuid, boss, mine ? undefined : to).then((outcome) => {
        if (outcome === 'failed') {
          unwait(uuid);
          // Kept in the message box of the chat it was for; a chat that was never started has none, so the words are shown.
          if (mine || old) keep(mine ? r.sid : to, p.text, r.pageLocked);
          else toast(`Not sent, and no chat was started for it: "${p.text}"`, { level: 'error' });
        }
        return outcome;
      });
    }));
    if (exitGen === myExit) chime(sent.every((o) => o === 'ok') ? true : sent.every((o) => o === 'failed') ? false : 'maybe');
    if (sent.includes('failed')) setV({ waiting: live().size > 0 });
    else toast(`Sent to ${both.map((p) => nameOf(p.boss!)).join(' and to ')}.`);
    return;
  }
  // Called by name ("Gemini, ...", "Claude, ..." or "Codex, ...") in a chat another one runs: it goes to that one's chat instead.
  const want = called(text);
  const dest = elsewhere(want, here, want && known(want)) ?? r.sid;
  if (dest !== r.sid) select(dest);
  const uuid = crypto.randomUUID();
  const to = dest === 'new' ? st.newId : dest;
  // Noted as they speak, not as sends land: who runs the chat this goes to (a new one: the named boss, else the switch).
  const by = dest !== r.sid ? want! : r.sid !== 'new' ? here : want ?? st.boss;
  wait(uuid, to, by, text);
  lastBy[by] = to;
  setV({ phase: 'idle', waiting: true });
  // A new chat for a named boss is made for that boss whatever the master switch says by the time it arrives.
  const myExit = exitGen;
  const outcome = await sendMessage(text + NOTE, [], [], uuid, dest === 'new' && want ? want : undefined);
  if (exitGen === myExit) chime(outcome === 'ok' ? true : outcome === 'failed' ? false : 'maybe');
  if (outcome === 'failed') {
    unwait(uuid);
    keep(dest, text, r.pageLocked);
    setV({ waiting: live().size > 0 });
  }
}

const bossOf = (sid: string): Boss => chatBoss(get().sessions[sid]);
const CHIME_MS = 400; // the "unlocked" sound is over before the mic opens again
const chimed = () => new Promise((f) => setTimeout(f, CHIME_MS));
/** Keep talking: open again after the passcode, for what they say next. */
async function listenOn(sid: string) {
  await chimed();
  if (vs.keep && !vs.muted && vs.phase === 'idle' && !rec && !isArming() && !live().size && !isFetching() && get().current === sid) void startRecording(sid, true);
}
/**
 * What they said when a chat asked for their passcode. It goes to the server and nowhere else, also when it was something else they
 * said or came too late: no draft, no message, no toast, nothing on the stage.
 */
async function finishPasscode(c: Capture, text: string, muted: boolean) {
  written();
  if (muted) { toast('Not unlocked: you pressed Mute.'); resume(); return; }
  const cmd = said(text), mutes = MUTE_SAID.test(cmd);
  if (mutes || DROP_SAID.test(cmd) || isExitPhrase(text)) {
    void cancelPasscodePrompt(c.id);
    chime(false);
    if (mutes) mute();
    toast('Cancelled.');
    return;
  }
  if (promptNow()?.id !== c.id) { toast('Passcode prompt expired. Ask again.'); chime(false); return; }
  /** The mic again, as long as it is still asked for: another try, or "cancel". */
  const again = async () => {
    await chimed();
    if (promptNow()?.id === c.id && !vs.muted && vs.phase === 'idle' && !rec && !isArming() && !isFetching()) void startRecording(c.sid, true);
  };
  const phrase = barePasscode(text);
  if (!phrase) { toast('Say your passcode.'); chime(false); return again(); }
  // Waited for from before it is sent: the answer can be here before the server's word on the passcode.
  const uuid = crypto.randomUUID(), myExit = exitGen;
  wait(uuid, c.sid, bossOf(c.sid), '');
  setV({ waiting: true });
  const res = await voiceUnlock(phrase, c.id, uuid);
  // Said on another page first: that one waits for the answer and reads it out.
  const goesOn = res.ok && (res.resumed || res.resumeUnknown), mine = !res.resumeUuid || res.resumeUuid === uuid;
  if (!goesOn || !mine) { unwait(uuid); setV({ waiting: live().size > 0 }); }
  if (exitGen === myExit) chime(res.ok && res.resumeUnknown ? 'maybe' : res.ok);
  if (res.ok) {
    toast(res.resumed ? 'Unlocked, continuing...' : res.resumeError || (res.resumeUnknown ? 'Unlocked. Delivery not confirmed; check the chat before asking again.' : 'Unlocked.'));
    if (!goesOn) await listenOn(c.sid);
    return;
  }
  toast(res.error || 'Wrong passcode.', { level: 'error' });
  if (!/too many|locked out/i.test(res.error ?? '')) await again();
}
/** `phrase`: what they said after "unlock", null for nothing. It goes to the server and nowhere else: no draft, no message, no toast. */
async function unlockByVoice(sid: string, phrase: string | null, muted: boolean) {
  written();
  if (!get().phoneLocked && !get().voiceUntil) { toast('Already unlocked.'); resume(); return; }
  if (muted) { toast('Not unlocked: you pressed Mute.'); resume(); return; }
  if (!phrase) { toast('Say unlock followed by your passcode.'); chime(false); return; }
  const myExit = exitGen;
  const r = await voiceUnlock(phrase);
  if (exitGen === myExit) chime(r.ok);
  if (!r.ok) { toast(r.error ?? 'That did not unlock it.', { level: 'error' }); return; }
  toast('Unlocked by voice.');
  await listenOn(sid);
}

/**
 * A sound the moment spoken words reach the chat, queued
 * behind a reply or not: two quick rising notes. One low note when they did not go (the reason is on screen). One middle
 * note when the line dropped mid-send and they may have arrived, so a locked phone does not say "failed" and get a repeat.
 */
function chime(sent: boolean | 'maybe') {
  void tones(sent === true ? [880, 1320] : sent === 'maybe' ? [440] : [220], 0.12, 0.3, sent === true ? 0.2 : 0.4);
}
/** Where the mic stands, in their ears: ready to be opened (one soft note, twice), hot (two rising) or closed with something recorded (two falling). */
const CUES: Record<'ready' | 'hot' | 'closed', [notes: number[], gap: number, peak: number, decay: number]> = { ready: [[784, 784], 0.14, 0.16, 0.12], hot: [[660, 880], 0.08, 0.22, 0.14], closed: [[660, 440], 0.08, 0.22, 0.12] };
function earCue(kind: 'ready' | 'hot' | 'closed', wake?: number, off?: AbortSignal) { return tones(...CUES[kind], wake, off); }
/**
 * Notes one after the other, `gap` seconds apart, each fading out over `decay` seconds. True once they have started. A new
 * context is often still waking up, and notes set before it runs are cut short: they wait for it, `wake` ms at most. `off` calls them off while they wait, and so does leaving. Never throws.
 */
async function tones(notes: number[], gap: number, peak: number, decay: number, wake = 1000, off?: AbortSignal): Promise<boolean> {
  const myExit = exitGen;
  try {
    const ctx = new AudioContext();
    const end = () => void ctx.close().catch(() => {});
    const up = ctx.state === 'running' || await Promise.race([ctx.resume().then(() => true, () => false),
      new Promise<boolean>((f) => { setTimeout(() => f(false), wake); off?.addEventListener('abort', () => f(false)); })]);
    if (!up || off?.aborted || exitGen !== myExit) { end(); return false; }
    setTimeout(end, 1000);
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
    return true;
  } catch { return false; } // no sound here: the screen still shows it
}

// ---------- the reply ----------
heard.add((m) => {
  const asker = promptNow()?.sid;
  // What is asked for now, in its own word or with hello, after the line was lost; undefined when this does not say.
  const told = m.t === 'passcodePrompt' ? m.prompt ?? null : m.t === 'hello' ? m.passcodePrompt ?? null : undefined;
  if (told) makeWay(told.id);
  else if (told === null) { if (rec?.passcodeCapture) cancelRecording(); } // called off, or unlocked by hand: what they are saying is for nobody
  else if (m.t === 'turn' && m.stopped && m.id === asker) stayShut();
  // Otherwise only news of the chat that asks. The store takes it in right after this, and a reply to read is on its way by then: looked at once both have happened.
  if (told || (m.id === asker && (m.t === 'turn' || (m.t === 'session' && m.s?.status === 'idle')))) queueMicrotask(maybeCapturePasscode);
  if (m.t === 'turn' && Array.isArray(m.uuids) && m.uuids.some((u: string) => live().has(u))) {
    const w = live().get(m.uuids.find((u: string) => waitingFor.has(u)));
    const sid = w?.sid ?? null, who = w?.boss;
    for (const u of m.uuids) unwait(u);
    setV({ waiting: waitingFor.size > 0 });
    if (m.stopped) return; // they pressed Stop: nothing to read
    say(m.error ? 'That stopped with an error. The details are on screen.' : m.text || 'Done.', m.error ? null : sid, who);
  } else if (m.t === 'interactions' && m.list?.length) {
    const w = [...live().values()].find((x) => x.sid === m.id);
    if (w) say('I have a question for you. It is on screen.', null, w.boss);
  }
});

// Replies wait their turn: a message that called more than one boss brings as many answers, and one must not cut
// off another. Stop and the mic empty the line: what was not read stays on screen.
const line: { text: string; sid: string | null; who?: Boss }[] = [];
function say(text: string, sid: string | null, who?: Boss) {
  if (isFetching() || vs.phase === 'speaking' || vs.phase === 'blocked') line.push({ text, sid, who });
  else void speak(text, sid, who);
}
/** Reads the next waiting reply, if there is one. */
function next(): boolean {
  const l = line.shift();
  if (l) void speak(l.text, l.sid, l.who);
  return !!l;
}
/** A reply that arrived behind one Stop has since thrown away: read it now that nothing else is on its way. */
const drain = () => { if (!rec && !isArming() && !isFetching() && vs.phase !== 'speaking' && vs.phase !== 'blocked') next(); };

/** Whose voice the page's own words are read in (a sample, "I stopped listening"): the one picked, which may be Gemini's or Codex's. */
const pickedWho = (): Boss => { const name = vs.voices.find((v) => v.id === vs.voice)?.name; return BOSSES.find((b) => name === nameOf(b)) ?? 'claude'; };

/** `who`: whose reply it is, for the status line; the voice itself is the server's choice, by `sid`. */
async function speak(text: string, sid: string | null = null, who: Boss = pickedWho()) {
  if (rec || isArming()) return; // they are talking: their words win, the reply stays on screen
  const my = ++gen;
  activeFetches.set(my, who);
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
    playingWho = who;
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
    silence();
    void startRecording(sid, true, { stream: stream!, ctx: ctx!, mr, chunks });
  };
  tick();
}

export function playBlocked() {
  setV({ phase: 'speaking' });
  audio.play().then(overReply, () => { spoken(); toast('Could not play the reply.', { level: 'error' }); if (!next()) after(); });
}

/** Stop, from them: the mic does not open for a passcode the reply was asking for either. */
export function stopSpeaking() { stayShut(); silence(); }
function silence() {
  gen++;
  activeFetches.clear();
  line.length = 0;
  playingSid = null;
  spoken();
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (vs.phase === 'speaking' || vs.phase === 'blocked') rest();
  syncSpeaking(); // stopped while still being fetched: the phase did not change
  ping();
}

/** A few words in the chosen voice, for picking one. */
export const preview = () => { silence(); void speak(SAMPLE); };

/**
 * The phone app (opened at /talk): keep talking on, a new chat, and the mic open.
 * A browser that wants a tap first gets a toast. `ptt`: opened by holding the power button. The mic stays shut, and a
 * soft sound says it can be opened.
 */
export async function talk(ptt = false) {
  if (ptt) setKeep(false); // walkie-talkie: the mic opens only while the power button is held, never by itself
  const until = Date.now() + 10_000, myMute = muteGen;
  const wait = async (ok: () => boolean) => { while (!ok() && Date.now() < until) await new Promise((f) => setTimeout(f, 100)); return ok(); };
  const loaded = await wait(() => get().loaded);
  await wait(() => vs.phase !== 'off');
  if (rec || isArming() || muteGen !== myMute) return; // or they left while it was loading: the mic must not open behind them
  if (location.hash !== '#/' || get().current !== null) return; // they went somewhere else meanwhile
  if (!loaded) { toast('Switchboard is slow to load. Open a chat and tap the mic.'); return; }
  history.replaceState(null, '', '/#/new');
  routeFromHash();
  if (vs.phase === 'off') return;
  if (ptt) { void earCue('ready'); return; }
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
// headset has left call mode, so that mic is given up at once. Already sending: that goes on. Nothing else changes:
// 2 taps during a reply still hush it ('hush' below), and with nothing going on they leave the app ('exit' below).
phoneSaid.add((m) => {
  if (m?.op !== 'cut' || (!rec && !isArming())) return;
  resumeSid = null;
  pendingNewChat = false;
  if (!rec) { stayShut(); armGen++; abortArm?.(); return; }
  if (rec.hold) { ptt = null; pttGen++; rec.hold = false; } // sent already: letting go of the power button or hiding the page later does nothing
  stopRecording();
});

// 2 taps while a reply is read or fetched: it stops, the mic stays shut and the music comes back.
phoneSaid.add((m) => {
  if (m?.op !== 'hush') return;
  ignoreTapUntil = Math.max(ignoreTapUntil, performance.now() + 1500); // the music coming back may send a play key
  stayShut();
  if (vs.phase === 'speaking' || vs.phase === 'blocked' || isFetching()) silence();
  syncSpeaking(true); // the app took "speaking" for off when it passed the taps on: tell it how things stand
});

// 2 taps with nothing going on: the app has gone to the back and the music plays on.
phoneSaid.add((m) => { if (m?.op === 'exit') exitApp(); });

// 3 taps with the app on screen: a clean new chat that listens, keep talking on, without loading the page again.
phoneSaid.add((m) => {
  if (m?.op !== 'newchat') return;
  silence();
  dropPrompt(); // the new chat is for something else
  setKeep(true); // also Unmute
  select('new');
  if (vs.phase === 'off') { pendingNewChat = true; return; } // voice is still loading: load() starts it
  // What was being said goes nowhere, also when a reply had taken over the phase meanwhile.
  if (vs.phase === 'sending' || transcribeAbort !== null) { muteGen++; dropSending(); }
  if (!rec) { armGen++; abortArm?.(); void startRecording('new'); return; } // a mic still opening was for the old chat
  // The new chat listens as soon as that mic has closed.
  pendingNewChat = true;
  resumeSid = null;
  armGen++;
  muteGen++;
  cancelRecording();
});

// The app says 'lock' on every hello, lock? and return to the screen: a good moment to repeat whether a reply is being
// read or the mic is on. store.ts keeps that message to itself (it never reaches phoneSaid), so this listens on the bridge directly.
type PhoneEvents = { addEventListener?(type: 'message', fn: (e: { data: string }) => void): void };
(window as unknown as { SwitchboardPhone?: PhoneEvents }).SwitchboardPhone?.addEventListener?.('message', (e) => {
  try { if (JSON.parse(e.data)?.op === 'lock') { syncListening(true); syncSpeaking(true); } } catch { /* not ours */ }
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
const dropHold = () => { pttGen++; armGen++; abortArm?.(); if (rec?.hold) cancelRecording(); };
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
