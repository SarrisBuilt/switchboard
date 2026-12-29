// The phone's messages: a reply only goes to the page whose list it came from, every refusal sends
// nothing, and a reply the phone never answers is "unknown", never "failed" (it may have gone out).
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findOnPath } from '../server/platform.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-inbox-'));
process.env.SB_DATA = dir;
// A stand-in for the WhatsApp sender: the number decides what it does.
const wa = path.join(dir, 'wa');
fs.mkdirSync(wa);
fs.writeFileSync(path.join(wa, 'send.mjs'), `import fs from 'node:fs';
const n = process.argv[process.argv.indexOf('--to') + 1], text = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'wa.log'))}, n + ' ' + text + '\\n');
if (n.endsWith('0000')) { process.stderr.write('number is not on WhatsApp\\n'); process.exit(1); }
if (n.endsWith('9999')) { process.stderr.write('timeout\\n'); process.exit(1); }
console.log('sent');`);
process.env.SB_WHATSAPP_DIR = wa;
process.env.SB_WHATSAPP_LOCK = path.join(dir, 'lock');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const inbox = await import('../server/inbox.ts');

const msg = (over: object = {}) => ({ id: 'm1', app: 'WhatsApp', who: 'Sample Contact', text: 'Where are you?', at: 1000, canReply: true, cleared: false, ...over });
/** A page inside the app: what the server sends it, and whether its socket takes it. */
function page(open = true) {
  const got: any[] = [];
  return { got, socket: {}, send: (m: object) => { if (open) got.push(m); return open; } };
}

beforeEach(() => inbox.reset());

test('nothing yet, then the phone list', () => {
  assert.equal(inbox.list().got, null);
  const p = page();
  assert.deepEqual(inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [msg(), { id: 'bad id!', at: 1 }, msg({ id: 'm2', at: 'x' })] }, 5000), { n: 1 });
  const l = inbox.list(7000);
  assert.equal(l.ageSec, 2);
  assert.equal(l.connected, true);
  assert.equal(l.items[0].who, 'Sample Contact');
  assert.equal(l.items[0].id, 'a1.m1');
  assert.throws(() => inbox.fromPhone(p.socket, p.send, { phone: '../x', items: [] }));
});

test('a reply goes to the page, and its answer comes back', async () => {
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [msg()] });
  const r = inbox.reply('a1.m1', '  On my way  ');
  assert.equal(p.got.length, 1);
  assert.equal(p.got[0].t, 'inboxSend');
  assert.equal(p.got[0].id, 'm1');
  assert.equal(p.got[0].phone, 'a1');
  assert.equal(p.got[0].text, 'On my way');
  inbox.result({ op: 'not-this-one', err: null });
  inbox.result({ op: p.got[0].op, err: null });
  assert.deepEqual(await r, { outcome: 'handed', app: 'WhatsApp', who: 'Sample Contact' });
});

test('the app refusing is reported with its reason', async () => {
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [msg()] });
  const r = inbox.reply('a1.m1', 'hi');
  inbox.result({ op: p.got[0].op, err: 'The app has withdrawn this reply action.' });
  assert.deepEqual(await r, { outcome: 'refused', why: 'The app has withdrawn this reply action.', app: 'WhatsApp', who: 'Sample Contact' });
});

test('refusals send nothing', async () => {
  const p = page();
  assert.equal((await inbox.reply('a1.m1', 'hi')).outcome, 'refused'); // no list yet
  inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [msg(), msg({ id: 'm2', canReply: false })] });
  assert.match((await inbox.reply('a1.m9', 'hi')).why!, /not on the list/);
  assert.match((await inbox.reply('m1', 'hi')).why!, /not on the list/);  // a bare id never matches
  assert.match((await inbox.reply('a1.m2', 'hi')).why!, /no reply box/);
  await assert.rejects(inbox.reply('a1.m1', '   '), /No reply text/);
  await assert.rejects(inbox.reply('a1.m1', 'x'.repeat(2001)), /too long/);
  inbox.gone(p.socket);
  assert.match((await inbox.reply('a1.m1', 'hi')).why!, /not open on the phone/);
  assert.equal(p.got.length, 0);
});

test('an id from before the app restarted never reaches whoever has that number now', async () => {
  const old = page(), fresh = page();
  inbox.fromPhone(old.socket, old.send, { phone: 'a1', items: [msg()] });  // Sample Contact is a1.m1
  inbox.fromPhone(fresh.socket, fresh.send, { phone: 'b2', items: [msg({ id: 'm1', who: 'Sam' })] });  // restarted: Sam is m1
  assert.match((await inbox.reply('a1.m1', 'hi')).why!, /not on the list/);
  assert.equal(old.got.length + fresh.got.length, 0);
  const r = inbox.reply('b2.m1', 'hi');
  assert.equal(old.got.length, 0);
  assert.equal(fresh.got.length, 1);
  inbox.result({ op: fresh.got[0].op, err: null });
  assert.equal((await r).who, 'Sam');
});

test('a closed socket refuses at once; no answer in time is unknown', async () => {
  const shut = page(false);
  inbox.fromPhone(shut.socket, shut.send, { phone: 'a1', items: [msg()] });
  assert.match((await inbox.reply('a1.m1', 'hi')).why!, /just closed/);
  const quiet = page();
  inbox.fromPhone(quiet.socket, quiet.send, { phone: 'a1', items: [msg()] });
  const r = await inbox.reply('a1.m1', 'hi', 30);
  assert.equal(r.outcome, 'unknown');
  inbox.result({ op: quiet.got[0].op, err: null }); // a late answer changes nothing
});

// ---- Starting a conversation ----

/** An open app page that answers contact lookups and texts the way the phone does. */
function phoneWith(found: object[]) {
  const p = page();
  inbox.fromPhone(p.socket, (m: any) => {
    p.got.push(m);
    if (m.t !== 'phoneAsk') return true;
    queueMicrotask(() => inbox.result({ op: m.op, err: null, data: m.kind === 'contacts' ? found : undefined }));
    return true;
  }, { phone: 'a1', items: [] });
  return p;
}
const mom = { name: 'Mom', number: '+15551234567', type: 'Mobile' };

test('a lookup returns checked contacts', async () => {
  phoneWith([mom, { name: 'Bad', number: '555-1234' }, { name: '', number: '+15550000001' }]);
  const r = await inbox.contacts('mom');
  assert.deepEqual(r.found, [mom]);
  await assert.rejects(inbox.contacts('  '), /No name/);
});

test('only a number from a recent lookup can be messaged', async () => {
  const p = phoneWith([mom]);
  assert.match((await inbox.send('sms', '+15551234567', 'hi')).why!, /contacts lookup/);
  await inbox.contacts('mom', 1000);
  assert.match((await inbox.send('sms', '+15551234567', 'hi', 1000 + 61 * 60_000)).why!, /contacts lookup/);  // over an hour old
  await inbox.contacts('mom');
  assert.match((await inbox.send('sms', '+15559998888', 'hi')).why!, /contacts lookup/);  // a number nobody looked up
  const r = await inbox.send('sms', '+15551234567', ' on my way ');
  assert.deepEqual(r, { outcome: 'handed', who: 'Mom', app: 'Text message' });
  const sms = p.got.filter((m) => m.kind === 'sms');
  assert.equal(sms.length, 1);
  assert.deepEqual(sms[0].args, { number: '+15551234567', text: 'on my way' });
  await assert.rejects(inbox.send('signal', '+15551234567', 'hi'), /Channel/);
  await assert.rejects(inbox.send('sms', '+15551234567', ' '), /No message text/);
});

test('WhatsApp goes through the sender; refusals and unknowns are told apart', async () => {
  phoneWith([mom, { name: 'Gone', number: '+15550000000', type: '' }, { name: 'Slow', number: '+15559999999', type: '' }]);
  await inbox.contacts('x');
  assert.equal((await inbox.send('whatsapp', '+15551234567', 'hello')).outcome, 'handed');
  assert.match(fs.readFileSync(path.join(dir, 'wa.log'), 'utf8'), /^15551234567 hello/m);
  const gone = await inbox.send('whatsapp', '+15550000000', 'hello');
  assert.deepEqual([gone.outcome, gone.why], ['refused', 'That number is not on WhatsApp.']);
  const slow = await inbox.send('whatsapp', '+15559999999', 'hello');
  assert.equal(slow.outcome, 'unknown');
});

