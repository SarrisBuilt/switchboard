// Voice: the owner talks to a session from a phone and hears the reply. Speech to text and
// text to speech go through ElevenLabs. The key is read from its file at each call; it never
// reaches a log, a command line or the page.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { parts, setNames, type Boss } from '../web/src/called.ts';
import { config } from './config.ts';
import type { Offered } from './names.ts';

setNames(config.claudeName, config.geminiName, { claude: config.claudeHeard, gemini: config.geminiHeard, codex: config.codexHeard }, config.codexName);

const API = 'https://api.elevenlabs.io/v1';
// Measured 2026-12-03: scribe_v1 wrote a test clip word for word in 0.8 s;
// eleven_v4_turbo starts streaming in about 0.2 s.
const STT_MODEL = 'scribe_v1';
const TTS_MODEL = 'eleven_v4_turbo';

/** The voices offered. The page keeps its pick; the server only accepts these. None is built in: they come from the settings
 * (config.ts claudeVoice, geminiVoice, codexVoice, voices). `model`, `tag` (a spoken-style direction, not read out) and `settings` override how one is made. */
export const VOICES: readonly Offered[] = (() => {
  const own = [[config.claudeVoice, config.claudeName], [config.geminiVoice, config.geminiName], [config.codexVoice, config.codexName]]
    .filter(([id]) => id).map(([id, name]) => config.voices.find((v) => v.id === id) ?? { id, name, note: 'set for this boss' });
  return [...own, ...config.voices].filter((v, i, all) => all.findIndex((x) => x.id === v.id) === i);
})();
/** What a reply is read in when the page picked nothing: '' when no voice is set up. */
export const DEFAULT_VOICE = VOICES[0]?.id ?? '';
/** What a reply in a Gemini-run chat is read in, whatever voice the page has picked. '' = the usual one. */
export const GEMINI_VOICE = config.geminiVoice;
/** The same for a chat Codex runs. */
export const CODEX_VOICE = config.codexVoice;
/** The voice a boss's replies are always read in; '' for one that has none of its own, and for Claude, whose chats take the page's pick. */
export const ownVoice = (b: Boss | null): string => (b === 'gemini' ? GEMINI_VOICE : b === 'codex' ? CODEX_VOICE : '');
export const voiceOf = (v: unknown) => VOICES.find((x) => x.id === v)?.id ?? DEFAULT_VOICE;

/**
 * What a push-to-talk key on the computer (POST /api/voice/route) does with what was said: one part per boss called by name, the same split as
 * the page (web/src/called.ts). `here` = it goes to the chat open on that computer, because the one it is for runs
 * that chat (or no name was said); otherwise it needs a chat of that boss. `who` = who answers it: the boss named, else
 * who runs the open chat, else the master switch. `voice` = what its reply is read in, when not the usual one.
 * `open`: who runs the open chat, null when none is open or the key always starts a new one.
 */
export function spokenPlan(text: string, open: Boss | null, master: Boss): { boss: Boss | null; who: Boss; text: string; here: boolean; voice?: string }[] {
  return parts(text).map((p) => {
    const here = !!open && (!p.boss || p.boss === open);
    const who: Boss = p.boss ?? open ?? master;
    return { boss: p.boss, who, text: p.text, here, ...(ownVoice(who) ? { voice: ownVoice(who) } : {}) };
  });
}

export class VoiceError extends Error {}

