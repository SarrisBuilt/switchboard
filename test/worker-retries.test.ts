// A worker's turn that a temporary provider or network error cut off: tried again by itself, a few times and each time later, with
// its boss told only of how it ended. The retrier runs on a fake clock; the rest over the real server, with a stand-in engine.
import { test, after, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-retries-'));
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CLAUDE_DIR: path.join(dir, 'claude'), SB_CWD: dir });
const { tx, effectsDb, meta, origins, prefs } = await import('../server/db.ts');
const { Effects, effectSession } = await import('../server/effects.ts');
const { HealthBoard, buildHealthSnapshot } = await import('../server/health.ts');
const { Engine, UserError, AmbiguousError } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { startServer } = await import('../server/http.ts');
const { projectDirFor } = await import('../server/config.ts');
const { atomicJson, statePath } = await import('../server/provider-state.ts');
const crew = await import('../server/crew.ts');
type WorkerTurn = import('../server/crew.ts').WorkerTurn;

const alive = setInterval(() => {}, 1000); // no timer under test holds a process open
after(() => { clearInterval(alive); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  for (const r of effectsDb.list()) effectsDb.cancel(r.kind, r.key);
  meta.set('crew_due', '[]'); meta.set('crew_settle', '{}'); meta.set('crew_retries', '{}');
});
const waitFor = async (fn: () => unknown, what = 'it') => { for (const until = Date.now() + 5000; !fn();) { if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const DASH = /[\u2013\u2014]/;
const BUSY_API = { error: true, text: 'API Error: 529 Overloaded', apiErrorStatus: 529 };

// ---------- which errors ----------
test('only what the provider or the network did for a moment is tried again', () => {
  const is = (t: WorkerTurn) => crew.isTransientWorkerError({ error: true, ...t });
  for (const apiErrorStatus of [408, 429, 500, 501, 502, 503, 504, 520, 524, 529, 599]) assert.deepEqual(is({ apiErrorStatus }), { transient: true, reason: `HTTP ${apiErrorStatus}` });
  for (const apiError of ['overloaded_error', 'api_error', 'rate_limit_error']) assert.deepEqual(is({ apiError }), { transient: true, reason: apiError });
  for (const said of ['read ECONNRESET', 'connect ECONNREFUSED 1.2.3.4:443', 'ETIMEDOUT', 'getaddrinfo EAI_AGAIN api.anthropic.com', 'ENOTFOUND', 'write EPIPE', 'UND_ERR_SOCKET', 'socket hang up', 'TypeError: fetch failed', 'Network error',
    'Overloaded', 'got 529 back', '502 Bad Gateway', '503 Service Unavailable', '504 Gateway Timeout', '500 Internal Server Error', '408 Request Timeout', '429 Too Many Requests', 'Rate limit exceeded',
    'API Error: 500 {"type":"error"}', 'API Error: 524 a timeout occurred', 'API Error: 598', 'error code: 520', '522 Connection timed out', 'API Error: 429 slow down', 'API Error: Connection error.', 'API Error: Request timed out']) {
    assert.deepEqual(is({ text: said }), { transient: true, reason: said });
    assert.deepEqual(is({ subtype: 'error_during_execution', errors: ['[ede_diagnostic] x', said] }), { transient: true, reason: said }, 'also among its errors');
  }

  const no = { transient: false, reason: '' };
  assert.deepEqual(crew.isTransientWorkerError({ text: 'Overloaded', apiErrorStatus: 529 }), no, 'a turn that did not break');
  assert.deepEqual(is({ ...BUSY_API, stopped: true }), no);
  assert.deepEqual(is({ apiErrorStatus: 429, quota: true }), no);
  for (const kind of ['session', 'weekly', 'usage']) for (const q of ['\'', '’']) assert.deepEqual(is({ apiErrorStatus: 429, text: `You${q}ve hit your ${kind} limit. Resets 5pm.` }), no);
  // Refused for what it is: nothing else that is said of it outweighs that.
  for (const apiErrorStatus of [400, 401, 403, 404, 405, 409, 413, 415, 422, 499]) {
    for (const t of [{ text: 'Overloaded' }, { apiError: 'api_error' }, { text: `${apiErrorStatus}, rate limit gateway` }, { apiError: 'overloaded_error', errors: ['503 Service Unavailable'] }]) assert.deepEqual(is({ apiErrorStatus, ...t }), no, `${apiErrorStatus} ${JSON.stringify(t)}`);
    for (const t of [{ text: `API Error: ${apiErrorStatus} rate limit` }, { apiError: 'api_error', why: `API Error: ${apiErrorStatus} {"type":"error"}` }]) assert.deepEqual(is(t), no, JSON.stringify(t));
  }
  assert.equal(is({ apiErrorStatus: 529, text: 'The handler for API Error: 404 is done.' }).transient, true, 'its number counts before words');
  for (const subtype of ['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries', 'unsupported_command']) assert.deepEqual(is({ ...BUSY_API, subtype }), no, subtype);
  for (const apiError of ['usage_limit_reached', 'authentication_error', 'invalid_request_error']) assert.deepEqual(is({ apiError, apiErrorStatus: 429 }), no, apiError);
  for (const text of ['Your credit balance is too low', 'invalid_api_key', 'authentication_error', 'billing: 429 Too Many Requests', 'API Error: 400 overloaded tool', 'Tests failed', 'TypeError: x is not a function', 'boom', 'Exit code 1295', '']) assert.deepEqual(is({ text }), no, text);
  assert.deepEqual(is({ text: 'I handled the ECONNRESET case.', why: 'Prompt is too long' }), no, 'the worker\'s own words are not the error');
  assert.deepEqual(is({ text: 'Fixed the billing page.', why: '503 Service Unavailable' }), { transient: true, reason: '503 Service Unavailable' });
});

test('a reason is one short clean line, and the note about a retry says what to do', () => {
  const { reason } = crew.isTransientWorkerError({ error: true, text: `It broke\n  Overloaded \u2014 try\tlater\u0007 ${'x'.repeat(400)}\nmore` });
  assert.equal(reason.length, 160); assert.match(reason, /^Overloaded, try later x+$/);
  const note = crew.workerRetryNote(`a\n\u2013 b${'y'.repeat(400)}`, 2);
  assert.match(note, /^BRIDGE CALL from Gemini, .*no MCP tools\)\. You write code and nothing else\. Your previous turn ended from a temporary provider or network error \(a, by{156}\)\. Check the state of the workspace first/);
  assert.match(note, /continue where you stopped\. .*Automatic retry 2 of 3\.$/);
  assert.doesNotMatch(note, DASH);
});

test('a finish note says how often it was tried again, and only of a turn that broke', () => {
  const note = (o: object) => crew.finishNote('W', 'id', o);
  assert.match(note({ error: true, retriesExhausted: 3 }), /ended its turn with an error \(after 3 automatic retries\)\. It left/);
  assert.match(note({ error: true, retriesExhausted: 1 }), /\(after 1 automatic retry\)\./);
  for (const o of [{ error: true }, { retriesExhausted: 3 }, { error: true, stopped: true, retriesExhausted: 3 }]) assert.doesNotMatch(note(o), /automatic/);
});

// ---------- the outbox and the engine ----------
test('an effect can wait for a time of its own, which is on record, and names the worker it is for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const p = { worker: 'w', parent: 'p', rev: 'r', attemptUuid: 'a', attempt: 1, reason: 'x', text: 'y' }, ran: string[] = [], t0 = Date.now();
  const first = new Effects();
  first.enqueue('worker_retry', 'w', p, t0 + 15_000); first.enqueue('worker_retry', 'late', p, t0 - 5);
  assert.deepEqual(['w', 'late'].map((k) => effectsDb.get('worker_retry', k)!.due), [t0 + 15_000, t0], 'never before now');
  assert.equal(effectSession(effectsDb.get('worker_retry', 'w')!), 'w');
  const effects = new Effects(); // as after a restart
  effects.handle('worker_retry', async (_p, key) => { ran.push(key); });
  effects.start(); await effects.idle();
  t.mock.timers.tick(14_999); await effects.idle(); assert.deepEqual(ran, ['late']);
  t.mock.timers.tick(1); await effects.idle(); assert.deepEqual(ran, ['late', 'w']);
  effects.stop();
});

test('a retry that waits is listed but is no stuck delivery; its queue has a name of its own', () => {
  effectsDb.upsert('worker_retry', 'w', '{"worker":"w"}', 1, 9, 1);
  const s = buildHealthSnapshot({ entries: { 'outbox:worker_retry': { state: 'error', detail: 'x', at: 1 }, worker_retries: { state: 'warn', detail: 'y', at: 1 } }, effects: effectsDb.list(), sessions: [], heartbeats: [], crashes: [], now: 5 });
  assert.deepEqual([s.outbox, s.problems.map((p) => p.label)], [{ waiting: 1, failing: 0, items: [{ kind: 'worker_retry', key: 'w', sessionId: 'w', attempts: 0, error: '', since: 1, due: 9 }] }, ['Worker retry queue', 'Worker retries']]);
});

test('the engine says what broke a turn, and nothing of the kind about one that ended well or was stopped', () => {
  const engine = new Engine(Object.assign(new EventEmitter(), { rows: [], forSession: () => [], holders: () => [] }) as any), rt = (engine as any).blank('w', '', '', 'running'), heard: any[] = [];
  engine.on('turn', (_id, turn) => heard.push(turn));
  const ends = (e: object) => { (engine as any).onEvent(rt, { type: 'result', user_message_uuids: ['u'], result: 'r', ...e }, true); return heard.pop(); };
  const base = { uuids: ['u'], text: 'r', error: false, stopped: false, autonomous: false };
  assert.deepEqual(ends({ subtype: 'success' }), base);
  assert.deepEqual(ends({ is_error: true, stopped: true, subtype: 'x', api_error_status: 529 }), { ...base, stopped: true });
  assert.deepEqual(ends({ is_error: true, stopped: false, subtype: 'success', api_error: 'overloaded_error', api_error_status: 529, errors: [1, ...'abcdefgh'] }),
    { ...base, error: true, subtype: 'success', apiError: 'overloaded_error', apiErrorStatus: 529, errors: [...'abcdef'], quota: false });
  assert.equal(ends({ is_error: true, stopped: false, api_error: 'usage_limit_reached' }).quota, true);
});

