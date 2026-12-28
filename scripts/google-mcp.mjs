#!/usr/bin/env node
// Google Workspace for a chat Gemini runs: Gmail (read, drafts, labels; NOTHING is ever sent from
// here), Calendar (reads everywhere, writes only on the owner's own calendar), Drive, Docs and Sheets with edit guards.
// Signs in with an OAuth client and token of the owner's own (SB_GOOGLE_CLIENT_SECRET, SB_GOOGLE_TOKEN), read from disk and
// never written: a refreshed access token lives in this process's memory only, so another program using the same file
// never races with it. Every secret is scrubbed from every reply and error; none goes on a command line or in a URL.
//
// No address lives in this file. The environment names them (Switchboard forwards its own values, server/config.ts):
//   SB_GCAL_OWNER      the owner's own calendar address: the only calendar written (besides its alias "primary").
//   SB_GCAL_CALENDARS  the calendar list, JSON [{id, summary, accessRole, busyOnly}]. Default: primary and US holidays.
//   SB_GCAL_PROTECTED  words found in an address ("employer.example other.example"). Whatever the list says, a calendar whose id
//                      holds one is busy/free only and never written, and an invitation from or including one is never touched.
//                      Needs SB_GCAL_OWNER, or the owner's own calendar counts as protected too.
//   SB_TZ              the time zone a time without an offset is read in. Default: this computer's.
// MCP over stdio, one JSON-RPC message per line. Given to eligible Gemini-run chats only (server/crew.ts workspaceServers).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ToolError, bool, id, int, loopbackBase, makeRedactor, oneOf, pool, request, serve, str } from './lib/mcp-stdio.mjs';

const MAX_THREAD_BODY = 200_000; // all bodies of one gmail_get_thread together
const MAX_DRAFT_BODY = 500_000; // a draft read whole: as long as any draft written here (gmail_create_draft's body cap)
const MAX_BODY_FETCH = 5 * 1024 * 1024; // a body Gmail keeps behind an attachment id is fetched up to this size
const MAX_CELLS = 5000; // one sheet write, so its undo snapshot is always whole
import { bodyAttachmentIds, buildRaw, fromB64url, headerMap, partById, readMessage } from './lib/google-mime.mjs';

const CRED_DIR = path.join(os.homedir(), '.config/switchboard/google');
const TZ = process.env.SB_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const MAX_ATTACHMENT = 25 * 1024 * 1024;
const FILE_ID = /^[\w-]{10,200}$/;

// ---- Calendar: which calendars exist, and the one that may be written ----

const BUSY_NOTE = 'Busy/free intervals only (no titles).';
const BUSY_GET = 'This calendar is freeBusyReader only; use gcal_list_events for busy intervals.';
const BUSY_SEARCH = 'This calendar is freeBusyReader only: it shows busy intervals with no titles, so it cannot be searched by text. Use gcal_list_events for busy intervals.';
const PROTECTED = (process.env.SB_GCAL_PROTECTED ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
const isProtected = (s) => PROTECTED.some((w) => String(s ?? '').toLowerCase().includes(w));

/**
 * The owner's calendar address from the environment, lower case; '' only when unset. A protected one is returned as it is,
 * so that "primary" is seen to be protected; one that is no address is an error, never a silent fall back to "primary".
 */
export function ownerOf(v) {
  const n = String(v ?? '').trim().toLowerCase();
  if (n && !/^[^\s@]+@[^\s@]+$/.test(n)) throw new Error('SB_GCAL_OWNER is not an email address.');
  return n;
}

const UNNAMED = 'SB_GCAL_PROTECTED is set but SB_GCAL_OWNER is not, so whose calendar "primary" is cannot be checked. Until SB_GCAL_OWNER is set it shows busy blocks only and is not written.';
/** Is the owner's own calendar closed? When its address is protected, and when addresses are protected but its own is not known. */
const ownClosed = (owner) => (owner ? isProtected(owner) : PROTECTED.length > 0);

/**
 * The single write guard every calendar write passes first, before any network call. Only the owner's own calendar
 * ("primary", or its address when SB_GCAL_OWNER names it) may be written; a protected one never.
 * Returns the calendar id to send.
 */
export function assertWritableCalendar(calendarId, owner = ownerOf(process.env.SB_GCAL_OWNER)) {
  const raw = String(calendarId ?? '').trim();
  const n = raw.toLowerCase();
  if (isProtected(n)) throw new ToolError('Refused: a protected calendar is never written from here (busy/free view only).');
  if (n === 'primary' || (owner && n === owner)) {
    if (ownClosed(owner)) throw new ToolError(owner ? 'Refused: the owner\'s own calendar is a protected one, so it is never written from here (busy/free view only).' : `Refused: ${UNNAMED}`);
    return owner || 'primary';
  }
  throw new ToolError(`Refused: calendar writes go only to the owner's own calendar ("primary"${owner ? ` or ${owner}` : ''}). "${raw.slice(0, 120)}" is read-only here.`);
}

const HOLIDAYS = { id: 'en.usa#holiday@group.v.calendar.google.com', summary: 'Holidays in United States', accessRole: 'reader', busyOnly: false };
/**
 * The calendar list: SB_GCAL_CALENDARS if set, else primary and US holidays. writable is decided here, never taken
 * from the list, and a protected calendar is always free/busy only, whatever the list says.
 */
export function loadCalendars(raw, owner) {
  let list = [{ id: owner || 'primary', summary: owner || 'primary (own calendar)', accessRole: 'owner' }, HOLIDAYS];
  if (raw) {
    try { list = JSON.parse(raw); } catch { throw new Error('SB_GCAL_CALENDARS is not valid JSON.'); }
    if (!Array.isArray(list) || !list.every((c) => c && typeof c.id === 'string' && c.id.trim())) throw new Error('SB_GCAL_CALENDARS must be a list of {id, ...}.');
  }
  return list.map((c) => {
    const lid = c.id.trim().toLowerCase();
    const own = lid === 'primary' || (owner && lid === owner);
    if (isProtected(lid) || (own && ownClosed(owner))) return { id: c.id.trim(), ...(own ? { alias: 'primary' } : {}), summary: String(c.summary ?? c.id), accessRole: 'freeBusyReader', writable: false, busyOnly: true };
    return { id: c.id.trim(), ...(own ? { alias: 'primary' } : {}), summary: String(c.summary ?? c.id), accessRole: String(c.accessRole ?? 'reader'),
      writable: Boolean(own), busyOnly: c.busyOnly === true };
  });
}

// ---- time values ----

const hasOffset = (s) => /(z|[+-]\d{2}:?\d{2})$/i.test(s);
const OFFSET_FMT = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'longOffset' });
/** The offset of TZ from UTC, in minutes, at one instant. */
function offsetAt(ms) {
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(OFFSET_FMT.formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value ?? '');
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}
/**
 * The offset of a wall-clock time in TZ ("YYYY-MM-DDTHH:MM:SS"), found by asking for the offset at the instant
 * that wall time names under the first guess, then once more if that crosses a daylight-saving change.
 */
function zoneOffset(local) {
  const wall = Date.parse(`${local}Z`);
  let off = offsetAt(wall);
  const again = offsetAt(wall - off * 60_000);
  if (again !== off) off = again;
  const a = Math.abs(off);
  return `${off < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}
/** A query bound (timeMin/timeMax) as RFC 3339. A date or a time without an offset is read in TZ. */
export function rfc3339(v, k) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`${k} must be a date or date-time string.`);
  let s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T00:00:00`;
  if (!hasOffset(s)) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) throw new ToolError(`${k} is not a date-time.`);
    if (s.length === 16) s += ':00';
    s += zoneOffset(s);
  }
  if (Number.isNaN(Date.parse(s))) throw new ToolError(`${k} is not a date-time.`);
  return s;
}
/** An event start/end: "YYYY-MM-DD" (all day), a date-time (no offset = TZ), or Google's own {date} / {dateTime, timeZone}. */
export function when(v, k) {
  if (v && typeof v === 'object') {
    if (typeof v.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.date)) return { date: v.date };
    if (typeof v.dateTime === 'string' && !Number.isNaN(Date.parse(v.dateTime))) return { dateTime: v.dateTime, ...(typeof v.timeZone === 'string' ? { timeZone: v.timeZone } : hasOffset(v.dateTime) ? {} : { timeZone: TZ }) };
    throw new ToolError(`${k} must have a date (YYYY-MM-DD) or a dateTime.`);
  }
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`${k} is required.`);
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { date: s };
  if (Number.isNaN(Date.parse(s))) throw new ToolError(`${k} is not a date-time.`);
  return hasOffset(s) ? { dateTime: s } : { dateTime: s, timeZone: TZ };
}

/** An event a protected address organized, created or is a guest on: its answers and guest list are never touched from here. */
function assertNotProtectedInvite(e) {
  if (isProtected(e?.organizer?.email) || isProtected(e?.creator?.email) || (e?.attendees ?? []).some((x) => isProtected(x?.email))) {
    throw new ToolError('Refused: invitations from or including a protected address are never answered, edited or removed from here. Nothing changed.');
  }
}

