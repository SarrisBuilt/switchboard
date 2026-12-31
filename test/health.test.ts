// The live health board (server/health.ts): who may write a line, when a part counts as failing, what the one snapshot
// says, and how it reaches a page over the real server, but never a locked phone.
import { test, after, afterEach, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import { randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import type { HealthItem, HealthSession, HealthSnapshot } from '../server/health.ts';
import { judgeHead } from './provider-fixtures.ts';
import { stripSummary, subsystemName, dueIn } from '../web/src/health-view.ts';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-health-'));
const PUB = 'chat.example.com';
// The judge of progress.ts, played by a script whose answer is what this file holds.
const verdict = path.join(dir, 'verdict.txt'), policy = path.join(dir, 'policy.mjs'), claude = path.join(dir, 'claude');
fs.writeFileSync(policy, 'console.log(JSON.stringify({ model: "haiku", effort: null }));');
fs.writeFileSync(claude, `#!${process.execPath}\n${judgeHead}const fs = require('node:fs'); fs.readFileSync(0); answer(fs.readFileSync(${JSON.stringify(verdict)}, 'utf8'));\n`, { mode: 0o755 });
// Set before the server modules load: they read the environment once.
Object.assign(process.env, {
  SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CLAUDE_DIR: path.join(dir, 'claude-home'), SB_CWD: dir,
  SB_PUBLIC_ORIGIN: `https://${PUB}`, SB_PROGRESS_CMD: `${process.execPath} ${policy}`, SB_CLAUDE_BIN: claude,
});
const { HealthBoard, FailureCounter, CrashTracker, MAX_CRASHES, CRASH_TTL_MS, buildHealthSnapshot, healthSignature, nextHealthExpiry, subsystemLabel } = await import('../server/health.ts');
const { effectsDb, meta, prefs, filingDb, progressDb } = await import('../server/db.ts');
const { Effects, Later } = await import('../server/effects.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { startServer } = await import('../server/http.ts');
const { config } = await import('../server/config.ts');
const { atomicJson, statePath } = await import('../server/provider-state.ts');
const { sweep: judge, QUIET } = await import('../server/progress.ts');
const { sweep: file } = await import('../server/filing.ts');
const search = await import('../server/search.ts');
const auth = await import('../server/auth.ts');
const crew = await import('../server/crew.ts');

const alive = setInterval(() => {}, 1000); // no timer under test holds a process open
after(() => { clearInterval(alive); fs.rmSync(dir, { recursive: true, force: true }); });
const real = { error: console.error, log: console.log };
beforeEach(() => {
  console.error = console.log = () => {};
  for (const r of effectsDb.list()) effectsDb.cancel(r.kind, r.key);
  for (const [sid] of crew.heartbeats.entries()) crew.heartbeats.clear(sid);
});
afterEach(() => { Object.assign(console, real); });

const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const waitFor = async <T>(fn: () => T | undefined | null | false, what = 'it'): Promise<T> => {
  for (const until = Date.now() + 5000; ;) { const v = fn(); if (v) return v; if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`); await pause(5); }
};
const gate = () => { let open!: () => void; const shut = new Promise<void>((r) => { open = r; }); return { shut, open }; };
const item = (state: HealthItem['state'], detail = 'x', at = 1, sessionId?: string): HealthItem => ({ state, detail, at, ...(sessionId ? { sessionId } : {}) });
/** A counter on a board of its own. */
const counter = (opts = {}) => { const board = new HealthBoard(), entry = board.claim('part', item('ready', 'Idle', 0)); return { board, entry, health: new FailureCounter(entry, opts) }; };

// ---------- the board ----------
test('one writer per name; unchanged news is no news; a released handle never touches its successor', () => {
  const board = new HealthBoard(); let changes = 0;
  board.on('change', () => { changes++; });
  const first = board.claim('search', item('ready', 'Ready', 5));
  assert.equal(changes, 1);
  assert.throws(() => board.claim('search'), /already has an owner/);
  first.set(item('ready', 'Ready', 99));
  assert.deepEqual([changes, first.get()!.at], [1, 5], 'only its time differs: not stored, not told');
  first.set(item('warn', 'Ready', 6)); first.set(item('warn', 'Slow', 7)); first.set(item('warn', 'Slow', 8, 's'));
  assert.equal(changes, 4, 'state, detail and chat each count');
  board.claim('filing', item('ready'));
  assert.deepEqual(Object.keys(board.snapshot()), ['filing', 'search'], 'by name');
  board.snapshot().search.detail = 'changed by a reader';
  assert.equal(first.get()!.detail, 'Slow');

  first.release();
  assert.equal(first.get(), undefined);
  const before = changes;
  first.release(); first.set(item('error'));
  assert.equal(changes, before, 'released twice is released once');
  const second = board.claim('search', item('ready', 'New owner'));
  first.release(); first.set(item('error'));
  assert.equal(second.get()!.detail, 'New owner');
  assert.equal(first.get(), undefined);
  assert.throws(() => board.claim('search'), /already has an owner/, 'and it is still taken');
  assert.equal(board.claim('empty').get(), undefined, 'claimed with nothing to say yet');
});

// ---------- failures in a row ----------
test('three failures in a row show, two do not, and one success clears them', () => {
  const { entry, health } = counter({ now: () => 42 });
  health.fail('a'); health.fail('b');
  assert.deepEqual([health.failures, entry.get()!.detail], [2, 'Idle']);
  health.ok(); health.fail('a'); health.fail('b');
  assert.equal(entry.get()!.state, 'ready', 'never three in a row');
  health.fail('c');
  assert.deepEqual(entry.get(), { state: 'warn', detail: '3 consecutive failures: c', at: 42 });
  health.fail('d');
  assert.equal(entry.get()!.detail, '4 consecutive failures: d');
  health.ok('Fine');
  assert.deepEqual([health.failures, entry.get()], [0, { state: 'ready', detail: 'Fine', at: 42 }]);
  const strict = counter({ threshold: 1, degraded: 'error' });
  strict.health.fail('down');
  assert.equal(strict.entry.get()!.state, 'error');
});

test('progress: a judge that cannot answer counts, a verdict clears it, and chats that are not judged say nothing', async () => {
  const { entry, health } = counter();
  const lastAt = Date.now() - QUIET - 60_000;
  const view = (id: string, over = {}) => ({ id, title: id, archived: false, automation: false, hasTranscript: true, nPrompts: 1, status: 'closed', bgTasks: 0, lastAt, ...over });
  const chats = new Map<string, any>();
  let onRead = (_id: string) => {};
  const catalog = Object.assign(new EventEmitter(), { ids: () => [...chats.keys()], view: (id: string) => chats.get(id) ?? null, touch() {}, snapshot: async (id: string) => { onRead(id); return { list: [{ key: 'u', k: 'user', at: 1, text: 'Do it' }] }; } }) as any;
  const say = (result: string) => fs.writeFileSync(verdict, result);
  say('no idea');
  for (const id of ['p1', 'p2']) chats.set(id, view(id));
  assert.equal(await judge(catalog, undefined, health), 2);
  assert.deepEqual([health.failures, entry.get()!.state], [2, 'ready']);
  chats.clear(); chats.set('p3', view('p3'));
  await judge(catalog, undefined, health);
  assert.deepEqual([health.failures, entry.get()!.state, entry.get()!.detail], [3, 'warn', '3 consecutive failures: Could not judge chat progress']);

  chats.clear();
  assert.equal(await judge(catalog, undefined, health), 0, 'nothing due');
  chats.set('p4', view('p4', { archived: true }));
  await judge(catalog, undefined, health);
  assert.equal(health.failures, 3, 'an empty sweep is no success');
  say('{"state":"done","line":"Done: x"}');
  chats.clear(); chats.set('p5', view('p5'));
  onRead = (id) => { chats.set(id, view(id, { lastAt: lastAt + 5 })); };
  await judge(catalog, undefined, health);
  assert.deepEqual([health.failures, progressDb.get('p5')], [3, undefined], 'a reading the chat moved on from counts for nothing');
  onRead = () => {};
  chats.clear(); chats.set('p6', view('p6'));
  await judge(catalog, undefined, health);
  assert.deepEqual([health.failures, entry.get()!.state, entry.get()!.detail], [0, 'ready', 'Ready']);
  assert.equal(await judge(catalog), 0, 'and it runs without a counter as before');
});

test('filing: failed and thrown readings count, filed, kept and unclear clear them, skipped says nothing', async () => {
  const { entry, health } = counter();
  meta.set('filingFrom', '0');
  const chats = new Map<string, any>();
  const chat = (id: string, over = {}) => { chats.clear(); chats.set(id, { id, title: id, claudeTitle: id, firstPrompt: 'x', context: null, archived: false, automation: false, hasTranscript: true, nPrompts: 1, lastAsstAt: Date.now(), lastAt: Date.now(), firstAt: Date.now() - 60_000, status: 'idle', groupId: null, branchOf: null, ...over }); };
  const catalog = Object.assign(new EventEmitter(), { ids: () => [...chats.keys()], view: (id: string) => chats.get(id) ?? null, touch() {}, snapshot: async (): Promise<any> => ({ list: [] }) }) as any;
  const go = (d: () => Promise<any>) => file(catalog, undefined, d, health);
  const says = (group: string) => async () => ({ group, title: null, model: 'fake' });
  chat('f1'); await go(async () => null);
  chat('f2'); await go(async () => { throw new Error('boom'); });
  assert.equal(entry.get()!.state, 'ready');
  chat('f3'); await go(says('No such group'));
  assert.deepEqual([health.failures, entry.get()!.state, entry.get()!.detail], [3, 'warn', '3 consecutive failures: Could not classify chat']);
  assert.equal(filingDb.get('f2')?.outcome, 'failed');

  chat('f4', { archived: true }); await go(says('none'));
  chat('f5'); const snapshot = catalog.snapshot; catalog.snapshot = async () => null; await go(says('none')); catalog.snapshot = snapshot;
  chat('f6'); await go(async () => { prefs.set('f6', { group_id: 'moved', group_by: 'owner' }); return { group: 'none', title: null, model: 'fake' }; });
  assert.equal(health.failures, 3, 'none of the three was read to an end');
  chat('f7'); await go(says('unclear'));
  assert.deepEqual([health.failures, entry.get()!.state], [0, 'ready']);
  for (const [id, group] of [['f8', 'none'], ['f9', 'Chatting with Claude']]) { chat('x'); await go(async () => null); assert.equal(health.failures, 1); chat(id); await go(says(group)); assert.equal(health.failures, 0, group); filingDb.put({ ...filingDb.get('x')!, at: 0, tries: 0 }); }
});

test('search: files that cannot be read count, one that is indexed clears them, unchanged and missing ones say nothing', async () => {
  const { entry, health } = counter();
  const line = (text: string) => `${JSON.stringify({ type: 'user', uuid: randomUUID(), parentUuid: null, timestamp: new Date().toISOString(), message: { role: 'user', content: text } })}\n`;
  const at = (name: string) => path.join(dir, `${name}.jsonl`);
  const drained = async (p: string) => { search.touch(p); await waitFor(() => !search.pending(), 'the index'); };
  search.attachHealth(health);
  for (const n of ['d1', 'd2', 'd3']) { fs.mkdirSync(at(n)); assert.equal(entry.get()!.state, 'ready'); await drained(at(n)); } // a folder: opens, never reads
  assert.deepEqual([health.failures, entry.get()!.state], [3, 'warn']);
  assert.match(entry.get()!.detail, /^3 consecutive failures: .*EISDIR/);

  fs.writeFileSync(at('same'), line('kiwi'));
  assert.equal(await search.sync(at('same')), 'synced');
  assert.equal(await search.sync(at('same')), 'unchanged');
  assert.equal(await search.sync(at('gone')), 'missing');
  await drained(at('same')); await drained(at('gone'));
  assert.equal(health.failures, 3, 'unchanged and missing');

  // Invalidated while it is read: read again, and only the pass that is kept reports.
  let oks = 0; const ok = health.ok.bind(health);
  health.ok = (d) => { oks++; ok(d); };
  fs.writeFileSync(at('raced'), line('mango'));
  search.touch(at('raced'));
  search.invalidate('raced');
  assert.equal(health.failures, 3, 'nothing is said before the end');
  await waitFor(() => !search.pending(), 'the index');
  assert.deepEqual([oks, health.failures, entry.get()!.state, search.search('mango').length], [1, 0, 'ready', 1]);
  search.attachHealth(null);
  fs.mkdirSync(at('d4')); await drained(at('d4'));
  assert.equal(health.failures, 0, 'detached');
});

test('search: a file that is there but cannot be read is a failure, and what was indexed of it stays', async (t) => {
  const { entry, health } = counter();
  const sub = path.join(dir, 'no-entry'); fs.mkdirSync(sub);
  const at = (n: number) => path.join(sub, `shut${n}.jsonl`);
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(at(n), `${JSON.stringify({ type: 'user', uuid: randomUUID(), parentUuid: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'papaya' } })}\n`);
    assert.equal(await search.sync(at(n)), 'synced');
  }
  const statSync = fs.statSync, code = { is: 'EACCES' };
  const stat = t.mock.method(fs, 'statSync', ((p: string, ...a: any[]) => { if (String(p).startsWith(sub)) throw Object.assign(new Error(`${code.is}: not now`), { code: code.is }); return statSync(p, ...a); }) as any);
  search.attachHealth(health);
  for (const n of [1, 2, 3]) { search.touch(at(n)); await waitFor(() => !search.pending(), 'the index'); }
  search.attachHealth(null);
  assert.deepEqual([health.failures, entry.get()!.state, entry.get()!.detail], [3, 'warn', '3 consecutive failures: EACCES: not now']);
  assert.equal(search.search('papaya').length, 3, 'nothing wiped');
  code.is = 'EIO';
  await assert.rejects(search.sync(at(1)), /EIO/);
  code.is = 'ENOTDIR';
  assert.equal(await search.sync(at(1)), 'missing');
  assert.equal(search.search('papaya').length, 2, 'gone is gone');
  stat.mock.restore();
  // The clean-up of deleted files at the next start follows the same rule.
  fs.chmodSync(sub, 0);
  try { execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL('../server/search.ts', import.meta.url).href)})`], { env: process.env }); } finally { fs.chmodSync(sub, 0o700); }
  assert.equal(search.search('papaya').length, 2);
});

