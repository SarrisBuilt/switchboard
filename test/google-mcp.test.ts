// The Google Workspace tool of a Gemini-run chat (scripts/google-mcp.mjs). Every call here goes to a fake: an injected
// fetch in this process, or a loopback server for the stdio round trip. Nothing reaches Google, and the real token
// file is never opened.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
// @ts-ignore: a plain .mjs script
import { buildRaw, readMessage, stripHtml, textToHtml } from '../scripts/lib/google-mime.mjs';

// Read when the script loads: a protected address, and a time zone with daylight saving.
const FENCE = { SB_GCAL_PROTECTED: 'employer.example other.example', SB_TZ: 'America/New_York' };
Object.assign(process.env, FENCE);
// @ts-ignore: a plain .mjs script
const { createGoogle, assertWritableCalendar, loadCalendars, ownerOf, checkSavePath, rfc3339, TOOLS } = await import('../scripts/google-mcp.mjs');

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'google-mcp.mjs');
const OWNER = 'owner@example.com';
const CH = 'someone@employer.example';
const SHARED = '0123456789abcdef0123456789abcdef@group.calendar.google.com';
const HOLIDAYS = 'en.usa#holiday@group.v.calendar.google.com';
const SECRET = 'CS-client-secret-value-123';
const REFRESH = 'RT-refresh-token-value-456';
const OLD_ACCESS = 'AT-old-access-token-000';
const FRESH = 'AT-fresh-access-token-789';
const CALENDARS = JSON.stringify([{ id: OWNER, summary: OWNER, accessRole: 'owner' }, { id: CH, summary: 'Work (busy blocks only)', accessRole: 'freeBusyReader', busyOnly: true },
  { id: SHARED, summary: 'Shared marketing calendar', accessRole: 'owner' }, { id: HOLIDAYS, summary: 'Holidays in United States', accessRole: 'reader' }]);

type Seen = { method: string; url: URL; headers: Record<string, string>; body: string };

function creds(t: any, token: Record<string, unknown> = { access_token: OLD_ACCESS, refresh_token: REFRESH, expiry_date: 0 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-gmcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cs = path.join(dir, 'client_secret.json'); const tk = path.join(dir, 'gmail_token.json');
  fs.writeFileSync(cs, JSON.stringify({ installed: { client_id: 'cid.apps.googleusercontent.com', client_secret: SECRET } }));
  fs.writeFileSync(tk, JSON.stringify(token));
  return { dir, cs, tk };
}

/** A fetch that checks every call keeps the fences, records it, and answers from the handler (the token host answers FRESH). */
function fake(handler: (r: Seen) => any) {
  const calls: Seen[] = [];
  const fn = async (url: string, init: any) => {
    assert.equal(init.redirect, 'error', 'no redirect is ever followed');
    assert.ok(init.signal instanceof AbortSignal, 'every call has a time limit');
    const r = { method: init.method, url: new URL(url), headers: init.headers ?? {}, body: String(init.body ?? '') };
    calls.push(r);
    const out = r.url.host === 'oauth2.googleapis.com' ? { access_token: FRESH, expires_in: 3600 } : await handler(r);
    return out instanceof Response ? out : new Response(out === undefined ? '' : JSON.stringify(out), { status: 200 });
  };
  return { fn, calls, api: () => calls.filter((c) => c.url.host !== 'oauth2.googleapis.com') };
}

function setup(t: any, handler: (r: Seen) => any = () => ({}), extra: Record<string, unknown> = {}) {
  const c = creds(t);
  const f = fake(handler);
  const g = createGoogle({ fetchImpl: f.fn, clientSecretPath: c.cs, tokenPath: c.tk, owner: OWNER, calendars: loadCalendars(CALENDARS, OWNER), ...extra });
  return { g, f, c };
}

// ---- stdio round trip ----

function rpc(env: Record<string, string>) {
  const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH!, ...FENCE, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map<number, (m: any) => void>();
  readline.createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  let n = 0;
  const ask = (method: string, params?: unknown) => new Promise<any>((resolve, reject) => {
    const id = ++n; const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 8000);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method: string) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  return { ask, notify, close: () => child.kill() };
}

function loopback(t: any, handler: (req: http.IncomingMessage, body: string) => [number, unknown]) {
  const seen: { method: string; url: string; auth: string }[] = [];
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization ?? '') });
      const [status, out] = handler(req, body);
      res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof out === 'string' ? out : JSON.stringify(out));
    });
  });
  t.after(() => srv.close());
  return new Promise<{ base: string; seen: typeof seen }>((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${(srv.address() as any).port}`, seen })));
}

test('stdio: initialize, tools/list, ping and tools/call round-trip; no send tool exists; refusals make no call; secrets are scrubbed', async (t) => {
  const c = creds(t);
  const { base, seen } = await loopback(t, (req) => {
    if (req.url === '/oauth2.googleapis.com/token') return [200, { access_token: FRESH, expires_in: 3600 }];
    if (req.url!.startsWith(`/www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(OWNER)}/events?`)) return [200, { items: [{ id: 'e1', summary: 'Standup', start: { dateTime: '2026-12-22T09:00:00-05:00' }, end: { dateTime: '2026-12-22T09:15:00-05:00' } }] }];
    if (req.url === '/gmail.googleapis.com/gmail/v1/users/me/labels') return [500, `{"error":"debug echo ${req.headers.authorization}"}`];
    return [404, { error: 'not here' }];
  });
  const s = rpc({ HOME: c.dir, SB_GOOGLE_CLIENT_SECRET: c.cs, SB_GOOGLE_TOKEN: c.tk, SB_GOOGLE_API_BASE: base, SB_GCAL_OWNER: OWNER, SB_GCAL_CALENDARS: CALENDARS });
  t.after(() => s.close());

  const init = await s.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'google');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  s.notify('notifications/initialized');
  assert.deepEqual((await s.ask('ping')).result, {});

  const names = (await s.ask('tools/list')).result.tools.map((x: any) => x.name);
  assert.equal(names.length, 31);
  for (const want of ['gmail_create_draft', 'gcal_respond_to_event', 'gdocs_replace_text', 'gsheets_update_range']) assert.ok(names.includes(want), want);
  assert.ok(!names.some((x: string) => /send/i.test(x)), `no send tool: ${names.join(', ')}`);
  const sendTry = await s.ask('tools/call', { name: 'gmail_send_message', arguments: { to: 'x@example.com' } });
  assert.equal(sendTry.result.isError, true);

  const list = await s.ask('tools/call', { name: 'gcal_list_events', arguments: { timeMin: '2026-12-22', timeMax: '2026-12-23' } });
  assert.equal(list.result.isError, undefined, list.result.content[0].text);
  assert.equal(JSON.parse(list.result.content[0].text).events[0].summary, 'Standup');

  const before = seen.length;
  const fenced = await s.ask('tools/call', { name: 'gcal_create_event', arguments: { calendarId: CH, summary: 'x', start: '2026-12-22T10:00:00', end: '2026-12-22T11:00:00' } });
  assert.equal(fenced.result.isError, true);
  assert.match(fenced.result.content[0].text, /^Refused/);
  assert.equal(seen.length, before, 'a refused write makes no request at all');

  const echoed = await s.ask('tools/call', { name: 'gmail_list_labels', arguments: {} });
  assert.equal(echoed.result.isError, true);
  assert.ok(!echoed.result.content[0].text.includes(FRESH), echoed.result.content[0].text);
  assert.match(echoed.result.content[0].text, /\[REDACTED\]/);

  assert.equal((await s.ask('resources/list')).error.code, -32601);
  for (const r of seen) assert.ok(!r.url.includes(FRESH) && !r.url.includes(SECRET) && !r.url.includes(REFRESH), `no secret in a URL: ${r.url}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(c.tk, 'utf8')).access_token, OLD_ACCESS, 'the token file is untouched');
});

test('the tool list holds no way to send mail', () => {
  assert.ok(!TOOLS.some((x: any) => /send/i.test(x.name)));
  for (const x of TOOLS) assert.equal(x.inputSchema.type, 'object');
});

// ---- the calendar write fence ----