const meetUrl = (e) => e?.hangoutLink ?? e?.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video')?.uri ?? null;
/** An event as shown. scrub runs on the whole description before it is cut (a secret across the cut never leaves its start). */
const eventOut = (e, scrub = (s) => s) => ({ id: e.id, summary: e.summary, start: e.start, end: e.end, status: e.status, location: e.location,
  description: typeof e.description === 'string' ? scrub(e.description).slice(0, 4000) : undefined, organizer: e.organizer?.email,
  attendees: e.attendees?.map((a) => ({ email: a.email, responseStatus: a.responseStatus, ...(a.self ? { self: true } : {}), ...(a.optional ? { optional: true } : {}) })),
  meetUrl: meetUrl(e), htmlLink: e.htmlLink, recurringEventId: e.recurringEventId });
/** An event in a list: its description cut short (gcal_get_event has it all), so a long list stays bounded. */
const listed = (e) => (e.description?.length > 500 ? { ...e, description: `${e.description.slice(0, 500)}...` } : e);
const PATCHABLE = ['summary', 'description', 'location', 'start', 'end', 'attendees', 'colorId', 'transparency', 'visibility', 'reminders', 'recurrence', 'status', 'guestsCanModify', 'guestsCanInviteOthers', 'guestsCanSeeOtherGuests'];
const emailOk = (s) => typeof s === 'string' && /^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]+$/.test(s.trim());
function attendeesOf(v) {
  if (!Array.isArray(v)) throw new ToolError('attendees must be a list of email addresses.');
  if (v.length > 100) throw new ToolError('At most 100 attendees.');
  return v.map((a) => {
    const email = typeof a === 'string' ? a : a?.email;
    if (!emailOk(email)) throw new ToolError(`Attendee "${String(email).slice(0, 80)}" is not an email address.`);
    return typeof a === 'string' ? { email: a.trim() } : { ...a, email: email.trim() };
  });
}

// ---- Docs: the text of a document, with where each character sits ----

/**
 * The text runs of a segment as contiguous spans: a span breaks wherever the next run does not start where the last
 * one ended, or something other than text (an image, a page break, a table edge) sits between them. A match is looked
 * for inside one span only, as Docs itself never matches across those.
 */
function collectSpans(content, spans) {
  let cur = null;
  const close = () => { if (cur) spans.push(cur); cur = null; };
  for (const el of content ?? []) {
    if (el.paragraph) {
      for (const pe of el.paragraph.elements ?? []) {
        const t = pe.textRun?.content;
        if (typeof t !== 'string' || !Number.isInteger(pe.startIndex)) { close(); continue; }
        if (!cur || cur.end !== pe.startIndex) { close(); cur = { text: '', map: [], end: pe.startIndex }; }
        cur.map.push({ off: cur.text.length, index: pe.startIndex, len: t.length });
        cur.text += t;
        cur.end = Number.isInteger(pe.endIndex) ? pe.endIndex : pe.startIndex + t.length;
      }
    } else {
      close();
      if (el.table) { for (const row of el.table.tableRows ?? []) for (const cell of row.tableCells ?? []) collectSpans(cell.content, spans); }
      else if (el.tableOfContents) collectSpans(el.tableOfContents.content, spans);
    }
  }
  close();
  return spans;
}
/** A segment's spans, each with indexAt: a character offset in the span back to the document index. */
export function segmentSpans(content) {
  return collectSpans(content, []).map((sp) => ({ text: sp.text,
    indexAt: (o) => { const m = sp.map.find((x) => o >= x.off && o < x.off + x.len); return m ? m.index + (o - m.off) : null; } }));
}
/** Every tab (nested ones too) of a document read with includeTabsContent; a document without tabs is its own single tab. */
function docTabs(doc) {
  if (!Array.isArray(doc.tabs) || !doc.tabs.length) return [{ tabId: undefined, d: doc }];
  const out = [];
  const walk = (ts) => { for (const t of ts ?? []) { if (t.documentTab) out.push({ tabId: t.tabProperties?.tabId, d: t.documentTab }); walk(t.childTabs); } };
  walk(doc.tabs);
  return out;
}
export function countIn(text, find, matchCase) {
  const h = matchCase ? text : text.toLowerCase(); const n = matchCase ? find : find.toLowerCase();
  let c = 0; for (let i = h.indexOf(n); i !== -1; i = h.indexOf(n, i + n.length)) c++;
  return c;
}
/** How many times replaceAllText would match: body, headers, footers and footnotes of every tab, each on its own. */
export function docOccurrences(doc, find, matchCase) {
  let total = 0;
  for (const { d } of docTabs(doc)) {
    const segs = [d.body?.content, ...Object.values(d.headers ?? {}).map((h) => h.content), ...Object.values(d.footers ?? {}).map((h) => h.content), ...Object.values(d.footnotes ?? {}).map((h) => h.content)];
    for (const seg of segs) for (const sp of segmentSpans(seg)) total += countIn(sp.text, find, matchCase);
  }
  return total;
}

// ---- Attachments: where a download may land ----

const inside = (p, root) => p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
/** The allowed root a path falls under as written (the root itself or its real path), as that root's real path and the names below it. */
function underRoot(abs, roots) {
  for (const r of roots) {
    let real; try { real = fs.realpathSync(r); } catch { continue; }
    for (const base of new Set([path.resolve(r), real])) if (inside(abs, base)) return { real, parts: path.relative(base, abs).split(path.sep) };
  }
  return null;
}
/**
 * A save path inside an allowed folder, checked before anything is fetched: absolute, no "..", under an allowed
 * root, no link anywhere below that root (links are never followed), and not an existing file.
 * Returns { abs, real, parts } for writeAttachment.
 */
export function checkSavePath(p, roots) {
  if (typeof p !== 'string' || !p.trim()) throw new ToolError('savePath is required.');
  if (p.includes('\0')) throw new ToolError('savePath is not a valid path.');
  if (!path.isAbsolute(p)) throw new ToolError('savePath must be an absolute path.');
  if (p.split(/[\\/]+/).includes('..')) throw new ToolError('savePath must not contain "..".');
  const abs = path.resolve(p);
  const hit = underRoot(abs, roots);
  if (!hit) throw new ToolError(`savePath must be inside ${roots.join(', ')}.`);
  let cur = hit.real;
  for (const [i, name] of hit.parts.entries()) {
    const next = path.join(cur, name);
    let st; try { st = fs.lstatSync(next); } catch { break; } // from here on, nothing exists yet
    if (st.isSymbolicLink()) throw new ToolError('savePath runs through a link; links are not followed.');
    if (i === hit.parts.length - 1) throw new ToolError('savePath already exists; pick a new file name.');
    if (!st.isDirectory()) throw new ToolError('savePath runs through something that is not a folder.');
    cur = next;
  }
  return { abs, ...hit };
}
/**
 * Writes the file, walking down from the real root one folder at a time: each folder is made alone (never mkdir -p)
 * and checked not to be a link, and the file is opened O_CREAT|O_EXCL|O_NOFOLLOW, so a link swapped in after the
 * check makes the save fail instead of landing elsewhere.
 */
function writeAttachment(target, buf) {
  let cur = target.real;
  for (const name of target.parts.slice(0, -1)) {
    const next = path.join(cur, name);
    try { fs.mkdirSync(next, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const st = fs.lstatSync(next);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new ToolError('A folder in savePath turned into a link while saving; nothing was saved.');
    cur = next;
  }
  if (fs.realpathSync(cur) !== cur) throw new ToolError('A folder in savePath changed while saving; nothing was saved.');
  const file = path.join(cur, target.parts.at(-1));
  const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
  try { for (let off = 0; off < buf.length;) off += fs.writeSync(fd, buf, off); } finally { fs.closeSync(fd); }
  return file;
}

// ---- Sign-in ----

/**
 * The access token: from memory, else the token file while it has more than 60 s left, else one refresh shared by
 * every caller waiting at that moment. The token file is only ever read.
 */
export function createAuth({ fetchImpl, clientSecretPath, tokenPath, redact, tokenUrl, now = Date.now }) {
  let cached = null; let inflight = null;
  const refused = new Set();
  const fresh = (tok, exp) => typeof tok === 'string' && tok !== '' && !refused.has(tok) && exp - now() > 60_000;
  function load() {
    let cs, tk;
    try { cs = JSON.parse(fs.readFileSync(clientSecretPath, 'utf8')); tk = JSON.parse(fs.readFileSync(tokenPath, 'utf8')); }
    catch { throw new ToolError('Google sign-in is not set up here: the OAuth client or token file cannot be read. Nothing was done.'); }
    const c = cs?.installed ?? cs?.web ?? cs ?? {};
    for (const v of [c.client_secret, tk?.refresh_token, tk?.access_token, tk?.token]) redact.add(v);
    if (!c.client_id || !c.client_secret || !tk?.refresh_token) throw new ToolError('Google sign-in files lack a client id, client secret or refresh token. Nothing was done.');
    const exp = typeof tk.expiry_date === 'number' ? tk.expiry_date : typeof tk.expiry === 'string' ? Date.parse(tk.expiry) || 0 : 0;
    return { clientId: c.client_id, clientSecret: c.client_secret, refreshToken: tk.refresh_token, access: tk.access_token ?? tk.token, exp };
  }
  async function refresh(c) {
    const body = new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken, grant_type: 'refresh_token' }).toString();
    let j;
    try { j = await request(fetchImpl, tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, redact, label: 'Google token refresh' }); }
    catch (e) { throw new ToolError(redact(`Google sign-in could not be refreshed (${e.message}). Nothing was done.`)); }
    if (typeof j.access_token !== 'string' || !j.access_token) throw new ToolError('Google token refresh gave no access token. Nothing was done.');
    redact.add(j.access_token);
    redact.add(j.refresh_token);
    cached = { token: j.access_token, expiresAt: now() + (Number(j.expires_in) > 0 ? Number(j.expires_in) : 3600) * 1000 };
    return cached.token;
  }
  return {
    async token() {
      if (cached && fresh(cached.token, cached.expiresAt)) return cached.token;
      if (inflight) return inflight;
      const c = load();
      if (fresh(c.access, c.exp)) return c.access;
      inflight = refresh(c).finally(() => { inflight = null; });
      return inflight;
    },
    /** A token the API answered 401 to is never used again; the next call refreshes. */
    refuse(tok) { refused.add(tok); if (cached?.token === tok) cached = null; },
  };
}