// ---------- the retrier, on a fake clock ----------
function retrierOf(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const effects = new Effects(), board = new HealthBoard(), dead = new Set<string>(), told: { uuids: string[]; info: any }[] = [];
  const health = board.claim('worker_retries');
  const make = () => new crew.WorkerRetrier({ effects, health, isLive: (id) => !dead.has(id), titleOf: (id) => `Coder ${id}` });
  const due = (uuid: string = randomUUID(), worker = 'w') => { crew.dues.add({ worker, parent: 'p', uuid, at: 1 }); return uuid; };
  const settle = (worker = 'w') => (uuids: string[], info: any) => { if (crew.settleWorkerTasks(effects, worker, uuids, 'Coder', info)) told.push({ uuids, info }); };
  const r = make();
  const end = (turn: WorkerTurn, worker = 'w') => r.onTurn(worker, turn, crew.openTasks(worker));
  return { r, make, effects, dead, told, due, settle, end, line: () => { const { at: _, ...x } = board.snapshot().worker_retries; return x; }, tick: (ms: number) => t.mock.timers.tick(ms) };
}
const owed = (worker = 'w') => { const row = effectsDb.get('worker_retry', worker); return row && { due: row.due, ...JSON.parse(row.payload) }; };
const rec = (worker = 'w') => crew.retries.get(worker);

test('15, 30 and 60 seconds, three retries, and then the first task is told as broken, once', (t) => {
  const h = retrierOf(t), a = h.due(), b = h.due(), ids = new Set<string>();
  let turn: WorkerTurn = { uuids: [a, b], ...BUSY_API };
  for (const [i, wait] of [15_000, 30_000, 60_000].entries()) {
    const next = h.end(turn), r = rec()!;
    assert.deepEqual(next, { action: 'scheduled', retry: r });
    assert.deepEqual([r.taskUuids, r.tries, r.nextAt, r.state, r.reason], [[a, b], i + 1, Date.now() + wait, 'waiting', 'API Error: 529 Overloaded']);
    assert.deepEqual(owed(), { due: r.nextAt, worker: 'w', parent: 'p', rev: r.rev, attemptUuid: r.attemptUuid, attempt: i + 1, reason: r.reason, text: crew.workerRetryNote(r.reason, i + 1) });
    assert.deepEqual(origins.get(r.attemptUuid), { kind: 'worker_assignment', sourceSession: 'p', taskId: a });
    assert.deepEqual(h.line(), { state: 'warn', detail: `Retrying "Coder w" (waiting for retry ${i + 1}/3): API Error: 529 Overloaded`, sessionId: 'w' });
    h.tick(wait); h.r.markInFlight('w', 'an old rev'); assert.equal(rec()!.state, 'waiting');
    h.r.markInFlight('w', r.rev);
    assert.match(h.line().detail, new RegExp(`\\(attempt ${i + 1}/3\\)`));
    assert.deepEqual(h.r.statusOf('w'), { attempt: i + 1, max: 3, next_at: r.nextAt, state: 'in_flight', reason: r.reason });
    ids.add(r.attemptUuid); turn = { uuids: [r.attemptUuid], ...BUSY_API };
  }
  assert.equal(ids.size, 3);
  const last = h.end(turn);
  assert.deepEqual(last, { action: 'settle', turn: { ...turn, uuids: [a, b, turn.uuids![0]], retriesExhausted: 3 } });
  assert.ok(rec(), 'on record until its tasks are told');
  if (last.action === 'settle') h.settle()(last.turn.uuids!, last.turn);
  h.r.syncHealth();
  assert.deepEqual([rec(), owed(), crew.openTasks('w'), h.told.length, h.line()], [null, undefined, [], 1, { state: 'ready', detail: 'Idle' }]);
  assert.match(JSON.parse(effectsDb.list('worker_result')[0].payload).notice, /ended its turn with an error \(after 3 automatic retries\)\./);
});

test('a retry that ends any other way answers for the tasks of the turn that broke', (t) => {
  const h = retrierOf(t);
  for (const how of [{ text: 'Done' }, { stopped: true }, { error: true, text: 'Prompt is too long' }, { error: true, quota: true, apiErrorStatus: 429 }]) {
    const a = h.due(); h.end({ uuids: [a], ...BUSY_API });
    const turn = { ...how, uuids: [rec()!.attemptUuid] };
    assert.deepEqual(h.end(turn), { action: 'settle', turn: { ...how, uuids: [a, ...turn.uuids] } });
    assert.equal(owed(), undefined);
    h.settle()([a], how); assert.equal(rec(), null);
  }
});

test('turns that are not the retry\'s: told as they are, or tried again with it when they broke the same way', (t) => {
  const h = retrierOf(t), a = h.due(), b = h.due(), c = h.due(), plain = { uuids: [a], text: 'Fine' };
  assert.equal((h.end(plain) as any).turn, plain, 'nothing to do: passed on as it is');
  for (const turn of [{ uuids: ['owner'], ...BUSY_API }, { autonomous: true, uuids: [], ...BUSY_API }]) assert.deepEqual([h.end(turn), rec()], [{ action: 'settle', turn }, null], 'no task: nothing is owed');
  h.end({ uuids: [a], ...BUSY_API }); const first = rec()!;
  assert.deepEqual([h.end({ uuids: [a], ...BUSY_API }).action, rec()], ['scheduled', first], 'heard twice');
  assert.deepEqual([h.end({ uuids: [b], text: 'B' }).action, rec()], ['settle', first]);
  assert.equal(h.end({ uuids: [c], ...BUSY_API }).action, 'scheduled');
  assert.deepEqual(rec(), { ...first, taskUuids: [a, c] }, 'one retry for both, and no try more');
  h.dead.add('p'); h.settle()([a, c], {}); assert.equal(rec(), null);
  assert.equal(h.end({ uuids: [b], ...BUSY_API }).action, 'settle', 'nobody to do it for');
});

test('a rolled back or failed write leaves record, outbox and board as they were', (t) => {
  const h = retrierOf(t), a = h.due();
  assert.throws(() => tx(() => { h.end({ uuids: [a], ...BUSY_API }); throw new Error('no'); }), /no/);
  assert.deepEqual([rec(), owed()], [null, undefined]);
  h.end({ uuids: [a], ...BUSY_API }); const was = rec(), line = h.line();
  assert.throws(() => h.r.cancelStopped('w', () => { throw new Error('disk'); }), /disk/);
  assert.deepEqual([rec(), !!owed(), h.line()], [was, true, line]);
  assert.throws(() => tx(() => { h.settle()([a], {}); assert.equal(rec(), null); throw new Error('no'); }), /no/);
  assert.deepEqual([rec(), !!owed(), crew.openTasks('w')], [was, true, [a]], 'the tasks and their retry go together, or stay together');
});

test('a worker that is stopped is not tried again; a retry under way is a turn like any other', (t) => {
  const h = retrierOf(t);
  assert.equal(h.r.cancelStopped('w', h.settle()), false);
  const a = h.due();
  h.end({ uuids: [a], ...BUSY_API }); const { rev } = rec()!;
  h.r.markInFlight('w', rev); assert.equal(h.r.cancelStopped('w', h.settle()), false);
  crew.retries.put('w', { ...rec()!, state: 'waiting' });
  assert.equal(h.r.cancelStopped('w', h.settle()), true);
  assert.deepEqual([h.told, rec(), owed(), h.line().state], [[{ uuids: [a], info: { stopped: true } }], null, undefined, 'ready']);
});

test('a message takes over from a retry that waits, and gives it back when it did not go out', async (t) => {
  const h = retrierOf(t), a = h.due();
  assert.equal(await h.r.handOffToFollowUp('w', 'm', h.settle(), async () => 7), 7);
  h.end({ uuids: [a], ...BUSY_API }); const prev = rec()!;
  await assert.rejects(h.r.handOffToFollowUp('w', 'm', h.settle(), async () => {
    assert.deepEqual([rec()!.state, rec()!.followUpUuid, rec()!.rev !== prev.rev, owed(), h.line().state, h.r.statusOf('w')], ['handed_off', 'm', true, undefined, 'ready', null]);
    throw new UserError('Nothing was sent.');
  }), /Nothing was sent/);
  assert.deepEqual([rec(), owed()!.due, owed()!.rev, h.line().state], [prev, prev.nextAt, prev.rev, 'warn']);
  await assert.rejects(h.r.handOffToFollowUp('w', 'm', h.settle(), async () => { throw new AmbiguousError('Maybe.'); }), /Maybe/);
  assert.deepEqual([rec()!.state, owed()], ['handed_off', undefined], 'it may have arrived');
  assert.deepEqual(h.end({ uuids: ['m'], text: 'Did both' }), { action: 'settle', turn: { uuids: [a, 'm'], text: 'Did both' } });
  // Its turn broke the same way: the next retry is for the first task still, and counts on.
  h.end({ uuids: ['m'], ...BUSY_API });
  assert.deepEqual([rec()!.taskUuids, rec()!.tries, rec()!.state], [[a], 2, 'waiting']);
});