test('WhatsApp waits for a sender that holds the lock with flock, as versions before did', { skip: !findOnPath('flock') && 'no flock here' }, async (t) => {
  phoneWith([mom]);
  await inbox.contacts('mom');
  const holder = spawn('flock', ['-w', '60', path.join(dir, 'lock'), 'sh', '-c', 'echo held; exec cat'], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => void holder.kill('SIGKILL'));
  await new Promise((r) => holder.stdout.once('data', r));
  const sent = inbox.send('whatsapp', mom.number, 'after the old one');
  await new Promise((r) => setTimeout(r, 700));
  assert.doesNotMatch(waLog(), /after the old one/);
  holder.stdin.end();
  assert.equal((await sent).outcome, 'handed');
  assert.match(waLog(), /after the old one/);
});

test('WhatsApp: when the lock cannot be put in the sender\'s name, nothing is sent, and it says so', async (t) => {
  phoneWith([mom]);
  await inbox.contacts('mom');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => { if (String(to).endsWith('.owner')) throw new Error('disk full'); rename(from, to); });
  const r = await inbox.send('whatsapp', mom.number, 'never handed over');
  assert.deepEqual([r.outcome, /not started.*disk full/.test(r.why!)], ['refused', true]);
  assert.doesNotMatch(waLog(), /never handed over/);
  assert.equal(fs.existsSync(path.join(dir, 'lock.owner')), false, 'and the lock is free again');
});

test('the daily cap stops a runaway loop, and is kept on disk', async () => {
  phoneWith([mom]);
  await inbox.contacts('mom');
  for (let i = 0; i < inbox.DAILY_CAP; i++) assert.equal((await inbox.send('sms', mom.number, `n${i}`)).outcome, 'handed');
  assert.match((await inbox.send('sms', mom.number, 'one more')).why!, /daily limit/);
  const saved = JSON.parse(fs.readFileSync(inbox.sendsFile, 'utf8'));
  assert.equal(saved.length, inbox.DAILY_CAP);
  assert.ok(saved.every((t: unknown) => typeof t === 'number'));  // times only: no numbers, no text
  assert.deepEqual(inbox.use(), { used: inbox.DAILY_CAP, limit: inbox.DAILY_CAP, perDay: inbox.DAILY_CAP, days: 1 });
  // A day later the cap is free again, and the day still counts toward the typical figure.
  const later = Date.now() + 25 * 3600_000;
  await inbox.contacts('mom', later);  // the earlier lookup is over an hour old by then
  assert.equal((await inbox.send('sms', mom.number, 'next day', later)).outcome, 'handed');
  assert.deepEqual(inbox.use(later), { used: 1, limit: inbox.DAILY_CAP, perDay: (inbox.DAILY_CAP + 1) / 2, days: 2 });
});

test('a part-sent text is unknown, never "not sent"', async () => {
  const p = page();
  inbox.fromPhone(p.socket, (m: any) => {
    if (m.t === 'phoneAsk') queueMicrotask(() => inbox.result(m.kind === 'contacts' ? { op: m.op, err: null, data: [mom] }
      : { op: m.op, err: 'Part of the text was sent, part failed.', unknown: true }));
    return true;
  }, { phone: 'a1', items: [] });
  await inbox.contacts('mom');
  assert.equal((await inbox.send('sms', mom.number, 'long text')).outcome, 'unknown');
});

test('WhatsApp needs the app on screen; refused there sends nothing', async () => {
  const p = page();
  inbox.fromPhone(p.socket, (m: any) => {
    if (m.t === 'phoneAsk') queueMicrotask(() => inbox.result(m.kind === 'contacts' ? { op: m.op, err: null, data: [{ ...mom, number: '+15551112222' }] }
      : { op: m.op, err: 'The phone app is not on screen on the phone (or the phone is locked), so nothing was done.' }));
    return true;
  }, { phone: 'a1', items: [] });
  await inbox.contacts('mom');
  const before = fs.existsSync(path.join(dir, 'wa.log')) ? fs.readFileSync(path.join(dir, 'wa.log'), 'utf8') : '';
  const r = await inbox.send('whatsapp', '+15551112222', 'hi');
  assert.deepEqual([r.outcome, /not on screen/.test(r.why!)], ['refused', true]);
  assert.equal(fs.existsSync(path.join(dir, 'wa.log')) ? fs.readFileSync(path.join(dir, 'wa.log'), 'utf8') : '', before);
});

test('a call goes only to a looked-up number, counts toward the cap, and tells who', async () => {
  const p = phoneWith([mom]);
  assert.match((await inbox.call('+15551234567')).why!, /lookup in the last hour can be called/);
  await inbox.contacts('mom');
  assert.match((await inbox.call('+15559998888')).why!, /contacts lookup/);
  assert.deepEqual(await inbox.call('+15551234567'), { outcome: 'handed', who: 'Mom', app: 'Phone call' });
  const calls = p.got.filter((m) => m.kind === 'call');
  assert.deepEqual(calls.map((m) => m.args), [{ number: '+15551234567' }]);
  assert.equal(JSON.parse(fs.readFileSync(inbox.sendsFile, 'utf8')).length, 1);
});

test('instagram: the phone copies and opens; app closed refuses', async () => {
  const p = phoneWith([]);
  assert.equal((await inbox.instagram('see you at 6')).outcome, 'handed');
  assert.deepEqual(p.got.at(-1).args, { text: 'see you at 6' });
  inbox.gone(p.socket);
  assert.match((await inbox.instagram('hi')).why!, /not open/);
});

test('alarms: checked 24-hour times, deduped, to the phone; none = read the next alarm; app closed refuses', async () => {
  const p = phoneWith([]);
  assert.equal((await inbox.alarm(['5:30', '05:45', ' 6:00 ', '5:30'])).outcome, 'handed');
  assert.deepEqual(p.got.at(-1).args, { times: [{ h: 5, m: 30 }, { h: 5, m: 45 }, { h: 6, m: 0 }] });
  assert.equal(p.got.at(-1).kind, 'alarm');
  await inbox.alarm(undefined);
  assert.deepEqual(p.got.at(-1).args, { times: [] });
  for (const bad of [['24:00'], ['5:3'], ['5:30 AM'], [530], ['1:00', '2:00', '3:00', '4:00', '5:00', '6:00', '7:00']])
    await assert.rejects(inbox.alarm(bad));
  inbox.gone(p.socket);
  assert.match((await inbox.alarm(['5:30'])).why!, /not open/);
});

test('alarm volume: none = read only, a whole percent 1-100 sets it; app closed refuses', async () => {
  const p = phoneWith([]);
  assert.equal((await inbox.alarmVolume(undefined)).outcome, 'handed');
  assert.deepEqual(p.got.at(-1).args, {});
  assert.equal(p.got.at(-1).kind, 'volume');
  await inbox.alarmVolume(100);
  assert.deepEqual(p.got.at(-1).args, { percent: 100 });
  for (const bad of [0, 101, 50.5, '100', -1]) await assert.rejects(inbox.alarmVolume(bad));
  inbox.gone(p.socket);
  assert.match((await inbox.alarmVolume(undefined)).why!, /not open/);
});

