// The spoken passcode that opens a locked phone's page for a while ("unlock four two nine one"), and which sign-ins are open
// that way right now. Only a salted scrypt hash is kept, in meta. What was said is never stored, logged or put in an answer.
import crypto from 'node:crypto';
import { nameOf } from '../web/src/called.ts';
import { extractUnlockPhrase } from '../web/src/spoken.ts';
import './voice.ts'; // tells called.ts what the bosses are called
import { meta, tx } from './db.ts';
import { UserError } from './engine.ts';

const KEY = 'voice_passcode', REV_KEY = 'voice_passcode_rev', LOCKOUT_KEY = 'voice_passcode_lockout';
const MIN = 4, MAX = 80, RAW_MAX = 200;
const LOCKOUT_MS = 5 * 60_000;
const AUTH_TRIES = 3; // wrong ones in a row from one sign-in
const ALL_TRIES = 10; // and from all of them together, so that more sign-ins do not mean more guesses
const FORGET_MS = 24 * 3600_000; // a sign-in's few wrong tries, with no lockout, are kept no longer
const MAX_VERIFIES = 2;

const DIGITS: Record<string, string> = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };

/** What counts of a phrase: "Four two, nine one", "42 91" and "4291" are the same. '' for what cannot be one. */
export function normPasscode(raw: string): string {
  if (typeof raw !== 'string' || raw.length > RAW_MAX) return '';
  return raw.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    .replace(/\b[a-z]+\b/g, (w) => (Object.hasOwn(DIGITS, w) ? DIGITS[w] : w))
    .replace(/(?<=\b\d+) (?=\d+\b)/g, '');
}

const hash = (norm: string, salt: Buffer) => new Promise<Buffer>((done, fail) => {
  crypto.scrypt(norm, salt, 32, { N: 16384, r: 8, p: 1 }, (e, key) => (e ? fail(e) : done(key)));
});

type Kept = { salt: string; hash: string; ttlMin: number; setAt: number };
/** A record that cannot be read is no passcode: nothing opens with it. */
function kept(): Kept | null {
  try {
    const k = JSON.parse(meta.get(KEY) ?? 'null');
    return typeof k?.salt === 'string' && /^[0-9a-f]{64}$/.test(k.hash) && Number.isInteger(k.ttlMin) && k.ttlMin >= 1 && k.ttlMin <= 60 ? k : null;
  } catch { return null; }
}
/** One more with every passcode set or cleared, also by the command (scripts/voice-passcode.mjs) and also when there was none to clear. */
export const passcodeRev = (): number => Number(meta.get(REV_KEY)) || 0;
/** `change` and the next revision, together or not at all. Refused when another change came after `since`. */
const revise = (change: () => void, since?: number) => tx(() => {
  const now = passcodeRev();
  if (since !== undefined && now !== since) throw new UserError('The passcode was changed meanwhile. Try again.');
  change();
  meta.set(REV_KEY, String(now + 1));
});

export function status(): { configured: boolean; ttlMin: number } {
  const k = kept();
  return { configured: !!k, ttlMin: k?.ttlMin ?? 10 };
}

/** `still`: throws when whoever asked may not any more. Asked again after the hashing, right before anything is written. */
export async function setPasscode(raw: string, ttlMin = 10, still?: () => void): Promise<void> {
  const norm = normPasscode(raw);
  if (norm.length < MIN || norm.length > MAX) throw new UserError(`Use a passcode of ${MIN} to ${MAX} letters or numbers.`);
  // It has to come out of "unlock ..." as it went in: the page leaves some words out there.
  if (normPasscode(extractUnlockPhrase(`unlock ${raw}`) ?? '') !== norm) throw new UserError(`Choose a passcode that does not start with ${nameOf('claude')}, ${nameOf('gemini')}, phone, chat, or please, or end with please.`);
  if (!Number.isInteger(ttlMin) || ttlMin < 1 || ttlMin > 60) throw new UserError('The unlock lasts 1 to 60 minutes.');
  const since = passcodeRev(), salt = crypto.randomBytes(16);
  const key = await hash(norm, salt);
  still?.();
  revise(() => meta.set(KEY, JSON.stringify({ salt: salt.toString('hex'), hash: key.toString('hex'), ttlMin, setAt: Date.now() } satisfies Kept)), since);
}
export function clearPasscode(): void { revise(() => meta.remove(KEY)); }