test('a retry that could not be delivered: later again after a temporary error, else told', (t) => {
  const h = retrierOf(t), a = h.due();
  h.end({ uuids: [a], ...BUSY_API }); const one = rec()!;
  h.r.onDeliveryFailed('w', 'an old rev', new Error('fetch failed'), h.settle()); assert.deepEqual(rec(), one);
  h.r.onDeliveryFailed('w', one.rev, new Error('connect ECONNREFUSED'), h.settle());
  const two = rec()!;
  assert.deepEqual([two.tries, two.reason, two.nextAt, owed()!.rev], [2, 'connect ECONNREFUSED', Date.now() + 30_000, two.rev]);
  assert.ok(two.rev !== one.rev && two.attemptUuid !== one.attemptUuid);
  h.r.onDeliveryFailed('w', two.rev, new Error('No such folder'), h.settle());
  assert.deepEqual([h.told, rec(), owed(), h.line().state], [[{ uuids: [a], info: { error: true, text: 'No such folder', retriesExhausted: 2 } }], null, undefined, 'ready']);
});

test('at a restart: a retry missing from the outbox is put back for its time, and one nobody waits for goes', (t) => {
  const h = retrierOf(t);
  for (const w of ['w', 'x', 'y']) h.end({ uuids: [h.due(randomUUID(), w)], ...BUSY_API }, w);
  const kept = rec('w')!, asked = owed('w');
  h.effects.cancel('worker_retry', 'w'); h.dead.add('x');
  meta.set('crew_due', JSON.stringify(crew.dues.list().filter((d) => d.worker !== 'y')));
  h.tick(5000); h.make().restore();
  assert.deepEqual([crew.retries.all(), owed('w'), owed('x'), owed('y')], [{ w: kept }, asked, undefined, undefined]);
  assert.equal(h.line().sessionId, 'w');
  crew.retries.put('w', { ...kept, state: 'in_flight' }); h.effects.cancel('worker_retry', 'w'); h.make().restore();
  assert.equal(owed('w'), undefined, 'one that went out is not sent again');
});

test('one line on the board for all of them: it stays until the last one is done', (t) => {
  const h = retrierOf(t), of: Record<string, string> = {};
  for (const w of ['A', 'B', 'C', 'D']) { of[w] = h.due(randomUUID(), w); h.end({ uuids: [of[w]], ...BUSY_API }, w); }
  assert.deepEqual(h.line(), { state: 'warn', detail: 'Retrying 4 workers after temporary errors ("Coder A" 1/3, "Coder B" 1/3, "Coder C" 1/3, ...)' });
  const done = (w: string) => { h.settle(w)([of[w]], { text: 'Done' }); h.r.syncHealth(); return h.line(); };
  done('C'); assert.equal(done('D').detail, 'Retrying 2 workers after temporary errors ("Coder A" 1/3, "Coder B" 1/3)');
  assert.deepEqual([done('A').state, h.line().sessionId], ['warn', 'B']);
  assert.deepEqual(done('B'), { state: 'ready', detail: 'Idle' });
});

test('the settler takes the tasks over in one step, and what it tells later still says how often it was tried', (t) => {
  const h = retrierOf(t), a = h.due(); let bg: any[] = [{ task_id: 'b1' }], broken = true;
  const s = new crew.WorkerSettler({ settle: (id, uuids, title, info) => { if (broken) throw new Error('disk'); h.settle(id)(uuids, info); }, stopTask: async () => {}, workingBg: () => bg, isBusy: () => false, openUuids: crew.openTasks, titleOf: () => 'Coder', transcriptOf: () => null });
  t.after(() => s.dispose()); t.mock.method(console, 'error', () => {});
  h.end({ uuids: [a], ...BUSY_API });
  const put = t.mock.method(meta, 'set', () => { throw new Error('disk'); });
  s.onTurn('w', { uuids: [a, 'm'], text: 'Started' }); put.mock.restore();
  assert.ok(rec(), 'the write failed: the record stays');
  s.onTurn('w', { uuids: [a, 'm'], text: 'Started' });
  assert.deepEqual([rec(), crew.settling.get('w')!.held], [null, [a]]);
  bg = []; s.onTurn('w', { uuids: [a, 'n'], text: 'Broke', error: true, retriesExhausted: 3 });
  assert.deepEqual([h.told, s.isDecided('w'), crew.settling.get('w')!.pending!.retriesExhausted], [[], true, 3]);
  broken = false; s.restore();
  assert.equal(h.told[0].info.retriesExhausted, 3);
});

test('stopped while a retry is under way: however its turn ends, no other follows, and that is on record', (t) => {
  const h = retrierOf(t);
  const under = (over: object = {}) => { const a = h.due(); h.end({ uuids: [a], ...BUSY_API }); h.r.markInFlight('w', rec()!.rev); crew.retries.put('w', { ...rec()!, ...over }); assert.equal(h.r.cancelStopped('w', h.settle()), false); assert.equal(rec()!.stopping, true); return a; };
  const over = (uuids: string[], info: object) => { assert.deepEqual([h.told.pop(), rec(), owed()], [{ uuids, info }, null, undefined]); assert.equal(h.line().state, 'ready'); };
  for (const [how, stopped] of [[BUSY_API, true], [{ error: true, text: 'boom' }, true], [{ text: '', stopped: true }, true], [{ text: 'Done' }, false]] as const) for (const by of ['attemptUuid', 'followUpUuid'] as const) {
    const a = under(by === 'followUpUuid' ? { state: 'handed_off', followUpUuid: 'm' } : {}), uuid = rec()![by]!;
    assert.deepEqual(h.end({ uuids: [uuid], ...how }), { action: 'settle', turn: { ...how, uuids: [a, uuid], stopped } });
    assert.equal(owed(), undefined); h.settle()([a], {}); h.told.pop();
  }
  let a = under(); const other = h.due();
  assert.deepEqual(h.end({ uuids: [other], ...BUSY_API }), { action: 'settle', turn: { uuids: [other], ...BUSY_API, stopped: true } }, 'nor for another task');
  h.settle()([other], {}); h.told.pop();
  h.r.onStopped('w', h.settle()); over([a], { stopped: true });
  a = under(); h.r.onNoAnswer('w', rec()!.rev, h.settle()); over([a], { stopped: true });
  a = under(); h.r.onDeliveryFailed('w', rec()!.rev, new Error('fetch failed'), h.settle()); over([a], { stopped: true });
  a = h.due(); h.end({ uuids: [a], ...BUSY_API }); h.r.markInFlight('w', rec()!.rev);
  h.r.onStopped('w', h.settle()); assert.equal(rec()!.state, 'in_flight', 'nobody stopped this one');
});

test('stopped while a message that takes over is on its way: the retry does not come back when that message did not go out', async (t) => {
  const h = retrierOf(t), a = h.due(); h.end({ uuids: [a], ...BUSY_API });
  await assert.rejects(h.r.handOffToFollowUp('w', 'm', h.settle(), async () => { h.r.cancelStopped('w', h.settle()); throw new UserError('Nothing was sent.'); }), /Nothing was sent/);
  assert.deepEqual([h.told, rec(), owed()], [[{ uuids: [a], info: { stopped: true } }], null, undefined]);
});

const stopping = () => crew.dues.stoppingTasks('w');

test('stopped on its first try: that is on record with the task, and a turn that breaks is told as stopped', (t) => {
  const h = retrierOf(t);
  for (const apiErrorStatus of [503, 529]) {
    const a = h.due(), turn = { uuids: [a], error: true, apiErrorStatus, text: `API Error: ${apiErrorStatus}` };
    assert.equal(h.r.cancelStopped('w', h.settle()), false);
    assert.deepEqual([stopping(), h.told], [[a], []]);
    assert.deepEqual(h.make().onTurn('w', turn, crew.openTasks('w')), { action: 'settle', turn: { ...turn, stopped: true } }, 'also after a restart');
    assert.deepEqual([rec(), owed()], [null, undefined]);
    h.settle()([a], {}); h.told.pop();
  }
  const a = h.due(); h.r.cancelStopped('w', h.settle());
  assert.deepEqual(h.end({ uuids: [a], text: 'Done' }), { action: 'settle', turn: { uuids: [a], text: 'Done', stopped: false } }, 'it was done first');
});

test('the process of a stopped first try ends: its task is told, and one the settler holds is not', (t) => {
  const h = retrierOf(t), held = h.due(), a = h.due(), hold = { deadline: 1, lastText: 'Done', held: [held] };
  crew.settling.put('w', hold); h.r.cancelStopped('w', h.settle());
  assert.deepEqual(stopping(), [a]);
  h.r.onStopped('w', h.settle());
  assert.deepEqual([h.told, crew.openTasks('w'), crew.settling.get('w')], [[{ uuids: [a], info: { stopped: true } }], [held], hold]);
  crew.settling.put('w', { deadline: 1, lastText: '' }); h.r.cancelStopped('w', h.settle());
  assert.deepEqual(stopping(), [], 'an old record without a list may hold it');
  crew.settling.clear('w'); h.r.cancelStopped('w', h.settle()); assert.deepEqual(stopping(), [held]);
  crew.settling.put('w', hold); h.r.onStopped('w', h.settle());
  assert.deepEqual([h.told.length, crew.openTasks('w')], [1, [held]], 'held after the stop: still the settler\'s');
});

test('a task that comes after the stop is tried again; the stopped one never joins its retry', (t) => {
  const h = retrierOf(t), a = h.due(); h.r.cancelStopped('w', h.settle());
  const b = h.due(); assert.deepEqual(stopping(), [a]);
  assert.equal(h.end({ uuids: [b], error: true, apiErrorStatus: 503, text: 'API Error: 503' }).action, 'scheduled');
  const r = rec()!; assert.deepEqual(r.taskUuids, [b]);
  for (const how of [BUSY_API, { error: true, text: 'boom' }]) assert.deepEqual([h.end({ uuids: [a], ...how }), rec()], [{ action: 'settle', turn: { uuids: [a], ...how, stopped: true } }, r]);
  h.r.onStopped('w', h.settle());
  assert.deepEqual([h.told, rec(), crew.openTasks('w')], [[{ uuids: [a], info: { stopped: true } }], r, [b]]);
  const c = h.due(); assert.equal(h.r.cancelStopped('w', h.settle()), true);
  assert.deepEqual([h.told.at(-1)!.uuids, stopping()], [[b], [c]], 'the retry that waited is told, the other open task marked');
});