test('alarms, the calendar and the alarm volume with the app closed: over the link when up; the page only after a plain no', async () => {
  const asks = (p: { got: any[] }) => p.got.filter((m) => m.t === 'phoneAsk').length;
  // No page at all (the app is closed): the link carries the alarm report.
  assert.deepEqual(await inbox.linkWait(10), []);
  let poll = inbox.linkWait(1000);
  const r = inbox.alarm([]);
  let [a] = await poll;
  assert.deepEqual([a.kind, a.args], ['alarm', { times: [] }]);
  inbox.linkAnswer({ op: a.op, err: null, data: { times: [], next: null } });
  assert.deepEqual(await r, { outcome: 'handed', data: { times: [], next: null } });
  // An unclear answer stays unclear even with the page open: the volume may have changed, so it is not asked again.
  const p = phoneWith([]);
  poll = inbox.linkWait(1000);
  const v = inbox.alarmVolume(71);
  [a] = await poll;
  assert.deepEqual([a.kind, a.args], ['volume', { percent: 71 }]);
  inbox.linkAnswer({ op: a.op, err: 'The phone could not report the alarm volume.', unknown: true });
  assert.equal((await v).outcome, 'unknown');
  assert.equal(asks(p), 0);
  // A plain no over the link (an older app) goes to the open page.
  poll = inbox.linkWait(1000);
  const g = inbox.agenda();
  [a] = await poll;
  assert.equal(a.kind, 'agenda');
  inbox.linkAnswer({ op: a.op, err: 'The phone takes only text reads over the link.' });
  assert.equal((await g).outcome, 'handed');
  assert.equal(p.got.at(-1).kind, 'agenda');
  // Setting alarms never goes over the link: it needs the app's screen.
  await inbox.alarm(['5:30']);
  assert.deepEqual([asks(p), p.got.at(-1).kind], [2, 'alarm']);
  assert.deepEqual(await inbox.linkWait(10), []);
  // With no page, the link's plain no is the answer.
  inbox.gone(p.socket);
  poll = inbox.linkWait(1000);
  const n = inbox.agenda();
  [a] = await poll;
  inbox.linkAnswer({ op: a.op, err: 'The phone app is not allowed to read the calendar.' });
  assert.match((await n).why!, /not allowed/);
});

test('texts: a checked number and 1-30 days go to the phone; what comes back is cleaned; app closed refuses', async () => {
  const p = page();
  inbox.fromPhone(p.socket, (m: any) => {
    p.got.push(m);
    if (m.t === 'phoneAsk') queueMicrotask(() => inbox.result({ op: m.op, err: null, data: m.kind === 'contacts' ? [mom] : {
      truncated: true,
      messages: [{ at: 1000, me: false, text: 'hi\nthere\x07', pics: 2, other: 0 }, { at: 'x', me: true, text: 'dropped' }, { at: 2000, me: true, text: 'yo', pics: -3 }],
    } }));
    return true;
  }, { phone: 'a1', items: [] });
  await inbox.contacts('mom');
  const r = await inbox.texts('+15551234567', undefined);
  assert.equal(r.outcome, 'handed');
  assert.deepEqual(p.got.at(-1).args, { number: '+15551234567', days: 7 });
  assert.equal(p.got.at(-1).kind, 'texts');
  assert.equal(r.who, 'Mom');
  assert.equal(r.truncated, true);
  assert.deepEqual(r.messages, [{ at: 1000, me: false, text: 'hi there ', pics: 2, other: 0 }, { at: 2000, me: true, text: 'yo', pics: 0, other: 0 }]);
  await inbox.texts('+15551234567', 30);
  assert.deepEqual(p.got.at(-1).args, { number: '+15551234567', days: 30 });
  for (const bad of ['555-1234', 15551234567, '']) await assert.rejects(inbox.texts(bad, 7), /phone number/);
  for (const bad of [0, 31, 2.5, '7']) await assert.rejects(inbox.texts('+15551234567', bad), /Days/);
  inbox.gone(p.socket);
  assert.match((await inbox.texts('+15551234567', 7)).why!, /not open/);
});

test('texts over the background link: queued until a poll takes it, answered once, the page not used', async () => {
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [] });
  // A poll with nothing waiting holds, then comes back empty; it marks the link up.
  assert.deepEqual(await inbox.linkWait(10), []);
  assert.equal(inbox.linkUp(), true);
  assert.equal(inbox.list().link, true);
  // A request made between polls waits in the queue for the next one.
  const r = inbox.texts('+15551234567', 3);
  await new Promise((ok) => setTimeout(ok, 5));
  const got = await inbox.linkWait(1000);
  assert.equal(got.length, 1);
  assert.equal(got[0].kind, 'texts');
  assert.deepEqual(got[0].args, { number: '+15551234567', days: 3, who: '' });
  assert.equal(p.got.filter((m) => m.t === 'phoneAsk').length, 0);
  // Delivered once: the next poll is empty.
  assert.deepEqual(await inbox.linkWait(10), []);
  inbox.linkAnswer({ op: got[0].op, err: null, data: { messages: [{ at: 5, me: true, text: 'ok' }] } });
  inbox.linkAnswer({ op: got[0].op, err: 'late duplicate', data: null });  // ignored
  const out = await r;
  assert.equal(out.outcome, 'handed');
  assert.deepEqual(out.messages, [{ at: 5, me: true, text: 'ok', pics: 0, other: 0 }]);
  // A parked poll gets a request at once; a no is a refusal with its reason.
  const poll = inbox.linkWait(1000);
  const r2 = inbox.texts('+15551234567', 7);
  const [a] = await poll;
  inbox.linkAnswer({ op: a.op, err: 'The owner said no on the phone. Nothing was read.' });
  assert.match((await r2).why!, /said no/);
  // A poll whose connection closed puts what it was handed back.
  inbox.linkRequeue([a]);
  assert.equal((await inbox.linkWait(10))[0].op, a.op);
});

test('recent: who sent the newest texts, names and times only; checked; over the link when up; names never open sending', async () => {
  const p = page();
  const T = Date.now();
  inbox.fromPhone(p.socket, (m: any) => {
    p.got.push(m);
    if (m.t === 'phoneAsk') queueMicrotask(() => inbox.result({ op: m.op, err: null, data: { more: true, openSec: 0, messages: [
      { at: T - 2000, number: '72975', name: '' }, { at: T - 1000, number: '+17165550100', name: 'Sample\nContact Two' },
      { at: 'x', number: '+1', name: 'dropped' }, { at: T - 3000, number: 'javascript:x', name: 'Odd' },
      { at: T - 40 * 3_600_000, number: '+15550000001', name: 'too old' }, { at: T + 3_600_000, number: '+15550000002', name: 'future' },
    ] } }));
    return true;
  }, { phone: 'a1', items: [] });
  const r = await inbox.recent(undefined, undefined);
  assert.equal(r.outcome, 'handed');
  assert.deepEqual(p.got.at(-1).args, { hours: 36, limit: 5 });
  assert.equal(p.got.at(-1).kind, 'recent');
  assert.equal(r.more, true);
  assert.deepEqual(r.messages, [{ at: T - 1000, number: '+17165550100', name: 'Sample Contact Two' }, { at: T - 2000, number: '72975', name: '' }, { at: T - 3000, number: '', name: 'Odd' }]);
  // The name labels a later texts read of that number...
  p.got.length = 0;
  inbox.fromPhone(p.socket, (m: any) => { p.got.push(m); queueMicrotask(() => inbox.result({ op: m.op, err: null, data: { messages: [], openSec: 600 } })); return true; }, { phone: 'a1', items: [] });
  const t = await inbox.texts('+17165550100', 1);
  assert.equal(t.who, 'Sample Contact Two');
  assert.equal(t.openSec, 600);
  // ...but never lets anything be sent to it: only a contacts lookup does.
  const s = await inbox.send('sms', '+17165550100', 'hi');
  assert.equal(s.outcome, 'refused');
  assert.equal(p.got.filter((m) => m.kind === 'sms').length, 0);
  for (const bad of [0, 73, 1.5, '36']) await assert.rejects(inbox.recent(bad, 5), /Hours/);
  for (const bad of [0, 31, 2.5, '5']) await assert.rejects(inbox.recent(36, bad), /Count/);
});

test('recent over the background link: goes to the poll, not the page; the window seconds come back', async () => {
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [] });
  assert.deepEqual(await inbox.linkWait(10), []);
  const poll = inbox.linkWait(1000);
  const r = inbox.recent(24, 10);
  const [a] = await poll;
  assert.equal(a.kind, 'recent');
  assert.deepEqual(a.args, { hours: 24, limit: 10 });
  assert.equal(p.got.filter((m) => m.t === 'phoneAsk').length, 0);
  const T = Date.now() - 5000;
  inbox.linkAnswer({ op: a.op, err: null, data: { messages: [{ at: T, number: '+15551234567', name: 'Mom' }], openSec: 99999 } });
  const out = await r;
  assert.equal(out.openSec, 900);  // capped at the 15 minutes the phone allows
  assert.deepEqual(out.messages, [{ at: T, number: '+15551234567', name: 'Mom' }]);
});

// ---- The background link when the app names what it answers there ----