const WRITES: [string, Record<string, unknown>][] = [
  ['gcal_create_event', { summary: 'x', start: '2026-12-22T10:00:00', end: '2026-12-22T11:00:00' }],
  ['gcal_update_event', { eventId: 'evt1', patch: { summary: 'y' } }],
  ['gcal_delete_event', { eventId: 'evt1' }],
  ['gcal_respond_to_event', { eventId: 'evt1', responseStatus: 'accepted' }],
];

test('every calendar write refuses a protected calendar, the other calendars and any third party, before any network call', async (t) => {
  const { g, f } = setup(t);
  const refused = [CH, CH.toUpperCase(), `  ${CH.replace('employer', 'Employer')}  `, 'team@other.example', SHARED, HOLIDAYS, 'other@example.org', 'primary2', '', 'first.last@EMPLOYER.example'];
  for (const [tool, args] of WRITES) {
    for (const calendarId of refused) await assert.rejects(g.call(tool, { ...args, calendarId }), /Refused/, `${tool} ${calendarId}`);
  }
  assert.equal(f.calls.length, 0, 'not even a token refresh');
  assert.throws(() => assertWritableCalendar(CH, CH), /Refused/, 'an owner naming a protected address writes nothing');
  assert.throws(() => assertWritableCalendar('primary', CH), /protected one/, 'nor through its alias');
  assert.equal(ownerOf(` ${CH.toUpperCase()} `), CH, 'known for what it is, not dropped');
  assert.equal(ownerOf(''), '');
  assert.throws(() => ownerOf('Owner <owner@example.com>'), /not an email address/);
  assert.equal(assertWritableCalendar(' PRIMARY ', OWNER), OWNER);
  assert.throws(() => assertWritableCalendar('primary', ''), /Refused.*SB_GCAL_OWNER is not/, 'addresses are protected and whose primary is is not known');
  assert.equal(assertWritableCalendar('Owner@Example.com', OWNER), OWNER);
  assert.throws(() => assertWritableCalendar(OWNER, ''), /Refused/, 'without an owner set, only primary is written');
});

test('primary and the owner\'s address can be written; each write returns what undo needs', async (t) => {
  const prior = { id: 'evt1', summary: 'Old', start: { dateTime: '2026-12-22T10:00:00-05:00' }, end: { dateTime: '2026-12-22T11:00:00-05:00' }, organizer: { email: OWNER },
    attendees: [{ email: OWNER, self: true, responseStatus: 'needsAction' }, { email: 'guest@example.net', responseStatus: 'accepted' }] };
  const { g, f } = setup(t, (r) => {
    if (r.method === 'GET') return prior;
    if (r.method === 'DELETE') return new Response(null, { status: 204 });
    return { ...prior, ...JSON.parse(r.body || '{}'), id: 'evt1', htmlLink: 'https://calendar.example/e', hangoutLink: 'https://meet.example/abc' };
  });
  const made = await g.call('gcal_create_event', { calendarId: 'primary', summary: 'Call', start: '2026-12-22T10:00:00', end: '2026-12-22T10:30:00', attendees: ['guest@example.net'], addMeetLink: true });
  assert.equal(made.meetUrl, 'https://meet.example/abc');
  const post = f.api().at(-1)!;
  assert.equal(post.url.pathname, `/calendar/v3/calendars/${encodeURIComponent(OWNER)}/events`);
  assert.equal(post.url.searchParams.get('sendUpdates'), 'none');
  assert.equal(post.url.searchParams.get('conferenceDataVersion'), '1');
  const sent = JSON.parse(post.body);
  assert.deepEqual(sent.start, { dateTime: '2026-12-22T10:00:00', timeZone: 'America/New_York' });
  assert.equal(sent.conferenceData.createRequest.conferenceSolutionKey.type, 'hangoutsMeet');

  const up = await g.call('gcal_update_event', { calendarId: OWNER.toUpperCase(), eventId: 'evt1', patch: { summary: 'New', location: 'Room 2' } });
  assert.deepEqual(up.prior, { summary: 'Old', location: null });
  assert.equal(up.updated.summary, 'New');
  await assert.rejects(g.call('gcal_update_event', { eventId: 'evt1', patch: { organizer: { email: 'x@example.net' } } }), /may not change: organizer/);

  const del = await g.call('gcal_delete_event', { eventId: 'evt1' });
  assert.equal(del.deleted.summary, 'Old');
  assert.equal(f.api().at(-1)!.method, 'DELETE');

  const rsvp = await g.call('gcal_respond_to_event', { eventId: 'evt1', responseStatus: 'declined' });
  assert.deepEqual(rsvp, { eventId: 'evt1', responseStatus: 'declined', priorResponseStatus: 'needsAction' });
  const patch = JSON.parse(f.api().at(-1)!.body);
  assert.deepEqual(patch.attendees.map((a: any) => a.responseStatus), ['declined', 'accepted'], 'only the owner\'s answer changes');
});

test('an invitation from or including a protected address is never answered, even on primary', async (t) => {
  for (const ev of [{ organizer: { email: 'boss@employer.example' }, attendees: [{ email: OWNER, self: true }] },
    { organizer: { email: 'x@example.net' }, attendees: [{ email: OWNER, self: true }, { email: 'peer@Employer.example' }] }]) {
    const { g, f } = setup(t, () => ({ id: 'evt1', ...ev }));
    await assert.rejects(g.call('gcal_respond_to_event', { eventId: 'evt1', responseStatus: 'accepted' }), /invitations from or including a protected address are never answered/);
    await assert.rejects(g.call('gcal_update_event', { eventId: 'evt1', patch: { attendees: [{ email: OWNER, self: true, responseStatus: 'accepted' }] } }), /invitations from or including a protected address are never answered/);
    await assert.rejects(g.call('gcal_update_event', { eventId: 'evt1', patch: { summary: 'renamed' } }), /protected address/, 'any edit of a protected invite');
    await assert.rejects(g.call('gcal_delete_event', { eventId: 'evt1' }), /protected address/, 'deleting an invite declines it');
    assert.deepEqual(f.api().map((c) => c.method), ['GET', 'GET', 'GET', 'GET'], 'read, then refused: no write');
  }
  const { g, f } = setup(t, () => ({ id: 'evt2', organizer: { email: OWNER }, attendees: [{ email: OWNER, self: true }] }));
  await assert.rejects(g.call('gcal_update_event', { eventId: 'evt2', patch: { attendees: [OWNER, 'peer@employer.example'] } }), /protected address/, 'nor can a protected guest be patched in');
  assert.equal(f.calls.length, 0, 'refused before any network call');
});

test('creating an event with a protected guest is refused before any network call, string or object form', async (t) => {
  const { g, f } = setup(t);
  const base = { summary: 'x', start: '2026-12-22T10:00:00', end: '2026-12-22T11:00:00' };
  for (const attendees of [[CH], ['guest@example.net', 'Peer@Employer.example'], [{ email: CH, optional: true }], [{ email: ' team@other.example ' }]]) {
    await assert.rejects(g.call('gcal_create_event', { ...base, attendees }), /protected address/, JSON.stringify(attendees));
  }
  assert.equal(f.calls.length, 0, 'not even a token refresh');
});

// ---- the busy/free calendar ----

test('a protected calendar shows busy intervals only; get and search say why they cannot work', async (t) => {
  const { g, f } = setup(t, () => ({ items: [{ id: 'a', summary: 'should never show', start: { dateTime: '2026-12-22T11:00:00-05:00' }, end: { dateTime: '2026-12-22T12:00:00-05:00' }, status: 'confirmed' }] }));
  const r = await g.call('gcal_list_events', { calendarId: CH.toUpperCase(), timeMin: '2026-12-22', timeMax: '2026-12-23' });
  assert.equal(r.busyOnly, true);
  assert.match(r.note, /Busy\/free intervals only \(no titles\)\./);
  assert.deepEqual(r.events, [{ start: { dateTime: '2026-12-22T11:00:00-05:00' }, end: { dateTime: '2026-12-22T12:00:00-05:00' }, status: 'confirmed', busyOnly: true }]);
  const q = f.api()[0].url.searchParams;
  assert.equal(q.get('singleEvents'), 'true'); assert.equal(q.get('orderBy'), 'startTime');
  assert.equal(q.get('timeMin'), '2026-12-22T00:00:00-05:00');
  const n = f.calls.length;
  await assert.rejects(g.call('gcal_get_event', { calendarId: CH, eventId: 'a' }), /This calendar is freeBusyReader only; use gcal_list_events for busy intervals\./);
  await assert.rejects(g.call('gcal_search_events', { calendarId: CH, query: 'standup' }), /freeBusyReader.*cannot be searched by text/);
  await assert.rejects(g.call('gcal_get_event', { calendarId: 'x@employer.example', eventId: 'a' }), /freeBusyReader/, 'any protected id, listed or not');
  assert.equal(f.calls.length, n, 'no call for a capability error');
  const cals = (await g.call('gcal_list_calendars', {})).calendars;
  assert.deepEqual(cals.map((x: any) => [x.writable, x.busyOnly]), [[true, false], [false, true], [false, false], [false, false]]);
  assert.equal(rfc3339('2026-07-01T09:30', 'x'), '2026-07-01T09:30:00-04:00', 'summer time is read as EDT');
});