// ---- Tools ----

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const I = (description) => ({ type: 'integer', description });
const B = (description) => ({ type: 'boolean', description });
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const addr = (d) => ({ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: d });
const draftProps = {
  to: addr('Recipients: "a@example.com, Name <b@example.org>" or a list.'), cc: addr('Cc recipients.'), bcc: addr('Bcc recipients.'),
  subject: S('Subject line.'), body: S('Plain-text body.'), threadId: S('Gmail thread id, to keep a reply in its thread.'),
  inReplyTo: S('The Message-ID header of the message replied to (rfc822MessageId from gmail_get_thread).'), references: S('References header for a reply (the thread\'s Message-IDs, space-separated).'),
};
const calId = S('Calendar id; default "primary" (the owner\'s own calendar). gcal_list_calendars lists them.');
const sendUpdates = { type: 'string', enum: ['none', 'all', 'externalOnly'], description: 'Who Google emails about the change. Default none.' };
const values2d = { type: 'array', items: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] } }, description: 'Rows of cells.' };

export const TOOLS = [
  { name: 'gmail_search_threads', description: 'Search Gmail threads (Gmail search syntax, e.g. "from:alex newer_than:7d"). Returns each thread\'s id, snippet and its latest message\'s from, to, cc, subject, date and labels.',
    inputSchema: obj({ query: S('Gmail search query.'), maxResults: I('1 to 50, default 20.'), includeSpamTrash: B('Include spam and trash. Default false.') }, ['query']) },
  { name: 'gmail_get_thread', description: 'Every message of one thread: headers, the plain-text body (HTML mail is turned into text), and attachments with their ids for gmail_download_attachment.',
    inputSchema: obj({ threadId: S('Thread id.'), maxBodyChars: I('Per message, 500 to 100000, default 12000.') }, ['threadId']) },
  { name: 'gmail_list_drafts', description: 'The owner\'s Gmail drafts: draftId, messageId, threadId, to, cc, subject, snippet.', inputSchema: obj({ maxResults: I('1 to 50, default 20.') }) },
  { name: 'gmail_get_draft', description: 'One draft\'s headers and body.', inputSchema: obj({ draftId: S('Draft id.') }, ['draftId']) },
  { name: 'gmail_create_draft', description: 'Save a new Gmail draft (plain text, UTF-8). It is NOT sent: there is no send tool here; the owner sends drafts. For a reply, give threadId plus inReplyTo and references from gmail_get_thread.',
    inputSchema: obj(draftProps, ['to', 'subject', 'body']) },
  { name: 'gmail_update_draft', description: 'Replace an existing draft\'s recipients, subject and body (the whole draft is rewritten from these fields). Read it first with gmail_get_draft. Not sent.',
    inputSchema: obj({ draftId: S('Draft id.'), ...draftProps }, ['draftId', 'to', 'subject', 'body']) },
  { name: 'gmail_delete_draft', description: 'Delete a draft (the undo of gmail_create_draft). Returns the deleted draft\'s headers and body so it can be re-created.', inputSchema: obj({ draftId: S('Draft id.') }, ['draftId']) },
  { name: 'gmail_list_labels', description: 'Gmail labels: id, name, type.', inputSchema: obj({}) },
  { name: 'gmail_label_thread', description: 'Add or remove labels on a thread. Labels by id or by exact name (gmail_list_labels). Archive = remove INBOX. Adding TRASH or SPAM is refused. Undo = the same call with add and remove swapped.',
    inputSchema: obj({ threadId: S('Thread id.'), addLabelIds: { type: 'array', items: { type: 'string' } }, removeLabelIds: { type: 'array', items: { type: 'string' } } }, ['threadId']) },
  { name: 'gmail_download_attachment', description: 'Save one attachment to a file. savePath must be a new file under /tmp, the system temp folder or ~/.gemini/antigravity-cli/brain, with no links on the way. At most 25 MB. An attachment listed with inline: true has no attachmentId: give its partId.',
    inputSchema: obj({ messageId: S('Message id (from gmail_get_thread attachments).'), attachmentId: S('Attachment id.'), partId: S('Part id, for an inline attachment.'), savePath: S('Absolute path of the new file.') }, ['messageId', 'savePath']) },

  { name: 'gcal_list_calendars', description: 'The calendars here: id, summary, accessRole, writable, busyOnly. Only the owner\'s own calendar (primary) can be written. A calendar marked busyOnly shows busy blocks only.', inputSchema: obj({}) },
  { name: 'gcal_list_events', description: 'Events between timeMin and timeMax (default from now), recurring ones expanded, in start order. Times without an offset are in the owner\'s time zone. On a busyOnly calendar: busy intervals only, no titles.',
    inputSchema: obj({ calendarId: calId, timeMin: S('Start, e.g. 2026-12-22 or 2026-12-22T09:00:00-05:00.'), timeMax: S('End.'), maxResults: I('1 to 250, default 50.') }) },
  { name: 'gcal_get_event', description: 'One event\'s details. Not available on a busyOnly calendar (no titles there).', inputSchema: obj({ calendarId: calId, eventId: S('Event id.') }, ['eventId']) },
  { name: 'gcal_search_events', description: 'Find events by text (title, description, location, attendees). Not available on a busyOnly calendar.',
    inputSchema: obj({ query: S('Words to find.'), calendarId: calId, timeMin: S('Start.'), timeMax: S('End.'), maxResults: I('1 to 250, default 25.') }, ['query']) },
  { name: 'gcal_create_event', description: 'Create an event on the owner\'s own calendar (the only writable one). start/end: "YYYY-MM-DD" for all day, or a date-time (no offset = the owner\'s time zone). sendUpdates defaults to none: guests are not emailed unless asked. Undo = gcal_delete_event.',
    inputSchema: obj({ calendarId: calId, summary: S('Title.'), start: S('Start.'), end: S('End.'), description: S('Notes.'), location: S('Place.'), attendees: { type: 'array', items: { type: 'string' }, description: 'Guest emails.' }, addMeetLink: B('Add a Google Meet link. Default false.'), sendUpdates }, ['summary', 'start', 'end']) },
  { name: 'gcal_update_event', description: `Change fields of an event on the owner's own calendar. patch may hold: ${PATCHABLE.join(', ')}. Returns prior (those fields as they were, null where unset) and updated; undo = gcal_update_event with patch = prior. Refused for an event organized by or including a protected address.`,
    inputSchema: obj({ calendarId: calId, eventId: S('Event id.'), patch: { type: 'object', description: 'Fields to change.' }, sendUpdates }, ['eventId', 'patch']) },
  { name: 'gcal_delete_event', description: 'Delete an event on the owner\'s own calendar. Returns the deleted event in full so it can be re-created. Refused for an event organized by or including a protected address (removing an invitation declines it).', inputSchema: obj({ calendarId: calId, eventId: S('Event id.'), sendUpdates }, ['eventId']) },
  { name: 'gcal_respond_to_event', description: 'Accept, decline or mark tentative the owner\'s own invitation, on the owner\'s own calendar. Refused for any event organized by or including a protected address.',
    inputSchema: obj({ calendarId: calId, eventId: S('Event id.'), responseStatus: { type: 'string', enum: ['accepted', 'declined', 'tentative'] }, sendUpdates }, ['eventId', 'responseStatus']) },

  { name: 'gdrive_search_files', description: 'Search Drive by words in the name or text (shared drives included by default). Start the query with "q:" to use Drive query syntax as is.',
    inputSchema: obj({ query: S('Words, or q:<Drive query>.'), pageSize: I('1 to 100, default 20.'), includeSharedDrives: B('Default true.') }, ['query']) },
  { name: 'gdrive_list_recent_files', description: 'Most recently modified files (not trashed).', inputSchema: obj({ pageSize: I('1 to 100, default 20.') }) },
  { name: 'gdrive_get_file_metadata', description: 'A file\'s details, including headRevisionId and, for a Google Doc, the Docs revisionId that gdocs_* edits require.', inputSchema: obj({ fileId: S('File id.') }, ['fileId']) },
  { name: 'gdrive_get_file_permissions', description: 'Who a file is shared with: id, type, role, emailAddress, domain.', inputSchema: obj({ fileId: S('File id.') }, ['fileId']) },
  { name: 'gdrive_list_file_revisions', description: 'A file\'s revision history.', inputSchema: obj({ fileId: S('File id.'), pageSize: I('1 to 200, default 20.') }, ['fileId']) },
  { name: 'gdrive_read_file_content', description: 'Read a file as text: Google Docs (text or markdown, with the revisionId to pass to gdocs_* edits), Sheets (CSV of the first tab, plus tab names), Slides, and plain text/CSV/JSON/Markdown files. Always read a doc with this right before editing it.',
    inputSchema: obj({ fileId: S('File id.'), format: { type: 'string', enum: ['text', 'markdown'], description: 'For Google Docs. Default text.' }, maxChars: I('1000 to 500000, default 80000.') }, ['fileId']) },
  { name: 'gdrive_create_doc', description: 'Create a new Google Doc, optionally with starting text. Sharing is never changed: with no folderId it is private in My Drive; a shared folder or shared drive is refused unless allowSharedFolder is true. Returns visibility. Undo: delete it in Drive.',
    inputSchema: obj({ title: S('Doc title.'), content: S('Starting text.'), folderId: S('Folder id; default the root of My Drive (private).'), allowSharedFolder: B('Allow a shared folder or shared drive (the doc is then visible to everyone it is shared with). Default false.') }, ['title']) },
  { name: 'gdrive_create_file', description: 'Create a new (never overwrite) file in Drive from text. mimeType defaults to text/plain; Google types are refused (use gdrive_create_doc). Same folder rule as gdrive_create_doc.',
    inputSchema: obj({ name: S('File name.'), content: S('File text.'), mimeType: S('e.g. text/plain, text/markdown, text/csv, application/json.'), folderId: S('Folder id; default the root of My Drive (private).'), allowSharedFolder: B('Allow a shared folder or shared drive. Default false.') }, ['name', 'content']) },
  { name: 'gdocs_replace_text', description: 'Replace every occurrence of exact text in a Google Doc. Needs expectedRevisionId from gdrive_read_file_content or gdrive_get_file_metadata; refused if the doc changed since (re-read and reconcile the owner\'s edits). Give expectedOccurrences to refuse a surprise count.',
    inputSchema: obj({ documentId: S('Doc id.'), expectedRevisionId: S('Revision id from your read.'), find: S('Exact text to find.'), replace: S('Replacement text (may be empty).'), matchCase: B('Default true.'), expectedOccurrences: I('Refuse unless the doc holds exactly this many.') }, ['documentId', 'expectedRevisionId', 'find', 'replace']) },
  { name: 'gdocs_insert_text', description: 'Insert text into a Google Doc at the start, the end, or right after a unique piece of text (afterText). Needs expectedRevisionId; refused if the doc changed since, or if afterText is found 0 or several times.',
    inputSchema: obj({ documentId: S('Doc id.'), expectedRevisionId: S('Revision id from your read.'), text: S('Text to insert.'), position: { type: 'string', enum: ['start', 'end'], description: 'Default end. Ignored with afterText.' }, afterText: S('Insert right after this text; it must appear exactly once in the body.') }, ['documentId', 'expectedRevisionId', 'text']) },
  { name: 'gsheets_read_range', description: 'Read cells from a sheet (A1 range like "Tab!A1:D20").', inputSchema: obj({ spreadsheetId: S('Spreadsheet id.'), range: S('A1 range.') }, ['spreadsheetId', 'range']) },
  { name: 'gsheets_update_range', description: 'Write cells (at most 5000; range must be a cell range like "Tab!A1" or "Tab!B3:D10"). Saves every cell the write can touch first. Undo = gsheets_update_range with the returned undo.range, undo.values and undo.valueInputOption; undo.exact false (a typed-in error value) carries a note on what does not come back.',
    inputSchema: obj({ spreadsheetId: S('Spreadsheet id.'), range: S('A1 range.'), values: values2d, valueInputOption: { type: 'string', enum: ['USER_ENTERED', 'RAW'] } }, ['spreadsheetId', 'range', 'values']) },
  { name: 'gsheets_append_rows', description: 'Append rows after the table in a range. Returns updatedRange (the undo is clearing those rows).',
    inputSchema: obj({ spreadsheetId: S('Spreadsheet id.'), range: S('A1 range of the table, e.g. "Log!A:F".'), values: values2d, valueInputOption: { type: 'string', enum: ['USER_ENTERED', 'RAW'] } }, ['spreadsheetId', 'range', 'values']) },
];