const wire = JSON.parse(fs.readFileSync(new URL('./fixtures/link-protocol.json', import.meta.url), 'utf8'));
const CAPS: string = wire.capsValue, NEW_OPS = ['messages', 'contacts', 'reply', 'sms', 'call', 'status', 'setting', 'navigate', 'open_app', 'notifications', 'here'];
const waLog = () => { try { return fs.readFileSync(path.join(dir, 'wa.log'), 'utf8'); } catch { return ''; } };
const pageAsks = (p: { got: any[] }) => p.got.filter((m) => m.t === 'phoneAsk' || m.t === 'inboxSend');

/** A phone on the link: collects what is waiting, answers each with `answer(kind, args)` (null = no answer), and keeps polling. */
function linked(answer: (kind: string, args: any) => object | null, caps = CAPS) {
  const got: { op: string; kind: string; args: any }[] = [];
  let on = true;
  const poll = async (hold: number): Promise<void> => {
    for (const a of await inbox.linkWait(hold, undefined, caps)) {
      got.push(a);
      const r = answer(a.kind, a.args);
      if (r) inbox.linkAnswer({ op: a.op, err: null, ...r });
    }
    if (on && hold > 1) return poll(hold);
  };
  void poll(2000);
  after(() => { on = false; });
  return { got, stop: () => { on = false; return poll(1); } };
}
/** The usual phone: Mom in its contacts, two alerts, and it does what it is asked. */
const usual = (kind: string) => ({ data: kind === 'contacts' ? wire.answers.contacts : kind === 'messages' ? wire.answers.messages.valid : null });

test('what the app says it answers over the link is read from its last poll, checked, and gone with the link', async () => {
  assert.deepEqual([inbox.list().link, inbox.list().linkCaps], [false, []]);
  await inbox.linkWait(1, undefined, CAPS);
  assert.deepEqual(inbox.list().linkCaps, CAPS.split(','));
  for (const k of NEW_OPS) assert.equal(inbox.linkSupports(k), true, k);
  assert.equal(inbox.linkSupports('timer'), false);
  const later = Date.now() + 121_000;
  assert.deepEqual([inbox.list(later).link, inbox.list(later).linkCaps, inbox.linkSupports('sms', later)], [false, [], false], 'a link that went quiet');
  await inbox.linkWait(1, undefined, ' SMS ,, here,bad name,<x>,' + 'y'.repeat(25) + ',sms');
  assert.deepEqual(inbox.list().linkCaps, ['sms', 'here']);
  await inbox.linkWait(1, undefined, ['reply', 'contacts']);
  assert.deepEqual(inbox.list().linkCaps, ['reply', 'contacts']);
  await inbox.linkWait(1, undefined, Array.from({ length: 50 }, (_, i) => `c${i}`).join(','));
  assert.equal(inbox.list().linkCaps.length, 32);
  for (const none of [undefined, '', ' , ']) {
    await inbox.linkWait(1, undefined, CAPS);
    await inbox.linkWait(1, undefined, none);
    assert.deepEqual([inbox.list().link, inbox.list().linkCaps], [true, []], 'an older app');
  }
  await inbox.linkWait(1, undefined, CAPS);
  inbox.reset();
  assert.deepEqual(inbox.list().linkCaps, []);
});

test('an older app on the link: the new requests go to its open page or are refused, and what it knew works as before', async () => {
  const link = linked((kind) => ({ data: { messages: [], times: [], kind } }), '');
  // Closed: refused, and nothing it does not know is left waiting for it.
  assert.match((await inbox.contacts('mom')).why!, /not open/);
  const none = await inbox.refreshMessages();
  assert.deepEqual([none.got, none.refreshed, none.refreshError, none.link, none.linkCaps], [null, false, undefined, true, []]);
  assert.equal(link.got.length, 0);
  // Open: through the page.
  const p = phoneWith([mom]);
  inbox.fromPhone(p.socket, (m: any) => { p.got.push(m); queueMicrotask(() => inbox.result({ op: m.op, err: null, data: m.kind === 'contacts' ? [mom] : undefined })); return true; }, { phone: 'a1', items: [msg()] });
  await inbox.contacts('mom');
  assert.equal((await inbox.send('sms', mom.number, 'hi')).outcome, 'handed');
  assert.equal((await inbox.send('whatsapp', mom.number, 'old app hello')).outcome, 'handed');
  assert.equal((await inbox.reply('a1.m1', 'hi')).outcome, 'handed');
  assert.deepEqual(pageAsks(p).map((m) => m.kind ?? m.t), ['contacts', 'sms', 'here', 'inboxSend']);
  // Closed again, with someone still looked up and a message still listed.
  inbox.gone(p.socket);
  assert.match((await inbox.send('sms', mom.number, 'hi')).why!, /not open/);
  assert.match((await inbox.send('whatsapp', mom.number, 'must not go')).why!, /not open/);
  assert.match((await inbox.reply('a1.m1', 'hi')).why!, /not open/);
  assert.ok(!waLog().includes('must not go'));
  assert.equal(link.got.length, 0);
  for (const r of [await inbox.alarm([]), await inbox.agenda(), await inbox.alarmVolume(40), await inbox.texts(mom.number, 1), await inbox.recent(1, 1)]) assert.equal(r.outcome, 'handed');
  assert.deepEqual(link.got.map((a) => a.kind), ['alarm', 'agenda', 'volume', 'texts', 'recent']);
  await link.stop();
});

test('messages: asked for over the link only while the app is closed; ids and texts are checked as from the page', async () => {
  const good = wire.answers.messages.valid;
  const link = linked(() => ({ data: { ...good, items: [...good.items, { id: 'bad id!', at: 1 }, msg({ id: 'm3', text: 'a\x07b' }), null] } }));
  const l = await inbox.refreshMessages();
  assert.deepEqual([l.refreshed, l.refreshError, l.connected, l.listening], [true, undefined, false, true]);
  assert.deepEqual(l.items.map((m) => m.id), [`${wire.phone}.m1`, `${wire.phone}.m2`, `${wire.phone}.m3`]);
  assert.deepEqual([l.items[0].who, l.items[0].canReply, l.items[1].canReply, l.items[2].text], ['Sample Contact', true, false, 'a b']);
  assert.deepEqual(link.got.map((a) => [a.kind, a.args]), [['messages', {}]]);
  // The page open: its list is current, so the phone is not asked.
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'b2', items: [msg({ who: 'Sam' })] });
  const open = await inbox.refreshMessages();
  assert.deepEqual([open.refreshed, open.connected, open.items[0].who, link.got.length], [false, true, 'Sam', 1]);
  // Closed, and the app gone since: asked again, and the new list replaces the old one.
  inbox.gone(p.socket);
  assert.equal((await inbox.refreshMessages()).items[0].id, `${wire.phone}.m1`);
  await link.stop();
});

test('messages: a phone that says no, says nonsense or says nothing leaves the last list, with the reason', async (t) => {
  const first = linked(() => ({ data: { phone: 'a1', items: [msg()] } }));
  await inbox.refreshMessages();
  await first.stop();
  const kept = (l: Awaited<ReturnType<typeof inbox.refreshMessages>>, why: RegExp) => {
    assert.deepEqual([l.refreshed, l.items.map((m) => m.id)], [false, ['a1.m1']]);
    assert.match(l.refreshError!, why);
  };
  let said: object = { err: 'The phone could not do that (X).' };
  const second = linked(() => said);
  kept(await inbox.refreshMessages(), /could not do that/);
  for (const data of wire.answers.messages.invalid) { said = { data }; kept(await inbox.refreshMessages(), /unreadable message list/); }
  await second.stop();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = inbox.refreshMessages();
  t.mock.timers.tick(inbox.QUICK_WAIT_MS);
  kept(await r, /No answer from the phone in time/);
});

test('messages: the app opened while the phone was being asked: its page has the last word', async () => {
  const poll = inbox.linkWait(1000, undefined, CAPS);
  const r = inbox.refreshMessages();
  const [a] = await poll;
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'b2', items: [msg({ who: 'Sam' })] });
  inbox.linkAnswer({ op: a.op, err: null, data: wire.answers.messages.valid });
  const l = await r;
  assert.deepEqual([l.refreshed, l.refreshError, l.connected, l.items.map((m) => m.who)], [false, undefined, true, ['Sam']]);
});