// ---------- crashes ----------
test('crashes are kept a day, at most fifty, and leave when cleared', () => {
  const c = new CrashTracker();
  c.record('a', 'one', 1000); c.record('b', 'two', 2000);
  assert.equal(c.nextExpiry(2000), 1000 + CRASH_TTL_MS);
  c.record('a', 'again', 3000);
  assert.deepEqual(c.list(3000), [['b', { detail: 'two', at: 2000 }], ['a', { detail: 'again', at: 3000 }]], 'the newest place');
  assert.deepEqual([c.clear('b'), c.clear('b')], [true, false]);
  assert.equal(c.prune(3000 + CRASH_TTL_MS - 1), false);
  assert.deepEqual(c.list(3000 + CRASH_TTL_MS), []);
  assert.deepEqual(c.list(3000), [], 'really gone, not only left out');
  assert.equal(c.nextExpiry(0), null);
  c.record('old', 'x', 0); c.record('new', 'x', CRASH_TTL_MS);
  assert.deepEqual(c.list(0).map(([id]) => id), ['new'], 'recording prunes too');
  for (let i = 0; i < MAX_CRASHES + 5; i++) c.record(`s${i}`, 'x', CRASH_TTL_MS + i);
  const left = c.list(CRASH_TTL_MS + 60);
  assert.deepEqual([left.length, left[0][0], left.at(-1)![0]], [MAX_CRASHES, 's5', `s${MAX_CRASHES + 4}`], 'the oldest go first');
});