function key(): string | null {
  if (!config.voiceKeyFile) return null;
  try {
    const m = fs.readFileSync(config.voiceKeyFile, 'utf8').match(/^\s*ELEVENLABS_API_KEY\s*=\s*["']?([^"'\s]+)/m);
    return m ? m[1] : null;
  } catch { return null; }
}
/** Voice is on with a key and at least one voice to read replies in. */
export const available = () => key() !== null && DEFAULT_VOICE !== '';

const EXT: Record<string, string> = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };

/** What was said in one recording. Empty when nothing was heard. */
export async function transcribe(audio: Buffer, type: string): Promise<string> {
  const k = key();
  if (!k) throw new VoiceError('Voice is not set up on this computer.');
  const base = type.split(';')[0].trim().toLowerCase();
  const form = new FormData();
  form.set('model_id', STT_MODEL);
  form.set('tag_audio_events', 'false');
  form.set('file', new Blob([new Uint8Array(audio)], { type: base || 'audio/webm' }), `speech.${EXT[base] ?? 'webm'}`);
  const r = await fetch(`${API}/speech-to-text`, { method: 'POST', headers: { 'xi-api-key': k }, body: form, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new VoiceError(`Speech to text failed (${r.status}).`);
  const j: any = await r.json();
  return stripFillers(String(j?.text ?? ''));
}

// Hesitation sounds are dropped: um, uh, erm, er, hmm, ah, and stretched
// spellings (umm, uhh, hmmm). Whole words only, with the commas around them ("for, uh, 6:30" -> "for 6:30").
// "mm" and "mhm" stay (millimeters, a spoken yes), and so does an all-caps "ER" (the emergency room).
// A filler standing as its own sentence ("Um! Can you help?") goes with its own punctuation.
// SHORTCUT: "like", "you know" and false starts stay; they are real words too often to strip by pattern.
const WORD = String.raw`(u+m+|u+h+|e+r+m*|h+m+|a+h+)\b`;
const LONE = new RegExp(String.raw`(?<=^\s*|[.?!]\s+)${WORD}[,…-]*[.?!]*(?=\s|$)`, 'gi');
const FILLER = new RegExp(String.raw`(?:^|,?\s+|,)${WORD}[,…-]*(?=[\s.?!;]|$)`, 'gi');
const drop = (gap: string) => (m: string, w: string) => (/^E+R+$/.test(w) ? m : gap);
/** The transcript with hesitation sounds removed and its spacing and capital letter put back. */
export function stripFillers(text: string): string {
  const out = text.replace(LONE, drop('')).replace(FILLER, drop(' ')).replace(/^[\s,;.]+/, '')
    .replace(/\s+([,.;?!])/g, '$1').replace(/\s{2,}/g, ' ').trim();
  return /^[a-z]/.test(out) && /^[A-Z]/.test(text.trim()) ? out[0].toUpperCase() + out.slice(1) : out;
}

// Speech waiting for the page's audio element to ask for it: single use, gone after five minutes
// (time for a tap when the browser wanted one before playing), at most a handful.
const TTL = 5 * 60_000;
const MAX_PENDING = 16;
const pending = new Map<string, { text: string; voice: string; at: number }>();
function sweep(now: number) {
  for (const [id, p] of pending) if (now - p.at > TTL) pending.delete(id);
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
}
/** Keep text to be spoken; the page then plays /api/voice/audio/<id>. */
export function queue(text: string, voice: unknown, now = Date.now()): string {
  sweep(now);
  const id = crypto.randomBytes(18).toString('base64url');
  pending.set(id, { text, voice: voiceOf(voice), at: now });
  return id;
}
export function take(id: string, now = Date.now()) {
  const p = pending.get(id);
  pending.delete(id);
  return p && now - p.at <= TTL ? p : null;
}

const SEED = 50515;
/** The text with the style tag ahead of every pair of sentences, so the direction holds to the end. */
export function tagged(text: string, tag: string, every = 2): string {
  const parts = text.match(/[\s\S]+?(?:[.!?]+(?=\s|$)|$)\s*/g)?.map((s) => s.trim()).filter(Boolean) ?? [text];
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += every) out.push(`${tag} ${parts.slice(i, i + every).join(' ')}`);
  return out.join(' ');
}

/** What ElevenLabs is asked for: the text and how this voice reads it. */
export function speechBody(text: string, voice: string) {
  const v = VOICES.find((x) => x.id === voiceOf(voice));
  const model_id = v?.model ?? TTS_MODEL;
  // One tag at the start fades over a reply, and each reply is sampled differently. So the tag leads every
  // pair of sentences, and a fixed seed with stability pinned at Natural (0.5; Robust flattens a voice's
  // intonation) keeps replies alike. A voice's own settings go on top.
  return v?.tag || v?.settings
    ? { text: v.tag ? tagged(text, v.tag) : text, model_id, seed: SEED, voice_settings: { stability: 0.5, ...v.settings } }
    : { text, model_id };
}

/** The spoken audio as a stream (mp3), stopped when `signal` aborts (the page went away). */
export async function speech(text: string, voice: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const k = key();
  if (!k || !DEFAULT_VOICE) throw new VoiceError('Voice is not set up on this computer.');
  const r = await fetch(`${API}/text-to-speech/${voiceOf(voice)}/stream?output_format=mp3_44100_128`, {
    method: 'POST', headers: { 'xi-api-key': k, 'Content-Type': 'application/json' },
    body: JSON.stringify(speechBody(text, voice)), signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (!r.ok || !r.body) throw new VoiceError(`Text to speech failed (${r.status}).`);
  return r.body;
}

const CAP = 700;
export const REST = 'The rest is on screen.';

/**
 * A reply as it should sound: markdown, code, tables and links taken out, one sentence per line
 * kept apart, and cut at a sentence near CAP characters. Replies lead with the bottom line, so
 * the start is what matters.
 */
export function speakable(md: string, cap = CAP): string {
  let t = md.replace(/\r/g, '');
  let code = false;
  t = t.replace(/```[\s\S]*?(```|$)/g, () => { code = true; return '\n'; });
  const lines: string[] = [];
  for (let line of t.split('\n')) {
    line = line.trim();
    if (!line || /^\|/.test(line) || /^[-*_]{3,}$/.test(line)) continue;
    line = line
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, 'the link')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/\*\*|__|~~/g, '')
      .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=\s|[.,;:!?]|$)/g, '$1$2')
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) continue;
    lines.push(/[.!?:;,]$/.test(line) ? line : `${line}.`);
  }
  let out = lines.join(' ');
  if (code) out = `${out} The code is on screen.`.trim();
  if (out.length <= cap) return out;
  const head = out.slice(0, cap);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  const cut = end > cap / 3 ? head.slice(0, end + 1) : `${head.slice(0, head.lastIndexOf(' ')).replace(/[,;:]$/, '')}.`;
  return `${cut} ${REST}`;
}