test('contacts over the link: checked, 15 at most, and only what came back can be messaged, for an hour', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ name: `N${i}`, number: `+155500000${10 + i}`, type: 'Home' }));
  let found: unknown = [mom, { name: 'Bad', number: '555-1234' }, { name: '', number: '+15550000001' }, null];
  const link = linked((kind) => ({ data: kind === 'contacts' ? found : null }));
  assert.deepEqual(await inbox.contacts(' mom '), { outcome: 'handed', found: [mom] });
  assert.deepEqual(link.got[0].args, { name: 'mom' });
  assert.equal((await inbox.send('sms', mom.number, 'hi')).outcome, 'handed');
  assert.match((await inbox.send('sms', '+15550000001', 'hi')).why!, /contacts lookup/);
  assert.match((await inbox.send('sms', mom.number, 'hi', Date.now() + 61 * 60_000)).why!, /contacts lookup/);
  found = many;
  const r = await inbox.contacts('n');
  assert.deepEqual([r.found!.length, r.found![14].name], [15, 'N14']);
  assert.match((await inbox.send('sms', many[15].number, 'hi')).why!, /contacts lookup/);
  found = 'not a list';
  assert.deepEqual((await inbox.contacts('x')).found, []);
  await assert.rejects(inbox.contacts('  '), /No name/);
  await link.stop();
  const no = linked(() => ({ err: 'Contacts access is off. Open the phone app and allow it.' }));
  assert.deepEqual(await inbox.contacts('mom'), { outcome: 'refused', why: 'Contacts access is off. Open the phone app and allow it.' });
  await no.stop();
});

test('a reply over the link names the app session it belongs to, and is never also given to the page', async () => {
  let said: object = {};
  const link = linked((kind) => (kind === 'messages' ? usual(kind) : said));
  await inbox.refreshMessages();
  const id = `${wire.phone}.m1`, tag = { app: 'WhatsApp', who: 'Sample Contact' };
  for (const ask of wire.asks.reply.valid) {
    assert.deepEqual(await inbox.reply(`${ask.phone}.${ask.item}`, ask.text), { outcome: 'handed', ...tag });
    assert.deepEqual([link.got.at(-1)!.kind, link.got.at(-1)!.args], ['reply', ask]);
  }
  // Now with the page open too: a no and an unclear answer both stand.
  const p = page();
  inbox.fromPhone(p.socket, p.send, wire.answers.messages.valid);
  said = { err: 'The app has withdrawn this reply action.' };
  assert.deepEqual(await inbox.reply(id, 'hi'), { outcome: 'refused', why: 'The app has withdrawn this reply action.', ...tag });
  said = { err: 'The app restarted while sending. Check Messages before sending again.', unknown: true };
  assert.equal((await inbox.reply(id, 'hi')).outcome, 'unknown');
  assert.equal(link.got.filter((a) => a.kind === 'reply').length, 4);
  // What is refused here never reaches the phone.
  const asked = link.got.length;
  for (const bad of wire.asks.reply.invalid) {
    const r = await inbox.reply(`${bad.phone}.${bad.item}`, bad.text).catch((e) => ({ outcome: 'refused', why: e.message }));
    assert.equal(r.outcome, 'refused', JSON.stringify(bad));
  }
  assert.match((await inbox.reply(`${wire.phone}.m2`, 'hi')).why!, /no reply box/);
  assert.match((await inbox.reply(`${wire.phone}.m9`, 'hi')).why!, /not on the list/);
  await assert.rejects(inbox.reply(id, 'x'.repeat(2001)), /too long/);
  assert.equal(link.got.length, asked);
  assert.deepEqual(pageAsks(p), []);
  await link.stop();
});

test('an id from before the app restarted is refused over the link too', async () => {
  let phone = 'a1';
  const link = linked((kind) => (kind === 'messages' ? { data: { phone, items: [msg({ who: phone })] } } : {}));
  await inbox.refreshMessages();
  phone = 'b2';
  await inbox.refreshMessages();
  assert.match((await inbox.reply('a1.m1', 'hi')).why!, /not on the list/);
  assert.equal(link.got.filter((a) => a.kind === 'reply').length, 0);
  assert.equal((await inbox.reply('b2.m1', 'hi')).who, 'b2');
  await link.stop();
});

test('a reply or a text nobody answers is unknown once its time is up, and does not go to the page', async (t) => {
  const link = linked((kind) => (kind === 'sms' || kind === 'reply' ? null : usual(kind)));
  await inbox.contacts('mom');
  const p = page();
  inbox.fromPhone(p.socket, p.send, wire.answers.messages.valid);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let over = false;
  const reply = inbox.reply(`${wire.phone}.m1`, 'hi');
  t.mock.timers.tick(20_000);
  assert.deepEqual([(await reply).outcome, /may have gone out/.test((await reply).why!)], ['unknown', true]);
  const text = inbox.send('sms', mom.number, 'hi').finally(() => { over = true; });
  t.mock.timers.tick(54_999);
  await new Promise((r) => setImmediate(r));
  assert.equal(over, false, 'the phone gets 55 s for a text');
  t.mock.timers.tick(1);
  assert.deepEqual([(await text).outcome, /check Messages before trying again/.test((await text).why!)], ['unknown', true]);
  inbox.linkAnswer({ op: link.got.at(-1)!.op, err: null });  // a late answer changes nothing
  assert.deepEqual(pageAsks(p), []);
  t.mock.timers.reset();
  await link.stop();
});

test('a text over the link: handed, refused or part-sent, once each, never through the page, and counted', async () => {
  let said: object = {};
  const link = linked((kind) => (kind === 'contacts' ? { data: [mom, { name: 'Short', number: '+12345678', type: '' }] } : said));
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [] });
  assert.match((await inbox.send('sms', mom.number, 'hi')).why!, /contacts lookup/);
  assert.equal(link.got.length, 0);
  await inbox.contacts('mom');
  for (const ask of wire.asks.sms.valid) {
    assert.equal((await inbox.send('sms', ask.number, ask.text)).outcome, 'handed');
    assert.deepEqual([link.got.at(-1)!.kind, link.got.at(-1)!.args], ['sms', ask]);
  }
  said = { err: 'The phone could not send the text (error 4).' };
  assert.deepEqual(await inbox.send('sms', mom.number, 'hi'), { outcome: 'refused', why: 'The phone could not send the text (error 4).', who: 'Mom', app: 'Text message' });
  said = { err: 'Part of the text went out and part failed: check Messages before sending it again.', unknown: true };
  assert.equal((await inbox.send('sms', mom.number, 'hi')).outcome, 'unknown');
  const asked = link.got.length;
  for (const bad of wire.asks.sms.invalid) {
    const r = await inbox.send('sms', bad.number, bad.text).catch((e) => ({ outcome: 'refused', why: e.message }));
    assert.equal(r.outcome, 'refused', JSON.stringify(bad));
  }
  await assert.rejects(inbox.send('sms', mom.number, 'x'.repeat(2001)), /too long/);
  assert.equal(link.got.length, asked);
  assert.equal(JSON.parse(fs.readFileSync(inbox.sendsFile, 'utf8')).length, 4, 'every try counts, and nothing refused here does');
  said = {};
  for (let i = 4; i < inbox.DAILY_CAP; i++) await inbox.send('sms', mom.number, `n${i}`);
  assert.match((await inbox.send('sms', mom.number, 'one more')).why!, /daily limit/);
  assert.equal(link.got.filter((a) => a.kind === 'sms').length, inbox.DAILY_CAP);
  assert.equal(JSON.parse(fs.readFileSync(inbox.sendsFile, 'utf8')).length, inbox.DAILY_CAP);
  assert.deepEqual(pageAsks(p), []);
  await link.stop();
});