// ---------- the snapshot ----------
const NOW = 1_000_000;
const sess = (id: string, over: Partial<HealthSession> = {}): HealthSession => ({ id, archived: false, automation: false, status: 'closed', error: null, provider: 'claude', retryAt: null, workerOf: null, lastAt: 10, ...over });
const owed = (kind: string, key: string, over: object = {}) => ({ kind, key, payload: JSON.stringify(kind === 'heartbeat' ? { sid: 'h' } : kind === 'worker_retry' ? { worker: 'w', parent: 'p' } : { parent: 'p' }), seq: 1, generation: 0, attempts: 0, error: '', due: NOW, since: 5, ...over });
const build = (over: Partial<Parameters<typeof buildHealthSnapshot>[0]> = {}): HealthSnapshot => buildHealthSnapshot({ entries: {}, effects: [], sessions: [], heartbeats: [], crashes: [], now: NOW, ...over });

test('stuck deliveries are problems of their own, never also their outbox line; a broken database still shows', () => {
  const entries = { 'outbox:worker_result': item('error', '2 waiting (4 tries): down'), 'outbox:heartbeat': item('error', 'Database error: disk'), search: item('warn', 'slow', 3) };
  const s = build({ entries, effects: [owed('worker_result', 'b', { attempts: 4, error: 'down', since: 9 }), owed('worker_result', 'a', { attempts: 2, error: 'blip', since: 9 }), owed('heartbeat', 'h', { since: 7 }), owed('worker_result', 'bad', { payload: '{', since: 1 }), owed('retired_kind', 'z')] });
  assert.deepEqual(s.outbox.items.map((i) => [i.key, i.sessionId, i.error]), [['bad', '', 'Unreadable delivery payload'], ['h', 'h', ''], ['a', 'p', 'blip'], ['b', 'p', 'down']], 'oldest first, then kind and key');
  assert.deepEqual([s.outbox.waiting, s.outbox.failing, s.state], [4, 1, 'error']);
  assert.deepEqual(s.problems.map((p) => p.id), ['outbox:worker_result:b', 'subsystem:outbox:heartbeat', 'subsystem:search']);
  assert.deepEqual(s.problems[0], { id: 'outbox:worker_result:b', state: 'error', kind: 'outbox', label: 'Worker update stuck', detail: '4 tries: down', at: 9, sessionId: 'p', effect: { kind: 'worker_result', key: 'b' } });
  assert.deepEqual([s.problems[1].label, s.problems[1].detail], ['Heartbeats', 'Database error: disk']);
  assert.equal(build({ effects: [owed('heartbeat', 'h', { attempts: 3 })] }).problems[0].detail, '3 tries: delivery failed');
  assert.equal(build({ effects: [owed('heartbeat', 'h', { attempts: 3 })], failThreshold: 4 }).state, 'ready');
  assert.equal(build({ entries: { search: item('warn') } }).state, 'warn');
});

test('a worker\'s retry is a delivery like the others: listed under the worker, and a problem once it is stuck', () => {
  const entries = { 'outbox:worker_retry': item('error', '2 waiting (3 tries): down') };
  const s = build({ entries, effects: [owed('worker_retry', 'w', { attempts: 3, error: 'down', since: 9 }), owed('worker_retry', 'x', { since: 7, due: NOW + 5 }), owed('worker_result', 'a', { attempts: 3 }), owed('other', 'o')] });
  assert.deepEqual(s.outbox, { waiting: 3, failing: 2, items: [
    { kind: 'worker_result', key: 'a', sessionId: 'p', attempts: 3, error: '', since: 5, due: NOW }, { kind: 'worker_retry', key: 'x', sessionId: 'w', attempts: 0, error: '', since: 7, due: NOW + 5 },
    { kind: 'worker_retry', key: 'w', sessionId: 'w', attempts: 3, error: 'down', since: 9, due: NOW },
  ] });
  assert.deepEqual(s.problems.map((p) => [p.id, p.label]), [['outbox:worker_retry:w', 'Worker retry stuck'], ['outbox:worker_result:a', 'Worker update stuck']], 'not also as its queue');
  assert.deepEqual([s.problems[0].sessionId, s.problems[0].detail, s.problems[0].effect], ['w', '3 tries: down', { kind: 'worker_retry', key: 'w' }]);
  assert.equal(build({ effects: [owed('heartbeat', 'h', { attempts: 3 })] }).problems[0].label, 'Heartbeat stuck');
});

test('a worker being tried again, or settling, counts as active; never one put away or another program\'s', () => {
  const w = (over: Partial<HealthSession>) => build({ sessions: [sess('w', { workerOf: 'b', status: 'idle', ...over })] }).active.workers;
  const r = { attempt: 1, max: 3, nextAt: NOW, state: 'waiting', reason: 'x' };
  assert.deepEqual([w({}), w({ retrying: null, settling: false }), w({ retrying: r }), w({ settling: true }), w({ status: 'closed', retrying: r }), w({ status: 'busy', retrying: r, settling: true })], [0, 0, 1, 1, 1, 1]);
  assert.deepEqual([w({ retrying: r, archived: true }), w({ settling: true, automation: true }), w({ settling: true, workerOf: null })], [0, 0, 0]);
});