// ---------- news of where a worker stands ----------
/** Every worker told of from now on; `news()` gives them and begins anew. */
function listen(t: TestContext) {
  const heard: string[] = [];
  t.after(crew.onWorkerState((w) => { heard.push(w); }));
  return { heard, news: () => [...new Set(heard.splice(0))] };
}
const plan = (over: object = {}) => ({ taskUuids: ['a'], tries: 1, nextAt: 5, reason: 'x', rev: 'r', state: 'waiting' as const, attemptUuid: 'u', ...over });

test('each write to a worker\'s records is told once it is committed, and never one that was rolled back', (t) => {
  const { heard, news } = listen(t), hold = { deadline: 1, lastText: '', held: ['b'] };
  t.after(crew.onWorkerState(() => { throw new Error('a listener of its own'); }));
  const writes: [string, () => void, () => void][] = [ // what must be there first, and the write
    ['retries.put', () => {}, () => crew.retries.put('w', plan())], ['retries.clear', () => crew.retries.put('w', plan()), () => crew.retries.clear('w')],
    ['settling.put', () => {}, () => crew.settling.put('w', hold)], ['settling.clear', () => crew.settling.put('w', hold), () => crew.settling.clear('w')],
  ];
  for (const [name, first, write] of writes) {
    first(); news();
    assert.throws(() => tx(() => { write(); throw new Error('no'); }), /no/);
    tx(() => { assert.throws(() => tx(() => { write(); throw new Error('no'); }), /no/); });
    assert.deepEqual(heard, [], `${name}, rolled back, also as a part`);
    tx(() => { tx(write); assert.deepEqual(heard, [], `${name}, not committed yet`); });
    assert.deepEqual(heard, ['w'], name);
    first(); news(); write();
    assert.deepEqual(news(), ['w'], `${name}, on its own`);
    crew.retries.clear('w'); crew.settling.clear('w'); news();
  }
  crew.retries.clear('w'); crew.settling.clear('w');
  assert.equal(heard.length, 0, 'nothing there to clear');
  const off = crew.onWorkerState(() => { heard.push('gone'); }); off();
  crew.retries.put('w', plan());
  assert.deepEqual(news(), ['w'], 'one that left hears nothing');
});

test('whatever changes a worker\'s records is told: a finish, a restart, a message that takes over, a stop, a delivery', async (t) => {
  const h = retrierOf(t), { news } = listen(t);
  const breaks = (w = 'w') => { const a = h.due(randomUUID(), w); h.end({ uuids: [a], ...BUSY_API }, w); return a; };
  let a = breaks(); assert.deepEqual(news(), ['w'], 'scheduled');
  assert.throws(() => tx(() => { h.settle()([a], {}); throw new Error('no'); }), /no/); assert.deepEqual(news(), []);
  h.settle()([a], {}); assert.deepEqual(news(), ['w'], 'settleWorkerTasks, with a retry');
  a = h.due(); crew.settling.put('w', { deadline: 1, lastText: '', held: [a] }); news();
  h.settle()([a], {}); assert.deepEqual([news(), crew.settling.get('w')], [['w'], null], 'settleWorkerTasks, of a finish that was held');

  breaks('x'); breaks('y'); h.dead.add('x'); news();
  h.make().restore(); assert.deepEqual([news(), crew.retries.get('x')], [['x'], null], 'restore: only the one that went');
  crew.settling.put('z', { deadline: 1, lastText: '', held: ['told already'] }); news();
  const s = new crew.WorkerSettler({ settle: () => {}, stopTask: async () => {}, workingBg: () => [], isBusy: () => false, openUuids: crew.openTasks, titleOf: () => '', transcriptOf: () => null });
  t.after(() => s.dispose()); s.restore(); assert.deepEqual(news(), ['z'], 'the settler\'s restore');

  a = breaks(); news();
  await h.r.handOffToFollowUp('w', 'm', h.settle(), async () => { assert.deepEqual(news(), ['w'], 'handed off before it is sent'); });
  assert.deepEqual(news(), []); h.settle()([a], {});
  a = breaks(); news();
  await assert.rejects(h.r.handOffToFollowUp('w', 'm', h.settle(), async () => { news(); throw new UserError('Nothing was sent.'); }));
  assert.deepEqual([news(), rec()!.state], [['w'], 'waiting'], 'and given back');
  h.r.markInFlight('w', rec()!.rev); assert.deepEqual(news(), ['w'], 'in flight');
  h.r.cancelStopped('w', h.settle()); assert.deepEqual(news(), ['w'], 'marked as stopping');
  h.r.onStopped('w', h.settle()); assert.deepEqual([news(), rec()], [['w'], null], 'its process ended');
  breaks(); news(); h.r.cancelStopped('w', h.settle()); assert.deepEqual(news(), ['w'], 'called off');
  breaks(); news(); h.r.onDeliveryFailed('w', rec()!.rev, new Error('No such folder'), h.settle()); assert.deepEqual(news(), ['w'], 'not delivered');
  breaks(); h.r.markInFlight('w', rec()!.rev); news(); h.r.onNoAnswer('w', rec()!.rev, h.settle()); assert.deepEqual(news(), ['w'], 'never answered');
});

test('a retry as the pages show it: due when the outbox says so, and nothing once a message took over', () => {
  assert.equal(crew.workerRetryView('w'), null);
  crew.retries.put('w', plan());
  assert.deepEqual(crew.workerRetryView('w'), { attempt: 1, max: 3, nextAt: 5, state: 'waiting', reason: 'x' }, 'not in the outbox yet');
  effectsDb.upsert('worker_retry', 'w', '{}', 1, 77, 1);
  assert.deepEqual([crew.workerRetryView('w')!.nextAt, crew.workerRetryView('w', 5)!.max], [77, 5]);
  crew.retries.put('w', plan({ state: 'in_flight' }));
  assert.deepEqual([crew.workerRetryView('w')!.state, crew.workerRetryView('w')!.nextAt], ['in_flight', 5]);
  crew.retries.put('w', plan({ state: 'handed_off', followUpUuid: 'm' }));
  assert.equal(crew.workerRetryView('w'), null);
});

// ---------- over the real server ----------
const chatDir = projectDirFor(dir);
fs.mkdirSync(chatDir, { recursive: true });
let n = 0;
const T = () => new Date(Date.UTC(2026, 9, 1, 12, 0, n++)).toISOString();
const write = (id: string, ...es: object[]) => fs.appendFileSync(path.join(chatDir, `${id}.jsonl`), es.map((e) => `${JSON.stringify(e)}\n`).join(''));
const user = (uuid: string, parentUuid: string | null, text: string) => ({ type: 'user', uuid, parentUuid, timestamp: T(), message: { role: 'user', content: text } });
const asst = (uuid: string, parentUuid: string, text: string, over: object = {}) => ({ type: 'assistant', uuid, parentUuid, timestamp: T(), message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }] }, ...over });
const failed = { isApiErrorMessage: true };
const origin = `http://127.0.0.1:${port}`;

function family() {
  const boss = randomUUID(), worker = randomUUID();
  prefs.set(boss, { created_by: 'ui', cwd: dir }); prefs.set(worker, { created_by: 'ui', cwd: dir, worker_of: boss, name: 'Coder' });
  atomicJson(statePath(dir, boss), { provider: 'gemini' });
  return { boss, worker };
}
type Sent = { id: string; uuid: string; text: string };
async function hub(t: TestContext, f = family()) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const registry = Object.assign(new EventEmitter(), { rows: [], forSession: () => [], holders: () => [] }) as any;
  const sent: Sent[] = [], did: string[] = [], runtimes = new Map<string, any>();
  const engine = Object.assign(new EventEmitter(), {
    rate: null, runtimes, lastSlash: [], noteUser() {}, isSettled: () => true,
    starting: null as null | ((id: string) => Promise<void>), // what happens while the chat's process starts
    onSend: null as null | ((m: Sent) => Promise<void>),
    async send(id: string, m: { uuid: string; text: string }, _opts?: unknown, check?: () => void) { await engine.starting?.(id); check?.(); const x = { id, uuid: m.uuid, text: m.text }; sent.push(x); await engine.onSend?.(x); },
    halt: null as null | ((id: string) => Promise<void>), // what happens while a stop is waited for
    async interrupt(id: string) { did.push(`interrupt ${id}`); await engine.halt?.(id); }, async control() {}, async stop(id: string) { did.push(`stop ${id}`); await engine.halt?.(id); },
  });
  const health = new HealthBoard(), effects = new Effects(undefined, health), catalog = new Catalog(registry, engine as any);
  const server = startServer(catalog, engine as any, new Ownership(registry, engine as any), effects, health);
  if (!server.listening) await once(server, 'listening');
  t.after(async () => { await server.shutdown(200); effects.dispose(); });
  const call = async (tool: string, args: object = {}) => {
    const r = await fetch(`${origin}/api/crew`, { method: 'POST', headers: { origin, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ sid: f.boss, token: crew.crewToken(f.boss), tool, args }) });
    const b = await r.json() as any;
    return b.ok ? b.result : b;
  };
  const page = async () => {
    const ws = new WebSocket(`${origin.replace('http', 'ws')}/ws`, { origin }), heard: any[] = []; let rid = 0;
    ws.on('message', (d) => heard.push(JSON.parse(String(d)))); t.after(() => ws.terminate());
    await once(ws, 'open');
    return { heard, ask: async (m: object) => { const r = ++rid; ws.send(JSON.stringify({ ...m, rid: r })); await waitFor(() => heard.some((x) => x.rid === r)); return heard.find((x) => x.rid === r); } };
  };
  const run = (over: object = {}) => { const rt = { id: f.worker, state: 'running', pid: null, provider: 'claude', pending: new Map(), turn: false, inFlight: 0, userCids: new Set<string>(), bgTasks: [] as any[], permissionMode: '', effort: null, model: '', ...over }; runtimes.set(f.worker, rt); return rt; };
  const task = () => { const uuid = randomUUID(); crew.dues.add({ worker: f.worker, parent: f.boss, uuid, at: Date.now() - 200_000 }); return uuid; };
  const turn = (over: WorkerTurn, id = f.worker) => engine.emit('turn', id, { text: '', error: false, stopped: false, autonomous: false, ...over });
  const at = (id: string) => sent.filter((s) => s.id === id);
  /** Its process ends. */
  const exits = (expected = true) => { runtimes.delete(f.worker); engine.emit('exit', f.worker, { code: 0, signal: null, expected }); };
  /** Another process has it open. */
  const outside = (over: object | null) => { registry.forSession = (id: string) => (over && id === f.worker ? [{ sessionId: id, alive: true, pid: 77, kind: 'interactive', entrypoint: 'cli', status: 'idle', startedAt: 1, ...over }] : []); };
  return { ...f, engine, runtimes, exits, outside, effects, health, catalog, server, sent, did, call, page, run, task, turn,
    boss_: () => at(f.boss), worker_: () => at(f.worker), rec: () => crew.retries.get(f.worker),
    /** The wait is over. */ now: () => effects.retryNow('worker_retry', f.worker),
    quiet: async () => { await effects.idle(); await pause(); }, tick: () => t.mock.timers.tick(30_000) };
}