test('WhatsApp with the app closed: the phone must answer over the link first; a no or a dead link sends nothing', async (t) => {
  let said: object | null = {};
  const link = linked((kind) => (kind === 'contacts' ? usual(kind) : said));
  await inbox.contacts('mom');
  assert.deepEqual(await inbox.send('whatsapp', mom.number, 'over the link'), { outcome: 'handed', who: 'Mom', app: 'WhatsApp' });
  assert.deepEqual([link.got.at(-1)!.kind, link.got.at(-1)!.args], ['here', {}]);
  assert.match(waLog(), /^15551234567 over the link$/m);
  const before = waLog(), used = inbox.use().used;
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [] });
  said = { err: 'No.' };
  assert.deepEqual(await inbox.send('whatsapp', mom.number, 'refused'), { outcome: 'refused', why: 'No.', who: 'Mom', app: 'WhatsApp' });
  said = null;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = inbox.send('whatsapp', mom.number, 'silent');
  t.mock.timers.tick(inbox.QUICK_WAIT_MS);
  assert.deepEqual([(await r).outcome, /No answer/.test((await r).why!)], ['refused', true]);
  t.mock.timers.reset();
  await link.stop();
  assert.deepEqual(pageAsks(p), []);
  inbox.gone(p.socket);
  const down = Date.now() + 121_000;  // the link has gone quiet by then
  assert.match((await inbox.send('whatsapp', mom.number, 'down', down)).why!, /not open/);
  assert.match((await inbox.send('sms', mom.number, 'down', down)).why!, /not open/);
  assert.equal(waLog(), before);
  assert.equal(inbox.use().used, used + 1, 'only the text, which got past the checks, counts');
});

test('a call over the link: once, never through the page, whatever the answer; looked up in the last hour, and counted', async (t) => {
  let said: object | null = {};
  const link = linked((kind) => (kind === 'contacts' ? { data: [mom, { name: 'Short', number: '+12345678', type: '' }] } : said));
  const calls = () => link.got.filter((a) => a.kind === 'call').map((a) => a.args);
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'a1', items: [] });
  assert.match((await inbox.call(mom.number)).why!, /lookup in the last hour can be called/);
  await inbox.contacts('mom', Date.now() - 61 * 60_000);
  assert.match((await inbox.call(mom.number)).why!, /lookup in the last hour/, 'an hour old');
  await inbox.contacts('mom');
  for (const ask of wire.asks.call.valid) {
    assert.deepEqual(await inbox.call(ask.number), { outcome: 'handed', who: ask.number === mom.number ? 'Mom' : 'Short', app: 'Phone call' });
    assert.deepEqual(calls().at(-1), ask);
  }
  for (const bad of wire.asks.call.invalid) assert.equal((await inbox.call(bad.number)).outcome, 'refused', JSON.stringify(bad));
  assert.equal((await inbox.call(undefined)).outcome, 'refused');
  assert.equal(calls().length, 2, 'refused here: the phone hears nothing');
  said = { err: 'The phone would not start the call (SecurityException).' };
  assert.deepEqual(await inbox.call(mom.number), { outcome: 'refused', why: 'The phone would not start the call (SecurityException).', who: 'Mom', app: 'Phone call' });
  // No answer: unclear at the end of its time, not tried again anywhere, and a late answer changes nothing.
  said = null;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const quiet = inbox.call(mom.number);
  t.mock.timers.tick(inbox.QUICK_WAIT_MS);
  assert.deepEqual(await quiet, { outcome: 'unknown', why: 'The phone did not answer in time. The call may have started: check the phone before calling again.', who: 'Mom', app: 'Phone call' });
  t.mock.timers.reset();
  inbox.linkAnswer({ op: link.got.at(-1)!.op, err: 'A late no.' });
  assert.equal(calls().length, 4, 'each asked once');
  said = {};
  assert.equal(JSON.parse(fs.readFileSync(inbox.sendsFile, 'utf8')).length, 4, 'every try counts, and nothing refused here does');
  for (let i = 4; i < inbox.DAILY_CAP; i++) assert.equal((await inbox.call(mom.number)).outcome, 'handed');
  assert.match((await inbox.call(mom.number)).why!, /daily limit/);
  assert.match((await inbox.send('sms', mom.number, 'hi')).why!, /daily limit/, 'one limit for texts and calls');
  assert.equal(calls().length, inbox.DAILY_CAP);
  assert.deepEqual(pageAsks(p), []);
  await link.stop();
});

test('a call with an app on the link that does not take calls there: through the open page, once, or refused', async () => {
  const link = linked(usual, 'contacts,sms,here');
  await inbox.contacts('mom');
  assert.match((await inbox.call(mom.number)).why!, /not open/);
  const p = phoneWith([mom]);
  assert.deepEqual(await inbox.call(mom.number), { outcome: 'handed', who: 'Mom', app: 'Phone call' });
  assert.deepEqual(pageAsks(p).filter((m) => m.kind === 'call').map((m) => m.args), [{ number: mom.number }]);
  assert.ok(!link.got.some((a) => a.kind === 'call'));
  await link.stop();
});

test('Instagram, timers and setting alarms still need the app open', async () => {
  const link = linked(usual);
  await inbox.contacts('mom');
  const asked = link.got.length;
  for (const r of [await inbox.instagram('hi'), await inbox.timer(60), await inbox.alarm(['5:30'])]) assert.match(r.why!, /not open/);
  assert.equal(link.got.length, asked);
  assert.equal((await inbox.alarm([])).outcome, 'handed');
  await link.stop();
});

test('one place left under the daily cap and two WhatsApp messages at once: one goes out', async () => {
  const link = linked(usual);
  await inbox.contacts('mom');
  for (let i = 1; i < inbox.DAILY_CAP; i++) await inbox.send('sms', mom.number, `n${i}`);
  assert.equal(inbox.use().used, inbox.DAILY_CAP - 1);
  const both = await Promise.all([inbox.send('whatsapp', mom.number, 'race one'), inbox.send('whatsapp', mom.number, 'race two')]);
  assert.equal(link.got.filter((a) => a.kind === 'here').length, 2, 'both were let in and asked the phone');
  assert.deepEqual(both.map((r) => r.outcome).sort(), ['handed', 'refused']);
  assert.match(both.find((r) => r.outcome === 'refused')!.why!, /daily limit/);
  assert.equal(inbox.use().used, inbox.DAILY_CAP);
  assert.equal(JSON.parse(fs.readFileSync(inbox.sendsFile, 'utf8')).length, inbox.DAILY_CAP);
  assert.equal(waLog().match(/race (one|two)/g)!.length, 1);
  await link.stop();
});

test('messages: the app opened and closed again while the phone was being asked: its page has the last word', async () => {
  const poll = inbox.linkWait(1000, undefined, CAPS);
  const r = inbox.refreshMessages();
  const [a] = await poll;
  const p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'b2', items: [msg({ who: 'Sam' })] });
  inbox.gone(p.socket);
  inbox.linkAnswer({ op: a.op, err: null, data: wire.answers.messages.valid });
  const l = await r;
  assert.deepEqual([l.refreshed, l.refreshError, l.connected, l.items.map((m) => m.id)], [false, undefined, false, ['b2.m1']]);
  assert.deepEqual(inbox.list().items.map((m) => m.who), ['Sam']);
});

test('messages: asked twice at once, the phone is asked once; asked later, it is asked again', async () => {
  let n = 0;
  const link = linked(() => ({ data: { phone: 'a1', items: [msg({ who: `list ${++n}` })] } }));
  const [one, two] = await Promise.all([inbox.refreshMessages(), inbox.refreshMessages()]);
  assert.deepEqual([one.refreshed, two.refreshed, one.items[0].who, two.items[0].who, link.got.length], [true, true, 'list 1', 'list 1', 1]);
  assert.equal((await inbox.refreshMessages()).items[0].who, 'list 2');
  assert.equal(link.got.length, 2);
  // While the phone is being asked, an open page's list is given at once, not at the end of that.
  await link.stop();
  const slow = inbox.refreshMessages(), p = page();
  inbox.fromPhone(p.socket, p.send, { phone: 'b2', items: [msg({ who: 'Sam' })] });
  assert.equal((await inbox.refreshMessages()).items[0].who, 'Sam');
  const [a] = await inbox.linkWait(1000, undefined, CAPS);
  inbox.linkAnswer({ op: a.op, err: null, data: { phone: 'a1', items: [] } });
  assert.equal((await slow).items[0].who, 'Sam');
});