test('crashes, failed moves and Codex chats; archived chats and other programs stay out of it', () => {
  const sessions = [
    sess('dead'), sess('back', { status: 'idle' }), sess('put-away', { archived: true, error: 'x', provider: 'codex', status: 'busy' }), sess('robot', { automation: true, status: 'busy', error: 'x' }),
    sess('moved', { error: 'Open in terminal failed', lastAt: 77 }), sess('cx', { provider: 'codex', status: 'busy', lastAt: 50 }), sess('cx-wait', { provider: 'codex', retryAt: NOW + 5000 }), sess('cx-over', { provider: 'codex', retryAt: NOW - 1 }),
    sess('w', { workerOf: 'dead', status: 'waiting' }), sess('w-quiet', { workerOf: 'dead', status: 'idle' }),
  ];
  const s = build({ sessions, crashes: [['dead', { detail: 'Stopped unexpectedly (code 1)', at: 80 }], ['back', { detail: 'x', at: 90 }], ['put-away', { detail: 'x', at: 90 }], ['unknown', { detail: 'x', at: 80 }]],
    heartbeats: [['dead', { until: NOW + 1 }], ['cx', { until: NOW }], ['put-away', { until: NOW + 1 }], ['unknown', { until: NOW + 1 }]] });
  assert.deepEqual(s.problems.map((p) => [p.id, p.state, p.at]), [
    ['crash:dead', 'error', 80], ['crash:unknown', 'error', 80], ['owner:moved', 'error', 77], ['fallback:cx-wait', 'warn', NOW + 5000], ['fallback:cx', 'warn', 50],
  ], 'errors first, then the latest, then by id');
  assert.match(s.problems[3].detail, /^Claude quota hit; retrying Claude at \d/);
  assert.equal(s.problems[4].detail, 'Claude quota hit; running on Codex');
  assert.deepEqual(s.active, { busy: 1, waiting: 1, workers: 1, heartbeats: 2, codexFallback: 2 });

  const later = build({ sessions, now: NOW + 1000 });
  assert.equal(healthSignature(later), healthSignature(build({ sessions })), 'the clock alone is no news');
  assert.notEqual(healthSignature(build({ sessions: [sess('moved', { error: 'x', lastAt: 78 })] })), healthSignature(build({ sessions: [sess('moved', { error: 'x', lastAt: 77 })] })), 'an item\'s own time is');
});

test('the next moment the clock alone changes the reading', () => {
  const at = (over: Partial<Parameters<typeof nextHealthExpiry>[0]>) => nextHealthExpiry({ sessions: [], heartbeats: [], crashExpiry: null, now: NOW, ...over });
  assert.equal(at({}), null);
  assert.equal(at({ heartbeats: [['a', { until: NOW }]], crashExpiry: NOW - 1, sessions: [sess('x', { provider: 'codex', retryAt: NOW })] }), null, 'all past');
  const sessions = [sess('x', { provider: 'codex', retryAt: NOW + 20 }), sess('y', { provider: 'claude', retryAt: NOW + 1 }), sess('z', { provider: 'codex', retryAt: NOW + 1, archived: true })];
  assert.equal(at({ sessions, heartbeats: [['a', { until: NOW + 30 }]], crashExpiry: NOW + 40 }), NOW + 20);
  assert.equal(at({ sessions, heartbeats: [['a', { until: NOW + 10 }]] }), NOW + 10);
  assert.equal(at({ sessions, crashExpiry: NOW + 5 }), NOW + 5);
});

// ---------- the outbox: try it now, and its line on the board ----------
const notice = (over = {}) => ({ taskId: 't', worker: 'w', parent: 'p', nid: 'n', notice: 'Done', ...over });
const row = (key: string) => { const r = effectsDb.get('worker_result', key); return r && { ...r }; };

test('retry now: tried at once with its count and error kept; an attempt under way is left to end by itself', async () => {
  let clock = 1000, how: () => Promise<void> = async () => { throw new Error('down'); }, ran = 0;
  const board = new HealthBoard(), effects = new Effects(() => clock, board); let told = 0;
  const off = effects.onChange(() => { told++; });
  effects.onChange(() => { throw new Error('a listener of its own'); });
  effects.handle('worker_result', async () => { ran++; await how(); }, { retry: [1000, 60_000] });
  effects.start();
  effects.enqueue('worker_result', 'k', notice());
  assert.equal(told, 1);
  await effects.idle();
  assert.equal(told, 2, 'and after the try');
  for (let i = 2; i <= 3; i++) { assert.equal(effects.retryNow('worker_result', 'k'), 'queued'); await effects.idle(); }
  assert.deepEqual([ran, row('k')!.attempts, row('k')!.due], [3, 3, clock + 4000], 'each waits longer still');
  assert.deepEqual(board.snapshot()['outbox:worker_result'], { state: 'error', detail: '1 waiting (3 tries): down', at: 1000, sessionId: 'p' });

  const hold = gate(); how = async () => { await hold.shut; throw new Error('still down'); };
  clock = 2000;
  assert.equal(effects.retryNow('worker_result', 'k'), 'queued');
  assert.deepEqual([row('k')!.attempts, row('k')!.error, row('k')!.due], [3, 'down', 2000]);
  assert.equal(effects.retryNow('worker_result', 'k'), 'running');
  await waitFor(() => ran === 4);
  assert.equal(effects.retryNow('worker_result', 'k'), 'running');
  hold.open(); await effects.idle();
  assert.deepEqual([ran, row('k')!.attempts, row('k')!.error, row('k')!.due], [4, 4, 'still down', 2000 + 8000], 'its own wait stands');

  how = async () => { throw new Later('busy'); };
  effects.retryNow('worker_result', 'k'); await effects.idle();
  assert.equal(row('k')!.attempts, 4);
  how = async () => {};
  assert.equal(effects.retryNow('worker_result', 'k'), 'queued'); await effects.idle();
  assert.equal(effects.retryNow('worker_result', 'k'), 'missing');
  assert.equal(board.snapshot()['outbox:worker_result'].detail, 'Nothing waiting');
  off(); const before = told;
  effects.enqueue('worker_result', 'k2', notice()); await effects.idle();
  assert.equal(told, before, 'no longer told');
  effects.dispose();
});

test('retry now never moves a row that was replaced meanwhile, and does nothing once stopped', async () => {
  const effects = new Effects(() => 1000);
  effects.enqueue('worker_result', 'k', notice());
  const old = row('k')!;
  effects.enqueue('worker_result', 'k', notice({ notice: 'newer' }));
  assert.equal(effectsDb.retryNow('worker_result', 'k', old.seq, old.generation, 5), false);
  const get = effectsDb.get;
  effectsDb.get = () => old; // replaced between the look and the change
  try { assert.equal(effects.retryNow('worker_result', 'k'), 'missing'); } finally { effectsDb.get = get; }
  assert.equal(row('k')!.due, 1000);
  assert.equal(effectsDb.retryNow('worker_result', 'k', row('k')!.seq, 1, 5), true);
  assert.equal(row('k')!.due, 5);
  effects.stop();
  assert.equal(effects.retryNow('worker_result', 'k'), 'stopped');

  const late = new Effects(), hold = gate();
  late.handle('worker_result', () => hold.shut);
  late.start();
  await pause(5);
  assert.equal(await late.drain(10), false);
  assert.equal(late.retryNow('worker_result', 'k'), 'stopped', 'fenced');
  hold.open(); await late.idle();
});

test('the board says when the outbox cannot reach its database, and that it can again; dispose gives the lines back', async () => {
  const board = new HealthBoard(), one = new Effects(undefined, board);
  one.handle('worker_result', async () => {}); one.handle('heartbeat', async () => {});
  one.handle('heartbeat', async () => {}); // set again: its own line, claimed anew
  one.start();
  const ready = effectsDb.ready;
  effectsDb.ready = () => { throw new Error('disk I/O'); };
  try { one.kick(); } finally { effectsDb.ready = ready; }
  assert.deepEqual(Object.values(board.snapshot()).map((i) => [i.state, i.detail]), [['error', 'Database error: disk I/O'], ['error', 'Database error: disk I/O']]);
  one.kick();
  assert.deepEqual(Object.values(board.snapshot()).map((i) => i.detail), ['Nothing waiting', 'Nothing waiting'], 'also with nothing to deliver');

  const two = new Effects(undefined, board);
  assert.throws(() => two.handle('heartbeat', async () => {}), /already has an owner/);
  one.dispose(); one.dispose();
  assert.deepEqual(board.snapshot(), {});
  two.handle('heartbeat', async () => {});
  one.dispose();
  assert.deepEqual(Object.keys(board.snapshot()), ['outbox:heartbeat'], 'the old one cannot take it back');
  two.dispose();
});