test('a protected calendar is busy-only whatever the list says, and every busy block in the window comes back', async (t) => {
  const forced = loadCalendars(JSON.stringify([{ id: 'Team@Employer.example', accessRole: 'owner', busyOnly: false, writable: true }]), OWNER);
  assert.deepEqual(forced, [{ id: 'Team@Employer.example', summary: 'Team@Employer.example', accessRole: 'freeBusyReader', writable: false, busyOnly: true }]);
  const block = (h: number, extra = {}) => ({ start: { dateTime: `2026-12-22T${String(h).padStart(2, '0')}:00:00-05:00` }, end: { dateTime: `2026-12-22T${String(h).padStart(2, '0')}:30:00-05:00` }, status: 'confirmed', ...extra });
  const pages: Record<string, any> = { '': { items: [block(7), block(9, { transparency: 'transparent' })], nextPageToken: 'p2' }, p2: { items: [block(11), block(12, { status: 'cancelled' })], nextPageToken: 'p3' }, p3: { items: [block(17)] } };
  const { g, f } = setup(t, (r) => pages[r.url.searchParams.get('pageToken') ?? '']);
  const r = await g.call('gcal_list_events', { calendarId: CH, timeMin: '2026-12-22', timeMax: '2026-12-23' });
  assert.deepEqual(r.events.map((e: any) => e.start.dateTime.slice(11, 13)), ['07', '11', '17'], 'free and cancelled blocks dropped, all pages read');
  assert.equal(r.truncated, undefined);
  assert.equal(f.api().length, 3);
  const endless = setup(t, (x) => ({ items: [block(8)], nextPageToken: `n${x.url.searchParams.get('pageToken') ?? ''}` }));
  const cut = await endless.g.call('gcal_list_events', { calendarId: CH });
  assert.equal(cut.truncated, true); assert.equal(endless.f.api().length, 5, 'at most 5 pages');
});

test('a wall-clock time is read in the time zone set at its own date, across daylight-saving changes', () => {
  assert.equal(rfc3339('2027-03-14T03:30', 'x'), '2027-03-14T03:30:00-04:00', 'just after the spring change: EDT');
  assert.equal(rfc3339('2027-03-14T01:30', 'x'), '2027-03-14T01:30:00-05:00', 'just before it: EST');
  assert.equal(rfc3339('2026-11-01T12:00:00', 'x'), '2026-11-01T12:00:00-05:00', 'after the fall change: EST');
  assert.equal(rfc3339('2026-12-22', 'x'), '2026-12-22T00:00:00-05:00');
  assert.equal(rfc3339('2026-12-22T10:00:00Z', 'x'), '2026-12-22T10:00:00Z', 'an explicit offset is kept');
});

// ---- Docs edits ----

const para = (paras: string[]) => {
  let i = 1;
  return [{ endIndex: 1, sectionBreak: {} }, ...paras.map((p) => { const el = { startIndex: i, endIndex: i + p.length, paragraph: { elements: [{ startIndex: i, endIndex: i + p.length, textRun: { content: p } }] } }; i += p.length; return el; })];
};
const DOC_ID = 'DOC_abcdefghijklmnop';
const liveDoc = (rev: string) => ({ documentId: DOC_ID, revisionId: rev, tabs: [{ tabProperties: { tabId: 't.0' }, documentTab: {
  body: { content: para(['Hello world\n', 'Budget is 100\n', 'World again, world\n']) }, headers: { h1: { content: para(['world header\n']) } } } }] });
function docs(t: any, rev = 'REV-2') {
  return setup(t, (r) => {
    if (r.method === 'GET' && r.url.pathname === `/v1/documents/${DOC_ID}`) return liveDoc(rev);
    if (r.method === 'POST' && r.url.pathname.endsWith(':batchUpdate')) return { replies: [{ replaceAllText: { occurrencesChanged: 3 } }], writeControl: { requiredRevisionId: 'REV-3' } };
    return new Response('{}', { status: 404 });
  });
}
const writes = (f: any) => f.api().filter((c: Seen) => c.method === 'POST');

test('docs edits refuse a missing or stale revision and a surprise count, with no write', async (t) => {
  const { g, f } = docs(t);
  for (const tool of ['gdocs_replace_text', 'gdocs_insert_text']) {
    const base = tool === 'gdocs_replace_text' ? { documentId: DOC_ID, find: 'world', replace: 'earth' } : { documentId: DOC_ID, text: 'More.' };
    await assert.rejects(g.call(tool, base), /expectedRevisionId is required/);
    await assert.rejects(g.call(tool, { ...base, expectedRevisionId: '  ' }), /expectedRevisionId is required/);
    await assert.rejects(g.call(tool, { ...base, expectedRevisionId: 'REV-1' }), /Document changed since you read it \(live revision differs\)\. Re-read with gdrive_read_file_content and reconcile before editing\./);
  }
  await assert.rejects(g.call('gdocs_replace_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', find: '', replace: 'x' }), /find must not be empty/);
  await assert.rejects(g.call('gdocs_replace_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', find: 'world', replace: 'earth', expectedOccurrences: 2 }), /holds 3 occurrence\(s\), not 2/);
  await assert.rejects(g.call('gdocs_insert_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', text: 'x', afterText: 'nowhere' }), /appears 0 times/);
  await assert.rejects(g.call('gdocs_insert_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', text: 'x', afterText: 'world' }), /appears 2 times/);
  assert.equal(writes(f).length, 0, 'nothing was written');
});

test('docs edits with the current revision write once, guarded by requiredRevisionId', async (t) => {
  const { g, f } = docs(t);
  const r = await g.call('gdocs_replace_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', find: 'world', replace: 'earth', expectedOccurrences: 3 });
  assert.deepEqual(r, { documentId: DOC_ID, priorRevisionId: 'REV-2', newRevisionId: 'REV-3', occurrencesChanged: 3 });
  const body = JSON.parse(writes(f)[0].body);
  assert.deepEqual(body, { requests: [{ replaceAllText: { containsText: { text: 'world', matchCase: true }, replaceText: 'earth' } }], writeControl: { requiredRevisionId: 'REV-2' } });
  assert.equal((await g.call('gdocs_replace_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', find: 'WORLD', replace: 'x', matchCase: false, expectedOccurrences: 4 })).occurrencesChanged, 3, 'case-blind count includes "World" (Google reports its own number)');

  const ins = await g.call('gdocs_insert_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', text: ' (draft)', afterText: 'Budget is' });
  assert.equal(ins.insertedAt, 22);
  const end = await g.call('gdocs_insert_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', text: 'Last line' });
  assert.equal(end.insertedAt, 45);
  const sent = writes(f).map((c: Seen) => JSON.parse(c.body));
  assert.deepEqual(sent.at(-2).requests[0].insertText, { text: ' (draft)', location: { index: 22, tabId: 't.0' } });
  assert.deepEqual(sent.at(-1).writeControl, { requiredRevisionId: 'REV-2' });
  assert.equal((await g.call('gdocs_insert_text', { documentId: DOC_ID, expectedRevisionId: 'REV-2', text: 'Top', position: 'start' })).insertedAt, 1);
});