test('asked while the new app was on the link, collected by an older one: refused, not delivered, not tried through the page', async () => {
  const first = linked(usual);
  await inbox.contacts('mom');
  await inbox.refreshMessages();
  await first.stop();
  const before = waLog(), used = inbox.use().used, older = /older phone app version/;
  // The new app's last poll is over; these wait for the next one.
  const contacts = inbox.contacts('mom'), messages = inbox.refreshMessages(), reply = inbox.reply(`${wire.phone}.m1`, 'hi');
  const sms = inbox.send('sms', mom.number, 'hi'), whats = inbox.send('whatsapp', mom.number, 'never'), call = inbox.call(mom.number), agenda = inbox.agenda();
  const p = page();  // the app is even open: still not
  inbox.fromPhone(p.socket, p.send, wire.answers.messages.valid);
  const got = await inbox.linkWait(1000);
  assert.deepEqual(got.map((a) => a.kind), ['agenda'], 'only what it knows');
  for (const r of [await contacts, await reply, await sms, await whats, await call]) assert.deepEqual([r.outcome, older.test(r.why!)], ['refused', true]);
  assert.equal((await messages).refreshed, false);
  assert.deepEqual([pageAsks(p), waLog(), inbox.use().used], [[], before, used + 2]);
  inbox.linkAnswer({ op: got[0].op, err: null, data: {} });
  assert.equal((await agenda).outcome, 'handed');
  assert.deepEqual(await inbox.linkWait(1, undefined, CAPS), [], 'nor kept for later');
  // An app that takes some of them gets those.
  const text = inbox.send('sms', mom.number, 'hi'), again = inbox.reply(`${wire.phone}.m1`, 'hi');
  const some = await inbox.linkWait(1000, undefined, 'sms');
  assert.deepEqual(some.map((a) => a.kind), ['sms']);
  assert.match((await again).why!, older);
  inbox.linkAnswer({ op: some[0].op, err: null });
  assert.equal((await text).outcome, 'handed');
});

test('handed to a line that had closed, with the next poll already waiting: it gets them at once', async () => {
  const lost = inbox.linkWait(1000, undefined, CAPS);
  const r = inbox.refreshMessages();
  const taken = await lost;
  const next = inbox.linkWait(60_000, undefined, CAPS);
  inbox.linkRequeue(taken);
  const [a] = await Promise.race([next, new Promise<never>((_, no) => setTimeout(() => no(new Error('held')), 200).unref())]);
  assert.equal(a.op, taken[0].op);
  assert.deepEqual(await inbox.linkWait(1, undefined, CAPS), [], 'once');
  inbox.linkAnswer({ op: a.op, err: null, data: wire.answers.messages.valid });
  assert.equal((await r).refreshed, true);
});

test('the same, but the poll waiting is an older app\'s: refused at once, not delivered, not tried through the page', async () => {
  const first = linked(usual);
  await inbox.contacts('mom');
  await inbox.refreshMessages();
  await first.stop();
  const p = page();
  inbox.fromPhone(p.socket, p.send, wire.answers.messages.valid);
  const lost = inbox.linkWait(1000, undefined, CAPS);
  const sms = inbox.send('sms', mom.number, 'hi');
  const taken = await lost;
  const older = inbox.linkWait(30);
  inbox.linkRequeue(taken);
  const out = await Promise.race([sms, new Promise<never>((_, no) => setTimeout(() => no(new Error('held')), 20).unref())]);
  assert.deepEqual([out.outcome, /older phone app version/.test(out.why!)], ['refused', true]);
  assert.deepEqual(await older, []);
  assert.deepEqual(pageAsks(p), []);
});

// ---- The phone itself (the phone app 0.36) ----

/** Each new request as the server makes it from a valid case in the file, and what the phone is then asked. */
const CONTROL: Record<string, (a: any) => Promise<any>> = {
  status: () => inbox.phoneStatus(), setting: (a) => inbox.phoneSetting(a.key, a.value), navigate: (a) => inbox.navigate(a.destination, a.mode),
  open_app: (a) => inbox.openApp(a.name), notifications: (a) => inbox.notifications(a.limit),
};
const READS = ['status', 'notifications'], kindsOf = Object.keys(CONTROL);
const oldCaps = CAPS.split(',').filter((c) => !kindsOf.includes(c)).join(',');
/** The phone's own answer to one of them, about what was asked. */
const controlled = (kind: string, a: any) => ({ data: { ...wire.answers[kind], ...(kind === 'setting' ? { setting: a.key, value: a.value, confirmed: a.key === 'flashlight' ? null : true, detail: `${a.key} is ${a.value}.` }
  : kind === 'navigate' ? { ...a, note: `Started ${a.mode} navigation to ${a.destination} in Google Maps.` } : kind === 'open_app' ? { app: a.name, note: `Opened ${a.name}.` } : {}) } });

test('the phone itself over the link: what is asked, what comes back, and what is refused before the phone hears of it', async () => {
  const link = linked(controlled), p = phoneWith([]);
  for (const kind of kindsOf) {
    for (const ask of wire.asks[kind].valid) {
      const r = await CONTROL[kind](ask);
      assert.deepEqual(r, { outcome: 'handed', ...(kind === 'notifications' ? { listening: true, items: wire.answers.notifications.items.slice(0, ask.limit) } : controlled(kind, ask)) });
      assert.deepEqual([link.got.at(-1)!.kind, link.got.at(-1)!.args], [kind, ask]);
    }
    const asked = link.got.length;
    for (const { why, ...bad } of wire.asks[kind].invalid) await assert.rejects(CONTROL[kind](bad), (e: Error) => e.message === why, JSON.stringify(bad));
    assert.equal(link.got.length, asked);
  }
  // Trimmed, with the usual way of travel and count; whole numbers beside text; the longest there is.
  await inbox.navigate('  home ');
  assert.deepEqual(link.got.at(-1)!.args, { destination: 'home', mode: 'driving' });
  await inbox.notifications();
  assert.deepEqual(link.got.at(-1)!.args, { limit: 15 });
  await inbox.phoneSetting('brightness', 40);
  assert.deepEqual(link.got.at(-1)!.args, { key: 'brightness', value: '40' });
  await inbox.navigate('x'.repeat(200)); await inbox.openApp('x'.repeat(80));
  const asked = link.got.length;
  for (const f of [() => inbox.navigate('x'.repeat(201)), () => inbox.openApp('x'.repeat(81)), () => inbox.navigate(7), () => inbox.navigate('home', ['driving']), () => inbox.openApp(['x']), () => inbox.phoneSetting('dnd', true), () => inbox.phoneSetting('dnd', ['on']),
    () => inbox.phoneSetting('media_volume', 1.5), () => inbox.notifications('5'), () => inbox.notifications(null), () => inbox.notifications(2.5)]) await assert.rejects(f());
  assert.equal(link.got.length, asked);
  assert.deepEqual(pageAsks(p), [], 'nothing through the open page');
  await link.stop();
});

test('the phone itself, refused or unclear over the link: a read tries the open page after a plain no, a change never does', async (t) => {
  let said: object | null = { err: 'The phone would not.' };
  const link = linked(() => said), p = page();
  inbox.fromPhone(p.socket, (m: any) => { p.got.push(m); queueMicrotask(() => inbox.result({ op: m.op, err: null, ...controlled(m.kind, m.args) })); return true; }, { phone: 'a1', items: [] });
  for (const kind of kindsOf) assert.equal((await CONTROL[kind](wire.asks[kind].valid[0])).outcome, READS.includes(kind) ? 'handed' : 'refused', kind);
  assert.deepEqual(pageAsks(p).map((m) => m.kind), READS);
  said = { err: 'Halfway.', unknown: true };
  for (const kind of kindsOf) assert.equal((await CONTROL[kind](wire.asks[kind].valid[0])).outcome, 'unknown', kind);
  said = null;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [kind, why] of [['status', /No answer from the phone in time/], ['notifications', /No answer from the phone in time/], ['setting', /setting may have changed/], ['navigate', /Navigation may have started/], ['open_app', /app may have opened/]] as const) {
    const r = CONTROL[kind](wire.asks[kind].valid[0]);
    t.mock.timers.tick(inbox.QUICK_WAIT_MS);
    assert.deepEqual([(await r).outcome, why.test((await r).why)], ['unknown', true], kind);
  }
  t.mock.timers.reset();
  assert.equal(pageAsks(p).length, 2, 'none of that went to the page');
  // With no page the plain no stands; ten app names come through whole.
  inbox.gone(p.socket);
  said = { err: `Several apps match "g": ${Array(10).fill('Google Something Long').join(', ')}. Say which one.` };
  assert.match((await inbox.openApp('g')).why!, /Say which one\.$/);
  assert.equal((await inbox.phoneStatus()).outcome, 'refused');
  await link.stop();
});

