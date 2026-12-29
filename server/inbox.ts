// The owner's phone messages, for Claude: an Android app of the owner's own (a WebView of this site with a bridge, see README) reads the phone's message
// alerts (texts, WhatsApp, Instagram, ...) and its page here forwards them; a reply Claude sends
// goes back to that page, and the app answers through the alert's own Reply action, as the owner.
//
// Kept in memory only, never on disk: a daemon restart empties it until the app's page connects
// again, which sends the whole list at once, or until a refresh (POST /api/inbox/refresh) asks for it over the
// background link. A reply goes over that link when the app takes replies there,
// else to the open page. Reading and replying are for this box only (a local command that calls /api/inbox); the
// phone only ever sends its list and the outcome of a reply.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.ts';
import { UserError } from './engine.ts';
import { oneLine } from './context.ts';
import { LockBusy, runForLock, withFileLock, withFlock, type Ran } from './lockfile.ts';

export type Msg = { id: string; app: string; who: string; text: string; at: number; canReply: boolean; cleared: boolean };
export type Outcome = { outcome: 'handed' | 'refused' | 'unknown'; why?: string; app?: string; who?: string; data?: unknown };

const TOKEN = /^[\w-]{1,40}$/;
const MAX_ITEMS = 100;

type Phone = { instance: string; send: (msg: object) => boolean };
/** How long the phone gets to answer over the link: most requests, a reply (the open page's requests too), and a text. A
 *  text is started within 15 s of the 55, gets 35 s from the network, and 5 s are left for the answer's way back. */
const WAITS = { quick: 25_000, wait: 20_000, smsLink: 55_000 };
export const QUICK_WAIT_MS = WAITS.quick, SMS_LINK_WAIT_MS = WAITS.smsLink;
let waits = { ...WAITS };
/** Tests only: shorter waits, until reset(). */
export function setTimeoutsForTest(t: Partial<typeof WAITS>) { waits = { ...waits, ...t }; }

let snap: { phone: string; items: Msg[]; got: number; listening: boolean } | null = null;
let snapRev = 0;  // one more with every list taken
// Each open page inside the app, by its socket. The app's instance id changes when its process
// restarts, and with it every message id, so a reply only ever goes to the page whose list it was.
const phones = new Map<object, Phone>();
const waiting = new Map<string, (r: Outcome) => void>();

/** One message as the phone sent it, checked; null = unusable. */
function clean(it: any): Msg | null {
  const id = String(it?.id ?? '');
  const at = Number(it?.at);
  if (!TOKEN.test(id) || !Number.isFinite(at)) return null;
  return {
    id, at,
    app: oneLine(it.app, 40) || '?', who: oneLine(it.who, 120) || '(no name)',
    text: String(it.text ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, ' ').slice(0, 2000),
    canReply: it.canReply === true, cleared: it.cleared === true,
  };
}

/** The phone's whole list, checked, in place of the last one. Throws, and keeps the last one, when it names no phone. */
function applySnap(m: any, now = Date.now()) {
  const phone = String(m?.phone ?? '');
  if (!TOKEN.test(phone)) throw new UserError('Bad phone id');
  const items = (Array.isArray(m?.items) ? m.items : []).slice(0, MAX_ITEMS).map(clean).filter(Boolean) as Msg[];
  snap = { phone, items, got: now, listening: m?.listening !== false };
  snapRev++;
  return snap;
}

/** The page inside the app sent the phone's whole list (on connect and on every change). */
export function fromPhone(socket: object, send: (msg: object) => boolean, m: any, now = Date.now()) {
  const s = applySnap(m, now);
  phones.set(socket, { instance: s.phone, send });
  return { n: s.items.length };
}

/** The page reports how a reply went: null = handed to the app, else why not. */
export function result(m: any) {
  const op = String(m?.op ?? '');
  const done = waiting.get(op);
  if (!done) return;
  waiting.delete(op);
  // `unknown` from the phone: part of it may have gone out (a long text split in parts, one part failed).
  done(m?.err == null ? { outcome: 'handed', ...(m?.data === undefined ? {} : { data: m.data }) }
    : { outcome: m?.unknown === true ? 'unknown' : 'refused', why: oneLine(m.err, 600) });  // room for ten app names (openApp)
}

export function gone(socket: object) { phones.delete(socket); }

const phoneFor = (instance: string) => {
  let last: Phone | null = null;  // the newest page of that app, should two be open
  for (const p of phones.values()) if (p.instance === instance) last = p;
  return last;
};