test('text is matched only within contiguous text: "foo" + image + "bar" never matches "foobar"', async (t) => {
  const doc = { documentId: DOC_ID, revisionId: 'R9', body: { content: [{ endIndex: 1, sectionBreak: {} },
    { startIndex: 1, endIndex: 9, paragraph: { elements: [{ startIndex: 1, endIndex: 4, textRun: { content: 'foo' } }, { startIndex: 4, endIndex: 5, inlineObjectElement: { inlineObjectId: 'img' } }, { startIndex: 5, endIndex: 9, textRun: { content: 'bar\n' } }] } }] } };
  const { g, f } = setup(t, (r) => r.method === 'GET' ? doc : { writeControl: { requiredRevisionId: 'R10' }, replies: [{}] });
  const r = await g.call('gdocs_replace_text', { documentId: DOC_ID, expectedRevisionId: 'R9', find: 'foobar', replace: 'x' });
  assert.equal(r.occurrencesChanged, 0);
  await assert.rejects(g.call('gdocs_replace_text', { documentId: DOC_ID, expectedRevisionId: 'R9', find: 'foobar', replace: 'x', expectedOccurrences: 1 }), /holds 0 occurrence/);
  await assert.rejects(g.call('gdocs_insert_text', { documentId: DOC_ID, expectedRevisionId: 'R9', text: '!', afterText: 'foobar' }), /appears 0 times/);
  assert.equal(f.api().filter((c) => c.method === 'POST').length, 0);
  assert.equal((await g.call('gdocs_insert_text', { documentId: DOC_ID, expectedRevisionId: 'R9', text: '!', afterText: 'bar' })).insertedAt, 8, 'after the image, indexes still line up');
});

test('a doc read hands back the revision its text belongs to', async (t) => {
  let rev = 0;
  const { g } = setup(t, (r) => {
    if (r.url.pathname === `/drive/v3/files/${DOC_ID}`) return { id: DOC_ID, name: 'Plan', mimeType: 'application/vnd.google-apps.document', webViewLink: 'https://docs.example/d' };
    if (r.url.pathname === `/v1/documents/${DOC_ID}`) { rev++; return { revisionId: rev < 2 ? 'R1' : 'R2' }; } // changes once mid-read
    if (r.url.pathname.endsWith('/export')) return new Response('Hello world', { status: 200 });
    return new Response('{}', { status: 404 });
  });
  const out = await g.call('gdrive_read_file_content', { fileId: DOC_ID });
  assert.equal(out.content, 'Hello world');
  assert.equal(out.revisionId, 'R2', 'a read that straddled a change is taken again');
  assert.equal(out.truncated, false);
});

// Cells as spreadsheets.get answers with fields=sheets.data(...rowData.values(userEnteredValue,effectiveValue)).
const ev = (v: any) => (typeof v === 'number' ? { numberValue: v } : typeof v === 'boolean' ? { boolValue: v } : { stringValue: v });
const F = (formula: string, shows: any) => ({ userEnteredValue: { formulaValue: formula }, effectiveValue: ev(shows) });
const L = (v: any) => ({ userEnteredValue: ev(v), effectiveValue: ev(v) });
const snapOf = (rows: any[][], at: { startRow?: number; startColumn?: number } = {}) => ({ sheets: [{ data: [{ ...at, rowData: rows.map((values) => ({ values })) }] }] });
const sheetFake = (t: any, rows: any[][], at = {}) => setup(t, (r) => r.method === 'PUT' ? { updatedRange: 'x', updatedCells: 1 } : snapOf(rows, at));

test('a sheet write snapshots every cell it can touch: an A1 anchor grows to the values, typed cells kept', async (t) => {
  const { g, f } = setup(t, (r) => {
    if (r.method === 'PUT') return { updatedRange: 'S!A1:B1', updatedCells: 2 };
    return snapOf([[F('=B9*2', 84)]]);
  });
  const r = await g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'S!A1', values: [['x', 'y']] });
  assert.equal(r.priorRange, 'S!A1:B1', 'a one-cell anchor written two wide');
  assert.deepEqual(r.priorValues, [['=B9*2', '']]);
  assert.deepEqual(r.priorRawValues, [[84, '']]);
  assert.equal(r.priorHasFormulas, true);
  assert.deepEqual(r.undo, { range: 'S!A1:B1', values: [['=B9*2', '']], valueInputOption: 'USER_ENTERED', exact: true });
  const gets = f.api().filter((c) => c.method === 'GET');
  assert.equal(gets.length, 1, 'one typed read');
  assert.equal(gets[0].url.pathname, '/v4/spreadsheets/SHEET_abcdefghij');
  assert.equal(gets[0].url.searchParams.get('ranges'), 'S!A1:B1');
  assert.match(gets[0].url.searchParams.get('fields')!, /rowData\.values\(userEnteredValue,effectiveValue\)/);
  assert.equal(f.api().at(-1)!.method, 'PUT', 'snapshot first, then the write');
  assert.equal(decodeURIComponent(f.api().at(-1)!.url.pathname.split('/values/')[1]), 'S!A1', 'written as asked');
});

test('a formula =B1 that shows "=B1" and the text "=B1" are told apart, and each undo puts back exactly what was there', async (t) => {
  const formula = await sheetFake(t, [[F('=B1', '=B1')]]).g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'S!A1', values: [[1]] });
  assert.equal(formula.priorHasFormulas, true, 'a formula, though its value reads the same as its text');
  assert.deepEqual(formula.undo, { range: 'S!A1:A1', values: [['=B1']], valueInputOption: 'USER_ENTERED', exact: true });

  const text = await sheetFake(t, [[L('=B1')]]).g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'S!A1', values: [[1]] });
  assert.equal(text.priorHasFormulas, false, 'the text "=B1" is not a formula');
  assert.deepEqual(text.undo, { range: 'S!A1:A1', values: [['=B1']], valueInputOption: 'RAW', exact: true }, 'RAW keeps it text');

  const both = await sheetFake(t, [[F('=B1', '=B1'), L('=B1'), L('001'), L(7), L(true)]]).g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'S!A1:E1', values: [[1, 2, 3, 4, 5]] });
  assert.deepEqual(both.undo, { range: 'S!A1:E1', values: [['=B1', "'=B1", "'001", 7, true]], valueInputOption: 'USER_ENTERED', exact: true },
    'the formula goes back as a formula, the texts with a quote prefix so they stay text');
  assert.deepEqual(both.priorValues, [['=B1', '=B1', '001', 7, true]]);
});

test('a sheet undo says how exact it is, and a write too big or open-ended is refused before anything is written', async (t) => {
  const literal = sheetFake(t, [[L('001'), L(5)]], { startRow: 2, startColumn: 2 });
  const plain = await literal.g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: "'My tab'!C3:D3", values: [[1, 2]] });
  assert.deepEqual(plain.undo, { range: "'My tab'!C3:D3", values: [['001', 5]], valueInputOption: 'RAW', exact: true }, 'no formulas: RAW puts the text "001" back as text');
  const err = await sheetFake(t, [[{ userEnteredValue: { errorValue: { type: 'N_A' } }, effectiveValue: { errorValue: { type: 'N_A' } } }, L(2)]], { startRow: 1, startColumn: 1 }).g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'B2:C2', values: [[1, 2]] });
  assert.equal(err.undo.exact, false); assert.match(err.undo.note, /error value/); assert.deepEqual(err.undo.values, [['', 2]]);
  const blank = await setup(t, (r) => r.method === 'PUT' ? {} : { sheets: [{ data: [{}] }] }).g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'A1:B1', values: [[1, 2]] });
  assert.deepEqual(blank.undo, { range: 'A1:B1', values: [['', '']], valueInputOption: 'RAW', exact: true }, 'an all-blank range');
  const none = setup(t, (r) => r.method === 'PUT' ? {} : {});
  await assert.rejects(none.g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'A1', values: [[1]] }), /could not be saved first/);
  assert.equal(none.f.api().filter((c) => c.method === 'PUT').length, 0, 'no snapshot, no write');

  const { g, f } = setup(t, () => ({}));
  await assert.rejects(g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'S!A:C', values: [[1]] }), /must be a cell range/);
  await assert.rejects(g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'Budget', values: [[1]] }), /must be a cell range/);
  await assert.rejects(g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'S!A1:CV100', values: [[1]] }), /covers 10000 cells/);
  await assert.rejects(g.call('gsheets_update_range', { spreadsheetId: 'SHEET_abcdefghij', range: 'S!A1', values: Array.from({ length: 101 }, () => Array(50).fill(1)) }), /At most 5000 cells/);
  assert.equal(f.calls.length, 0);
});