test('a reader that finds the database down has it tried again by itself, says so once, and does not put that try off', async () => {
  const board = new HealthBoard(), effects = new Effects(undefined, board); let told = 0;
  effects.handle('worker_result', async () => {}); effects.start();
  effects.onChange(() => { told++; });
  assert.deepEqual(effects.readList(), { ok: true, rows: [] });
  assert.equal((effects as any).timer, null);
  const list = effectsDb.list;
  effectsDb.list = () => { throw new Error('disk I/O'); };
  try {
    assert.deepEqual(effects.readList(), { ok: false, error: 'disk I/O' });
    const timer = (effects as any).timer;
    assert.ok(timer);
    effects.readList(); effects.readList();
    assert.equal((effects as any).timer, timer, 'the same try stands');
    assert.deepEqual([told, board.snapshot()['outbox:worker_result'].detail], [1, 'Database error: disk I/O']);
  } finally { effectsDb.list = list; }
  assert.equal(effects.readList().ok, true);
  assert.deepEqual([told, board.snapshot()['outbox:worker_result'].detail], [2, 'Nothing waiting']);
  effects.dispose();
});

// ---------- over the real server ----------
async function hub(t: TestContext) {
  const boss = randomUUID(), other = randomUUID();
  for (const id of [boss, other]) prefs.set(id, { created_by: 'ui', cwd: dir, name: id === boss ? 'Boss' : 'Other' });
  atomicJson(statePath(dir, boss), { provider: 'gemini' });
  const registry = Object.assign(new EventEmitter(), { rows: [], forSession: () => [], holders: () => [] }) as any;
  const engine = Object.assign(new EventEmitter(), { rate: null, runtimes: new Map<string, any>(), lastSlash: [], noteUser() {}, isSettled: () => true, onSend: async (): Promise<void> => {}, send: () => engine.onSend() });
  const catalog = new Catalog(registry, engine as any);
  engine.on('state', (id: string) => catalog.touch(id)); // as its start() does
  const health = new HealthBoard(), effects = new Effects(undefined, health);
  const server = startServer(catalog, engine as any, new Ownership(registry, engine as any), effects, health);
  await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
  t.after(async () => { await server.shutdown(200); effects.dispose(); for (const id of [boss, other]) prefs.set(id, { archived: 1 }); });
  const runs = (id: string, on: boolean) => {
    if (on) engine.runtimes.set(id, { id, state: 'running', pid: null, provider: 'claude', pending: new Map(), turn: true, inFlight: 1, bgTasks: [], permissionMode: '', effort: null, model: '' });
    else engine.runtimes.delete(id);
    engine.emit('state', id);
  };
  const crash = (id: string, info = {}) => { runs(id, false); engine.emit('exit', id, { code: 1, signal: null, stderr: 'a\nb\nc\nd', expected: false, ...info }); };
  return { boss, other, engine, catalog, health, effects, server, runs, crash };
}

const local = { origin: `http://127.0.0.1:${port}`, headers: {} as Record<string, string> };
/** A page's socket. `phone`: signed in over the public hostname with this cookie. */
async function page(query = '', phone?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, phone ? { origin: `https://${PUB}`, headers: { host: PUB, cookie: phone } } : { origin: local.origin });
  const heard: any[] = [], waits = new Map<number, (m: any) => void>(); let rid = 0;
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') waits.get(m.rid)?.(m); else heard.push({ ...m, when: Date.now() }); });
  await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
  const hello = await waitFor(() => heard.find((m) => m.t === 'hello'), 'hello');
  const ask = (m: object) => new Promise<any>((done) => { const r = ++rid; waits.set(r, done); ws.send(JSON.stringify({ ...m, rid: r })); });
  const news = (): any[] => heard.filter((m) => m.t === 'health');
  /** The first health push that is so. */
  const until = (is: (h: HealthSnapshot) => boolean, what: string) => waitFor(() => news().find((m) => m.health && is(m.health)), what);
  return { ws, hello, heard, ask, news, until };
}
/** GET /api/health, by default from the box itself. */
const read = (cookie?: string, query = '') => new Promise<{ status: number; body: any }>((done, fail) => {
  http.get({ host: '127.0.0.1', port, path: `/api/health${query}`, agent: false, headers: cookie === undefined ? {} : { host: PUB, cookie } }, (res) => {
    let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => done({ status: res.statusCode!, body: JSON.parse(s) }));
  }).on('error', fail);
});
const signIn = () => {
  const code = createHash('sha256').update(new URL(auth.createPairing().url).searchParams.get('pair')!).digest('hex');
  return `${config.cookieName}=${auth.storePairing(code, { id: randomUUID(), publicKey: new Uint8Array([1]), counter: 0 }, 'Phone', { ip: 't', ua: 't' })}`;
};

test('a page gets the reading with its hello and then on change, also in the middle of a long burst', async (t) => {
  const h = await hub(t);
  const p = await page();
  assert.deepEqual([p.hello.health.state, p.hello.health.active.busy], ['ready', 0]);
  assert.deepEqual(Object.keys(p.hello.health.entries), ['outbox:heartbeat', 'outbox:worker_result', 'outbox:worker_retry', 'worker_retries']);
  const t0 = Date.now(); let busy = false;
  const burst = setInterval(() => { busy = !busy; h.runs(h.boss, true); h.runs(h.other, busy); }, 30);
  const first = await p.until((x) => x.active.busy > 0, 'the first push').finally(() => clearInterval(burst));
  const took = first.when - t0;
  assert.ok(took < 400, `held up by the burst: ${took} ms`);
  h.runs(h.boss, false); h.runs(h.other, false);
  await waitFor(() => p.news().at(-1).health.active.busy === 0, 'the last word');
  const n = p.news().length;
  h.engine.emit('state', h.boss); h.engine.emit('state', h.other);
  await pause(300);
  assert.equal(p.news().length, n, 'nothing changed, nothing sent');
  p.ws.close();
});

test('a page that joins between a change and its push hears of what follows, and takes no news from the others', async (t) => {
  const h = await hub(t);
  const a = await page();
  a.heard.length = 0;
  h.runs(h.boss, true);
  const b = await page();
  assert.equal(b.hello.health.active.busy, 1);
  h.runs(h.boss, false); // back to what page a still shows, before anything was pushed
  await b.until((x) => x.active.busy === 0, 'the way back');
  h.runs(h.other, true);
  await page(); // its hello lists every chat while the change is still on its way to the others
  await waitFor(() => a.heard.find((m) => m.t === 'session' && m.id === h.other && m.s.status === 'busy'), 'the chat\'s own news');
});