test('an app on the link that does not name the phone controls: through the open page, once, or refused', async () => {
  const link = linked(usual, oldCaps), p = page();
  for (const kind of kindsOf) assert.match((await CONTROL[kind](wire.asks[kind].valid[0])).why, /not open/, kind);
  inbox.fromPhone(p.socket, (m: any) => { p.got.push(m); queueMicrotask(() => inbox.result({ op: m.op, err: null, ...controlled(m.kind, m.args) })); return true; }, { phone: 'a1', items: [] });
  for (const kind of kindsOf) assert.equal((await CONTROL[kind](wire.asks[kind].valid[0])).outcome, 'handed', kind);
  assert.deepEqual(pageAsks(p).map((m) => [m.kind, m.args]), kindsOf.map((k) => [k, wire.asks[k].valid[0]]));
  assert.deepEqual(link.got, []);
  // An app that takes some of them gets those.
  await link.stop();
  const some = linked(controlled, `${oldCaps},navigate`);
  await inbox.navigate('home'); await inbox.openApp('Spotify');
  assert.deepEqual([some.got.map((a) => a.kind), pageAsks(p).at(-1).kind], [['navigate'], 'open_app']);
  await some.stop();
});

test('the phone controls asked while the new app was on the link, collected by an older one: refused, and no change is tried through the page', async () => {
  await inbox.linkWait(1, undefined, CAPS);
  const all = kindsOf.map((k) => CONTROL[k](wire.asks[k].valid[0]));
  assert.deepEqual(await inbox.linkWait(20, undefined, oldCaps), []);
  for (const r of await Promise.all(all)) assert.deepEqual([r.outcome, /older phone app version/.test(r.why)], ['refused', true]);
  // The same with the app open: its page is asked for the two reads alone.
  await inbox.linkWait(1, undefined, CAPS);
  const again = kindsOf.map((k) => CONTROL[k](wire.asks[k].valid[0])), p = page();
  inbox.fromPhone(p.socket, (m: any) => { p.got.push(m); queueMicrotask(() => inbox.result({ op: m.op, err: null, ...controlled(m.kind, m.args) })); return true; }, { phone: 'a1', items: [] });
  assert.deepEqual(await inbox.linkWait(20, undefined, oldCaps), []);
  assert.deepEqual((await Promise.all(again)).map((r) => r.outcome), kindsOf.map((k) => (READS.includes(k) ? 'handed' : 'refused')));
  assert.deepEqual(pageAsks(p).map((m) => m.kind).sort(), [...READS].sort());
  assert.deepEqual(await inbox.linkWait(1, undefined, CAPS), [], 'nor kept for later');
});

test('notifications: cleaned, newest first, no more than asked for; a list that is none is refused', async () => {
  const n = (over: object = {}) => ({ app: 'Gmail', pkg: 'com.g', title: 'T', text: 'x', when: 1000, ...over });
  let data: unknown = { listening: true, items: [n(), n({ when: 3000, text: 'a\nb\x07' }), n({ when: 2000, app: '', title: 't'.repeat(300) })] };
  const link = linked(() => ({ data }));
  const r = await inbox.notifications(5);
  assert.deepEqual(r.items!.map((x) => [x.app, x.title.length, x.text, x.when]), [['Gmail', 1, 'a b', 3000], ['?', 200, 'x', 2000], ['Gmail', 1, 'x', 1000]]);
  assert.equal((await inbox.notifications(2)).items!.length, 2);
  data = { listening: false, items: [] };
  assert.deepEqual(await inbox.notifications(), { outcome: 'handed', listening: false, items: [] });
  await link.stop();
});

test('an answer that is not whole is unclear, never done, and asked once', async () => {
  let data: any;
  const link = linked(() => ({ data })), p = phoneWith([]), { status, open_app: app } = wire.answers;
  const good = { setting: 'dnd', value: 'on', confirmed: true, detail: 'Do Not Disturb is on.' }, nav = { ...wire.answers.navigate, destination: 'home', mode: 'driving' };
  const without = (o: object, k: string) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));
  const notWhole = [undefined, null, [], {}, 'done', true];
  const cases: [string, () => Promise<any>, unknown[]][] = [
    ['setting', () => inbox.phoneSetting('dnd', 'on'), [...['setting', 'detail', 'confirmed'].map((k) => without(good, k)), { ...good, confirmed: null }, { ...good, confirmed: 'true' }, { ...good, setting: 'ringer' }, { ...good, value: 'off' }, without(good, 'value'), { ...good, detail: ' ' }, { ...good, detail: 7 }, [good]]],
    ['setting', () => inbox.phoneSetting('flashlight', 'on'), [{ setting: 'flashlight', detail: 'On.' }, { setting: 'dnd', confirmed: null, detail: 'On.' }]],
    ['navigation', () => inbox.navigate('home'), [...Object.keys({ ok: 1, note: 1, destination: 1, mode: 1 }).map((k) => without(nav, k)), { ...nav, ok: 'true' }, { ...nav, note: ' ' }, { ...nav, destination: 'work' }, { ...nav, destination: ' home' }, { ...nav, destination: null }, { ...nav, mode: 'walking' }, { ...nav, mode: '' }]],
    ['navigation', () => inbox.navigate(' home ', 'transit'), [nav, { ...nav, mode: 'Transit' }, { ...nav, mode: 'transit', destination: ' home ' }]],
    ['app', () => inbox.openApp('Spotify'), [without(app, 'app'), without(app, 'note'), { ...app, app: '' }, { ...app, note: null }]],
    ['status', () => inbox.phoneStatus(), [...Object.keys(status).map((k) => without(status, k)), { ...status, battery: '81' }, { ...status, locked: 'yes' }]],
    ['notification', () => inbox.notifications(), [{ items: [] }, { listening: true }, { listening: 'yes', items: [] }, { listening: true, items: 'none' },
      ...[{}, null, 'x', [], ...['app', 'title', 'text', 'when'].map((k) => without(wire.answers.notifications.items[0], k)), { ...wire.answers.notifications.items[0], when: '5' }, { ...wire.answers.notifications.items[0], text: 7 }]
        .flatMap((bad) => [{ listening: true, items: [bad] }, { listening: true, items: [...wire.answers.notifications.items, bad] }])]],
  ];
  for (const [what, ask, bad] of cases) for (data of [...notWhole, ...bad]) {
    const before = link.got.length;
    assert.deepEqual(await ask(), { outcome: 'unknown', why: `The phone sent an incomplete ${what} reply. Check the phone before trying again.` }, `${what} ${JSON.stringify(data)}`);
    assert.equal(link.got.length, before + 1);
  }
  assert.deepEqual(pageAsks(p), [], 'and never asked of the page instead');
  // Whole ones: a reading that is not what was asked, a flashlight that cannot be read back, a level the phone could not read.
  for (const [f, d] of [[() => inbox.phoneSetting('dnd', 'on'), { ...good, confirmed: false }], [() => inbox.phoneSetting('flashlight', 'on'), { setting: 'flashlight', value: 'on', confirmed: null, detail: 'Flashlight turned on.' }],
    [() => inbox.phoneStatus(), { ...status, battery: null, brightness: null }], [() => inbox.navigate(' home '), nav], [() => inbox.navigate('home', 'transit'), { ...nav, mode: 'transit' }]] as const) { data = d; assert.deepEqual(await f(), { outcome: 'handed', data: d }); }
  // It says itself that it did not.
  data = { ok: false, note: 'No route there.' };
  assert.deepEqual(await inbox.navigate('home'), { outcome: 'refused', why: 'No route there.' });
  data = { ok: false };
  assert.deepEqual(await inbox.navigate('home'), { outcome: 'refused', why: 'The phone did not start navigation.' });
  await link.stop();
});

test('the page hands the phone everything a reply names, the app session included', () => {
  // The page's own code runs in a browser only, so its one line is read here; the app refuses a reply that names no session.
  const store = fs.readFileSync(new URL('../web/src/store.ts', import.meta.url), 'utf8');
  assert.match(store, /case 'inboxSend': phone\?\.postMessage\(JSON\.stringify\(\{ op: 'reply', id: m\.op, phone: m\.phone, item: m\.id, text: m\.text \}\)\); return;/);
});