// ---- Gmail ----

test('an attachment lands only as a new file inside an allowed folder', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-att-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-out-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.symlinkSync(outside, path.join(root, 'escape'));
  const roots = [root];
  for (const p of ['../x.pdf', `${root}/../x.pdf`, `${root}/a/../../x.pdf`, '/etc/passwd', 'relative.pdf', `${root}/escape/x.pdf`, `${root}/escape/new/x.pdf`, root]) {
    assert.throws(() => checkSavePath(p, roots), /savePath/, p);
  }
  assert.ok(!fs.existsSync(path.join(outside, 'new')), 'no folder was made outside');
  const { g, f } = setup(t, () => ({ size: 5, data: Buffer.from('hello').toString('base64url') }), { roots });
  await assert.rejects(g.call('gmail_download_attachment', { messageId: 'm1', attachmentId: 'a1', savePath: '/tmp/../etc/passwd' }), /must not contain/);
  await assert.rejects(g.call('gmail_download_attachment', { messageId: 'm1', attachmentId: 'a1', savePath: '/etc/passwd' }), /must be inside/);
  assert.equal(f.calls.length, 0, 'a bad path is refused before anything is fetched');
  const ok = await g.call('gmail_download_attachment', { messageId: 'm1', attachmentId: 'a1', savePath: path.join(root, 'sub', 'file.pdf') });
  assert.equal(fs.readFileSync(ok.savedTo, 'utf8'), 'hello');
  assert.equal(fs.statSync(ok.savedTo).mode & 0o777, 0o600);
  await assert.rejects(g.call('gmail_download_attachment', { messageId: 'm1', attachmentId: 'a1', savePath: ok.savedTo }), /already exists/);
  fs.symlinkSync('/etc/hostname', path.join(root, 'planted.pdf'));
  assert.throws(() => checkSavePath(path.join(root, 'planted.pdf'), roots), /link/, 'a link where the file would go');
  const longId = 'A'.repeat(150) + '-_'.repeat(75);
  const ok2 = await g.call('gmail_download_attachment', { messageId: 'm1', attachmentId: longId, savePath: path.join(root, 'long.pdf') });
  assert.equal(longId.length, 300); assert.equal(ok2.bytes, 5);
  assert.ok(f.api().at(-1)!.url.pathname.endsWith(`/attachments/${longId}`));
  const big = setup(t, () => ({ size: 26 * 1024 * 1024, data: '' }), { roots });
  await assert.rejects(big.g.call('gmail_download_attachment', { messageId: 'm1', attachmentId: 'a1', savePath: path.join(root, 'big.bin') }), /over 25 MB/);
});

test('a long body kept behind an attachment id is fetched; one that cannot be is marked; an inline attachment saves by partId', async (t) => {
  const b = (x: string) => Buffer.from(x).toString('base64url');
  const msg = (id: string) => ({ id, threadId: 't1', payload: { mimeType: 'multipart/mixed', parts: [
    { partId: '0', mimeType: 'text/plain', body: { attachmentId: `body-${id}`, size: 40 } },
    { partId: '1', mimeType: 'text/csv', filename: 'tiny.csv', body: { data: b('a,b\n1,2\n'), size: 8 } }] } });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-inl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { g, f } = setup(t, (r) => {
    if (r.url.pathname.endsWith('/threads/t1')) return { id: 't1', messages: [msg('m1'), msg('m2')] };
    if (r.url.pathname.endsWith('/attachments/body-m1')) return { size: 40, data: b('The long body, fetched.') };
    if (r.url.pathname.endsWith('/attachments/body-m2')) return new Response('{}', { status: 500 });
    if (r.url.pathname.endsWith('/messages/m1')) return msg('m1');
    return new Response('{}', { status: 404 });
  }, { roots: [root] });
  const th = await g.call('gmail_get_thread', { threadId: 't1' });
  assert.equal(th.messages[0].body, 'The long body, fetched.');
  assert.equal(th.messages[0].bodyIncomplete, undefined);
  assert.equal(th.messages[1].body, ''); assert.equal(th.messages[1].bodyIncomplete, true);
  assert.deepEqual(th.messages[0].attachments, [{ filename: 'tiny.csv', mimeType: 'text/csv', size: 8, attachmentId: null, partId: '1', messageId: 'm1', inline: true }]);
  const saved = await g.call('gmail_download_attachment', { messageId: 'm1', partId: '1', savePath: path.join(root, 'tiny.csv') });
  assert.equal(fs.readFileSync(saved.savedTo, 'utf8'), 'a,b\n1,2\n');
  await assert.rejects(g.call('gmail_download_attachment', { messageId: 'm1', savePath: path.join(root, 'x') }), /Give attachmentId, or partId/);
  assert.ok(!f.api().some((c) => /\/attachments\/1$/.test(c.url.pathname)));
});

test('a draft read fetches a body kept behind an attachment id; a draft that cannot be read whole is never deleted', async (t) => {
  const b = (x: string) => Buffer.from(x).toString('base64url');
  const draft = (id: string, part: any) => ({ id, message: { id: `m-${id}`, threadId: 't1', payload: { mimeType: 'multipart/alternative',
    headers: [{ name: 'To', value: 'a@example.com' }, { name: 'Subject', value: 'S' }], parts: [{ partId: '0', mimeType: 'text/plain', ...part }] } } });
  const drafts: Record<string, any> = {
    dOK: draft('dOK', { body: { attachmentId: 'bodyOK', size: 30 } }),
    dGONE: draft('dGONE', { body: { attachmentId: 'bodyGONE', size: 30 } }),
    dBIG: draft('dBIG', { body: { data: b('z'.repeat(500_001)) } }),
  };
  const { g, f } = setup(t, (r) => {
    const last = r.url.pathname.split('/').pop()!;
    if (r.method === 'DELETE') return new Response(null, { status: 204 });
    if (r.url.pathname.includes('/drafts/')) return drafts[last];
    if (last === 'bodyOK') return { size: 30, data: b('Hydrated draft body.') };
    return new Response('{}', { status: 500 });
  });
  const deletes = () => f.api().filter((c) => c.method === 'DELETE');
  const ok = await g.call('gmail_get_draft', { draftId: 'dOK' });
  assert.equal(ok.body, 'Hydrated draft body.'); assert.equal(ok.bodyTruncated, false); assert.equal(ok.bodyIncomplete, undefined);
  assert.ok(f.api().some((c) => c.url.pathname === '/gmail/v1/users/me/messages/m-dOK/attachments/bodyOK'), 'fetched like a thread body');
  const gone = await g.call('gmail_get_draft', { draftId: 'dGONE' });
  assert.equal(gone.body, ''); assert.equal(gone.bodyIncomplete, true);
  const big = await g.call('gmail_get_draft', { draftId: 'dBIG' });
  assert.equal(big.body.length, 500_000); assert.equal(big.bodyTruncated, true, 'a cut is reported, never silent');

  await assert.rejects(g.call('gmail_delete_draft', { draftId: 'dGONE' }), /Refused.*could not be read at all.*Nothing was deleted/);
  await assert.rejects(g.call('gmail_delete_draft', { draftId: 'dBIG' }), /Refused.*could not be read whole.*Nothing was deleted/);
  assert.equal(deletes().length, 0, 'no snapshot, no delete');
  const del = await g.call('gmail_delete_draft', { draftId: 'dOK' });
  assert.equal(del.deleted.body, 'Hydrated draft body.');
  assert.deepEqual(deletes().map((c) => c.url.pathname), ['/gmail/v1/users/me/drafts/dOK']);
});