const colIndex = (L) => [...L.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
export const colName = (n) => { let out = ''; for (let x = n + 1; x > 0; x = Math.floor((x - 1) / 26)) out = String.fromCharCode(65 + ((x - 1) % 26)) + out; return out; };
/**
 * A cell range ("Tab!B3:D4", "'My tab'!A1", "A1") as { sheet, r0, c0, rows, cols }, 0-based. null for anything
 * whose cells cannot be counted: whole columns or rows, named ranges.
 */
export function parseA1(range) {
  const m = /^(?:('(?:[^']|'')+'|[^'!]+)!)?\$?([A-Za-z]{1,3})\$?(\d{1,7})(?::\$?([A-Za-z]{1,3})\$?(\d{1,7}))?$/.exec(String(range).trim());
  if (!m) return null;
  const ca = colIndex(m[2]); const ra = Number(m[3]) - 1;
  const cb = m[4] ? colIndex(m[4]) : ca; const rb = m[5] ? Number(m[5]) - 1 : ra;
  if (ra < 0 || rb < 0) return null;
  return { sheet: m[1] ?? null, r0: Math.min(ra, rb), c0: Math.min(ca, cb), rows: Math.abs(rb - ra) + 1, cols: Math.abs(cb - ca) + 1 };
}
const a1 = ({ sheet, r0, c0 }, rows, cols) => `${sheet ? `${sheet}!` : ''}${colName(c0)}${r0 + 1}:${colName(c0 + cols - 1)}${r0 + rows}`;

function cells(a) {
  const v = a?.values;
  if (!Array.isArray(v) || !v.length || !v.every((r) => Array.isArray(r))) throw new ToolError('values must be a list of rows (each a list of cells).');
  let n = 0;
  for (const r of v) for (const c of r) { n++; if (!(c === null || ['string', 'number', 'boolean'].includes(typeof c))) throw new ToolError('Each cell must be text, a number, true/false or null.'); }
  if (n > MAX_CELLS) throw new ToolError(`At most ${MAX_CELLS} cells per call. Nothing was changed.`);
  return v;
}

/**
 * The tools over an injected fetch (tests pass a fake). apiBase, a loopback address, stands in for Google's hosts.
 * redact: the scrubber the sign-in registers every secret with; every text that is cut short is scrubbed whole first.
 */
