// The worker drawer: a worker watched beside the open chat (server/watch.ts, over the real socket in
// server/http.ts), the one rule both open conversations change by, and the list that tucks workers
// under their boss's chat (web/src/drawer.ts).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import * as watch from '../server/watch.ts';
import { applyEvent, tucked, openTarget, crewFlags, crewActive, stillCurrent, drawerSend } from '../web/src/drawer.ts';
import { needingYou } from '../web/src/status.ts';

// ---------- the two slots, on their own ----------
/** A catalog stand-in that counts the references each chat holds. */
function counter() {
  const refs = new Map<string, number>();
  return {
    refs,
    open(id: string) { refs.set(id, (refs.get(id) ?? 0) + 1); return id; },
    close(id: string) { const n = (refs.get(id) ?? 0) - 1; assert.ok(n >= 0, `closed ${id} more often than opened`); if (n) refs.set(id, n); else refs.delete(id); },
  };
}
const fresh = (): watch.Watcher => ({ sub: null, peek: null, locked: false });

test('the drawer holds its own reference: replacing it, closing it or peeking the open chat never touches the chat', () => {
  const r = counter(), c = fresh();
  assert.equal(watch.setSub(c, 'parent', r), 'parent');
  assert.equal(watch.setPeek(c, 'w1', r), 'w1');
  assert.equal(watch.setPeek(c, 'w1', r), null, 'the same worker again takes nothing more');
  assert.equal(watch.setPeek(c, 'w2', r), 'w2');
  assert.deepEqual(Object.fromEntries(r.refs), { parent: 1, w2: 1 }, 'w1 closed, the chat kept');
  watch.setPeek(c, 'parent', r);
  assert.deepEqual(Object.fromEntries(r.refs), { parent: 2 });
  watch.clearPeek(c, r); watch.clearPeek(c, r);
  assert.deepEqual(Object.fromEntries(r.refs), { parent: 1 }, 'closing twice closes once');
  assert.ok(watch.watches(c, 'parent') && !watch.watches(c, 'w2'));
});

test('moving the open chat, leaving it, locking the phone or going away releases the drawer', () => {
  const r = counter(), c = fresh();
  watch.setSub(c, 'parent', r); watch.setPeek(c, 'w1', r);
  assert.equal(watch.setSub(c, 'parent', r), null, 'the same chat again keeps the drawer');
  assert.equal(c.peek, 'w1');
  watch.setSub(c, 'other', r);
  assert.deepEqual(Object.fromEntries(r.refs), { other: 1 });
  watch.setPeek(c, 'w1', r); watch.setSub(c, null, r);
  assert.equal(r.refs.size, 0, 'unsub');
  watch.setSub(c, 'parent', r); watch.setPeek(c, 'w1', r);
  watch.setLocked(c, true, r);
  assert.deepEqual(Object.fromEntries(r.refs), { parent: 1 }, 'locking closes the drawer only');
  assert.equal(watch.setPeek(c, 'w1', r), false, 'and a locked phone opens none');
  watch.setLocked(c, false, r);
  assert.equal(watch.setPeek(c, 'w1', r), 'w1');
  watch.dropAll(c, r);
  assert.equal(r.refs.size, 0, 'socket closed');
});

test('a socket with only a drawer open releases it on unsub and on going away, any number of times', () => {
  const r = counter(), c = fresh();
  watch.setPeek(c, 'w1', r);
  assert.equal(watch.setSub(c, null, r), null);
  assert.equal(c.peek, null);
  assert.equal(r.refs.size, 0, 'unsub with no chat open');
  watch.setPeek(c, 'w1', r);
  watch.dropAll(c, r); watch.dropAll(c, r);
  assert.equal(r.refs.size, 0, 'socket closed, twice');
  watch.setSub(c, 'parent', r); watch.setPeek(c, 'w1', r);
  watch.dropAll(c, r); watch.dropAll(c, r);
  assert.deepEqual([r.refs.size, c.sub, c.peek], [0, null, null]);
});

// ---------- over the real socket ----------
const P = '11111111-1111-4111-8111-111111111111', W1 = '22222222-2222-4222-8222-222222222222', W2 = '33333333-3333-4333-8333-333333333333', X = '44444444-4444-4444-8444-444444444444';
const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-drawer-'));
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CONTEXT_CMD: '' });
const { startServer } = await import('../server/http.ts');