// The ids Claude sees name the app's process too ("<instance>.<id>"): the app numbers its messages
// from 1 again when it restarts, so a bare "m1" approved before a restart could mean someone else after it.
const qualify = (m: Msg) => ({ ...m, id: `${snap!.phone}.${m.id}` });

const pageOpen = () => !!snap && !!phoneFor(snap.phone);

/** The phone's list as last heard, and how it can be reached now. */
export function list(now = Date.now()) {
  return {
    got: snap?.got ?? null, ageSec: snap ? Math.round((now - snap.got) / 1000) : null,
    connected: pageOpen(), link: linkUp(now), linkCaps: linkUp(now) ? [...linkCaps] : [], listening: snap?.listening ?? null, items: snap ? snap.items.map(qualify) : [],
  };
}

export type Refreshed = ReturnType<typeof list> & { refreshed: boolean; refreshError?: string };
let refreshInFlight: Promise<Refreshed> | null = null;

/** What POST /api/inbox/refresh gives: an open page keeps the list current; with the app closed it is asked for over the
 *  link, once for everyone who asks meanwhile. */
export async function refreshMessages(now = Date.now()): Promise<Refreshed> {
  if (pageOpen() || !linkSupports('messages', now)) return { ...list(now), refreshed: false };
  if (refreshInFlight) return refreshInFlight;
  const mine = refreshInFlight = refreshOverLink();
  try { return await mine; } finally { if (refreshInFlight === mine) refreshInFlight = null; }
}

async function refreshOverLink(): Promise<Refreshed> {
  const revBefore = snapRev;
  const r = await linkAsk('messages', {}, waits.quick, LINK_LATE);
  // The app was opened meanwhile (it may be closed again): the list its page sent is the newer one.
  if (pageOpen() || snapRev !== revBefore) return { ...list(), refreshed: false };
  if (r.outcome !== 'handed') return { ...list(), refreshed: false, refreshError: r.why || 'No answer from the phone.' };
  try {
    if (!Array.isArray((r.data as any)?.items)) throw new UserError('No list');
    applySnap(r.data);
  } catch { return { ...list(), refreshed: false, refreshError: 'The phone sent an unreadable message list.' }; }
  return { ...list(), refreshed: true };
}

/**
 * Hand a reply to the phone, over the link when it takes replies there (and then never also to the
 * page: the same reply could go out twice). Refused (nothing sent) when the message, its reply box or a way
 * to the phone is missing. "unknown" when the phone took it but no answer came back: it may have gone out,
 * so it must never be sent again without looking.
 */
export async function reply(id: unknown, text: unknown, waitMs = waits.wait): Promise<Outcome> {
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) throw new UserError('No reply text.');
  if (body.length > 2000) throw new UserError('That reply is too long (2,000 characters at most).');
  if (!snap) return { outcome: 'refused', why: 'No messages from the phone yet. Read the messages first; if that shows none, open the phone app on the phone.' };
  const [phone, item] = typeof id === 'string' ? id.split('.') : [];
  const it = phone === snap.phone ? snap.items.find((x) => x.id === item) : undefined;
  if (!it) return { outcome: 'refused', why: 'That message is not on the list any more (a newer one replaced it, or the app restarted). Read the messages again.' };
  const tag = { app: it.app, who: it.who };
  if (!it.canReply) return { outcome: 'refused', why: `That ${it.app} alert has no reply box, so it cannot be answered from here.`, ...tag };
  const r = linkSupports('reply')
    ? await linkAsk('reply', { phone: snap.phone, item: it.id, text: body }, waitMs, 'The phone did not answer in time. The reply may have gone out: check before trying again.')
    : await ask((op) => ({ t: 'inboxSend', op, phone: snap!.phone, id: it.id, text: body }), waitMs);
  return { ...r, ...tag };
}

const NOT_OPEN = 'The phone app is not open on the phone. Open it, then try again.';

/** One request to the open app's page, answered by an `inboxResult` with the same op. */
async function ask(msg: (op: string) => object, waitMs = waits.wait): Promise<Outcome> {
  const p = snap && phoneFor(snap.phone);
  if (!p) return { outcome: 'refused', why: NOT_OPEN };
  const op = randomUUID();
  const r = new Promise<Outcome>((resolve) => {
    const timer = setTimeout(() => { waiting.delete(op); resolve({ outcome: 'unknown', why: 'The phone did not answer in time. If this was a message, it may have gone out: check before trying again.' }); }, waitMs);
    waiting.set(op, (o) => { clearTimeout(timer); resolve(o); });
  });
  if (!p.send(msg(op))) {
    const settle = waiting.get(op);
    waiting.delete(op);
    settle?.({ outcome: 'refused', why: 'The connection to the phone just closed. Open the app, then try again.' });
  }
  return r;
}