export function createGoogle({ fetchImpl = globalThis.fetch, clientSecretPath, tokenPath, owner = '', calendars, apiBase = '', roots, now = Date.now, redact = makeRedactor() } = {}) {
  owner = ownerOf(owner);
  calendars ??= loadCalendars('', owner);
  const auth = createAuth({ fetchImpl, clientSecretPath, tokenPath, redact, now,
    tokenUrl: apiBase ? `${apiBase}/oauth2.googleapis.com/token` : 'https://oauth2.googleapis.com/token' });
  const saveRoots = roots ?? [...new Set(['/tmp', os.tmpdir(), path.join(os.homedir(), '.gemini/antigravity-cli/brain')])];
  const writable = (calendarId) => assertWritableCalendar(calendarId ?? 'primary', owner);

  const url = (host, p, q) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q ?? {})) { if (v === undefined || v === null) continue; for (const x of [].concat(v)) qs.append(k, String(x)); }
    const s = qs.toString();
    return `${apiBase ? `${apiBase}/${host}` : `https://${host}`}${p}${s ? `?${s}` : ''}`;
  };
  async function g(method, host, p, { q, json, body, headers, as } = {}) {
    for (let attempt = 0; ; attempt++) {
      const tok = await auth.token();
      try {
        return await request(fetchImpl, url(host, p, q), { method, as, redact, label: `${method} ${host}${p.slice(0, 80)}`,
          body: json !== undefined ? JSON.stringify(json) : body,
          headers: { authorization: `Bearer ${tok}`, ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...headers } });
      } catch (e) {
        if (e.status === 401 && attempt === 0) { auth.refuse(tok); continue; }
        throw e;
      }
    }
  }
  const GM = 'gmail.googleapis.com'; const W = 'www.googleapis.com'; const DOCS = 'docs.googleapis.com'; const SH = 'sheets.googleapis.com';
  const gm = (p) => `/gmail/v1/users/me${p}`;
  const enc = encodeURIComponent;

  // -- Gmail --
  const META = ['From', 'To', 'Cc', 'Subject', 'Date'];
  async function searchThreads(a) {
    const query = str(a, 'query', { required: true, max: 1000 });
    const r = await g('GET', GM, gm('/threads'), { q: { q: query, maxResults: int(a, 'maxResults', 20, 1, 50), includeSpamTrash: bool(a, 'includeSpamTrash', false) } });
    const threads = await pool(r.threads ?? [], 5, async (t) => {
      const full = await g('GET', GM, gm(`/threads/${enc(t.id)}`), { q: { format: 'metadata', metadataHeaders: META } });
      const last = full.messages?.at(-1) ?? {};
      const h = headerMap(last.payload);
      return { threadId: t.id, snippet: t.snippet ?? last.snippet, messages: full.messages?.length ?? 0, from: h.from, to: h.to, cc: h.cc, subject: h.subject, date: h.date, labelIds: last.labelIds ?? [] };
    });
    return { query, count: threads.length, threads };
  }
  /**
   * A message read whole: a long body Gmail keeps behind an attachment id is fetched (up to 5 MB) and one that cannot
   * be is marked bodyIncomplete; the body is scrubbed before it is cut to max (bodyTruncated says so).
   */
  async function hydrated(m, max) {
    const fetched = {};
    for (const b of bodyAttachmentIds(m)) {
      if (!m.id || b.size > MAX_BODY_FETCH) continue;
      try { fetched[b.attachmentId] = (await g('GET', GM, gm(`/messages/${enc(m.id)}/attachments/${enc(b.attachmentId)}`))).data; } catch { /* left incomplete */ }
    }
    return readMessage(m, max, fetched, redact);
  }
  async function getThread(a) {
    const threadId = id(a, 'threadId');
    const max = int(a, 'maxBodyChars', 12_000, 500, 100_000);
    const t = await g('GET', GM, gm(`/threads/${enc(threadId)}`), { q: { format: 'full' } });
    let left = MAX_THREAD_BODY;
    const messages = await pool(t.messages ?? [], 3, (m) => hydrated(m, max));
    for (const m of messages) { // the thread as a whole stays bounded: later bodies are cut once the budget is spent
      if (m.body.length > left) { m.body = m.body.slice(0, left); m.bodyTruncated = true; }
      left -= m.body.length;
    }
    return { threadId: t.id, messages };
  }
  async function listDrafts(a) {
    const r = await g('GET', GM, gm('/drafts'), { q: { maxResults: int(a, 'maxResults', 20, 1, 50) } });
    const drafts = await pool(r.drafts ?? [], 5, async (d) => {
      const full = await g('GET', GM, gm(`/drafts/${enc(d.id)}`), { q: { format: 'metadata' } });
      const h = headerMap(full.message?.payload);
      return { draftId: d.id, messageId: full.message?.id, threadId: full.message?.threadId, to: h.to, cc: h.cc, subject: h.subject, snippet: full.message?.snippet };
    });
    return { count: drafts.length, drafts };
  }
  async function readDraft(draftId) {
    const d = await g('GET', GM, gm(`/drafts/${enc(draftId)}`), { q: { format: 'full' } });
    const m = await hydrated(d.message ?? {}, MAX_DRAFT_BODY);
    return { draftId: d.id, messageId: m.messageId, threadId: m.threadId, to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, inReplyTo: m.inReplyTo, references: m.references,
      body: m.body, bodyTruncated: m.bodyTruncated, ...(m.bodyIncomplete ? { bodyIncomplete: true } : {}), attachments: m.attachments };
  }
  const getDraft = (a) => readDraft(id(a, 'draftId'));
  function draftMessage(a) {
    const to = a?.to;
    if (to === undefined || to === null || (typeof to === 'string' && !to.trim()) || (Array.isArray(to) && !to.length)) throw new ToolError('to is required.');
    const subject = str(a, 'subject', { required: true, max: 900, empty: true }) ?? '';
    const body = str(a, 'body', { required: true, max: 500_000, empty: true }) ?? '';
    const threadId = id(a, 'threadId', { required: false });
    const raw = buildRaw({ to, cc: a.cc, bcc: a.bcc, subject, body, inReplyTo: str(a, 'inReplyTo', { max: 2000 }), references: str(a, 'references', { max: 8000 }) });
    return { raw, ...(threadId ? { threadId } : {}) };
  }
  async function createDraft(a) {
    const message = draftMessage(a);
    const d = await g('POST', GM, gm('/drafts'), { json: { message } });
    return { draftId: d.id, messageId: d.message?.id, threadId: d.message?.threadId, sent: false };
  }
  async function updateDraft(a) {
    const draftId = id(a, 'draftId');
    const message = draftMessage(a);
    const d = await g('PUT', GM, gm(`/drafts/${enc(draftId)}`), { json: { id: draftId, message } });
    return { draftId: d.id, messageId: d.message?.id, threadId: d.message?.threadId, sent: false };
  }
  async function deleteDraft(a) {
    const draftId = id(a, 'draftId');
    const prior = await readDraft(draftId);
    // The returned copy is the only way back: a draft whose body could not be read whole is never deleted.
    if (prior.bodyIncomplete || prior.bodyTruncated) {
      throw new ToolError(`Refused: draft ${draftId}'s body could not be read ${prior.bodyIncomplete ? 'at all' : 'whole'}, so it could not be re-created after deleting. Nothing was deleted; delete it in Gmail if that is intended.`);
    }
    await g('DELETE', GM, gm(`/drafts/${enc(draftId)}`), { as: 'none' });
    return { deleted: prior };
  }
  async function listLabels() {
    const r = await g('GET', GM, gm('/labels'));
    return { labels: (r.labels ?? []).map((l) => ({ id: l.id, name: l.name, type: l.type })) };
  }
  async function labelThread(a) {
    const threadId = id(a, 'threadId');
    const list = (k) => { const v = a?.[k]; if (v === undefined || v === null) return []; if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.trim())) throw new ToolError(`${k} must be a list of label ids or names.`); return v.map((x) => x.trim()); };
    const add = list('addLabelIds'); const remove = list('removeLabelIds');
    if (!add.length && !remove.length) throw new ToolError('Give addLabelIds or removeLabelIds.');
    const { labels } = await listLabels();
    const resolve = (x) => {
      const hit = labels.find((l) => l.id === x) ?? labels.find((l) => String(l.name).toLowerCase() === x.toLowerCase());
      if (!hit) throw new ToolError(`No label "${x.slice(0, 80)}". gmail_list_labels shows them. Nothing changed.`);
      return hit.id;
    };
    const addIds = add.map(resolve); const removeIds = remove.map(resolve);
    if (addIds.some((x) => x === 'TRASH' || x === 'SPAM')) throw new ToolError('Refused: trashing or marking spam is not done from here. Nothing changed.');
    const t = await g('POST', GM, gm(`/threads/${enc(threadId)}/modify`), { json: { addLabelIds: addIds, removeLabelIds: removeIds } });
    return { threadId, added: addIds, removed: removeIds, labelIds: t.messages?.at(-1)?.labelIds, undo: { addLabelIds: removeIds, removeLabelIds: addIds } };
  }
  async function downloadAttachment(a) {
    const messageId = id(a, 'messageId');
    let attachmentId = id(a, 'attachmentId', { required: false, re: /^[\w-]+$/, maxLen: 2048 });
    const partId = id(a, 'partId', { required: false, re: /^[\d.]+$/, maxLen: 64 });
    if (!attachmentId && !partId) throw new ToolError('Give attachmentId, or partId for a small attachment sent inline.');
    const target = checkSavePath(a?.savePath, saveRoots);
    let data;
    if (!attachmentId) { // a small attachment Gmail sends inside the message itself
      const part = partById(await g('GET', GM, gm(`/messages/${enc(messageId)}`), { q: { format: 'full' } }), partId);
      if (!part?.filename) throw new ToolError(`Message ${messageId} has no attachment part ${partId}.`);
      if (part.body?.data !== undefined) data = part.body.data; else attachmentId = part.body?.attachmentId;
    }
    if (data === undefined) {
      const r = await g('GET', GM, gm(`/messages/${enc(messageId)}/attachments/${enc(attachmentId)}`));
      if (Number(r.size) > MAX_ATTACHMENT) throw new ToolError('The attachment is over 25 MB; not saved.');
      data = r.data;
    }
    const buf = fromB64url(data);
    if (buf.length > MAX_ATTACHMENT) throw new ToolError('The attachment is over 25 MB; not saved.');
    return { savedTo: writeAttachment(target, buf), bytes: buf.length };
  }

  // -- Calendar --
  const calendarOf = (raw) => {
    const given = String(raw ?? 'primary').trim() || 'primary';
    const n = given.toLowerCase();
    const own = n === 'primary' || (owner !== '' && n === owner);
    const c = calendars.find((x) => x.id.toLowerCase() === n || (own && x.alias === 'primary'));
    const closed = own && ownClosed(owner);
    // "primary" is asked for by the owner's address when that is known: what was checked is what is read.
    return { apiId: own && owner ? owner : c?.id ?? given, busyOnly: closed || c?.busyOnly === true || isProtected(n), ...(closed && !owner ? { why: UNNAMED } : {}) };
  };
  const cal = (cid, p = '') => `/calendar/v3/calendars/${enc(cid)}/events${p}`;
  async function listEvents(a) {
    const c = calendarOf(str(a, 'calendarId', { max: 300 }));
    const timeMin = rfc3339(a?.timeMin, 'timeMin') ?? (a?.timeMax ? undefined : new Date(now()).toISOString());
    const timeMax = rfc3339(a?.timeMax, 'timeMax');
    if (c.busyOnly) {
      // Every busy block in the window (up to 5 pages, 500 blocks); a block marked free (transparent) is not busy.
      const events = []; let pageToken; let pages = 0;
      do {
        const r = await g('GET', W, cal(c.apiId), { q: { singleEvents: true, orderBy: 'startTime', timeMin, timeMax, maxResults: 100, pageToken } });
        for (const e of r.items ?? []) if (e.transparency !== 'transparent' && e.status !== 'cancelled') events.push({ start: e.start, end: e.end, status: e.status, busyOnly: true });
        pageToken = r.nextPageToken; pages++;
      } while (pageToken && pages < 5 && events.length < 500);
      return { calendarId: c.apiId, busyOnly: true, note: c.why ?? BUSY_NOTE, events: events.slice(0, 500), ...(pageToken || events.length > 500 ? { truncated: true } : {}) };
    }
    const r = await g('GET', W, cal(c.apiId), { q: { singleEvents: true, orderBy: 'startTime', timeMin, timeMax, maxResults: int(a, 'maxResults', 50, 1, 250) } });
    return { calendarId: c.apiId, events: (r.items ?? []).map((e) => listed(eventOut(e, redact))), more: Boolean(r.nextPageToken) };
  }
  async function getEvent(a) {
    const c = calendarOf(str(a, 'calendarId', { max: 300 }));
    if (c.busyOnly) throw new ToolError(c.why ?? BUSY_GET);
    const eventId = id(a, 'eventId');
    return eventOut(await g('GET', W, cal(c.apiId, `/${enc(eventId)}`)), redact);
  }
  async function searchEvents(a) {
    const c = calendarOf(str(a, 'calendarId', { max: 300 }));
    if (c.busyOnly) throw new ToolError(c.why ?? BUSY_SEARCH);
    const query = str(a, 'query', { required: true, max: 500 });
    const r = await g('GET', W, cal(c.apiId), { q: { q: query, singleEvents: true, orderBy: 'startTime', timeMin: rfc3339(a?.timeMin, 'timeMin'), timeMax: rfc3339(a?.timeMax, 'timeMax'), maxResults: int(a, 'maxResults', 25, 1, 250) } });
    return { calendarId: c.apiId, query, events: (r.items ?? []).map((e) => listed(eventOut(e, redact))) };
  }
  async function createEvent(a) {
    const cid = writable(a?.calendarId);
    const summary = str(a, 'summary', { required: true, max: 1000 });
    const ev = { summary, start: when(a?.start, 'start'), end: when(a?.end, 'end') };
    const description = str(a, 'description', { max: 8000 }); if (description) ev.description = description;
    const location = str(a, 'location', { max: 1000 }); if (location) ev.location = location;
    if (a?.attendees !== undefined) ev.attendees = attendeesOf(a.attendees);
    const meet = bool(a, 'addMeetLink', false);
    if (meet) ev.conferenceData = { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } };
    assertNotProtectedInvite(ev); // a protected guest is never invited from here, before any network call
    const e = await g('POST', W, cal(cid), { q: { sendUpdates: oneOf(a, 'sendUpdates', ['none', 'all', 'externalOnly'], 'none'), ...(meet ? { conferenceDataVersion: 1 } : {}) }, json: ev });
    return { id: e.id, htmlLink: e.htmlLink, meetUrl: meetUrl(e), summary: e.summary, start: e.start, end: e.end };
  }
  async function updateEvent(a) {
    const cid = writable(a?.calendarId);
    const eventId = id(a, 'eventId');
    const patch = a?.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) throw new ToolError('patch must be an object with at least one field.');
    const bad = Object.keys(patch).filter((k) => !PATCHABLE.includes(k));
    if (bad.length) throw new ToolError(`patch may not change: ${bad.join(', ')}. Allowed: ${PATCHABLE.join(', ')}.`);
    const body = { ...patch };
    if ('start' in body) body.start = when(body.start, 'start');
    if ('end' in body) body.end = when(body.end, 'end');
    if ('attendees' in body) { body.attendees = attendeesOf(body.attendees); assertNotProtectedInvite({ attendees: body.attendees }); } // before any network call
    const sendUp = oneOf(a, 'sendUpdates', ['none', 'all', 'externalOnly'], 'none');
    const before = await g('GET', W, cal(cid, `/${enc(eventId)}`));
    assertNotProtectedInvite(before); // a guest's copy of a protected invite: changing it can change the answer sent back
    const prior = Object.fromEntries(Object.keys(body).map((k) => [k, before[k] ?? null]));
    const after = await g('PATCH', W, cal(cid, `/${enc(eventId)}`), { q: { sendUpdates: sendUp }, json: body });
    return { eventId, prior, updated: eventOut(after, redact) };
  }
  async function deleteEvent(a) {
    const cid = writable(a?.calendarId);
    const eventId = id(a, 'eventId');
    const sendUp = oneOf(a, 'sendUpdates', ['none', 'all', 'externalOnly'], 'none');
    const prior = await g('GET', W, cal(cid, `/${enc(eventId)}`));
    assertNotProtectedInvite(prior); // removing an invitation declines it
    await g('DELETE', W, cal(cid, `/${enc(eventId)}`), { q: { sendUpdates: sendUp }, as: 'none' });
    return { deleted: prior };
  }
  async function respondToEvent(a) {
    const cid = writable(a?.calendarId);
    const eventId = id(a, 'eventId');
    const status = oneOf(a, 'responseStatus', ['accepted', 'declined', 'tentative']);
    if (!status) throw new ToolError('responseStatus is required (accepted, declined or tentative).');
    const sendUp = oneOf(a, 'sendUpdates', ['none', 'all', 'externalOnly'], 'none');
    const e = await g('GET', W, cal(cid, `/${enc(eventId)}`));
    assertNotProtectedInvite(e);
    const attendees = e.attendees ?? [];
    const i = attendees.findIndex((x) => x.self || (owner && String(x.email ?? '').toLowerCase() === owner));
    if (i < 0) throw new ToolError('The owner is not on this event\'s guest list, so there is nothing to answer.');
    const priorStatus = attendees[i].responseStatus;
    const next = attendees.map((x, j) => (j === i ? { ...x, responseStatus: status } : x));
    await g('PATCH', W, cal(cid, `/${enc(eventId)}`), { q: { sendUpdates: sendUp }, json: { attendees: next } });
    return { eventId, responseStatus: status, priorResponseStatus: priorStatus };
  }

  // -- Drive --
  const DV = '/drive/v3/files';
  const FILE_FIELDS = 'id,name,mimeType,modifiedTime,webViewLink,parents,owners(displayName,emailAddress)';
  const fileId = (a, k = 'fileId') => id(a, k, { re: FILE_ID });
  const DOC = 'application/vnd.google-apps.document';
  async function searchFiles(a) {
    const query = str(a, 'query', { required: true, max: 2000 }).trim();
    const shared = bool(a, 'includeSharedDrives', true);
    const esc = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = query.startsWith('q:') ? query.slice(2).trim() : `(name contains '${esc(query)}' or fullText contains '${esc(query)}') and trashed = false`;
    const r = await g('GET', W, DV, { q: { q, pageSize: int(a, 'pageSize', 20, 1, 100), fields: `files(${FILE_FIELDS}),nextPageToken`, supportsAllDrives: true, ...(shared ? { includeItemsFromAllDrives: true, corpora: 'allDrives' } : {}) } });
    return { files: r.files ?? [], more: Boolean(r.nextPageToken) };
  }
  async function recentFiles(a) {
    const r = await g('GET', W, DV, { q: { q: 'trashed = false', orderBy: 'modifiedTime desc', pageSize: int(a, 'pageSize', 20, 1, 100), fields: `files(${FILE_FIELDS})`, supportsAllDrives: true, includeItemsFromAllDrives: true, corpora: 'allDrives' } });
    return { files: r.files ?? [] };
  }
  const docRevision = async (docId) => (await g('GET', DOCS, `/v1/documents/${enc(docId)}`, { q: { fields: 'revisionId' } })).revisionId;
  async function fileMeta(a) {
    const fid = fileId(a);
    const m = await g('GET', W, `${DV}/${enc(fid)}`, { q: { fields: `${FILE_FIELDS},createdTime,size,headRevisionId,version,trashed,lastModifyingUser(displayName,emailAddress),driveId`, supportsAllDrives: true } });
    if (m.mimeType === DOC) m.revisionId = await docRevision(fid);
    return m;
  }
  async function permissions(a) {
    const fid = fileId(a);
    const r = await g('GET', W, `${DV}/${enc(fid)}/permissions`, { q: { fields: 'permissions(id,type,role,emailAddress,domain)', supportsAllDrives: true } });
    return { fileId: fid, permissions: r.permissions ?? [] };
  }
  async function revisions(a) {
    const fid = fileId(a);
    const r = await g('GET', W, `${DV}/${enc(fid)}/revisions`, { q: { pageSize: int(a, 'pageSize', 20, 1, 200), fields: 'revisions(id,modifiedTime,lastModifyingUser(displayName,emailAddress),size,mimeType)' } });
    return { fileId: fid, revisions: r.revisions ?? [] };
  }
  const TEXTISH = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|x-ndjson|csv)\b)/;
  async function readContent(a) {
    const fid = fileId(a);
    const format = oneOf(a, 'format', ['text', 'markdown'], 'text');
    const maxChars = int(a, 'maxChars', 80_000, 1000, 500_000);
    const m = await g('GET', W, `${DV}/${enc(fid)}`, { q: { fields: 'id,name,mimeType,modifiedTime,webViewLink,size', supportsAllDrives: true } });
    const out = { fileId: fid, name: m.name, mimeType: m.mimeType, modifiedTime: m.modifiedTime, webViewLink: m.webViewLink };
    const exp = (mime) => g('GET', W, `${DV}/${enc(fid)}/export`, { q: { mimeType: mime }, as: 'text' });
    let content;
    if (m.mimeType === DOC) {
      // The revision is read before and after the export: they match only if the text belongs to that revision.
      for (let tries = 0; ; tries++) {
        const before = await docRevision(fid);
        content = await exp(format === 'markdown' ? 'text/markdown' : 'text/plain');
        const after = await docRevision(fid);
        if (before === after) { out.revisionId = after; break; }
        if (tries >= 2) throw new ToolError('The doc kept changing while it was read (someone is typing in it). Try again in a moment.');
      }
    } else if (m.mimeType === 'application/vnd.google-apps.spreadsheet') {
      const s = await g('GET', SH, `/v4/spreadsheets/${enc(fid)}`, { q: { fields: 'sheets.properties(title,sheetId)' } });
      out.tabs = (s.sheets ?? []).map((x) => x.properties?.title);
      out.note = 'content is the first tab as CSV; read other tabs with gsheets_read_range.';
      content = await exp('text/csv');
    } else if (m.mimeType === 'application/vnd.google-apps.presentation') content = await exp('text/plain');
    else if (TEXTISH.test(m.mimeType ?? '') || /\.(md|txt|csv|json|ya?ml|log|tsv)$/i.test(m.name ?? '')) {
      // 16 KiB past the most maxChars can take, so a secret running past the cut arrives whole and is scrubbed whole.
      const bytes = await g('GET', W, `${DV}/${enc(fid)}`, { q: { alt: 'media', supportsAllDrives: true }, headers: { range: `bytes=0-${maxChars * 4 + 16 * 1024}` }, as: 'bytes' });
      content = bytes.toString('utf8');
    } else throw new ToolError(`${m.mimeType} is not readable as text here.`);
    content = redact(content); // whole, before the cut
    out.truncated = content.length > maxChars;
    out.content = out.truncated ? content.slice(0, maxChars) : content;
    return out;
  }
  /**
   * Where a new file goes. No folderId: the root of My Drive, private. A folderId: the folder is read first, and one in
   * a shared drive or shared with anyone is refused unless allowSharedFolder is true, since the new file would be
   * visible to everyone the folder is shared with.
   */
  async function placeOf(a) {
    const f = id(a, 'folderId', { required: false, re: FILE_ID });
    const allow = bool(a, 'allowSharedFolder', false);
    if (!f) return { meta: {}, q: {}, visibility: 'private' };
    const m = await g('GET', W, `${DV}/${enc(f)}`, { q: { fields: 'id,name,mimeType,driveId,shared,permissions(id,type,role,emailAddress,domain)', supportsAllDrives: true } });
    if (m.mimeType !== 'application/vnd.google-apps.folder') throw new ToolError(`${f} is not a folder. Nothing was created.`);
    const others = (m.permissions ?? []).filter((x) => x.role !== 'owner');
    const shared = Boolean(m.driveId) || m.shared === true || others.length > 0;
    if (shared && !allow) {
      throw new ToolError(`Folder "${m.name}" is ${m.driveId ? 'in a shared drive' : 'shared'}, so a file made there is visible to everyone it is shared with. Nothing was created. Leave folderId out for a private file in My Drive, or pass allowSharedFolder: true if that sharing is intended.`);
    }
    return { meta: { parents: [f] }, q: m.driveId ? { supportsAllDrives: true } : {}, visibility: shared ? 'inherits_folder_sharing' : 'private',
      folder: { id: f, name: m.name, ...(m.driveId ? { sharedDrive: m.driveId } : {}), sharedWith: others.map((x) => x.emailAddress ?? x.domain ?? x.type) } };
  }
  async function createDoc(a) {
    const title = str(a, 'title', { required: true, max: 500 });
    const content = str(a, 'content', { max: 1_000_000, empty: true }) ?? '';
    const place = await placeOf(a);
    // ignoreDefaultVisibility: a domain's default "anyone in the org can find it" never applies, so private means private.
    const f = await g('POST', W, DV, { q: { ...place.q, ignoreDefaultVisibility: true, fields: 'id,name,webViewLink' }, json: { name: title, mimeType: DOC, ...place.meta } });
    let revisionId;
    if (content) revisionId = (await g('POST', DOCS, `/v1/documents/${enc(f.id)}:batchUpdate`, { json: { requests: [{ insertText: { location: { index: 1 }, text: content } }] } })).writeControl?.requiredRevisionId;
    revisionId ??= await docRevision(f.id);
    return { fileId: f.id, title: f.name, webViewLink: f.webViewLink, revisionId, visibility: place.visibility, ...(place.folder ? { folder: place.folder } : {}),
      notice: place.visibility === 'private' ? 'Private doc created.' : `Doc created in shared folder "${place.folder.name}": everyone that folder is shared with can see it.` };
  }
  async function createFile(a) {
    const name = str(a, 'name', { required: true, max: 500 }).trim();
    const content = str(a, 'content', { required: true, max: 5_000_000, empty: true }) ?? '';
    const mimeType = str(a, 'mimeType', { max: 200 }) ?? 'text/plain';
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(mimeType) || mimeType.startsWith('application/vnd.google-apps')) throw new ToolError('mimeType must be an ordinary file type (use gdrive_create_doc for a Google Doc).');
    const boundary = `sb-${crypto.randomUUID()}`;
    const place = await placeOf(a);
    const body = `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, mimeType, ...place.meta })}\r\n--${boundary}\r\ncontent-type: ${mimeType}; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
    const f = await g('POST', W, '/upload/drive/v3/files', { q: { uploadType: 'multipart', ...place.q, ignoreDefaultVisibility: true, fields: 'id,name,mimeType,webViewLink' }, body, headers: { 'content-type': `multipart/related; boundary=${boundary}` } });
    return { fileId: f.id, name: f.name, mimeType: f.mimeType, webViewLink: f.webViewLink, visibility: place.visibility, ...(place.folder ? { folder: place.folder } : {}) };
  }

  // -- Docs: guarded edits --
  const STALE = 'Document changed since you read it (live revision differs). Re-read with gdrive_read_file_content and reconcile before editing.';
  const liveDoc = (docId) => g('GET', DOCS, `/v1/documents/${enc(docId)}`, { q: { includeTabsContent: true } });
  function editArgs(a) {
    const documentId = id(a, 'documentId', { re: FILE_ID });
    const rev = str(a, 'expectedRevisionId', { max: 500 });
    if (!rev) throw new ToolError('expectedRevisionId is required: read the doc with gdrive_read_file_content first and pass its revisionId. Nothing was changed.');
    return { documentId, rev };
  }
  async function replaceText(a) {
    const { documentId, rev } = editArgs(a);
    const find = str(a, 'find', { max: 30_000 });
    if (!find) throw new ToolError('find must not be empty. Nothing was changed.');
    if (typeof a?.replace !== 'string') throw new ToolError('replace is required (it may be an empty string).');
    if (a.replace.length > 30_000) throw new ToolError('replace is too long.');
    const matchCase = bool(a, 'matchCase', true);
    const expected = a?.expectedOccurrences;
    if (expected !== undefined && (!Number.isInteger(expected) || expected < 0)) throw new ToolError('expectedOccurrences must be a whole number.');
    const live = await liveDoc(documentId);
    if (live.revisionId !== rev) throw new ToolError(STALE);
    const count = docOccurrences(live, find, matchCase);
    if (expected !== undefined && count !== expected) throw new ToolError(`The doc holds ${count} occurrence(s), not ${expected}. Nothing was changed.`);
    if (!count) return { documentId, priorRevisionId: rev, newRevisionId: rev, occurrencesChanged: 0, note: 'The text was not found. Nothing was changed.' };
    const r = await g('POST', DOCS, `/v1/documents/${enc(documentId)}:batchUpdate`, { json: {
      requests: [{ replaceAllText: { containsText: { text: find, matchCase }, replaceText: a.replace } }], writeControl: { requiredRevisionId: rev } } });
    return { documentId, priorRevisionId: rev, newRevisionId: r.writeControl?.requiredRevisionId ?? null, occurrencesChanged: r.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0 };
  }
  async function insertText(a) {
    const { documentId, rev } = editArgs(a);
    const text = str(a, 'text', { max: 1_000_000 });
    if (!text) throw new ToolError('text must not be empty. Nothing was changed.');
    const position = oneOf(a, 'position', ['start', 'end'], 'end');
    const afterText = str(a, 'afterText', { max: 30_000 });
    const live = await liveDoc(documentId);
    if (live.revisionId !== rev) throw new ToolError(STALE);
    const tab = docTabs(live)[0];
    const content = tab.d.body?.content ?? [];
    let index;
    if (afterText) {
      const spans = segmentSpans(content);
      const n = spans.reduce((t, sp) => t + countIn(sp.text, afterText, true), 0);
      if (n !== 1) throw new ToolError(`afterText appears ${n} times in the doc body; it must appear exactly once. Nothing was changed.`);
      const sp = spans.find((x) => x.text.includes(afterText));
      index = sp.indexAt(sp.text.indexOf(afterText) + afterText.length - 1) + 1;
    } else if (position === 'start') index = 1;
    else index = Math.max(1, (content.at(-1)?.endIndex ?? 2) - 1);
    const r = await g('POST', DOCS, `/v1/documents/${enc(documentId)}:batchUpdate`, { json: {
      requests: [{ insertText: { text, location: { index, ...(tab.tabId ? { tabId: tab.tabId } : {}) } } }], writeControl: { requiredRevisionId: rev } } });
    return { documentId, priorRevisionId: rev, newRevisionId: r.writeControl?.requiredRevisionId ?? null, insertedAt: index };
  }

  // -- Sheets --
  const sheetArgs = (a) => ({ sid: id(a, 'spreadsheetId', { re: FILE_ID }), range: str(a, 'range', { required: true, max: 500 }) });
  const vals = (sid, range, p = '') => `/v4/spreadsheets/${enc(sid)}/values/${enc(range)}${p}`;
  async function readRange(a) {
    const { sid, range } = sheetArgs(a);
    const r = await g('GET', SH, vals(sid, range));
    return { range: r.range, values: r.values ?? [] };
  }
  async function updateRange(a) {
    const { sid, range } = sheetArgs(a);
    const values = cells(a);
    const opt = oneOf(a, 'valueInputOption', ['USER_ENTERED', 'RAW'], 'USER_ENTERED');
    const at = parseA1(range);
    if (!at) throw new ToolError('range must be a cell range like "Tab!A1" or "Tab!B3:D10" (not whole columns or rows, not a named range), so the cells it changes can be saved first. Nothing was changed.');
    // Everything the write can touch: the range as given, grown to the values where they spill past it (a single-cell anchor).
    const rows = Math.max(at.rows, values.length);
    const cols = Math.max(at.cols, ...values.map((r) => r.length));
    if (rows * cols > MAX_CELLS) throw new ToolError(`That write covers ${rows * cols} cells; at most ${MAX_CELLS} per call, so its undo stays whole. Nothing was changed.`);
    const target = a1(at, rows, cols);
    // Each cell as typed (userEnteredValue): a formula is formulaValue, the text "=B1" is stringValue, so the two can
    // never be mistaken for each other. effectiveValue is what the cell showed.
    const snap = await g('GET', SH, `/v4/spreadsheets/${enc(sid)}`, { q: { ranges: target, fields: 'sheets.data(startRow,startColumn,rowData.values(userEnteredValue,effectiveValue))' } });
    if (!Array.isArray(snap.sheets) || !snap.sheets.length) throw new ToolError('Sheets did not return the cells this write would change, so they could not be saved first. Nothing was changed.');
    const data = snap.sheets[0].data?.[0] ?? {}; // an all-blank range comes back with no rows
    const dr = at.r0 - (data.startRow ?? 0); const dc = at.c0 - (data.startColumn ?? 0); // proto JSON leaves out a 0
    const cell = (i, j) => data.rowData?.[i + dr]?.values?.[j + dc] ?? {};
    const shown = (v) => (!v ? '' : 'formulaValue' in v ? v.formulaValue : 'numberValue' in v ? v.numberValue : 'boolValue' in v ? v.boolValue
      : 'stringValue' in v ? v.stringValue : 'errorValue' in v ? `#${v.errorValue?.type ?? 'ERROR'}` : '');
    // Full rectangles, blanks as "": writing one back clears what the write filled (Sheets trims trailing blanks).
    const grid = (f) => Array.from({ length: rows }, (_r, i) => Array.from({ length: cols }, (_c, j) => f(cell(i, j))));
    const entered = grid((c) => shown(c.userEnteredValue));
    const effective = grid((c) => shown(c.effectiveValue));
    const kinds = grid((c) => { const u = c.userEnteredValue; return !u ? 'blank' : 'formulaValue' in u ? 'formula' : 'errorValue' in u ? 'error' : 'stringValue' in u ? 'text' : 'literal'; });
    const any = (k) => kinds.some((r) => r.includes(k));
    const hasFormulas = any('formula'); const hasErrors = any('error');
    // RAW puts literals back exactly. With formulas, USER_ENTERED puts them back, and every text cell goes with a quote
    // prefix ("'=B1", "'001"), which Sheets keeps as that exact text instead of reading it as a formula, number or date.
    const undoValues = kinds.map((r, i) => r.map((k, j) => (k === 'blank' || k === 'error' ? '' : k === 'text' && hasFormulas ? `'${entered[i][j]}` : entered[i][j])));
    const undo = { range: target, values: undoValues, valueInputOption: hasFormulas ? 'USER_ENTERED' : 'RAW', exact: !hasErrors,
      ...(hasErrors ? { note: 'Some cells held a typed-in error value (for example #N/A); an undo leaves those cells blank.' } : {}) };
    const r = await g('PUT', SH, vals(sid, range), { q: { valueInputOption: opt }, json: { range, majorDimension: 'ROWS', values } });
    return { updatedRange: r.updatedRange, updatedCells: r.updatedCells, priorRange: target, priorValues: entered, priorRawValues: effective, priorHasFormulas: hasFormulas, undo };
  }
  async function appendRows(a) {
    const { sid, range } = sheetArgs(a);
    const values = cells(a);
    const opt = oneOf(a, 'valueInputOption', ['USER_ENTERED', 'RAW'], 'USER_ENTERED');
    const r = await g('POST', SH, vals(sid, range, ':append'), { q: { valueInputOption: opt, insertDataOption: 'INSERT_ROWS' }, json: { range, majorDimension: 'ROWS', values } });
    return { updatedRange: r.updates?.updatedRange, updatedRows: r.updates?.updatedRows, updatedCells: r.updates?.updatedCells };
  }

  const handlers = {
    gmail_search_threads: searchThreads, gmail_get_thread: getThread, gmail_list_drafts: listDrafts, gmail_get_draft: getDraft,
    gmail_create_draft: createDraft, gmail_update_draft: updateDraft, gmail_delete_draft: deleteDraft, gmail_list_labels: listLabels,
    gmail_label_thread: labelThread, gmail_download_attachment: downloadAttachment,
    gcal_list_calendars: () => ({ calendars: calendars.map(({ alias: _a, ...c }) => c) }), gcal_list_events: listEvents, gcal_get_event: getEvent,
    gcal_search_events: searchEvents, gcal_create_event: createEvent, gcal_update_event: updateEvent, gcal_delete_event: deleteEvent, gcal_respond_to_event: respondToEvent,
    gdrive_search_files: searchFiles, gdrive_list_recent_files: recentFiles, gdrive_get_file_metadata: fileMeta, gdrive_get_file_permissions: permissions,
    gdrive_list_file_revisions: revisions, gdrive_read_file_content: readContent, gdrive_create_doc: createDoc, gdrive_create_file: createFile,
    gdocs_replace_text: replaceText, gdocs_insert_text: insertText, gsheets_read_range: readRange, gsheets_update_range: updateRange, gsheets_append_rows: appendRows,
  };
  const call = async (name, args) => {
    const fn = handlers[name];
    if (!fn) throw new ToolError(`No such tool: ${name}.`);
    return fn(args && typeof args === 'object' ? args : {});
  };
  return { tools: TOOLS, call, redact };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  const owner = ownerOf(env.SB_GCAL_OWNER);
  const google = createGoogle({
    clientSecretPath: env.SB_GOOGLE_CLIENT_SECRET || path.join(CRED_DIR, 'client_secret.json'),
    tokenPath: env.SB_GOOGLE_TOKEN || path.join(CRED_DIR, 'gmail_token.json'),
    owner, calendars: loadCalendars(env.SB_GCAL_CALENDARS, owner),
    apiBase: loopbackBase(env.SB_GOOGLE_API_BASE, 'SB_GOOGLE_API_BASE'),
  });
  serve({ name: 'google', tools: google.tools, call: google.call, redact: google.redact });
}