test('a draft whose plain part cannot be fetched is incomplete though its HTML part is there, and is never deleted', async (t) => {
  const { g, f } = setup(t, (r) => {
    if (r.method === 'DELETE') return new Response(null, { status: 204 });
    if (r.url.pathname.includes('/attachments/')) return new Response('{}', { status: 500 });
    return { id: 'dHALF', message: { id: 'm1', threadId: 't1', payload: { mimeType: 'multipart/alternative', headers: [{ name: 'To', value: 'a@example.com' }], parts: [
      { partId: '0', mimeType: 'text/plain', body: { attachmentId: 'bodyGONE', size: 30 } },
      { partId: '1', mimeType: 'text/html', body: { data: Buffer.from('<div dir="ltr"><div>From the HTML</div></div>').toString('base64url') } }] } } };
  });
  const d = await g.call('gmail_get_draft', { draftId: 'dHALF' });
  assert.equal(d.body, 'From the HTML', 'the HTML stands in for reading');
  assert.equal(d.bodyIncomplete, true);
  await assert.rejects(g.call('gmail_delete_draft', { draftId: 'dHALF' }), /Refused.*Nothing was deleted/);
  assert.equal(f.api().filter((c) => c.method === 'DELETE').length, 0);
});

test('a secret running across a cut is scrubbed whole before the cut: calendar description, Gmail body, Drive text', async (t) => {
  const b = (x: string) => Buffer.from(x).toString('base64url');
  const head = SECRET.slice(0, 8);
  const FID = 'FILE_text000001';
  const { g, f } = setup(t, (r) => {
    const p = r.url.pathname;
    if (p.endsWith('/events')) return { items: [{ id: 'e1', description: 'd'.repeat(495) + SECRET }] };
    if (p.endsWith('/events/e1')) return { id: 'e1', description: `${'d'.repeat(3995)}${SECRET} tail` };
    if (p.endsWith('/threads/t1')) return { id: 't1', messages: [{ id: 'm1', threadId: 't1', payload: { mimeType: 'text/plain', body: { data: b('b'.repeat(495) + SECRET) } } }] };
    if (p === `/drive/v3/files/${FID}` && r.url.searchParams.get('alt') === 'media') return new Response(`${'c'.repeat(995)}${SECRET} more`);
    if (p === `/drive/v3/files/${FID}`) return { id: FID, name: 'notes.txt', mimeType: 'text/plain' };
    return new Response('{}', { status: 404 });
  });
  const one = await g.call('gcal_get_event', { eventId: 'e1' });
  assert.equal(one.description.length, 4000);
  assert.ok(!one.description.includes(head), 'no start of the secret at the 4000 cut');
  const listed = await g.call('gcal_list_events', { timeMin: '2026-12-22' });
  assert.ok(!listed.events[0].description.includes(head), 'no start of the secret at the 500 cut');
  const th = await g.call('gmail_get_thread', { threadId: 't1', maxBodyChars: 500 });
  assert.equal(th.messages[0].bodyTruncated, true);
  assert.ok(!th.messages[0].body.includes(head), th.messages[0].body.slice(-20));
  const doc = await g.call('gdrive_read_file_content', { fileId: FID, maxChars: 1000 });
  assert.equal(doc.truncated, true);
  assert.ok(!doc.content.includes(head), doc.content.slice(-20));
  assert.match(f.api().find((c) => c.url.searchParams.get('alt') === 'media')!.headers.range, /^bytes=0-\d+$/);
  assert.ok(Number(f.api().find((c) => c.url.searchParams.get('alt') === 'media')!.headers.range.split('-')[1]) > 1000 * 4, 'read past the cut so the secret arrives whole');
});

/** A multipart/alternative message taken apart: its boundary, and each part's headers and decoded text. */
function alternative(raw: string) {
  const cut = raw.indexOf('\r\n\r\n');
  const boundary = /\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/alternative; boundary="([^"]+)"$/.exec(raw.slice(0, cut))![1];
  const chunks = raw.slice(cut + 2).split(`\r\n--${boundary}`);
  assert.equal(chunks.shift(), '', 'nothing before the first part');
  assert.equal(chunks.pop(), '--\r\n', 'closed by the final boundary');
  return { boundary, parts: chunks.map((c) => {
    const at = c.indexOf('\r\n\r\n'); const encoded = c.slice(at + 4);
    assert.ok(encoded.split('\r\n').every((l) => /^[A-Za-z0-9+/=]{0,76}$/.test(l)), 'base64 lines of at most 76');
    return { headers: c.slice(2, at), text: Buffer.from(encoded, 'base64').toString('utf8') };
  }) };
}

test('plain text becomes one flat HTML div: a <br> per line break, spaces kept, everything escaped', () => {
  assert.equal(textToHtml('One\nTwo'), '<div dir="ltr" style="color:#000000">One<br>Two</div>');
  assert.equal(textToHtml('One\n\n\nTwo\n'), '<div dir="ltr" style="color:#000000">One<br><br><br>Two<br><br></div>', 'every line break counts');
  assert.equal(textToHtml('\n'), '<div dir="ltr" style="color:#000000"><br><br></div>', 'an empty last line gets a <br> of its own, or browsers hide it');
  assert.equal(textToHtml('a\n'), '<div dir="ltr" style="color:#000000">a<br><br></div>');
  assert.equal(textToHtml('a\n\n'), '<div dir="ltr" style="color:#000000">a<br><br><br></div>');
  assert.equal(textToHtml('  - item one two'), '<div dir="ltr" style="color:#000000">&nbsp;&nbsp;- item one two</div>', 'an indent is kept, single spaces still wrap');
  assert.equal(textToHtml('a   b\n c'), '<div dir="ltr" style="color:#000000">a &nbsp;&nbsp;b<br>&nbsp;c</div>', 'a run keeps its width');
  assert.equal(textToHtml('a \nb'), '<div dir="ltr" style="color:#000000">a&nbsp;<br>b</div>', 'a trailing space is kept');
  assert.equal(textToHtml('\tx\ty'), '<div dir="ltr" style="color:#000000">&nbsp;&nbsp;&nbsp;&nbsp;x &nbsp;&nbsp;&nbsp;y</div>', 'a tab is four spaces');
  assert.equal(textToHtml('a\n  \nb'), '<div dir="ltr" style="color:#000000">a<br>&nbsp;&nbsp;<br>b</div>', 'a line of spaces keeps them');
  assert.equal(textToHtml('a\r\nb\rc\nd'), textToHtml('a\nb\nc\nd'), 'CRLF and CR are line breaks too');
  assert.equal(textToHtml(`<a href="x">&amp; it's</a>`), '<div dir="ltr" style="color:#000000">&lt;a href=&quot;x&quot;&gt;&amp;amp; it&#39;s&lt;/a&gt;</div>');
  for (const none of ['', undefined]) assert.equal(textToHtml(none), '<div dir="ltr" style="color:#000000"><br></div>');
  assert.equal(textToHtml('\r\n'), '<div dir="ltr" style="color:#000000"><br><br></div>');
});

test('a draft is a clean UTF-8 message; header injection is refused; nothing is sent', async (t) => {
  assert.throws(() => buildRaw({ to: 'a@example.com', subject: 'Hi\r\nBcc: evil@example.com', body: 'x' }), /subject must not contain line breaks/);
  assert.throws(() => buildRaw({ to: 'a@example.com\nBcc: evil@example.com', subject: 's', body: 'x' }), /to must not contain line breaks/);
  assert.throws(() => buildRaw({ to: 'not an address', subject: 's', body: 'x' }), /does not look right/);
  const { g, f } = setup(t, () => ({ id: 'd1', message: { id: 'm1', threadId: 't1' } }));
  const body = `Line one\nLigne deux é ✓\n\n<b>Q&A</b> "quoted" it's ${'long '.repeat(40)}end`;
  const r = await g.call('gmail_create_draft', { to: ['Zoë Example <zoe@example.com>', 'b@example.com'], cc: 'c@example.com', subject: 'Résumé check ✓', body, threadId: 't1', inReplyTo: '<abc@mail>', references: '<abc@mail>' });
  assert.deepEqual(r, { draftId: 'd1', messageId: 'm1', threadId: 't1', sent: false });
  const call = f.api()[0];
  assert.equal(call.url.pathname, '/gmail/v1/users/me/drafts');
  const { message } = JSON.parse(call.body);
  assert.equal(message.threadId, 't1');
  const raw = Buffer.from(message.raw, 'base64url').toString('utf8');
  assert.match(raw, /^To: =\?UTF-8\?B\?[^?]+\?= <zoe@example\.com>, b@example\.com\r\n/);
  assert.match(raw, /\r\nSubject: =\?UTF-8\?B\?/);
  assert.match(raw, /\r\nIn-Reply-To: <abc@mail>\r\nReferences: <abc@mail>\r\n/);
  const subj = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(raw)![1];
  assert.equal(Buffer.from(subj, 'base64').toString('utf8'), 'Résumé check ✓');
  const { boundary, parts } = alternative(raw);
  assert.match(boundary, /^sb-[0-9a-f]{32}$/);
  assert.deepEqual(parts.map((p) => p.headers), ['text/plain', 'text/html'].map((type) => `Content-Type: ${type}; charset="UTF-8"\r\nContent-Transfer-Encoding: base64`), 'plain first, HTML last (the preferred one)');
  assert.equal(parts[0].text, body.replace(/\n/g, '\r\n'));
  assert.equal(parts[1].text, `<div dir="ltr" style="color:#000000">Line one<br>Ligne deux é ✓<br><br>&lt;b&gt;Q&amp;A&lt;/b&gt; &quot;quoted&quot; it&#39;s ${'long '.repeat(40)}end</div>`);
  const again = () => alternative(Buffer.from(buildRaw({ to: 'a@example.com', subject: 's', body: '' }), 'base64url').toString('utf8'));
  const [one, two] = [again(), again()];
  assert.notEqual(one.boundary, two.boundary, 'a new boundary for every message');
  assert.deepEqual(one.parts.map((p) => p.text), ['', '<div dir="ltr" style="color:#000000"><br></div>'], 'an empty body is still well formed');
  assert.ok(f.calls.every((c) => !/\/send\b/.test(c.url.pathname)));
});