const refs = new Map<string, number>();
const catalog = Object.assign(new EventEmitter(), {
  list: () => [],
  open(id: string) { refs.set(id, (refs.get(id) ?? 0) + 1); return this.conv(id); },
  close(id: string) { const n = (refs.get(id) ?? 0) - 1; if (n > 0) refs.set(id, n); else refs.delete(id); },
  conv: async (id: string) => ({ list: [{ key: `${id}-a`, k: 'text', at: 1, text: id }], has: () => false, cutKey: () => null }),
  view: (id: string) => ({ id, title: id, provider: 'claude', where: 'here', cwd: dir }),
  transcriptPath: () => null, touch() {}, cutFor: () => null, viewing: (id: string) => refs.has(id),
});
const calls: [string, string, unknown][] = [];
const engine = Object.assign(new EventEmitter(), {
  rate: null, runtimes: new Map(), lastSlash: [], noteUser() {}, isSettled: () => true,
  interrupt: async (id: string) => { calls.push(['interrupt', id, null]); },
  respond: async (id: string, rid: string, r: unknown) => { calls.push(['respond', id, { rid, r }]); },
  send: async (id: string, m: { text: string }) => { calls.push(['send', id, m.text]); },
});
const own = { exclusive: (_id: string, fn: () => Promise<unknown>) => fn() };
const server = startServer(catalog as any, engine as any, own as any);
await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