test('over the server: broken twice, then done. The boss hears once, of the end; pages hear nothing of what broke', async (t) => {
  const h = await hub(t), p = await h.page(), a = h.task(), b = h.task();
  h.turn({ uuids: [a, b], ...BUSY_API, subtype: 'success', apiError: 'overloaded_error', quota: false });
  await h.quiet(); assert.deepEqual([h.sent, h.rec()!.state], [[], 'waiting'], 'not before its time');
  const [w] = (await h.call('list_workers')).workers;
  assert.deepEqual(w.retrying, { attempt: 1, max: 3, next_at: h.rec()!.nextAt, state: 'waiting', reason: 'API Error: 529 Overloaded' });
  for (const i of [1, 2]) {
    const r = h.rec()!; assert.equal(h.now(), 'queued');
    await waitFor(() => h.rec()!.state === 'in_flight'); await h.quiet();
    assert.deepEqual(h.worker_().at(-1), { id: h.worker, uuid: r.attemptUuid, text: crew.workerRetryNote(r.reason, i) });
    assert.equal(h.health.snapshot().worker_retries.state, 'warn');
    h.turn({ uuids: [r.attemptUuid], ...(i === 1 ? BUSY_API : { text: 'All done' }) });
  }
  await waitFor(() => h.boss_().length === 1); h.tick(); await h.quiet();
  assert.match(h.boss_()[0].text, /finished its turn\.[^]*\n\nAll done$/);
  assert.deepEqual([h.sent.length, h.rec(), crew.dues.list(), h.effects.list(), h.health.snapshot().worker_retries.detail], [3, null, [], [], 'Idle']);
  assert.ok(!('retrying' in (await h.call('list_workers')).workers[0]));
  await waitFor(() => p.heard.filter((m) => m.t === 'turn').length === 3);
  assert.deepEqual(p.heard.find((m) => m.t === 'turn'), { t: 'turn', id: h.worker, uuids: [a, b], text: BUSY_API.text, error: true, stopped: false });
});

test('a chat that is no worker, a limit that is used up, and an ordinary error are never tried again', async (t) => {
  const h = await hub(t);
  crew.dues.add({ worker: h.boss, parent: h.boss, uuid: 'odd', at: 1 });
  h.turn({ uuids: ['odd'], ...BUSY_API }, h.boss);
  h.turn({ uuids: [h.task()], error: true, apiErrorStatus: 429, quota: true, text: 'You\'ve hit your session limit' });
  h.turn({ uuids: [h.task()], error: true, text: 'boom' });
  await waitFor(() => h.boss_().length === 3);
  assert.deepEqual([crew.retries.all(), h.effects.list('worker_retry'), h.worker_()], [{}, [], []]);
  for (const s of h.boss_()) assert.match(s.text, /ended its turn with an error\. /);
});

test('a retry waits while the worker is at work, and for its background tasks no longer than a finish would', async (t) => {
  const h = await hub(t), rt = h.run(); h.turn({ uuids: [h.task()], ...BUSY_API });
  for (const over of [{ turn: true }, { inFlight: 1 }, { pending: new Map([['q', {}]]) }, { state: 'stopping' }, { bgTasks: [{ task_id: 'b' }] }]) {
    Object.assign(rt, { turn: false, inFlight: 0, pending: new Map(), state: 'running', bgTasks: [] }, over);
    h.now(); await h.quiet();
    assert.deepEqual([h.sent, effectsDb.get('worker_retry', h.worker)!.attempts, h.rec()!.state], [[], 0, 'waiting'], Object.keys(over)[0]);
  }
  crew.retries.put(h.worker, { ...h.rec()!, nextAt: Date.now() - crew.BG_SETTLE_MS });
  h.now(); await waitFor(() => h.worker_().length === 1);
});

test('called off while its process was starting: nothing is sent, and that is no failure', async (t) => {
  const h = await hub(t); let go = () => {}, begun = false;
  h.engine.starting = (id) => (id === h.worker ? new Promise<void>((done) => { begun = true; go = done; }) : Promise.resolve());
  h.turn({ uuids: [h.task()], ...BUSY_API }); h.now(); await waitFor(() => begun);
  const r = await h.call('stop_worker', { id: h.worker });
  assert.deepEqual(r, { ok: true, stopped_turn: false, cancelled_retry: true, bg_stop_requested: [], bg_stop_failed: [] });
  go(); await waitFor(() => h.boss_().length === 1); await h.quiet();
  assert.match(h.boss_()[0].text, /was stopped\./);
  assert.deepEqual([h.worker_(), h.rec(), h.effects.list()], [[], null, []]);
});