test('a message reads back as plain text, HTML only as a fallback, attachments listed', () => {
  const b = (s: string) => Buffer.from(s).toString('base64url');
  const msg = { id: 'm1', threadId: 't1', labelIds: ['INBOX'], payload: { mimeType: 'multipart/mixed', headers: [{ name: 'From', value: 'A <a@example.com>' }, { name: 'Subject', value: 'Hi' }], parts: [
    { mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: b('plain body') } }, { mimeType: 'text/html', body: { data: b('<p>html</p>') } }] },
    { mimeType: 'application/pdf', filename: 'q.pdf', body: { attachmentId: 'att1', size: 1234 } }] } };
  const r = readMessage(msg);
  assert.equal(r.body, 'plain body'); assert.equal(r.from, 'A <a@example.com>');
  assert.deepEqual(r.attachments, [{ filename: 'q.pdf', mimeType: 'application/pdf', size: 1234, attachmentId: 'att1', partId: null, messageId: 'm1' }]);
  const html = readMessage({ id: 'm2', payload: { mimeType: 'text/html', body: { data: b('<style>x{}</style><p>Hello&nbsp;<b>there</b></p><br>&amp; bye &#8212;') } } }, 9);
  assert.equal(html.body, 'Hello the'); assert.equal(html.bodyTruncated, true);
  assert.equal(stripHtml('<div>a</div><script>bad()</script>b &lt;c&gt;'), 'a\nb <c>');
});

test('labels by name resolve, unknown names fail clearly, trash and spam are refused', async (t) => {
  const { g, f } = setup(t, (r) => r.url.pathname.endsWith('/labels') ? { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'TRASH', name: 'TRASH', type: 'system' }, { id: 'Label_7', name: 'Clients/Acme', type: 'user' }] } : { messages: [{ labelIds: ['Label_7'] }] });
  const r = await g.call('gmail_label_thread', { threadId: 't1', addLabelIds: ['clients/acme'], removeLabelIds: ['INBOX'] });
  assert.deepEqual(r.undo, { addLabelIds: ['INBOX'], removeLabelIds: ['Label_7'] });
  assert.deepEqual(JSON.parse(f.api().at(-1)!.body), { addLabelIds: ['Label_7'], removeLabelIds: ['INBOX'] });
  await assert.rejects(g.call('gmail_label_thread', { threadId: 't1', addLabelIds: ['Nope'] }), /No label "Nope"/);
  await assert.rejects(g.call('gmail_label_thread', { threadId: 't1', addLabelIds: ['trash'] }), /Refused/);
  assert.equal(f.api().filter((c) => c.url.pathname.endsWith('/modify')).length, 1);
});

// ---- sign-in ----

test('a refresh lives in memory only: the token file never changes, concurrent calls share one refresh', async (t) => {
  const { g, f, c } = setup(t, () => ({ labels: [] }));
  const before = { text: fs.readFileSync(c.tk, 'utf8'), mtime: fs.statSync(c.tk).mtimeMs };
  await Promise.all([g.call('gmail_list_labels', {}), g.call('gmail_list_labels', {}), g.call('gmail_list_labels', {})]);
  await g.call('gmail_list_labels', {});
  const refreshes = f.calls.filter((x) => x.url.host === 'oauth2.googleapis.com');
  assert.equal(refreshes.length, 1, 'one refresh for four calls');
  assert.equal(refreshes[0].method, 'POST');
  assert.equal(refreshes[0].url.search, '', 'nothing secret in the URL');
  const form = new URLSearchParams(refreshes[0].body);
  assert.equal(form.get('client_secret'), SECRET); assert.equal(form.get('refresh_token'), REFRESH); assert.equal(form.get('grant_type'), 'refresh_token');
  for (const x of f.api()) assert.equal(x.headers.authorization, `Bearer ${FRESH}`);
  assert.equal(fs.readFileSync(c.tk, 'utf8'), before.text);
  assert.equal(fs.statSync(c.tk).mtimeMs, before.mtime);
});

test('a token file still good for over a minute is used as is; a 401 refreshes once and retries', async (t) => {
  const c = creds(t, { access_token: OLD_ACCESS, refresh_token: REFRESH, expiry_date: Date.now() + 10 * 60_000 });
  let first = true;
  const f = fake((r) => { if (first && r.headers.authorization === `Bearer ${OLD_ACCESS}`) { first = false; return new Response('{"error":"expired"}', { status: 401 }); } return { labels: [] }; });
  const g = createGoogle({ fetchImpl: f.fn, clientSecretPath: c.cs, tokenPath: c.tk, owner: OWNER });
  await g.call('gmail_list_labels', {});
  assert.deepEqual(f.calls.map((x) => x.url.host === 'oauth2.googleapis.com' ? 'refresh' : x.headers.authorization), [`Bearer ${OLD_ACCESS}`, 'refresh', `Bearer ${FRESH}`]);
  const soon = creds(t, { access_token: OLD_ACCESS, refresh_token: REFRESH, expiry_date: Date.now() + 30_000 });
  const f2 = fake(() => ({ labels: [] }));
  await createGoogle({ fetchImpl: f2.fn, clientSecretPath: soon.cs, tokenPath: soon.tk }).call('gmail_list_labels', {});
  assert.equal(f2.calls[0].url.host, 'oauth2.googleapis.com', 'under 60 s left: refreshed first');
});

test('secrets echoed back by Google are scrubbed from every error', async (t) => {
  const c = creds(t);
  const echo = fake(() => ({}));
  const bad = async (url: string, init: any) => {
    await echo.fn(url, init);
    return new Response(JSON.stringify({ error: 'invalid_client', echo: `${SECRET} ${REFRESH} ${encodeURIComponent(SECRET)}`, form: init.body }), { status: 400 });
  };
  const g = createGoogle({ fetchImpl: bad, clientSecretPath: c.cs, tokenPath: c.tk });
  const err = await g.call('gmail_list_labels', {}).catch((e: Error) => e);
  assert.match(err.message, /could not be refreshed/);
  for (const s of [SECRET, REFRESH, OLD_ACCESS]) assert.ok(!err.message.includes(s), err.message);
  assert.match(err.message, /\[REDACTED\]/);

  const { g: g2 } = setup(t, (r) => new Response(`upstream failed for ${r.headers.authorization} and ${REFRESH} and ${SECRET}`, { status: 500 }));
  const e2 = await g2.call('gdrive_list_recent_files', {}).catch((e: Error) => e);
  assert.match(e2.message, /answered 500/);
  for (const s of [FRESH, SECRET, REFRESH]) assert.ok(!e2.message.includes(s), e2.message);
  assert.equal(g2.redact(`x ${FRESH} y`), 'x [REDACTED] y');
});