test('the clock alone: a heartbeat that ends and a Codex wait that is over are pushed with nothing else happening', async (t) => {
  const h = await hub(t);
  crew.heartbeats.set(h.boss, { every_minutes: 5, prompt: 'x', hours: 0.7 / 3600 });
  atomicJson(statePath(dir, h.other), { provider: 'codex', retryAt: Date.now() + 1300 });
  t.after(() => fs.rmSync(statePath(dir, h.other)));
  const p = await page();
  assert.deepEqual([p.hello.health.active.heartbeats, p.hello.health.active.codexFallback, p.hello.health.state], [1, 1, 'warn']);
  const one = await p.until((x) => x.active.heartbeats === 0, 'the heartbeat\'s end');
  assert.equal(one.health.active.codexFallback, 1);
  const two = await p.until((x) => x.active.codexFallback === 0, 'the end of the wait');
  assert.deepEqual([two.health.state, two.health.problems], ['ready', []]);
});

test('a chat whose process stopped is a problem until dismissed, running again or archived', async (t) => {
  const h = await hub(t);
  const p = await page();
  const gone = (id: string) => (x: HealthSnapshot) => x.problems.some((q) => q.id === `crash:${id}`);
  const step = async (what: string, is: (x: HealthSnapshot) => boolean) => { const got = await p.until(is, what); p.heard.length = 0; return got.health as HealthSnapshot; };
  h.crash(h.boss, { expected: true });
  await pause(200);
  assert.equal(p.news().length, 0, 'an exit asked for is none');

  h.crash(h.boss);
  const s = await step('the crash', gone(h.boss));
  assert.deepEqual([s.state, s.problems[0].label, s.problems[0].detail, s.problems[0].sessionId], ['error', 'Chat process stopped', 'Stopped unexpectedly (code 1): b c d', h.boss]);
  for (const id of ['', 5, 'x'.repeat(121)]) assert.equal((await p.ask({ t: 'healthDismiss', id })).ok, false);
  assert.deepEqual([(await p.ask({ t: 'healthDismiss', id: `crash:${h.boss}` })).dismissed, (await p.ask({ t: 'healthDismiss', id: h.boss })).dismissed], [true, false]);
  await step('dismissed', (x) => !gone(h.boss)(x));

  h.crash(h.boss, { code: null, signal: 'SIGKILL', stderr: 'z'.repeat(500) });
  assert.equal((await step('the second crash', gone(h.boss))).problems[0].detail, `Stopped unexpectedly (SIGKILL): ${'z'.repeat(200)}`);
  h.runs(h.boss, true);
  await step('running again', (x) => !gone(h.boss)(x));
  h.engine.runtimes.delete(h.boss); h.engine.emit('state', h.boss);
  assert.equal(gone(h.boss)(await step('closed as usual', (x) => x.active.busy === 0)), false, 'forgotten, not hidden');

  h.crash(h.other);
  await step('another crash', gone(h.other));
  prefs.set(h.other, { archived: 1 }); h.catalog.touch(h.other);
  await step('archived', (x) => !gone(h.other)(x));
  prefs.set(h.other, { archived: 0 }); h.catalog.touch(h.other);
  await pause(350);
  assert.equal(gone(h.other)((await read()).body), false);
  prefs.set(h.other, { archived: 1 }); h.crash(h.other);
  prefs.set(h.other, { archived: 0 });
  assert.equal(gone(h.other)((await read()).body), false, 'one that stops while archived is not recorded');
});

test('a stuck delivery is pushed with its chat, and Retry now sends it', async (t) => {
  const h = await hub(t);
  h.engine.onSend = async () => { throw new Error('No process'); };
  const p = await page();
  h.effects.enqueue('worker_result', 'task', notice({ parent: h.boss, nid: randomUUID() }));
  for (let i = 1; i <= 3; i++) { await waitFor(() => row('task')?.attempts === i); await h.effects.idle(); if (i < 3) assert.equal((await p.ask({ t: 'healthRetry', kind: 'worker_result', key: 'task' })).status, 'queued'); }
  const s = (await p.until((x) => x.state === 'error', 'the problem')).health as HealthSnapshot;
  assert.deepEqual(s.problems.map((q) => [q.id, q.sessionId]), [['outbox:worker_result:task', h.boss]], 'once');
  for (const m of [{ kind: 'other', key: 'task' }, { kind: 'worker_result' }, { kind: 'worker_result', key: '' }, { kind: 'worker_result', key: 'x'.repeat(121) }]) assert.equal((await p.ask({ t: 'healthRetry', ...m })).ok, false);
  h.engine.onSend = async () => {};
  assert.deepEqual((({ ok, status }) => ({ ok, status }))(await p.ask({ t: 'healthRetry', kind: 'worker_result', key: 'task' })), { ok: true, status: 'queued' });
  await waitFor(() => p.news().at(-1).health.state === 'ready', 'all well');
  assert.equal((await p.ask({ t: 'healthRetry', kind: 'worker_result', key: 'task' })).status, 'missing');
});

test('a locked phone gets no health at all, over its socket or beside it, until it is unlocked', async (t) => {
  const h = await hub(t);
  const cookie = signIn(), elsewhere = signIn();
  const p = await page('?locked=1', cookie), desk = await page();
  assert.equal(p.hello.health, null);
  assert.ok(desk.hello.health);
  h.crash(h.boss);
  await desk.until((x) => x.state === 'error', 'the crash at the desk');
  await pause(200);
  assert.deepEqual(p.news(), []);
  for (const m of [{ t: 'healthRetry', kind: 'heartbeat', key: 'x' }, { t: 'healthDismiss', id: `crash:${h.boss}` }]) {
    const r = await p.ask(m);
    assert.deepEqual([r.ok, r.error], [false, 'Unlock your phone to manage system health.']);
  }
  const refused = await read(cookie);
  assert.deepEqual([refused.status, refused.body], [403, { error: 'Unlock your phone to view system health.' }]);
  assert.equal((await read(undefined, '?locked=1')).status, 403);
  assert.equal((await read('')).status, 401, 'not signed in');
  assert.equal((await read(elsewhere)).status, 200, 'another device is not locked by it');
  assert.equal((await read()).body.problems[0].id, `crash:${h.boss}`, 'nor is the box itself');

  assert.equal((await p.ask({ t: 'lock', on: false })).ok, true);
  const [s, at] = [p.news()[0], p.heard.findIndex((m) => m.t === 'health')];
  assert.equal(s.health.problems[0].id, `crash:${h.boss}`);
  assert.equal(p.heard[at - 1].t, 'sessions', 'right behind the list');
  const open = await read(cookie);
  assert.deepEqual([open.status, open.body.problems.length], [200, 1]);
  assert.equal((await p.ask({ t: 'healthRetry', kind: 'heartbeat', key: 'x' })).status, 'missing');
  assert.equal((await p.ask({ t: 'healthDismiss', id: `crash:${h.boss}` })).dismissed, true);
  await p.until((x) => x.state === 'ready', 'the phone hears of changes again');
  await p.ask({ t: 'lock', on: true });
  const n = p.news().length;
  h.crash(h.boss);
  await pause(250);
  assert.deepEqual([p.news().length, (await read(cookie)).status], [n, 403], 'locked again');
});