test('stopped while a retry waits: the boss is told, whoever stops it, with a process or without', async (t) => {
  for (const how of ['stop_worker', 'interrupt', 'stop'] as const) for (const runs of [false, true]) {
    const h = await hub(t), p = await h.page(); if (runs) h.run();
    h.turn({ uuids: [h.task()], ...BUSY_API });
    const r = how === 'stop_worker' ? await h.call('stop_worker', { id: h.worker }) : await p.ask({ t: how, id: h.worker });
    assert.equal(r.ok, true, how); if (how === 'stop_worker') assert.equal(r.cancelled_retry, true);
    await waitFor(() => h.boss_().length === 1); await h.quiet();
    assert.match(h.boss_()[0].text, /was stopped\./);
    assert.deepEqual([h.worker_(), h.rec(), h.effects.list(), h.did], [[], null, [], how === 'stop' ? [`stop ${h.worker}`] : []]);
    assert.equal((await h.call('stop_worker', { id: h.worker })).error, runs ? undefined : 'Not running here.');
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

test('one under way is stopped as a turn, and told at its end', async (t) => {
  const h = await hub(t); h.turn({ uuids: [h.task()], ...BUSY_API });
  h.now(); await waitFor(() => h.rec()?.state === 'in_flight');
  h.run({ turn: true });
  const r = await h.call('stop_worker', { id: h.worker });
  assert.deepEqual([r.stopped_turn, 'cancelled_retry' in r, h.did, h.boss_()], [true, false, [`interrupt ${h.worker}`], []]);
  h.turn({ uuids: [h.rec()!.attemptUuid], stopped: true });
  await waitFor(() => h.boss_().length === 1);
  assert.match(h.boss_()[0].text, /was stopped\./);
});

test('a retry that breaks while its stop is waited for is not tried again, whoever stops it', async (t) => {
  for (const how of ['stop_worker', 'interrupt', 'stop'] as const) for (const apiErrorStatus of [503, 529]) {
    const h = await hub(t), p = await h.page(), a = h.task(); h.turn({ uuids: [a], ...BUSY_API });
    h.now(); await waitFor(() => h.rec()?.state === 'in_flight'); await h.quiet(); h.run({ turn: true, inFlight: 1 });
    let onRecord: unknown;
    h.engine.halt = async () => { onRecord = h.rec()?.stopping; await pause(5); h.turn({ uuids: [h.rec()!.attemptUuid], error: true, apiErrorStatus, text: `API Error: ${apiErrorStatus}` }); await pause(5); if (how === 'stop') h.exits(); };
    const r = how === 'stop_worker' ? await h.call('stop_worker', { id: h.worker }) : await p.ask({ t: how, id: h.worker });
    assert.deepEqual([r.ok, onRecord], [true, true], how);
    await waitFor(() => h.boss_().length === 1); h.tick(); await h.quiet();
    assert.match(h.boss_()[0].text, /was stopped\./);
    assert.deepEqual([h.now(), h.worker_().length, h.boss_().length, h.rec(), crew.dues.list(), h.effects.list()], ['missing', 1, 1, null, [], []], 'not started again');
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

test('a retry whose process ends under a stop, with no end of its turn, is told as stopped', async (t) => {
  for (const how of ['exit', 'stop', 'no process'] as const) {
    const h = await hub(t), p = await h.page(); h.turn({ uuids: [h.task()], ...BUSY_API });
    h.now(); await waitFor(() => h.rec()?.state === 'in_flight'); await h.quiet();
    if (how !== 'no process') h.run({ turn: true });
    if (how === 'exit') { assert.equal((await p.ask({ t: 'interrupt', id: h.worker })).ok, true); assert.deepEqual(h.boss_(), []); h.exits(false); }
    else assert.equal((await p.ask({ t: 'stop', id: h.worker })).ok, true);
    await waitFor(() => h.boss_().length === 1, how); await h.quiet();
    assert.match(h.boss_()[0].text, /was stopped\./);
    assert.deepEqual([h.worker_().length, h.rec(), h.effects.list()], [1, null, []]);
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

test('stop_worker reaches a retry that was written and not confirmed yet', async (t) => {
  const h = await hub(t); let ack = () => {}, writing = false;
  h.turn({ uuids: [h.task()], ...BUSY_API });
  const rt = h.run();
  h.engine.onSend = (m) => (m.id === h.worker ? new Promise<void>((done) => { writing = true; ack = done; }) : Promise.resolve());
  h.now(); await waitFor(() => writing);
  assert.deepEqual([rt.turn, rt.inFlight, h.rec()!.state], [false, 0, 'in_flight']);
  const r = await h.call('stop_worker', { id: h.worker });
  assert.deepEqual([r.stopped_turn, h.did, h.rec()!.stopping], [true, [`interrupt ${h.worker}`], true]);
  ack(); await h.quiet();
  assert.deepEqual([h.rec()!.state, h.rec()!.stopping], ['in_flight', true], 'the confirmation takes nothing back');
  h.turn({ uuids: [h.rec()!.attemptUuid], ...BUSY_API });
  await waitFor(() => h.boss_().length === 1); await h.quiet();
  assert.match(h.boss_()[0].text, /was stopped\./);
  assert.deepEqual([h.worker_().length, h.rec(), h.effects.list()], [1, null, []]);
});

test('a follow-up from the owner or the boss takes over from a retry that waits, and its turn answers for both', async (t) => {
  for (const who of ['owner', 'boss'] as const) {
    const h = await hub(t), p = await h.page(), a = h.task(), uuid = randomUUID();
    const say = async () => (who === 'owner' ? p.ask({ t: 'send', id: h.worker, uuid, text: 'Go on' }) : h.call('message_worker', { id: h.worker, text: 'Go on' }));
    h.turn({ uuids: [a], ...BUSY_API }); const prev = h.rec()!;
    if (who === 'owner') { assert.equal((await p.ask({ t: 'send', id: h.worker, uuid: randomUUID(), text: '/compact' })).ok, true); assert.deepEqual(h.rec(), prev, 'a command is no follow-up'); h.sent.length = 0; }
    h.engine.onSend = async () => { throw new UserError('Nothing was sent.'); };
    assert.match((await say()).error, /Nothing was sent/);
    assert.deepEqual([h.rec(), effectsDb.get('worker_retry', h.worker)!.due, crew.openTasks(h.worker)], [prev, prev.nextAt, [a]], 'the retry waits on');
    h.engine.onSend = null; h.sent.length = 0;
    // A retry already waiting at the gate when the message goes first finds nothing left to do.
    let go = () => {}; h.engine.starting = () => new Promise<void>((done) => { go = done; });
    const saying = say(); await waitFor(() => h.rec()!.state === 'handed_off');
    h.effects.enqueue('worker_retry', h.worker, { worker: h.worker, parent: h.boss, rev: prev.rev, attemptUuid: prev.attemptUuid, attempt: 1, reason: 'x', text: 'x' });
    await pause(); go(); h.engine.starting = null;
    assert.equal((await saying).ok, true); await h.quiet();
    assert.deepEqual([h.worker_().length, h.worker_()[0].uuid !== prev.attemptUuid, h.effects.list()], [1, true, []]);
    h.turn({ uuids: [h.worker_()[0].uuid], text: 'Did both' });
    await waitFor(() => h.boss_().length === 1); await h.quiet();
    assert.match(h.boss_()[0].text, /finished its turn\.[^]*\n\nDid both$/);
    assert.deepEqual([h.boss_().length, h.rec(), crew.dues.list()], [1, null, []]);
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

/** A worker whose turn broke, as it is on record when a hub starts. */
function before(state: 'waiting' | 'in_flight' | 'handed_off', over: object = {}) {
  const f = family(), a = randomUUID(), u = randomUUID();
  crew.dues.add({ worker: f.worker, parent: f.boss, uuid: a, at: Date.now() - 300_000 });
  const r = { taskUuids: [a], tries: 1, nextAt: Date.now() + 60_000, reason: 'Overloaded', rev: 'rev', state, attemptUuid: u, ...over };
  crew.retries.put(f.worker, r);
  write(f.worker, user(a, null, 'Build it'), asst(`h-${a}`, a, 'Halfway'), asst(`e-${a}`, `h-${a}`, 'API Error: 529 Overloaded', failed));
  return { f, a, u, r, after: (...es: object[]) => write(f.worker, ...es) };
}

test('a restart while a retry waits: it goes out at its time, never told from the turn that broke', async (t) => {
  const b = before('waiting'), h = await hub(t, b.f);
  h.tick(); await h.quiet();
  assert.deepEqual([h.sent, effectsDb.get('worker_retry', h.worker)!.due, h.rec()], [[], b.r.nextAt, b.r]);
  h.now(); await waitFor(() => h.rec()!.state === 'in_flight');
  assert.deepEqual(h.worker_().map((s) => s.uuid), [b.u]);
});

test('a retry that had arrived before the restart is not sent twice, and its own end is told', async (t) => {
  const b = before('waiting'), h = await hub(t, b.f);
  b.after(user(b.u, `e-${b.a}`, 'Retry'));
  h.now(); await waitFor(() => h.rec()!.state === 'in_flight'); h.tick(); await h.quiet();
  assert.deepEqual(h.sent, []);
  b.after(asst(`r-${b.u}`, b.u, 'Finished it')); h.tick();
  await waitFor(() => h.boss_().length === 1); h.tick(); await h.quiet();
  assert.match(h.boss_()[0].text, /finished its turn\.[^]*\n\nFinished it$/);
  assert.deepEqual([h.sent.length, h.rec(), crew.dues.list()], [1, null, []]);
});

test('what a retry came to while the hub was down goes the same way as one heard live', async (t) => {
  for (const [state, tries, words, over] of [['in_flight', 1, 'Finished it', {}], ['handed_off', 1, 'Finished it', {}], ['in_flight', 1, 'Prompt is too long', failed], ['in_flight', 3, '529 Overloaded', failed], ['in_flight', 1, '529 Overloaded', failed]] as const) {
    const followUpUuid = state === 'handed_off' ? randomUUID() : undefined;
    const b = before(state, { tries, ...(followUpUuid ? { followUpUuid } : {}) }), u = followUpUuid ?? b.u;
    b.after(user(u, `e-${b.a}`, 'Go on'), asst(`s-${u}`, u, 'I handled the ECONNRESET case.'), asst(`r-${u}`, `s-${u}`, words, over));
    const h = await hub(t, b.f); h.tick();
    if (over === failed && tries === 1 && words.startsWith('529')) {
      await waitFor(() => h.rec()?.tries === 2);
      assert.deepEqual([h.rec()!.taskUuids, h.rec()!.reason, h.sent], [[b.a], '529 Overloaded', []]);
    } else {
      await waitFor(() => h.boss_().length === 1); await h.quiet();
      assert.match(h.boss_()[0].text, over !== failed ? /finished its turn\.[^]*\n\nFinished it$/ : tries === 3 ? /with an error \(after 3 automatic retries\)\./ : /with an error\. /);
      assert.deepEqual([h.boss_().length, h.rec(), crew.dues.list()], [1, null, []]);
    }
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
    for (const r of effectsDb.list()) effectsDb.cancel(r.kind, r.key);
    meta.set('crew_due', '[]'); meta.set('crew_retries', '{}');
  }
});

test('a follow-up that joined a retry stays with it through a restart, whether that turn broke or not', async (t) => {
  for (const state of ['in_flight', 'handed_off'] as const) for (const broke of [true, false]) {
    const m = randomUUID(), b = before(state, state === 'handed_off' ? { followUpUuid: m } : {}), u = state === 'handed_off' ? m : b.u, f = randomUUID();
    for (const uuid of state === 'handed_off' ? [m, f] : [f]) crew.dues.add({ worker: b.f.worker, parent: b.f.boss, uuid, at: Date.now() - 200_000 });
    b.after(user(u, `e-${b.a}`, 'Go on'), asst(`s-${u}`, u, 'On it'),
      { type: 'attachment', uuid: f, parentUuid: `s-${u}`, timestamp: T(), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'And this', source_uuid: f } },
      asst(`r-${u}`, f, broke ? 'API Error: 503 Service Unavailable' : 'Did both', broke ? failed : {}));
    const all = [b.a, ...(state === 'handed_off' ? [m] : []), f].sort(), h = await hub(t, b.f); h.tick();
    if (broke) {
      await waitFor(() => h.rec()?.tries === 2); h.tick(); await h.quiet();
      assert.deepEqual([[...h.rec()!.taskUuids].sort(), h.rec()!.state, h.sent, crew.openTasks(h.worker).sort()], [all, 'waiting', [], all]);
      h.now(); await waitFor(() => h.rec()!.state === 'in_flight'); await h.quiet();
      h.turn({ uuids: [h.rec()!.attemptUuid], text: 'Did both' });
    }
    await waitFor(() => h.boss_().length === 1); h.tick(); await h.quiet();
    assert.match(h.boss_()[0].text, /finished its turn\.[^]*Did both$/);
    assert.deepEqual([h.boss_().length, h.rec(), crew.dues.list(), h.effects.list()], [1, null, [], []], 'one notice for all of them');
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

test('a first turn that broke while the hub was down is tried again as one heard live; one held already is only told', async (t) => {
  for (const how of ['alone', 'two at once', 'permanent', 'held'] as const) {
    const f = family(), a = randomUUID(), b = randomUUID(), tasks = how === 'two at once' ? [a, b] : [a];
    for (const uuid of tasks) crew.dues.add({ worker: f.worker, parent: f.boss, uuid, at: Date.now() - 300_000 });
    write(f.worker, user(a, null, 'Build it'), ...(tasks[1] ? [user(b, a, 'And this')] : []), asst(`h-${a}`, tasks.at(-1)!, 'I handled the API Error: 404 case.'), asst(`e-${a}`, `h-${a}`, how === 'permanent' ? 'API Error: 415 rate limit' : 'API Error: 503 Service Unavailable', failed));
    if (how === 'held') crew.settling.put(f.worker, { deadline: Date.now() + 60_000, lastText: '', held: [a], error: true });
    const h = await hub(t, f); h.tick();
    if (how === 'permanent' || how === 'held') {
      await h.quiet(); assert.equal(h.rec(), null, how);
      await waitFor(() => h.boss_().length === 1); await h.quiet();
      assert.match(h.boss_()[0].text, /ended its turn with an error\. /);
      assert.deepEqual([h.rec(), h.worker_(), crew.dues.list()], [null, [], []]);
    } else {
      await waitFor(() => h.rec()); h.tick(); await h.quiet();
      const r = h.rec()!;
      assert.deepEqual([r.taskUuids, r.tries, r.state, r.reason, h.sent], [tasks, 1, 'waiting', 'API Error: 503 Service Unavailable', []]);
      assert.equal(effectsDb.get('worker_retry', h.worker)!.due, r.nextAt);
      h.now(); await waitFor(() => h.rec()!.state === 'in_flight');
      assert.deepEqual(h.worker_(), [{ id: h.worker, uuid: r.attemptUuid, text: crew.workerRetryNote(r.reason, 1) }]);
      crew.retries.clear(h.worker); meta.set('crew_due', '[]');
    }
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

test('a broken turn heard live while the timer reads the same one is tried again, not told', async (t) => {
  const h = await hub(t), a = h.task(), snapshot = h.catalog.snapshot.bind(h.catalog); let read = 0;
  write(h.worker, user(a, null, 'Build it'), asst(`e-${a}`, a, '529 Overloaded', failed));
  h.catalog.snapshot = async (id) => { const conv = await snapshot(id); if (!read++) h.turn({ uuids: [a], ...BUSY_API }); return conv; };
  h.tick(); await waitFor(() => read); await h.quiet();
  assert.deepEqual([h.sent, h.rec()?.state, crew.openTasks(h.worker)], [[], 'waiting', [a]]);
});

test('a retry nobody ever answered is told as that, after a while and not before', async (t) => {
  const b = before('in_flight', { sentAt: Date.now() }), h = await hub(t, b.f);
  h.tick(); await h.quiet(); assert.deepEqual([h.sent, h.rec()!.state], [[], 'in_flight']);
  crew.retries.put(h.worker, { ...h.rec()!, sentAt: Date.now() - 121_000 }); h.tick();
  await waitFor(() => h.boss_().length === 1);
  assert.match(h.boss_()[0].text, /with an error \(after 1 automatic retry\)\.[^]*No answer came after a temporary error \(Overloaded\)\.$/);
  assert.deepEqual([h.rec(), crew.dues.list(), h.health.snapshot().worker_retries.state], [null, [], 'ready']);
});

test('a retry whose turn leaves background tasks running is held as any finish, and the broken turn is not read again', async (t) => {
  const b = before('in_flight'), h = await hub(t, b.f), rt = h.run({ bgTasks: [{ task_id: 'b1' }] });
  h.turn({ uuids: [b.u], text: '' });
  assert.deepEqual([h.rec(), crew.settling.get(h.worker)!.held], [null, [b.a]]);
  h.tick(); await h.quiet(); assert.deepEqual(h.sent, []);
  rt.bgTasks = []; h.turn({ autonomous: true, uuids: [], text: 'Build passed' });
  await waitFor(() => h.boss_().length === 1);
  assert.match(h.boss_()[0].text, /finished its turn\.[^]*\n\nBuild passed$/);
});

test('delivery: what is uncertain counts as gone out, a temporary failure waits again, any other is told', async (t) => {
  const h = await hub(t);
  h.turn({ uuids: [h.task()], ...BUSY_API });
  h.engine.onSend = async (m) => { if (m.id === h.worker) throw new Error('fetch failed'); };
  h.now(); await waitFor(() => h.rec()?.tries === 2); await h.quiet();
  assert.deepEqual([h.rec()!.state, effectsDb.get('worker_retry', h.worker)!.due], ['waiting', h.rec()!.nextAt], 'the old attempt does not cross off the new one');
  h.engine.onSend = async (m) => { if (m.id === h.worker) throw new AmbiguousError('Not confirmed.'); };
  h.now(); await waitFor(() => h.rec()!.state === 'in_flight'); await h.quiet();
  assert.deepEqual([h.worker_().length, h.effects.list()], [2, []]);
  h.turn({ uuids: [h.rec()!.attemptUuid], ...BUSY_API });
  h.engine.onSend = async (m) => { if (m.id === h.worker) throw new UserError('Open in a terminal (pid 7).'); };
  h.now(); await waitFor(() => h.boss_().length === 1);
  assert.match(h.boss_()[0].text, /with an error \(after 3 automatic retries\)\.[^]*Open in a terminal \(pid 7\)\.$/);
});

test('a retry waits while any process outside the hub has the worker, and goes out when that is gone', async (t) => {
  for (const [where, row] of [['terminal', {}], ['headless', { entrypoint: 'sdk-cli' }], ['background', { kind: 'background' }]] as const) {
    const h = await hub(t); h.turn({ uuids: [h.task()], ...BUSY_API });
    h.outside(row); assert.equal(h.catalog.view(h.worker)!.where, where);
    h.engine.onSend = async (m) => { if (m.id === h.worker) throw new UserError('Open in another process (pid 77).'); };
    crew.retries.put(h.worker, { ...h.rec()!, nextAt: Date.now() - crew.BG_SETTLE_MS }); // however long it takes
    h.now(); await h.quiet();
    assert.deepEqual([h.sent, h.rec()!.state, h.rec()!.tries, effectsDb.get('worker_retry', h.worker)!.attempts], [[], 'waiting', 1, 0], where);
    // Taken only while its process was starting: the engine refuses, and it waits on all the same.
    h.outside(null); h.engine.starting = async (id) => { if (id === h.worker) { h.outside(row); throw new UserError('Open in another process (pid 77).'); } };
    h.now(); await h.quiet();
    assert.deepEqual([h.sent, h.rec()!.state, h.rec()!.tries, effectsDb.get('worker_retry', h.worker)!.attempts], [[], 'waiting', 1, 0], where);
    h.outside(null); h.engine.starting = null; h.engine.onSend = null;
    h.now(); await waitFor(() => h.rec()!.state === 'in_flight'); await h.quiet();
    assert.deepEqual([h.worker_().length, h.boss_()], [1, []]);
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
    meta.set('crew_due', '[]'); meta.set('crew_retries', '{}');
  }
});

test('an archived worker is left alone, and its line leaves the board', async (t) => {
  const h = await hub(t); h.turn({ uuids: [h.task()], ...BUSY_API });
  prefs.set(h.worker, { archived: 1 }); h.now(); h.tick();
  await waitFor(() => !h.rec()); await h.quiet();
  assert.deepEqual([h.sent, h.effects.list(), h.health.snapshot().worker_retries.state], [[], [], 'ready']);
});

test('a first try that breaks while its stop is waited for is not tried again, whoever stops it', async (t) => {
  for (const how of ['stop_worker', 'interrupt', 'stop'] as const) for (const apiErrorStatus of [503, 529]) {
    const h = await hub(t), p = await h.page(), a = h.task(); h.run({ turn: true, inFlight: 1 });
    let onRecord: unknown;
    h.engine.halt = async () => { onRecord = crew.dues.list()[0]?.stopping; await pause(5); h.turn({ uuids: [a], error: true, apiErrorStatus, text: `API Error: ${apiErrorStatus}` }); await pause(5); if (how === 'stop') h.exits(); };
    const r = how === 'stop_worker' ? await h.call('stop_worker', { id: h.worker }) : await p.ask({ t: how, id: h.worker });
    assert.deepEqual([r.ok, onRecord], [true, true], how);
    await waitFor(() => h.boss_().length === 1); if (how !== 'stop') h.exits(); h.tick(); await h.quiet();
    assert.match(h.boss_()[0].text, /was stopped\./);
    assert.deepEqual([h.now(), h.worker_(), h.boss_().length, h.rec(), crew.dues.list(), h.effects.list()], ['missing', [], 1, null, [], []], 'not started again');
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

test('a first try whose process ends under a stop, with no end of its turn, is told as stopped', async (t) => {
  for (const how of ['stop_worker', 'interrupt', 'stop'] as const) {
    const h = await hub(t), p = await h.page(); h.task(); h.run({ turn: true });
    const r = how === 'stop_worker' ? await h.call('stop_worker', { id: h.worker }) : await p.ask({ t: how, id: h.worker });
    assert.equal(r.ok, true, how);
    if (how !== 'stop') { assert.deepEqual(h.boss_(), []); h.exits(false); }
    await waitFor(() => h.boss_().length === 1, how); await h.quiet();
    assert.match(h.boss_()[0].text, /was stopped\./);
    assert.deepEqual([h.worker_(), h.rec(), crew.dues.list(), h.effects.list()], [[], null, [], []]);
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

test('a stop that is refused leaves nothing on record: the task is still tried again', async (t) => {
  const h = await hub(t), p = await h.page(), a = h.task();
  h.engine.interrupt = async () => { throw new UserError('Not running here.'); }; // as the real engine does
  assert.equal((await h.call('stop_worker', { id: h.worker })).error, 'Not running here.');
  assert.match((await p.ask({ t: 'interrupt', id: h.worker })).error, /Not running here/);
  assert.deepEqual(crew.dues.stoppingTasks(h.worker), []);
  h.turn({ uuids: [a], error: true, apiErrorStatus: 503, text: 'API Error: 503' });
  assert.deepEqual([h.rec()!.state, h.rec()!.taskUuids], ['waiting', [a]]);
});

test('a first try stopped before a restart, broken or unanswered in its transcript, is told as stopped', async (t) => {
  for (const how of [503, 529, 'unanswered'] as const) {
    const f = family(), a = randomUUID();
    crew.dues.add({ worker: f.worker, parent: f.boss, uuid: a, at: Date.now() - 300_000, stopping: true });
    if (how !== 'unanswered') write(f.worker, user(a, null, 'Build it'), asst(`e-${a}`, a, `API Error: ${how} Overloaded`, failed));
    const h = await hub(t, f); h.tick();
    await waitFor(() => h.boss_().length === 1); h.tick(); await h.quiet();
    assert.match(h.boss_()[0].text, /was stopped\./);
    assert.deepEqual([h.boss_().length, h.worker_(), h.rec(), crew.dues.list(), h.effects.list()], [1, [], null, [], []]);
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
  }
});

// ---------- what the pages see of it, and their Retry now and Cancel ----------
test('a chat\'s view says what its worker asks, waits for and is tried again for', async (t) => {
  const h = await hub(t), p = await h.page(), view = () => h.catalog.view(h.worker)!;
  assert.deepEqual([view().askingSummary, view().settling, view().retrying], [null, false, null]);
  const rt = h.run({ pending: new Map([['q', { requestId: 'q', tool: 'Bash', input: { command: 'npm test' } }]]) });
  assert.deepEqual([view().asking, view().askingSummary], ['Bash', 'Bash approval: npm test']);
  rt.pending.clear(); rt.bgTasks = [{ task_id: 'b1' }];
  h.turn({ uuids: [h.task()], text: 'Started' });
  assert.equal(view().settling, true);
  await waitFor(() => p.heard.some((m) => m.t === 'session' && m.id === h.worker && m.s.settling), 'the page is told by itself');
  rt.bgTasks = []; h.turn({ autonomous: true, uuids: [], text: 'Done' });
  await waitFor(() => p.heard.findLast((m) => m.t === 'session' && m.id === h.worker)?.s.settling === false, 'and of its end');
  h.turn({ uuids: [h.task()], ...BUSY_API });
  await waitFor(() => p.heard.findLast((m) => m.t === 'session' && m.id === h.worker)?.s.retrying?.attempt === 1, 'the retry');
  assert.deepEqual(view().retrying, { attempt: 1, max: 3, nextAt: h.rec()!.nextAt, state: 'waiting', reason: 'API Error: 529 Overloaded' });
});

test('the time shown for a retry is always the outbox\'s: at first, after Retry now, when put off, and after a restart', async (t) => {
  const f = family(); write(f.worker, user(randomUUID(), null, 'Build it')); // reading one that is not there would be news by itself
  let h = await hub(t, f), p = await h.page();
  await h.catalog.refresh(f.worker);
  const same = (what: string) => { const { due } = effectsDb.get('worker_retry', f.worker)!; assert.equal(h.catalog.view(f.worker)!.retrying!.nextAt, due, what); return due; };
  /** The page's last word on it is that time too. */
  const told = async (what: string) => { await waitFor(() => p.heard.findLast((m) => m.t === 'session' && m.id === f.worker)?.s.retrying?.nextAt === effectsDb.get('worker_retry', f.worker)?.due, what); return same(what); };
  h.run({ turn: true }); // so that no try goes out
  h.turn({ uuids: [h.task()], ...BUSY_API });
  const first = await told('at first');
  assert.equal(first, h.rec()!.nextAt);
  assert.equal((await p.ask({ t: 'healthRetry', kind: 'worker_retry', key: f.worker })).status, 'queued');
  await h.quiet();
  const later = await told('put off, as the worker is busy');
  assert.ok(later < first && later !== h.rec()!.nextAt);
  await pause(150); p.heard.length = 0;
  h.now(); await h.quiet(); // the outbox by itself, with no page asking
  assert.ok(await told('put off again') > later);
  h.effects.stop(); // from here on the time asked for stands
  assert.equal(effectsDb.retryNow('worker_retry', f.worker, effectsDb.get('worker_retry', f.worker)!.seq, effectsDb.get('worker_retry', f.worker)!.generation, 1234), true);
  assert.equal(same('asked for now'), 1234);
  effectsDb.retryNow('worker_retry', f.worker, effectsDb.get('worker_retry', f.worker)!.seq, effectsDb.get('worker_retry', f.worker)!.generation, later + 60_000);

  for (const lost of [false, true]) {
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset();
    if (lost) effectsDb.cancel('worker_retry', f.worker);
    h = await hub(t, f); p = await h.page();
    await waitFor(() => p.heard.some((m) => m.t === 'hello'), 'hello');
    assert.equal(p.heard.find((m) => m.t === 'hello').sessions.find((s: any) => s.id === f.worker).retrying.nextAt, same('after a restart'));
    assert.equal(same('kept, or put back for its time'), lost ? h.rec()!.nextAt : later + 60_000);
  }
});

test('Retry now sends a retry that waits, and one being sent is not sent twice', async (t) => {
  const h = await hub(t), p = await h.page(), ask = () => p.ask({ t: 'healthRetry', kind: 'worker_retry', key: h.worker }); let ack = () => {}, writing = false;
  h.engine.onSend = (m) => (m.id === h.worker ? new Promise<void>((done) => { writing = true; ack = done; }) : Promise.resolve());
  h.turn({ uuids: [h.task()], ...BUSY_API });
  assert.equal((await ask()).status, 'queued'); await waitFor(() => writing);
  assert.equal(h.catalog.view(h.worker)!.retrying!.state, 'in_flight');
  assert.deepEqual([(await ask()).status, (await ask()).status], ['running', 'running']);
  ack(); await h.quiet();
  assert.equal((await ask()).status, 'missing'); await h.quiet();
  assert.deepEqual([h.worker_().length, h.rec()!.state], [1, 'in_flight']);
});

test('Cancel: one that waits is called off, one that just went out is stopped as a turn, and one that is over is left alone', async (t) => {
  for (const how of ['waits', 'starting', 'in flight', 'no process', 'refused'] as const) {
    const h = await hub(t), p = await h.page(), cancel = () => p.ask({ t: 'healthCancelRetry', key: h.worker }); let go = () => {}, begun = false;
    h.turn({ uuids: [h.task()], ...BUSY_API });
    if (how === 'starting') { h.engine.starting = (id) => (id === h.worker ? new Promise<void>((done) => { begun = true; go = done; }) : Promise.resolve()); h.now(); await waitFor(() => begun); }
    if (how === 'waits' || how === 'starting') {
      assert.equal((await cancel()).status, 'cancelled', how); go();
      await waitFor(() => h.boss_().length === 1); await h.quiet();
      assert.deepEqual([h.worker_(), h.did], [[], []], how);
    } else {
      h.now(); await waitFor(() => h.rec()?.state === 'in_flight'); await h.quiet();
      if (how !== 'no process') h.run({ turn: true });
      if (how === 'refused') h.engine.halt = async () => { throw new Error('gone'); };
      assert.equal((await cancel()).status, 'stopping', how);
      assert.deepEqual([h.did, h.rec()!.stopping, h.boss_()], [how === 'no process' ? [] : [`interrupt ${h.worker}`], true, []], how);
      h.turn({ uuids: [h.rec()!.attemptUuid], ...BUSY_API }); // broke again under the stop: no other try
      await waitFor(() => h.boss_().length === 1); await h.quiet();
      assert.equal(h.worker_().length, 1);
    }
    assert.match(h.boss_()[0].text, /was stopped\./);
    assert.deepEqual([h.rec(), h.effects.list(), h.catalog.view(h.worker)!.retrying], [null, [], null]);
    // Too late: whatever the worker does by now is not touched.
    const next = h.task(), did = h.did.length;
    assert.equal((await cancel()).status, 'missing');
    assert.deepEqual([crew.dues.stoppingTasks(h.worker), crew.openTasks(h.worker), h.did.length], [[], [next], did]);
    for (const key of [undefined, 7, '', 'w', `${h.worker}x`]) assert.equal((await p.ask({ t: 'healthCancelRetry', key })).error, 'Bad retry');
    await h.server.shutdown(200); h.effects.dispose(); t.mock.timers.reset(); meta.set('crew_due', '[]');
  }
});

test('Cancel for a retry a message took over from asks that turn to stop', async (t) => {
  const h = await hub(t), p = await h.page(), a = h.task(), uuid = randomUUID();
  h.turn({ uuids: [a], ...BUSY_API });
  assert.equal((await p.ask({ t: 'send', id: h.worker, uuid, text: 'Go on' })).ok, true);
  h.run({ turn: true });
  assert.equal(h.rec()!.state, 'handed_off');
  assert.equal((await p.ask({ t: 'healthCancelRetry', key: h.worker })).status, 'stopping');
  assert.deepEqual([h.did, h.rec()!.stopping], [[`interrupt ${h.worker}`], true]);
});

test('Cancel on a waiting retry leaves an unrelated running task unmarked so it can still retry', async (t) => {
  const h = await hub(t), p = await h.page(), a = h.task();
  h.turn({ uuids: [a], ...BUSY_API });
  const b = h.task();
  h.run({ turn: true });
  assert.equal((await p.ask({ t: 'healthCancelRetry', key: h.worker })).status, 'cancelled');
  await waitFor(() => h.boss_().length === 1); await h.quiet();
  assert.match(h.boss_()[0].text, /was stopped\./);
  assert.deepEqual([h.did, crew.openTasks(h.worker), crew.dues.stoppingTasks(h.worker), h.rec()], [[], [b], [], null]);
  // Task B hits a temporary error: because it was never marked stopping, it gets its own automatic retry.
  h.turn({ uuids: [b], error: true, apiErrorStatus: 503, text: 'API Error: 503' });
  assert.deepEqual([h.rec()?.taskUuids, h.rec()?.tries, h.rec()?.state, h.boss_().length], [[b], 1, 'waiting', 1]);
});