// ---- new files stay private unless told otherwise ----

test('a new doc is private in My Drive; a shared folder or shared drive is refused unless allowed, and visibility says which', async (t) => {
  const folders: Record<string, any> = {
    FOLDER_private01: { id: 'FOLDER_private01', name: 'Mine', mimeType: 'application/vnd.google-apps.folder', shared: false, permissions: [{ id: 'p0', type: 'user', role: 'owner', emailAddress: OWNER }] },
    FOLDER_shared001: { id: 'FOLDER_shared001', name: 'Client share', mimeType: 'application/vnd.google-apps.folder', shared: true, permissions: [{ id: 'p0', type: 'user', role: 'owner' }, { id: 'p1', type: 'user', role: 'writer', emailAddress: 'client@example.net' }] },
    FOLDER_teamdrv01: { id: 'FOLDER_teamdrv01', name: 'Team', mimeType: 'application/vnd.google-apps.folder', driveId: 'DRIVE1' },
    FILE_notfolder01: { id: 'FILE_notfolder01', name: 'x', mimeType: 'text/plain' },
  };
  const { g, f } = setup(t, (r) => {
    const id = r.url.pathname.split('/').pop()!;
    if (r.method === 'GET' && folders[id]) return folders[id];
    if (r.method === 'GET') return { revisionId: 'R1' };
    return { id: 'NEWDOC_000000001', name: 'T', webViewLink: 'https://docs.example/n' };
  });
  const creates = () => f.api().filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/files'));

  const mine = await g.call('gdrive_create_doc', { title: 'T' });
  assert.equal(mine.visibility, 'private'); assert.match(mine.notice, /^Private doc created\./);
  assert.equal(creates()[0].url.searchParams.get('supportsAllDrives'), null, 'My Drive only');
  assert.equal(JSON.parse(creates()[0].body).parents, undefined, 'the root of My Drive');

  const inMine = await g.call('gdrive_create_doc', { title: 'T', folderId: 'FOLDER_private01' });
  assert.equal(inMine.visibility, 'private');
  assert.deepEqual(JSON.parse(creates()[1].body).parents, ['FOLDER_private01']);

  const n = creates().length;
  await assert.rejects(g.call('gdrive_create_doc', { title: 'T', folderId: 'FOLDER_shared001' }), /is shared.*Nothing was created/);
  await assert.rejects(g.call('gdrive_create_doc', { title: 'T', folderId: 'FOLDER_teamdrv01' }), /in a shared drive/);
  await assert.rejects(g.call('gdrive_create_file', { name: 'a.txt', content: 'x', folderId: 'FOLDER_shared001' }), /is shared/);
  await assert.rejects(g.call('gdrive_create_doc', { title: 'T', folderId: 'FILE_notfolder01' }), /not a folder/);
  assert.equal(creates().length, n, 'nothing was created');

  const allowed = await g.call('gdrive_create_doc', { title: 'T', folderId: 'FOLDER_shared001', allowSharedFolder: true });
  assert.equal(allowed.visibility, 'inherits_folder_sharing');
  assert.deepEqual(allowed.folder.sharedWith, ['client@example.net']);
  assert.match(allowed.notice, /^Doc created in shared folder "Client share"/);
  const team = await g.call('gdrive_create_doc', { title: 'T', folderId: 'FOLDER_teamdrv01', allowSharedFolder: true });
  assert.equal(team.visibility, 'inherits_folder_sharing');
  assert.equal(creates().at(-1)!.url.searchParams.get('supportsAllDrives'), 'true', 'only a shared drive needs it');
  assert.ok(!f.api().some((c) => /permissions/.test(c.url.pathname) && c.method !== 'GET'), 'sharing is never changed');

  const file = await g.call('gdrive_create_file', { name: 'a.txt', content: 'x' });
  assert.equal(file.visibility, 'private');
  const uploads = f.api().filter((c) => c.method === 'POST' && c.url.pathname === '/upload/drive/v3/files');
  assert.equal(uploads.length, 1);
  for (const c of [...creates(), ...uploads]) assert.equal(c.url.searchParams.get('ignoreDefaultVisibility'), 'true', `${c.url.pathname}: no domain-wide default sharing`);
});

// ---- what goes back over stdio is scrubbed value by value, and is always whole JSON ----

test('a secret holding a quote and a line break is scrubbed from results and errors, and the reply stays valid JSON', async (t) => {
  const { PassThrough } = await import('node:stream');
  // @ts-ignore: a plain .mjs script
  const { serve } = await import('../scripts/lib/mcp-stdio.mjs');
  const odd = 'CS-he said "hi"\nthen\\left';
  const c = creds(t);
  fs.writeFileSync(c.cs, JSON.stringify({ installed: { client_id: 'cid', client_secret: odd } }));
  let mode = 'echo';
  const f = fake((r) => {
    if (mode === 'echo') return { labels: [{ id: 'L1', name: `copy of ${odd}`, type: 'user' }, { id: odd, name: 'id is the secret', type: 'user' }] };
    return new Response(JSON.stringify({ error: { message: `bad client ${odd}`, token: r.headers.authorization } }), { status: 400 });
  });
  const g = createGoogle({ fetchImpl: f.fn, clientSecretPath: c.cs, tokenPath: c.tk });
  const input = new PassThrough(); const output = new PassThrough();
  serve({ name: 'google', tools: g.tools, call: g.call, redact: g.redact, input, output });
  const lines: any[] = [];
  readline.createInterface({ input: output }).on('line', (l) => lines.push(l));
  const ask = async (id: number, name: string) => { input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } })}\n`); while (lines.length < id) await new Promise((r) => setTimeout(r, 5)); return lines[id - 1]; };

  const ok = await ask(1, 'gmail_list_labels');
  const okText = JSON.parse(ok).result.content[0].text;
  const parsed = JSON.parse(okText);
  assert.deepEqual(parsed.labels.map((l: any) => l.name), ['copy of [REDACTED]', 'id is the secret']);
  assert.equal(parsed.labels[1].id, '[REDACTED]');
  for (const piece of [odd, JSON.stringify(odd).slice(1, -1), FRESH]) assert.ok(!ok.includes(piece), 'no form of the secret in the line');

  mode = 'error';
  const bad = await ask(2, 'gdrive_list_recent_files');
  const text = JSON.parse(bad).result.content[0].text;
  assert.match(text, /answered 400/);
  assert.ok(!text.includes('he said') && !text.includes(FRESH), text);
  assert.match(text, /bad client \[REDACTED\]/, 'the JSON-escaped form in the upstream body is caught too');
});

test('a large write result is never cut: the undo comes back whole and the reply parses', async (t) => {
  const { PassThrough } = await import('node:stream');
  // @ts-ignore: a plain .mjs script
  const { serve } = await import('../scripts/lib/mcp-stdio.mjs');
  const long = 'x'.repeat(60);
  const { g } = setup(t, (r) => r.method === 'PUT' ? { updatedRange: 'S!A1:CV50', updatedCells: 5000 } : snapOf(Array.from({ length: 50 }, () => Array(100).fill(L(long)))));
  const input = new PassThrough(); const output = new PassThrough();
  serve({ name: 'google', tools: g.tools, call: g.call, redact: g.redact, input, output });
  const line = await new Promise<string>((resolve) => {
    readline.createInterface({ input: output }).once('line', resolve);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gsheets_update_range', arguments: { spreadsheetId: 'SHEET_abcdefghij', range: 'S!A1:CV50', values: Array.from({ length: 50 }, () => Array(100).fill(1)) } } })}\n`);
  });
  const text = JSON.parse(line).result.content[0].text;
  assert.ok(text.length > 300_000, `big on purpose: ${text.length}`);
  const r = JSON.parse(text);
  assert.equal(r.undo.values.length, 50);
  assert.ok(r.undo.values.every((row: string[]) => row.length === 100 && row.every((c) => c === long)));
});

test('missing sign-in files fail closed with no network call', async (t) => {
  const f = fake(() => ({}));
  const g = createGoogle({ fetchImpl: f.fn, clientSecretPath: '/nonexistent/cs.json', tokenPath: '/nonexistent/tk.json' });
  await assert.rejects(g.call('gmail_list_labels', {}), /not set up here/);
  assert.equal(f.calls.length, 0);
});