test('a locked phone neither tries a worker\'s retry nor cancels one, also when it locks again on the same line', async (t) => {
  const h = await hub(t), worker = randomUUID(), task = randomUUID();
  prefs.set(worker, { created_by: 'ui', cwd: dir, worker_of: h.boss, name: 'Coder' });
  t.after(() => { prefs.set(worker, { archived: 1 }); crew.retries.clear(worker); crew.dues.remove(task); });
  crew.dues.add({ worker, parent: h.boss, uuid: task, at: 1 });
  const nextAt = Date.now() + 60_000, retry = { taskUuids: [task], tries: 1, nextAt, reason: 'Overloaded', rev: 'r', state: 'waiting' as const, attemptUuid: randomUUID() };
  crew.retries.put(worker, retry);
  h.effects.enqueue('worker_retry', worker, { worker, parent: h.boss, rev: 'r', attemptUuid: retry.attemptUuid, attempt: 1, reason: 'Overloaded', text: 'x' }, nextAt);
  const p = await page('?locked=1', signIn());
  const refused = async (what: string) => {
    for (const m of [{ t: 'healthRetry', kind: 'worker_retry', key: worker }, { t: 'healthCancelRetry', key: worker }, { t: 'healthCancelRetry', key: 'x' }]) {
      const r = await p.ask(m);
      assert.deepEqual([r.ok, r.error, r.status], [false, 'Unlock your phone to manage system health.', undefined], what);
    }
    assert.deepEqual([crew.retries.get(worker), effectsDb.get('worker_retry', worker)!.due], [retry, nextAt], `${what}: nothing moved`);
  };
  await refused('locked');
  await p.ask({ t: 'lock', on: false });
  assert.equal((await p.ask({ t: 'healthCancelRetry', key: randomUUID() })).status, 'missing', 'unlocked, it is answered');
  await p.ask({ t: 'lock', on: true });
  await refused('locked again');
  await p.ask({ t: 'lock', on: false });
  assert.equal((await p.ask({ t: 'healthCancelRetry', key: worker })).status, 'cancelled');
  assert.equal(crew.retries.get(worker), null);
});

test('a phone stays locked when its line drops, for a new page and for plain requests, until one of its pages says otherwise', async (t) => {
  const h = await hub(t);
  const cookie = signIn();
  const status = async () => (await read(cookie)).status;
  const first = await page('?locked=1', cookie);
  // Another page of the same phone, that does not say so itself.
  const second = await page('', cookie);
  assert.deepEqual([second.hello.health, second.hello.sessions.some((s: any) => s.id === h.boss)], [null, true], 'the chats, but no health');
  assert.equal((await second.ask({ t: 'interrupt', id: h.boss })).error, 'Unlock your phone to stop this chat.', 'nor may it stop an ordinary chat');
  const desk = await page();
  h.crash(h.boss);
  await desk.until((x) => x.state === 'error', 'the crash at the desk');
  await pause(200);
  assert.deepEqual([first.news(), second.news()], [[], []]);
  for (const m of [{ t: 'healthRetry', kind: 'heartbeat', key: 'x' }, { t: 'healthDismiss', id: h.boss }]) assert.equal((await second.ask(m)).error, 'Unlock your phone to manage system health.');

  const left = Promise.all([first, second].map((p) => new Promise((done) => p.ws.once('close', done))));
  first.ws.close(); second.ws.close(); await left; await pause();
  assert.equal(await status(), 403, 'no line, still locked');
  const old = await page('', cookie);
  assert.equal(old.hello.health, null);

  // A new line takes over while the old one still hangs on.
  const fresh = await page('?locked=1', cookie);
  assert.equal((await fresh.ask({ t: 'lock', on: false })).ok, true);
  assert.equal(await status(), 200, 'the old line does not hold it shut');
  for (const p of [fresh, old]) {
    await waitFor(() => p.news().length, 'the unlocked reading');
    assert.deepEqual(p.heard.slice(-2).map((m) => m.t), ['sessions', 'health'], 'each page of it catches up');
  }
  assert.equal((await old.ask({ t: 'healthDismiss', id: h.boss })).dismissed, true);
  await Promise.all([fresh, old].map((p) => p.until((x) => x.state === 'ready', 'news again')));

  // Locking says so for every page too, also one connecting locked beside an open one.
  await fresh.ask({ t: 'lock', on: true });
  assert.deepEqual([(await old.ask({ t: 'healthDismiss', id: 'x' })).ok, await status()], [false, 403]);
  await old.ask({ t: 'lock', on: false });
  await page('?locked=1', cookie);
  assert.deepEqual([(await old.ask({ t: 'healthDismiss', id: 'x' })).ok, await status()], [false, 403]);
});

test('a reading asked for just as the clock changed it does not take the news from the pages that wait for it', async (t) => {
  const h = await hub(t);
  const retryAt = Date.now() + 400;
  atomicJson(statePath(dir, h.other), { provider: 'codex', retryAt });
  t.after(() => fs.rmSync(statePath(dir, h.other)));
  const p = await page();
  assert.equal(p.hello.health.state, 'warn');
  await pause(retryAt - Date.now() - 5);
  while (Date.now() <= retryAt) { /* the timer for it is set 50 ms later */ }
  assert.equal((await read()).body.state, 'ready');
  assert.deepEqual(p.news(), [], 'not told yet');
  await p.until((x) => x.state === 'ready', 'the push');
});

test('a list asked for while a chat is changing never takes that change from the pages or the health reading', async (t) => {
  const h = await hub(t);
  const id = randomUUID(), file = path.join(dir, `${id}.jsonl`);
  const said = (uuid: string, text: string) => fs.appendFileSync(file, `${JSON.stringify({ type: 'user', uuid, parentUuid: null, timestamp: new Date().toISOString(), message: { role: 'user', content: text } })}\n`);
  const p = await page();
  const told = (what: string) => waitFor(() => p.heard.find((m) => m.t === 'session' && m.id === id && m.s.lastPrompt === what), what);
  said('u1', 'one');
  await h.catalog.update(file);
  await told('one');
  // The transcript is read, and its change not yet passed on: a list now already shows it.
  const persist = (h.catalog as any).persist.bind(h.catalog); let listed = '';
  (h.catalog as any).persist = (f: any) => { listed = h.catalog.list().find((s) => s.id === id)!.lastPrompt; persist(f); };
  said('u2', 'two');
  await h.catalog.update(file);
  assert.equal(listed, 'two');
  await told('two');
  // The same for a chat's settings, down to the health reading.
  crew.heartbeats.set(id, { every_minutes: 5, prompt: 'x', hours: 1 });
  h.catalog.touch(id);
  await p.until((x) => x.active.heartbeats === 1, 'the heartbeat');
  p.heard.length = 0;
  prefs.set(id, { archived: 1 });
  h.catalog.list();
  h.catalog.touch(id);
  await p.until((x) => x.active.heartbeats === 0, 'archived');
});