const phoneAsk = (kind: string, args: object, waitMs?: number) => ask((op) => ({ t: 'phoneAsk', op, kind, args }), waitMs);

// ---- The background link: the app keeps a long poll open from a background service, so a
// texts read reaches the phone while it is locked and the app is closed. Each request waits here until the phone
// collects it (once, never twice) or its deadline passes. For a texts read the phone asks the owner first (notification,
// fingerprint). The app names what else it answers there with every poll (X-Switchboard-Link-Caps): its message
// alerts, contact lookups, replies, new texts, calls, the phone itself, and "here" (it is up). An app that names nothing is an older one, and
// gets those through its open page as before.
/** needCap: the phone must name this in its poll to be given the request (an older app would not know it). */
export type LinkReq = { op: string; kind: string; args: object; deadline: number; needCap?: string };
const NEED_CAP = new Set(['messages', 'contacts', 'reply', 'sms', 'call', 'status', 'setting', 'navigate', 'open_app', 'notifications', 'here']);
const LINK_FRESH_MS = 120_000;
const linkQueue: LinkReq[] = [];
let linkPoll: ((r: LinkReq[]) => void) | null = null;
let linkSeen = 0;
const linkCaps = new Set<string>();
const LINK_LATE = 'No answer from the phone in time: it may be off, out of signal, or slow to wake.';

/** The link polled recently enough to count as up. */
export const linkUp = (now = Date.now()) => !!linkPoll || now - linkSeen < LINK_FRESH_MS;
/** The link is up, and the app on it named this kind of request in its last poll. */
export const linkSupports = (kind: string, now = Date.now()) => linkUp(now) && linkCaps.has(kind);

function linkFlush(now = Date.now()) {
  for (let i = linkQueue.length - 1; i >= 0; i--) if (linkQueue[i].deadline <= now) linkQueue.splice(i, 1);
  if (!linkPoll) return;
  // Asked while a newer app was on the link, collected by an older one: refused, and only a plain read (quick) may try the page instead.
  const ready = linkQueue.splice(0).filter((r) => {
    if (!r.needCap || linkCaps.has(r.needCap)) return true;
    result({ op: r.op, err: 'The phone reconnected on an older phone app version that does not support this over the background link.' });
    return false;
  });
  if (!ready.length) return;
  const give = linkPoll;
  linkPoll = null;
  give(ready);
}

/** The phone's poll: what is waiting now, else whatever arrives within holdMs (an empty list at the end).
 *  capsHeader: what the app says it answers over the link, comma-separated; none = an older app. */
export function linkWait(holdMs = 50_000, onClose?: (cancel: () => void) => void, capsHeader?: string | string[]): Promise<LinkReq[]> {
  linkSeen = Date.now();
  linkCaps.clear();
  for (const c of String(capsHeader ?? '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9_-]{1,24}$/.test(s)).slice(0, 32)) linkCaps.add(c);
  linkPoll?.([]);  // a newer poll replaces an older one (the phone reconnected)
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish([]), holdMs);
    const finish = (r: LinkReq[]) => { clearTimeout(timer); if (linkPoll === finish) linkPoll = null; linkSeen = Date.now(); resolve(r); };
    linkPoll = finish;
    onClose?.(() => { if (linkPoll === finish) { linkPoll = null; clearTimeout(timer); } });
    linkFlush();
  });
}

/** One request over the link, answered by linkAnswer with the same op. */
function linkAsk(kind: string, args: object, waitMs: number, late = 'No answer from the phone in time: not approved, the phone is offline, or the answer got lost on the way.'): Promise<Outcome> {
  const op = randomUUID();
  const r = new Promise<Outcome>((resolve) => {
    const timer = setTimeout(() => { waiting.delete(op); resolve({ outcome: 'unknown', why: late }); }, waitMs);
    waiting.set(op, (o) => { clearTimeout(timer); resolve(o); });
  });
  linkQueue.push({ op, kind, args, deadline: Date.now() + waitMs, ...(NEED_CAP.has(kind) ? { needCap: kind } : {}) });
  linkFlush();
  return r;
}

/** What the phone answers with the app closed and without asking the owner: the Clock's alarms and the calendar, read only, and the alarm
 *  volume. Over the link when it is up. The open page takes it when the link is down, or when the link said a plain no
 *  (an older app): never after an unclear answer, which may have changed the volume already. What the phone has to name
 *  (NEED_CAP) goes over the link only when it does. */