/** A page's socket: sends commands and waits for their answers, keeps every push it hears. */
async function page() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` });
  const heard: any[] = [];
  const waits = new Map<number, (m: any) => void>();
  let rid = 0;
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); else heard.push(m); });
  await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
  const ask = (m: object) => new Promise<any>((done) => { const r = ++rid; waits.set(r, done); ws.send(JSON.stringify({ ...m, rid: r })); });
  return { ws, heard, ask };
}
const settle = () => new Promise((r) => setTimeout(r, 50));
const snapshot = () => Object.fromEntries([...refs].sort());

test('socket: the chat and its worker in the drawer each get their own live news, and nothing else', async () => {
  const p = await page();
  assert.equal((await p.ask({ t: 'sub', id: P })).ok, true);
  const r = await p.ask({ t: 'peek', id: W1 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.items.map((i: any) => i.text), [W1], 'the worker\'s own conversation');
  assert.deepEqual(snapshot(), { [P]: 1, [W1]: 1 });
  p.heard.length = 0;
  for (const id of [P, W1, X]) {
    catalog.emit('conv', id, { append: [{ key: `${id}-b` }] });
    engine.emit('overlay', id, { mid: 'm' });
    engine.emit('interactions', id, [{ requestId: 'q' }]);
    engine.emit('bg', id, []);
    catalog.emit('conv', id, { reset: true });
  }
  await settle();
  const got = (id: string) => p.heard.filter((m) => m.id === id).map((m) => m.t);
  assert.deepEqual(got(P), ['items', 'overlay', 'interactions', 'bg', 'reset']);
  assert.deepEqual(got(W1), ['items', 'overlay', 'interactions', 'bg', 'reset']);
  assert.deepEqual(got(X), [], 'a chat on neither slot');
  const more = await p.ask({ t: 'more', id: W1, before: 1 });
  assert.equal(more.ok, true, 'older messages of the drawer');

  assert.equal((await p.ask({ t: 'peek', id: W2 })).ok, true);
  assert.deepEqual(snapshot(), { [P]: 1, [W2]: 1 }, 'replacing the worker closes only the old one');
  assert.equal((await p.ask({ t: 'unpeek', id: W2 })).ok, true);
  assert.equal((await p.ask({ t: 'unpeek', id: W2 })).ok, true, 'unpeek twice is fine');
  assert.deepEqual(snapshot(), { [P]: 1 });
  await p.ask({ t: 'peek', id: W1 });
  await p.ask({ t: 'sub', id: X });
  assert.deepEqual(snapshot(), { [X]: 1 }, 'another chat closes the drawer');
  await p.ask({ t: 'peek', id: W1 });
  await p.ask({ t: 'unsub', id: X });
  assert.deepEqual(snapshot(), {}, 'unsub closes both');
  await p.ask({ t: 'sub', id: P });
  await p.ask({ t: 'peek', id: W1 });
  p.ws.close();
  await settle();
  assert.deepEqual(snapshot(), {}, 'a closed socket leaves nothing open');
});

test('socket: a locked phone opens no worker, and locking closes one that is open', async () => {
  const p = await page();
  await p.ask({ t: 'sub', id: P });
  await p.ask({ t: 'peek', id: W1 });
  assert.equal((await p.ask({ t: 'lock', on: true })).ok, true);
  assert.deepEqual(snapshot(), { [P]: 1 });
  const r = await p.ask({ t: 'peek', id: W1 });
  assert.equal(r.ok, false);
  assert.match(r.error, /Unlock your phone/);
  assert.deepEqual(snapshot(), { [P]: 1 }, 'a refused peek takes nothing');
  await p.ask({ t: 'lock', on: false });
  assert.equal((await p.ask({ t: 'peek', id: W1 })).ok, true);
  p.ws.close();
  await settle();
  assert.deepEqual(snapshot(), {});
});

test('socket: answering, sending and stopping from the drawer reach the worker, never the open chat', async () => {
  const p = await page();
  await p.ask({ t: 'sub', id: P });
  await p.ask({ t: 'peek', id: W1 });
  calls.length = 0;
  assert.equal((await p.ask({ t: 'respond', id: W1, requestId: 'q', response: { behavior: 'allow', updatedInput: {} } })).ok, true);
  assert.equal((await p.ask({ t: 'send', id: W1, uuid: '55555555-5555-4555-8555-555555555555', text: 'more please' })).ok, true);
  assert.equal((await p.ask({ t: 'interrupt', id: W1 })).ok, true);
  assert.deepEqual(calls.map(([what, id]) => [what, id]), [['respond', W1], ['send', W1], ['interrupt', W1]]);
  p.ws.close();
  await settle();
});

// ---------- the page's pure parts ----------
const conv = (id: string, keys: string[]) => ({ id, items: keys.map((key) => ({ key })), overlay: null, interactions: [] as unknown[], bg: [] as unknown[], cut: null as string | null });

test('one rule changes both open conversations, each only by its own chat\'s news', () => {
  const main = conv(P, ['a']), drawer = conv(W1, ['x']);
  const events = [
    { t: 'items', id: W1, append: [{ key: 'y' }], upsert: [{ key: 'x', text: 'edited' }] },
    { t: 'overlay', id: W1, o: { mid: 'm' } },
    { t: 'interactions', id: W1, list: [{ requestId: 'q' }] },
    { t: 'bg', id: P, tasks: [{ task_id: 't' }] },
    { t: 'accepted', id: P, uuid: 'u' },
  ];
  let m: typeof main | null = main, d: typeof drawer | null = drawer;
  for (const e of events) { m = applyEvent(m, e); d = applyEvent(d, e); }
  assert.deepEqual(d!.items, [{ key: 'x', text: 'edited' }, { key: 'y' }]);
  assert.deepEqual([d!.overlay, d!.interactions, d!.bg], [{ mid: 'm' }, [{ requestId: 'q' }], []]);
  assert.deepEqual(m!.items, [{ key: 'a' }], 'the worker\'s items never reach the chat');
  assert.deepEqual([m!.overlay, m!.interactions, m!.bg], [null, [], [{ task_id: 't' }]]);
  assert.equal(applyEvent(main, { t: 'items', id: W1, append: [], upsert: [] }), main, 'news for another chat changes nothing');
  assert.equal(applyEvent(null, { t: 'bg', id: P, tasks: [] }), null);
  assert.equal(applyEvent(main, { t: 'items', id: P, append: [], upsert: [], cut: 'a' })!.cut, 'a', 'a branch\'s cut');
});

const sess = (id: string, over: Partial<{ workerOf: string | null; archived: boolean; status: string }> = {}) => ({ id, workerOf: null, archived: false, status: 'idle', ...over });

test('the list tucks a worker under its boss\'s chat while that chat is there; opening one opens the chat with the drawer', () => {
  const sessions = Object.fromEntries([
    sess(P), sess(W1, { workerOf: P, status: 'waiting' }), sess(W2, { workerOf: 'gone-chat', status: 'busy' }),
    sess('archived-boss', { archived: true }), sess(X, { workerOf: 'archived-boss' }),
  ].map((s) => [s.id, s]));
  assert.equal(tucked(sessions[W1], sessions), true);
  assert.equal(tucked(sessions[W2], sessions), false, 'its chat is gone: listed on its own');
  assert.equal(tucked(sessions[X], sessions), false, 'its chat is archived: listed on its own');
  assert.equal(tucked(sessions[P], sessions), false);
  assert.deepEqual(openTarget(W1, sessions), { select: P, drawer: W1 });
  assert.deepEqual(openTarget(W2, sessions), { select: W2, drawer: null });
  assert.deepEqual(openTarget(X, sessions), { select: X, drawer: null });
  assert.deepEqual(openTarget(P, sessions), { select: P, drawer: null });
  assert.deepEqual(openTarget('unknown', sessions), { select: 'unknown', drawer: null });
  // A tucked worker that asks something still reaches Needs you: the list filters only the other sections.
  const listed = Object.values(sessions).map((s) => ({ ...s, automation: false, unread: false, error: null, lastAt: 1, lastAsstAt: 1, asking: null, compacting: false, bgTasks: 0 }));
  assert.deepEqual(needingYou(listed).map((s) => s.id), [W1]);
  assert.ok(!listed.filter((s) => !tucked(s, sessions)).some((s) => s.id === W1), 'and stays out of the rest');
  // Its boss's chat carries the sign that a worker of it is at something.
  assert.deepEqual([...crewFlags(sessions)], [[P, 'waiting'], ['gone-chat', 'busy']]);
  assert.equal(crewFlags({ ...sessions, [W1]: { ...sessions[W1], archived: true } }).has(P), false, 'never for an archived worker');
});

test('the sign a chat carries for its workers: a question before a retry before work, in any order', () => {
  const r = { attempt: 1, max: 3, nextAt: 1, state: 'waiting', reason: 'x' };
  const flag = (...ws: object[]) => crewFlags(Object.fromEntries(ws.map((w, i) => [`w${i}`, { ...sess(`w${i}`, { workerOf: P }), ...w }]))).get(P);
  const waiting = { status: 'waiting' }, retrying = { retrying: r }, busy = { status: 'busy' };
  assert.deepEqual([flag(waiting), flag(retrying), flag(busy), flag({}), flag({ retrying: null })], ['waiting', 'retrying', 'busy', undefined, undefined]);
  for (const ws of [[waiting, retrying, busy], [busy, retrying, waiting], [retrying, waiting, busy]]) assert.equal(flag(...ws), 'waiting');
  assert.deepEqual([flag(retrying, busy), flag(busy, retrying), flag(busy, {})], ['retrying', 'retrying', 'busy']);
  assert.deepEqual([flag({ ...busy, ...retrying }), flag({ ...waiting, ...retrying })], ['retrying', 'waiting'], 'one worker at both');
  assert.equal(flag({ ...retrying, archived: true }), undefined);
});

test('a chat counts as active while a worker of it is at anything at all', () => {
  const crew = (over: object) => [...crewActive({ [P]: sess(P), [W1]: { ...sess(W1, { workerOf: P }), ...over } })];
  for (const over of [
    { status: 'busy' }, { status: 'waiting' }, { status: 'starting' }, { status: 'stopping' },
    { bgTasks: 2 }, { settling: true }, { retrying: { n: 1 } },
  ]) {
    assert.deepEqual(crew(over), [P], JSON.stringify(over));
    assert.deepEqual(crew({ ...over, archived: true }), [], `archived: ${JSON.stringify(over)}`);
  }
  assert.deepEqual(crew({}), [], 'idle, with none of the optional fields');
  assert.deepEqual(crew({ bgTasks: 0, settling: false, retrying: null }), [], 'idle');
  assert.deepEqual(crew({ status: 'closed' }), []);
  assert.deepEqual([...crewActive({ [P]: sess(P, { status: 'busy' }) })], [], 'a chat at work that is no worker');
  const two = { [P]: sess(P), [W1]: sess(W1, { workerOf: P }), [W2]: sess(W2, { workerOf: P, status: 'busy' }) };
  assert.deepEqual([...crewActive(two)], [P], 'one of two is enough');
});

test('older messages are kept only for the same opening of the same chat', () => {
  const asked = { seq: 4, id: W1, start: 300 };
  assert.equal(stillCurrent(asked, { seq: 4, id: W1, start: 300 }), true);
  assert.equal(stillCurrent(asked, { seq: 6, id: W1, start: 300 }), false, 'closed and opened again at the same place');
  assert.equal(stillCurrent(asked, { seq: 4, id: W2, start: 300 }), false, 'another worker');
  assert.equal(stillCurrent(asked, { seq: 4, id: W1, start: 0 }), false, 'moved meanwhile');
  assert.equal(stillCurrent(asked, { seq: 4, id: null, start: null }), false, 'closed');
});

test('the drawer\'s box sends text only, and never a draft that holds pictures or files', () => {
  assert.deepEqual(drawerSend({ text: '  go on ', images: [], files: [] }), { text: 'go on' });
  assert.equal(drawerSend({ text: '  ', images: [], files: [] }), null);
  const draft = { text: 'see these', images: [{ url: 'blob:1' }], files: [{ key: 'f', name: 'a.pdf' }, { key: 'g', name: 'b.pdf' }] };
  const before = structuredClone(draft);
  assert.deepEqual(drawerSend(draft), { blocked: 'Draft has 3 attachments. Use Open full to send them.' });
  assert.deepEqual(draft, before, 'the draft and its attachments are left as they were');
  assert.deepEqual(drawerSend({ text: '', images: [], files: [{}] }), { blocked: 'Draft has 1 attachment. Use Open full to send it.' });
});