test('undo tells the pages of the chats it changed, and of no other', async (t) => {
  const h = await hub(t);
  const p = await page();
  const post = async (url: string, body: object) => (await fetch(`${local.origin}${url}`, { method: 'POST', headers: { origin: local.origin, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(body) })).json() as Promise<any>;
  const { undo } = await post(`/api/sessions/${h.boss}/name`, { name: 'Renamed' });
  await waitFor(() => p.heard.find((m) => m.t === 'session' && m.s.name === 'Renamed'));
  p.heard.length = 0;
  const r = await post('/api/undo', { token: undo });
  assert.deepEqual([r.ok, 'sessions' in r], [true, false]);
  await waitFor(() => p.heard.find((m) => m.t === 'session' && m.s.name === 'Boss'));
  await pause(200);
  assert.deepEqual(p.heard.filter((m) => m.t === 'session').map((m) => m.id), [h.boss]);
});

test('a crash is over once the chat runs in a terminal: closing it there does not bring it back', async (t) => {
  const h = await hub(t);
  const p = await page();
  h.crash(h.boss);
  await p.until((x) => x.state === 'error', 'the crash');
  await pause(200); // its own close has been told
  p.heard.length = 0;
  const v = h.catalog.view(h.boss)!;
  h.catalog.emit('session', h.boss, { ...v, where: 'terminal', status: 'idle' });
  await p.until((x) => x.state === 'ready', 'running there');
  h.catalog.emit('session', h.boss, { ...v, where: 'closed', status: 'closed' });
  await pause(250);
  assert.deepEqual([(await read()).body.problems, p.news().at(-1).health.problems], [[], []]);
});

test('an outbox that cannot be read is an error, pushed once, and ready again when the database answers', async (t) => {
  const h = await hub(t);
  const p = await page();
  assert.equal(p.hello.health.state, 'ready');
  const list = effectsDb.list; let reads = 0;
  effectsDb.list = () => { reads++; throw new Error('disk I/O error'); };
  t.after(() => { effectsDb.list = list; });
  const down = (await read()).body as HealthSnapshot;
  assert.equal(down.state, 'error');
  // By name: they are listed newest first, and two found a millisecond apart may stand either way round.
  assert.deepEqual(down.problems.map((q) => [q.id, q.detail]).sort(), [['subsystem:outbox:heartbeat', 'Database error: disk I/O error'], ['subsystem:outbox:worker_result', 'Database error: disk I/O error'], ['subsystem:outbox:worker_retry', 'Database error: disk I/O error']]);
  await p.until((x) => x.state === 'error', 'the page is told too');
  assert.ok((h.effects as any).timer, 'tried again by itself');
  const before = reads;
  await pause(500);
  assert.ok(reads - before <= 1, `read ${reads - before} times more with nobody asking`);
  assert.equal(p.news().length, 1);
  effectsDb.list = list;
  h.effects.kick(); // what that timer does
  await waitFor(() => p.news().at(-1).health.state === 'ready', 'all well');
  assert.deepEqual((await read()).body.problems, []);
});

test('an outbox with no line on the board is an error too when it cannot be read', async (t) => {
  const h = await hub(t);
  await h.server.shutdown(200);
  const own = startServer(h.catalog, h.engine as any, { exclusive: (_: string, fn: () => unknown) => fn() } as any, new Effects(), new HealthBoard()); // that outbox knows no board
  await new Promise<void>((done) => own.once('listening', () => done()));
  t.after(() => own.shutdown(200));
  const list = effectsDb.list;
  effectsDb.list = () => { throw new Error('locked'); };
  try {
    const one = (await read()).body as HealthSnapshot;
    await pause(5);
    const two = (await read()).body as HealthSnapshot;
    assert.deepEqual([one.state, one.problems.map((q) => [q.id, q.label, q.detail])], ['error', [['subsystem:outbox', 'Delivery outbox', 'Database error: locked']]]);
    assert.equal(healthSignature(one), healthSignature(two), 'dated by its start');
  } finally { effectsDb.list = list; }
  assert.equal((await read()).body.state, 'ready');
});

test('a server that ends leaves no listener or timer behind; an outbox passed in stays its maker\'s', async (t) => {
  const h = await hub(t);
  crew.heartbeats.set(h.boss, { every_minutes: 5, prompt: 'x', hours: 1 });
  await page();
  const all = () => [h.engine.listenerCount('exit'), h.health.listenerCount('change'), (h.effects as any).listeners.size];
  assert.deepEqual(all(), [1, 1, 1]);
  const [state, session] = [h.engine.listenerCount('state'), h.catalog.listenerCount('session')];
  h.runs(h.boss, true); // a push on its way
  await h.server.shutdown(500);
  assert.deepEqual([all(), h.engine.listenerCount('state'), h.catalog.listenerCount('session')], [[0, 0, 0], state - 1, session - 1]);
  assert.deepEqual(Object.keys(h.health.snapshot()), ['outbox:heartbeat', 'outbox:worker_result', 'outbox:worker_retry'], 'still claimed; the server\'s own line is gone');

  // Without one passed in, the server makes its own on the board it was given, and ends it with itself.
  const board = new HealthBoard();
  const own = startServer(h.catalog, h.engine as any, { exclusive: (_: string, fn: () => unknown) => fn() } as any, undefined, board);
  await new Promise<void>((done) => own.once('listening', () => done()));
  assert.equal(Object.keys(board.snapshot()).length, 4);
  await own.shutdown(200);
  assert.deepEqual([board.snapshot(), board.listenerCount('change')], [{}, 0]);
});

// ---------- the page's pure parts ----------
test('the strip\'s one line', () => {
  assert.equal(stripSummary(null), null);
  assert.deepEqual(stripSummary(build()), { tone: 'ready', primary: 'Healthy', secondary: '' });
  const at = (active: object, waiting = 0) => { const s = build(); return stripSummary({ ...s, active: { ...s.active, ...active }, outbox: { ...s.outbox, waiting } })!.secondary; };
  assert.equal(at({ busy: 2, workers: 1, heartbeats: 1 }), '2 working · 1 worker · 1 heartbeat');
  assert.equal(at({ workers: 3, heartbeats: 2 }, 4), '3 workers · 2 heartbeats · 4 queued');
  const codex = sess('c', { provider: 'codex', status: 'idle' });
  assert.deepEqual(stripSummary(build({ sessions: [codex] })), { tone: 'warn', primary: '1 warning', secondary: 'Running on Codex fallback' });
  assert.equal(stripSummary(build({ sessions: [codex], entries: { search: item('warn') } }))!.primary, '2 warnings');
  const crash = (id: string, n: number): [string, { detail: string; at: number }] => [id, { detail: 'x', at: n }];
  assert.deepEqual(stripSummary(build({ sessions: [codex], crashes: [crash('a', 1)] })), { tone: 'error', primary: '1 issue', secondary: 'Chat process stopped' }, 'the warning is not counted in');
  assert.deepEqual(stripSummary(build({ crashes: [crash('a', 1), crash('b', 2)], entries: { filing: item('error', 'x', 9) } })), { tone: 'error', primary: '3 issues', secondary: 'Auto-filer' });
  assert.deepEqual(stripSummary({ ...build(), state: 'error' }), { tone: 'error', primary: '1 issue', secondary: 'Check system health' });
  assert.deepEqual(stripSummary({ ...build(), state: 'warn' }), { tone: 'warn', primary: '1 warning', secondary: 'Check system health' });
});

test('names and due times in words', () => {
  assert.deepEqual(['outbox:worker_result', 'outbox:heartbeat', 'progress', 'filing', 'search', 'new-part'].map(subsystemName), ['Worker notices', 'Heartbeats', 'Progress judge', 'Auto-filer', 'Search index', 'new-part']);
  assert.deepEqual(['outbox:worker_retry', 'worker_retries'].map(subsystemName), ['Worker retry queue', 'Worker retries']);
  for (const n of ['outbox:worker_retry', 'worker_retries', 'outbox:worker_result', 'outbox:heartbeat', 'progress', 'filing', 'search', 'outbox', 'x']) assert.equal(subsystemLabel(n), subsystemName(n), 'the server says the same');
  assert.deepEqual([dueIn(5, 5), dueIn(0, 5), dueIn(1500, 0), dueIn(60_000, 0), dueIn(61_000, 0)], ['due now', 'due now', 'in 2s', 'in 1m', 'in 2m']);
});