// ---- wrong tries, kept in the database so a restart forgives none ----
type Tries = { n: number; until: number; at: number };
type Lockout = { all: Tries; auth: Record<string, Tries> };
const none = (): Tries => ({ n: 0, until: 0, at: 0 });
function loadLockout(now: number): Lockout {
  let l: any = null;
  try { l = JSON.parse(meta.get(LOCKOUT_KEY) ?? 'null'); } catch { /* unreadable: as if none */ }
  const live = (t: any): t is Tries => Number.isInteger(t?.n) && Number.isFinite(t.until) && Number.isFinite(t.at) && (t.until ? t.until > now : now - t.at < FORGET_MS);
  return { all: live(l?.all) ? l.all : none(), auth: Object.fromEntries(Object.entries(l?.auth ?? {}).filter((e): e is [string, Tries] => live(e[1]))) };
}
const saveLockout = (l: Lockout) => { if (l.all.n || Object.keys(l.auth).length) meta.set(LOCKOUT_KEY, JSON.stringify(l)); else meta.remove(LOCKOUT_KEY); };
function wrong(authId: string, now: number) {
  const l = loadLockout(now);
  const more = (t: Tries, limit: number): Tries => ({ n: t.n + 1, until: t.n + 1 >= limit ? now + LOCKOUT_MS : 0, at: now });
  l.auth[authId] = more(l.auth[authId] ?? none(), AUTH_TRIES);
  l.all = more(l.all, ALL_TRIES);
  saveLockout(l);
}
function right(authId: string, now: number) {
  const l = loadLockout(now);
  delete l.auth[authId];
  l.all = none();
  saveLockout(l);
}

/** Until when this sign-in is shut out, by its own wrong tries or by everyone's; 0 when it is not. */
export const lockedUntil = (authId: string, now = Date.now(), l = loadLockout(now)): number => Math.max(l.all.until, l.auth[authId]?.until ?? 0);

export type Verdict = { ok: true; ttlMin: number } | { ok: false; reason: 'unconfigured' | 'locked_out' | 'invalid' | 'busy'; retryAfterSec?: number };
const inFlight: string[] = []; // the sign-in of each try being hashed

export async function verifyPasscode(raw: string, authId: string, now = Date.now()): Promise<Verdict> {
  const rev = passcodeRev(), k = kept();
  if (!k) return { ok: false, reason: 'unconfigured' };
  const l = loadLockout(now), until = lockedUntil(authId, now, l);
  if (until) return { ok: false, reason: 'locked_out', retryAfterSec: Math.ceil((until - now) / 1000) };
  // Those under way count as wrong until they are known to be right, so tries side by side never pass a limit.
  if (inFlight.length >= MAX_VERIFIES || l.all.n + inFlight.length >= ALL_TRIES || (l.auth[authId]?.n ?? 0) + inFlight.filter((a) => a === authId).length >= AUTH_TRIES) return { ok: false, reason: 'busy' };
  const norm = normPasscode(raw);
  if (norm.length < MIN || norm.length > MAX) { wrong(authId, now); return { ok: false, reason: 'invalid' }; }
  inFlight.push(authId);
  try {
    const ok = crypto.timingSafeEqual(await hash(norm, Buffer.from(k.salt, 'hex')), Buffer.from(k.hash, 'hex'));
    if (passcodeRev() !== rev) return { ok: false, reason: 'invalid' }; // changed or cleared meanwhile: the old one opens nothing
    if (!ok) { wrong(authId, now); return { ok: false, reason: 'invalid' }; }
    right(authId, now);
    return { ok: true, ttlMin: k.ttlMin };
  } finally { inFlight.splice(inFlight.indexOf(authId), 1); }
}

/** The sign-ins whose locked phone is open by voice, each until its time is up. In memory only: a restart ends them all. */
export class VoiceElevation {
  private map = new Map<string, { gen: number; until: number; timer: NodeJS.Timeout }>();
  private gen = 0;
  /** Opens, or opens anew for the full time. `onExpire` is called once that time is up, not when it is revoked or renewed. Returns the end. */
  grant(authId: string, ttlMs: number, onExpire: (authId: string) => void): number {
    this.revoke(authId);
    const gen = ++this.gen, until = Date.now() + ttlMs;
    const timer = setTimeout(() => {
      if (this.map.get(authId)?.gen !== gen) return;
      this.map.delete(authId);
      onExpire(authId);
    }, ttlMs).unref();
    this.map.set(authId, { gen, until, timer });
    return until;
  }
  until(authId: string | undefined, now = Date.now()): number | null {
    const e = authId === undefined ? undefined : this.map.get(authId);
    return e && e.until > now ? e.until : null; // by the clock too: a timer can be late
  }
  /** Which grant has it open now; null when none has. Work begun under one is not carried on under another. */
  currentGen(authId: string, now = Date.now()): number | null { return this.isActive(authId, now) ? this.map.get(authId)!.gen : null; }
  isActive(authId: string | undefined, now = Date.now()): boolean { return this.until(authId, now) !== null; }
  revoke(authId: string): boolean {
    clearTimeout(this.map.get(authId)?.timer);
    return this.map.delete(authId);
  }
  revokeAll(): string[] {
    const ids = [...this.map.keys()];
    for (const id of ids) this.revoke(id);
    return ids;
  }
  dispose(): void { this.revokeAll(); }
}