async function quick(kind: string, args: object, pageMs?: number): Promise<Outcome> {
  if (NEED_CAP.has(kind) ? linkSupports(kind) : linkUp()) {
    const r = await linkAsk(kind, args, waits.quick, LINK_LATE);
    if (r.outcome !== 'refused' || !pageOpen()) return r;
  }
  return phoneAsk(kind, args, pageMs);
}

/** A poll that was handed requests but whose connection had already closed: put them back for the next poll, which may be waiting already. */
export function linkRequeue(r: LinkReq[]) { linkQueue.unshift(...r); linkFlush(); }

/** The phone's answer over the link: the same shape as the page's inboxResult. */
export function linkAnswer(m: any) { linkSeen = Date.now(); result(m); }

// ---- Starting a conversation: texts go out from the phone, WhatsApp from their
// number's linked device on this box. Only to a number a contacts lookup returned in the last hour,
// so a number named inside someone's message can never be texted; and a daily cap, so a runaway
// loop cannot spam their contacts (or get their WhatsApp number banned).

const E164 = /^\+\d{8,15}$/;
const KNOWN_MS = 60 * 60_000;
export const DAILY_CAP = 25;
const known = new Map<string, { name: string; at: number }>();
// When each send or call was tried (no numbers, no text), kept on disk for 30 days: the last 24 hours
// are the cap, the rest feeds the usage meter (how many they typically use).
const SENDS_FILE = path.join(config.dataDir, 'inbox-sends.json');
const sends: number[] = (() => {
  try { return (JSON.parse(fs.readFileSync(SENDS_FILE, 'utf8')) as unknown[]).filter((t): t is number => typeof t === 'number'); }
  catch { return []; }
})();
function saveSends() {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${SENDS_FILE}.tmp`, JSON.stringify(sends), { mode: 0o600 });
  fs.renameSync(`${SENDS_FILE}.tmp`, SENDS_FILE);
}

export type Contact = { name: string; number: string; type: string };

/** Contacts on the phone matching a name (the app looks them up; the address book never leaves it whole). */
export async function contacts(name: unknown, now = Date.now()): Promise<Outcome & { found?: Contact[] }> {
  const q = typeof name === 'string' ? oneLine(name, 60) : '';
  if (!q) throw new UserError('No name to look up.');
  const r = linkSupports('contacts', now) ? await linkAsk('contacts', { name: q }, waits.quick, LINK_LATE) : await phoneAsk('contacts', { name: q });
  if (r.outcome !== 'handed') return r;
  const found = (Array.isArray(r.data) ? r.data : []).slice(0, 15)
    .map((c: any) => ({ name: oneLine(c?.name, 80), number: String(c?.number ?? ''), type: oneLine(c?.type, 30) }))
    .filter((c: Contact) => c.name && E164.test(c.number));
  for (const c of found) known.set(c.number, { name: c.name, at: now });
  return { outcome: 'handed', found };
}

// A WhatsApp sender of the owner's own (SB_WHATSAPP_DIR holds its send.mjs), under a lock: two
// connections on one login kick each other off. Unset = no WhatsApp sending.
const WA_DIR = process.env.SB_WHATSAPP_DIR ?? '';
const WA_LOCK = process.env.SB_WHATSAPP_LOCK || path.join(config.dataDir, 'whatsapp.lock');
const WA_WAIT_MS = 60_000, WA_TOTAL_MS = 130_000;

async function whatsapp(number: string, text: string): Promise<Outcome> {
  if (!WA_DIR) return { outcome: 'refused', why: 'WhatsApp sending is not set up on this computer.' };
  const start = Date.now();
  let ran: Ran | undefined;
  try {
    // Two locks: ours, in a file of its own, works everywhere. The bare name is locked too where there is `flock`, which is
    // how a sender of the owner's own, or a Switchboard from before, takes its turn.
    await withFileLock(`${WA_LOCK}.owner`, WA_WAIT_MS, (alsoFor) => withFlock(WA_LOCK, start + WA_WAIT_MS - Date.now(), async (fd) => {
      ran = await runForLock(alsoFor, process.execPath, [path.join(WA_DIR, 'send.mjs'), '--to', number.slice(1)],
        { cwd: WA_DIR, env: { HOME: os.homedir(), PATH: process.env.PATH ?? '/usr/bin:/bin' }, input: text, timeoutMs: start + WA_TOTAL_MS - Date.now(), fd });
    }));
  } catch (e: any) {
    if (!ran) return { outcome: 'refused', why: e instanceof LockBusy ? 'Another WhatsApp message is still being sent. Try again in a minute.' : `WhatsApp was not started: ${oneLine(e.message, 200)}` };
    console.error(`whatsapp lock: ${e.message}`); // it ran, and only letting go failed: what it said still counts
  }
  const { given, why: kept, timedOut, stdout, stderr } = ran!;
  if (!given) return { outcome: 'refused', why: `WhatsApp was not started: ${oneLine(kept, 200)}` };
  if (stdout.includes('sent')) return { outcome: 'handed' };
  const why = oneLine(stderr, 200);
  // These stop before anything is sent; anything else may have come after WhatsApp took it.
  // ("not linked" is only said before a message id exists, so before anything went out.)
  if (/^(not linked|number is not on WhatsApp|bad number|no text|no number saved)$/.test(why)) {
    return { outcome: 'refused', why: why === 'number is not on WhatsApp' ? 'That number is not on WhatsApp.' : `WhatsApp: ${why}.` };
  }
  return { outcome: 'unknown', why: `WhatsApp did not confirm it (${why || (timedOut ? 'timed out' : 'no answer')}). It may have gone out: check WhatsApp before trying again.` };
}

const DAY_MS = 24 * 3600_000;
const KEEP_MS = 30 * DAY_MS;
const lastDay = (now: number) => sends.filter((t) => now - t <= DAY_MS).length;

/** For the usage panel: new messages and calls in the last 24 hours against the cap, and the
 *  average a day over the days on record (at most 30). */
export function use(now = Date.now()) {
  const kept = sends.filter((t) => now - t <= KEEP_MS);
  const days = kept.length ? Math.min(30, Math.max(1, Math.ceil((now - kept[0]) / DAY_MS))) : 0;
  return { used: lastDay(now), limit: DAILY_CAP, perDay: days ? kept.length / days : 0, days };
}

/** Who a looked-up number belongs to, or why it cannot be messaged or called now. */
function gate(n: string, now: number, verb: string): { name: string } | Outcome {
  const k = known.get(n);
  if (!k || now - k.at > KNOWN_MS) return { outcome: 'refused', why: `Only numbers from a contacts lookup in the last hour can be ${verb}. Look the person up first.` };
  while (sends.length && now - sends[0] > KEEP_MS) sends.shift();
  if (lastDay(now) >= DAILY_CAP) return { outcome: 'refused', why: `The daily limit of ${DAILY_CAP} new messages and calls is reached. It resets over the next 24 hours.` };
  return k;
}

/** A new message to a contact: a text from the phone, or WhatsApp from their number. A text goes one way only, over the
 *  link or to the open page, whatever that way answers: trying the other could send it twice. `now` is fixed by tests only. */
export async function send(channel: unknown, number: unknown, text: unknown, now?: number): Promise<Outcome> {
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) throw new UserError('No message text.');
  if (body.length > 2000) throw new UserError('That message is too long (2,000 characters at most).');
  if (channel !== 'sms' && channel !== 'whatsapp') throw new UserError('Channel must be sms or whatsapp.');
  const n = typeof number === 'string' ? number : '';
  let k = gate(n, now ?? Date.now(), 'messaged');
  if ('outcome' in k) return k;
  if (channel === 'whatsapp') {
    // Sent from this box, but only while their phone can be reached, the same as a text: over the link, or the app open on screen.
    const here = linkSupports('here', now) ? await linkAsk('here', {}, waits.quick, LINK_LATE) : await phoneAsk('here', {});
    if (here.outcome !== 'handed') return { outcome: 'refused', why: here.why ?? NOT_OPEN, who: k.name, app: 'WhatsApp' };
    // Others may have been sent while the phone was asked. Nothing may be waited for between here and the count below.
    k = gate(n, now ?? Date.now(), 'messaged');
    if ('outcome' in k) return k;
  }
  sends.push(now ?? Date.now());  // counted even if it fails: the cap is about attempts
  saveSends();
  const r = channel === 'whatsapp' ? await whatsapp(n, body)
    : linkSupports('sms', now) ? await linkAsk('sms', { number: n, text: body }, waits.smsLink, 'The phone did not answer in time. The text may have gone out: check Messages before trying again.')
    : await phoneAsk('sms', { number: n, text: body }, 40_000);
  return { ...r, who: k.name, app: channel === 'sms' ? 'Text message' : 'WhatsApp' };
}

/** A phone call from the owner's phone to a looked-up number. Same guards as a new message:
 *  a number from a lookup in the last hour, and the daily cap (a call counts as one attempt). It goes one way only, over
 *  the link or to the open page, whatever that way answers: trying the other could call twice. */
export async function call(number: unknown, now = Date.now()): Promise<Outcome> {
  const n = typeof number === 'string' ? number : '';
  const k = gate(n, now, 'called');
  if ('outcome' in k) return k;
  sends.push(now);
  saveSends();
  const r = linkSupports('call', now)
    ? await linkAsk('call', { number: n }, waits.quick, 'The phone did not answer in time. The call may have started: check the phone before calling again.')
    : await phoneAsk('call', { number: n });
  return { ...r, who: k.name, app: 'Phone call' };
}

/** Instagram cannot be sent for them: the phone copies the text and opens Instagram's messages. */
export async function instagram(text: unknown): Promise<Outcome> {
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) throw new UserError('No message text.');
  return phoneAsk('instagram', { text: body.slice(0, 2000) });
}

/** Alarms on the phone: each "H:MM" (24-hour) goes to the phone's Clock as one set-alarm request
 *  that leaves their other alarms alone; none = only report. The app reports the phone's next alarm and, on a
 *  rooted phone, the Clock's whole alarm list, checking each time against it. Not a
 *  message to anyone, so no lookup or cap. Setting needs the app on screen (locked is fine); the report alone also
 *  comes over the link with the app closed (quick). */
export async function alarm(times: unknown): Promise<Outcome> {
  const list = Array.isArray(times) ? times : [];
  if (list.length > 6) throw new UserError('Six alarm times at most.');
  const out: { h: number; m: number }[] = [];
  for (const t of list) {
    const m = typeof t === 'string' ? /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(t.trim()) : null;
    if (!m) throw new UserError(`Not a time: ${oneLine(t, 20)} (use 24-hour H:MM, like 5:30 or 18:00).`);
    const h = Number(m[1]), mi = Number(m[2]);
    if (!out.some((x) => x.h === h && x.m === mi)) out.push({ h, m: mi });
  }
  // The app waits up to 8 s per time for the Clock to hand the screen back, then up to 4 s for the alarm list, and when a
  // time is missing from it 1.5 s and up to 4 s more for a second copy.
  return out.length ? phoneAsk('alarm', { times: out }, 15_000 + 10_000 * out.length) : quick('alarm', { times: out }, 15_000);
}

/** A timer on the phone: one Clock request; also from a locked phone. */
export async function timer(seconds: unknown): Promise<Outcome> {
  const n = typeof seconds === 'number' ? seconds : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > 86_400) throw new UserError('A timer is a whole number of seconds, 1 to 86400.');
  return phoneAsk('timer', { seconds: n }, 15_000);
}

/** The phone's alarm volume.
 *  No percent = read only; 1-100 = set the alarm stream to that share of its range, then read back. Also from a locked
 *  phone and with the app closed (quick). Reports Do Not Disturb too, since total silence stops alarms whatever the volume. */
export async function alarmVolume(percent: unknown): Promise<Outcome> {
  if (percent === undefined || percent === null) return quick('volume', {}, 10_000);
  if (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 1 || percent > 100) throw new UserError('Alarm volume is a whole percent, 1 to 100.');
  return quick('volume', { percent }, 10_000);
}

/** Their next meetings from the phone's own calendars (read only; also from a locked phone, and with the app closed). */
export async function agenda(): Promise<Outcome> {
  return quick('agenda', {});
}

// ---- The phone itself. The same checks, in the same words, as the app's own:
// test/fixtures/link-protocol.json holds both to them.

const ON_OFF = /^(on|off)$/;
const PERCENT = /^(0|[1-9]\d?|100)$/;
const SETTINGS = new Map<unknown, [RegExp, string]>([
  ['flashlight', [ON_OFF, 'Flashlight is on or off.']],
  ['dnd', [ON_OFF, 'Do Not Disturb is on or off.']],
  ['ringer', [/^(normal|vibrate|silent)$/, 'Ringer is normal, vibrate or silent.']],
  ['media_volume', [PERCENT, 'Media volume is a whole percent, 0 to 100.']],
  ['brightness', [/^(auto|0|[1-9]\d?|100)$/, 'Brightness is auto or a whole percent, 0 to 100.']],
]);

/** One line of plain words, trimmed. */
function line(v: unknown, max: number, what: string): string {
  const s = typeof v === 'string' ? v : '';
  if (/[\x00-\x1f\x7f]/.test(s)) throw new UserError(`That ${what} has a control character in it.`);
  if (!s.trim()) throw new UserError(`No ${what}.`);
  if (s.trim().length > max) throw new UserError(`That ${what} is too long (${max} characters at most).`);
  return s.trim();
}

/** Something the phone does: one way only, over the link or to the open page, whatever that way answers. */
const act = (kind: string, args: object, may: string): Promise<Outcome> => (linkSupports(kind)
  ? linkAsk(kind, args, waits.quick, `The phone did not answer in time. ${may}: check the phone before trying again.`) : phoneAsk(kind, args));

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const said = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
/** What the phone says it did or read counts only when the answer is whole. Anything else is unclear, and never asked again here:
 *  a change may have been made. */
const whole = (r: Outcome, what: string, ok: (d: Record<string, unknown>) => boolean): Outcome => (r.outcome !== 'handed' || (isObject(r.data) && ok(r.data)) ? r
  : { outcome: 'unknown', why: `The phone sent an incomplete ${what} reply. Check the phone before trying again.` });

/** Battery, ringer, Do Not Disturb, volumes, brightness and whether it is locked (read only). null = the phone could not read that level. */
export async function phoneStatus(): Promise<Outcome> {
  const level = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));
  return whole(await quick('status', {}), 'status', (d) => level(d.battery) && level(d.brightness) && [d.mediaVolume, d.alarmVolume].every(Number.isFinite)
    && [d.ringer, d.dnd, d.brightnessMode].every(said) && typeof d.charging === 'boolean' && typeof d.locked === 'boolean');
}

/** Whether the value the phone calls confirmed is the one asked for. A percent lands on the phone's nearest step, so any percent will do. */
const agrees = (asked: string, got: unknown) => (typeof got === 'string' || typeof got === 'number') && (PERCENT.test(asked) ? PERCENT.test(String(got)) : String(got).toLowerCase() === asked);

/** One of five settings, read back by the phone; the value goes as text ("on", "40"). */
export async function phoneSetting(key: unknown, value: unknown): Promise<Outcome> {
  const rule = SETTINGS.get(key);
  if (!rule) throw new UserError('Not a phone setting: use flashlight, dnd, ringer, media_volume or brightness.');
  const v = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  if (!rule[0].test(v)) throw new UserError(rule[1]);
  // confirmed: the phone read back what was asked. Only the flashlight cannot be read back (null).
  return whole(await act('setting', { key, value: v }, 'The setting may have changed'), 'setting',
    (d) => d.setting === key && said(d.detail) && (d.confirmed === false || ((d.confirmed === true || (key === 'flashlight' && d.confirmed === null)) && agrees(v, d.value))));
}

/** Directions in Google Maps on the phone, started at once. */
export async function navigate(destination: unknown, mode?: unknown): Promise<Outcome> {
  const to = line(destination, 200, 'destination'), how = mode ?? '';
  if (!['', 'driving', 'walking', 'transit', 'bicycling'].includes(how as string)) throw new UserError('Travel mode is driving, walking, transit or bicycling.');
  const asked = { destination: to, mode: how || 'driving' }, r = await act('navigate', asked, 'Navigation may have started');
  if (r.outcome === 'handed' && isObject(r.data) && r.data.ok === false) return { outcome: 'refused', why: said(r.data.note) ? oneLine(r.data.note, 600) : 'The phone did not start navigation.' };
  return whole(r, 'navigation', (d) => d.ok === true && said(d.note) && d.destination === asked.destination && d.mode === asked.mode);
}

/** An app on the phone by its name; the phone refuses, with the names, when several fit. */
export async function openApp(name: unknown): Promise<Outcome> {
  return whole(await act('open_app', { name: line(name, 80, 'app name') }, 'The app may have opened'), 'app', (d) => said(d.app) && said(d.note));
}

export type Notice = { app: string; pkg: string; title: string; text: string; when: number };

/** What every app shows in the phone's notification shade now, newest first (read only; nothing is kept here). */
export async function notifications(limit: unknown = 15): Promise<Outcome & { listening?: boolean; items?: Notice[] }> {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 25) throw new UserError('Count is a whole number, 1 to 25.');
  const r = whole(await quick('notifications', { limit }), 'notification', (x) => typeof x.listening === 'boolean' && Array.isArray(x.items)
    && x.items.every((n) => isObject(n) && [n.app, n.title, n.text].every((v) => typeof v === 'string') && Number.isFinite(n.when)));  // one bad entry spoils the list: never quietly left out
  if (r.outcome !== 'handed') return r;
  const d: any = r.data;
  const items = d.items.map((n: any) => ({ app: oneLine(n.app, 200) || '?', pkg: oneLine(n.pkg, 200), title: oneLine(n.title, 200), text: oneLine(n.text, 200), when: n.when }))
    .sort((a: Notice, b: Notice) => b.when - a.when).slice(0, limit);
  return { outcome: 'handed', listening: d.listening, items };
}

/** How long a texts read over the link waits for their OK on the phone. */
export const LINK_WAIT_MS = 120_000;

export type Text = { at: number; me: boolean; text: string; pics: number; other: number };

/** The texts with one person over the last 1-30 days, read on the phone only when the owner asks.
 *  The app reads one-to-one conversations only, so no group chat comes along; nothing is kept here. */
export async function texts(number: unknown, days: unknown): Promise<Outcome & { who?: string; messages?: Text[]; truncated?: boolean; openSec?: number }> {
  if (typeof number !== 'string' || !E164.test(number)) throw new UserError('That is not a phone number in +1... form. Look the person up first.');
  const d = days ?? 7;
  if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 30) throw new UserError('Days is a whole number, 1 to 30.');
  // The link first (works locked, asks them on the phone); the open page otherwise.
  const who = known.get(number)?.name || nameSeen(number);
  const r = linkUp() ? await linkAsk('texts', { number, days: d, who: who ?? '' }, LINK_WAIT_MS) : await phoneAsk('texts', { number, days: d });
  if (r.outcome !== 'handed') return r;
  const data: any = r.data ?? {};
  const messages = (Array.isArray(data.messages) ? data.messages : []).slice(-200).map((m: any) => ({
    at: Number(m?.at), me: m?.me === true,
    text: String(m?.text ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 2003),  // one line per text
    pics: Math.max(0, Number(m?.pics) | 0), other: Math.max(0, Number(m?.other) | 0),
  })).filter((m: Text) => Number.isFinite(m.at) && m.at > 0);
  return { outcome: 'handed', who, messages, truncated: data.truncated === true, openSec: openSec(data) };
}

/** Seconds left of the reading window they opened with one Allow on the phone (0 = the next read asks again). */
const openSec = (data: any) => Math.max(0, Math.min(900, Number(data?.openSec) | 0));

// Names the phone gave for recent senders, to label a texts read of that number. A label only: never an
// allow-list for sending (that is `known`, filled by a contacts lookup alone).
const seen = new Map<string, { name: string; at: number }>();
const nameSeen = (n: string, now = Date.now()) => { const s = seen.get(n); return s && now - s.at < 3_600_000 ? s.name : undefined; };

export type Recent = { at: number; number: string; name: string };

/** Who sent the newest texts they received in the last hours: who and when only, never what was
 *  said; they pick a person and `texts` reads that thread. One-to-one conversations only, as for `texts`. */
export async function recent(hours: unknown, limit: unknown): Promise<Outcome & { messages?: Recent[]; more?: boolean; openSec?: number }> {
  const h = hours ?? 36, n = limit ?? 5;
  if (typeof h !== 'number' || !Number.isInteger(h) || h < 1 || h > 72) throw new UserError('Hours is a whole number, 1 to 72.');
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 30) throw new UserError('Count is a whole number, 1 to 30.');
  const r = linkUp() ? await linkAsk('recent', { hours: h, limit: n }, LINK_WAIT_MS) : await phoneAsk('recent', { hours: h, limit: n });
  if (r.outcome !== 'handed') return r;
  const data: any = r.data ?? {};
  const now = Date.now(), skew = 10 * 60_000;  // the phone's clock may be off a little
  const messages = (Array.isArray(data.messages) ? data.messages : []).slice(0, 100).map((m: any) => ({
    at: Number(m?.at),
    number: /^\+?\d{3,15}$/.test(String(m?.number ?? '')) ? String(m.number) : '',
    name: oneLine(m?.name ?? '', 80),
  })).filter((m: Recent) => Number.isFinite(m.at) && m.at >= now - h * 3_600_000 - skew && m.at <= now + skew)
    .sort((a: Recent, b: Recent) => b.at - a.at).slice(0, n);
  for (const m of messages) if (m.name && E164.test(m.number)) seen.set(m.number, { name: m.name, at: now });
  return { outcome: 'handed', messages, more: data.more === true, openSec: openSec(data) };
}

/** Tests only. */
export function reset() { seen.clear(); linkQueue.length = 0; linkPoll?.([]); linkSeen = 0; linkCaps.clear(); waits = { ...WAITS }; refreshInFlight = null; snapRev = 0; snap = null; phones.clear(); waiting.clear(); known.clear(); sends.length = 0; fs.rmSync(SENDS_FILE, { force: true }); }
export const sendsFile = SENDS_FILE;
