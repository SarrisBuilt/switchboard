// The hub's outbox (server/effects.ts): what it owes a chat is written with the change that calls for it, tried until it is
// there, and never sent twice. Here with the real database, catalog and server; only the sending itself is a stand-in.
import { test, after, afterEach, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-effects-'));
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CLAUDE_DIR: path.join(dir, 'claude'), SB_CWD: dir });
const { tx, afterCommit, onRollback, effectsDb, meta, origins, prefs } = await import('../server/db.ts');
const { Effects, Later, FAILURES_BEFORE_ERROR } = await import('../server/effects.ts');
const { AmbiguousError } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { Conversation } = await import('../server/transcript.ts');
const { startServer } = await import('../server/http.ts');
const { projectDirFor } = await import('../server/config.ts');
const { atomicJson, statePath } = await import('../server/provider-state.ts');
const crew = await import('../server/crew.ts');

const alive = setInterval(() => {}, 1000); // the outbox's own timers never hold a process open
after(() => { clearInterval(alive); fs.rmSync(dir, { recursive: true, force: true }); });
const said: string[] = [];
const real = { error: console.error, log: console.log };
beforeEach(() => {
  said.length = 0;
  console.error = (...a) => { said.push(a.map(String).join(' ')); };
  console.log = (...a) => { said.push(a.map(String).join(' ')); };
  for (const r of effectsDb.list()) effectsDb.cancel(r.kind, r.key);
  meta.set('crew_due', '[]');
  for (const [sid] of crew.heartbeats.entries()) crew.heartbeats.clear(sid);
});
afterEach(() => { Object.assign(console, real); });

const waitFor = async (fn: () => unknown, what = 'it') => { for (const until = Date.now() + 5000; !fn();) { if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms));
/** Something a test holds shut until it says so. */
const gate = () => { let open!: () => void; const shut = new Promise<void>((r) => { open = r; }); return { shut, open }; };
const notice = (over: Partial<Record<'taskId' | 'worker' | 'parent' | 'nid' | 'notice', string>> = {}) => ({ taskId: 't', worker: 'w', parent: 'p', nid: 'n', notice: 'Done', ...over });
const row = (kind: string, key: string) => { const r = effectsDb.get(kind, key); return r && { ...r }; };

// ---------- transactions ----------
test('a transaction inside another is undone alone, and hooks follow what really happened', () => {
  const log: string[] = [];
  const mark = (k: string) => { meta.set(k, 'x'); afterCommit(() => log.push(`commit ${k}`)); onRollback(() => log.push(`rollback ${k}`)); };
  assert.equal(tx(() => {
    mark('a');
    assert.throws(() => tx(() => { mark('b'); tx(() => mark('c')); throw new Error('inner'); }), /inner/);
    assert.deepEqual(log.splice(0), ['rollback c', 'rollback b'], 'what the inner part had released is undone with it, last first');
    tx(() => mark('d'));
    assert.deepEqual(log, [], 'nothing is told before the outermost commit');
    return 7;
  }), 7);
  assert.deepEqual(log.splice(0), ['commit a', 'commit d']);
  assert.deepEqual(['a', 'b', 'c', 'd'].map((k) => meta.get(k)), ['x', undefined, undefined, 'x']);

  assert.throws(() => tx(() => { tx(() => mark('e')); throw new Error('outer'); }), /outer/);
  assert.deepEqual(log.splice(0), ['rollback e'], 'a released part goes with the outer one, and its commit hook never runs');
  assert.equal(meta.get('e'), undefined);

  afterCommit(() => log.push('now'));
  onRollback(() => log.push('never'));
  tx(() => { afterCommit(() => { throw new Error('hook'); }); afterCommit(() => tx(() => mark('f'))); });
  assert.deepEqual(log, ['now', 'commit f'], 'a hook that fails stops neither the next one nor the caller; one may open a transaction');
  assert.ok(said.some((s) => s.includes('hook')));
});

test('a rolled back change leaves the heartbeats in memory, the outbox and the tasks as they were', async () => {
  const hb = crew.heartbeats.set('beat', { every_minutes: 5, prompt: 'one', hours: 1 });
  assert.throws(() => tx(() => { crew.heartbeats.set('beat', { every_minutes: 9, prompt: 'two', hours: 1 }); crew.heartbeats.set('other', { every_minutes: 9, prompt: 'x', hours: 1 }); throw new Error('no'); }), /no/);
  assert.deepEqual(crew.heartbeats.get('beat'), hb);
  assert.equal(crew.heartbeats.get('other'), null);
  assert.throws(() => tx(() => { crew.heartbeats.clear('beat'); throw new Error('no'); }), /no/);
  assert.deepEqual(crew.heartbeats.get('beat'), hb);

  const effects = new Effects(); const ran: string[] = [];
  effects.handle('worker_result', async (_p, key) => { ran.push(key); });
  effects.start();
  crew.dues.add({ worker: 'w', parent: 'p', uuid: 'task', at: 1 });
  assert.throws(() => tx(() => {
    assert.equal(crew.settleWorkerTasks(effects, 'w', ['task'], 'Worker', { text: 'ok' }), 'task');
    assert.deepEqual([crew.dues.list().length, effects.list().length], [0, 1]);
    throw new Error('outer');
  }), /outer/);
  await pause();
  assert.deepEqual([effects.list(), ran], [[], []], 'nothing queued, nothing tried');
  assert.deepEqual(crew.dues.list(), [{ worker: 'w', parent: 'p', uuid: 'task', at: 1 }]);
  assert.equal(crew.settleWorkerTasks(effects, 'another', ['task'], 'Worker', {}), null, 'not that worker\'s task');
  crew.dues.settle('task', 'Already told');
  assert.equal(crew.settleWorkerTasks(effects, 'w', ['task'], 'Worker', {}), null, 'has its notice already');
  assert.equal(crew.dues.list().length, 1);
  effects.stop();
});

test('postpone and advance change only the heartbeat they were made for', () => {
  const t0 = Date.now(), min = 60_000;
  const { rev } = crew.heartbeats.set('s', { every_minutes: 5, prompt: 'go', hours: 1 }, t0);
  assert.ok(rev);
  assert.equal(crew.heartbeats.postpone('s', rev, t0 + min), true);
  assert.equal(crew.heartbeats.get('s')!.next, t0 + 6 * min);
  assert.equal(crew.heartbeats.postpone('s', rev, t0), true);
  assert.equal(crew.heartbeats.get('s')!.next, t0 + 6 * min, 'never earlier');
  assert.equal(crew.heartbeats.advance('s', rev, t0 + 20 * min), true);
  assert.equal(JSON.parse(meta.get('heartbeats')!).s.next, t0 + 20 * min, 'on record');
  assert.deepEqual([crew.heartbeats.postpone('s', 'old', t0 + 60 * min), crew.heartbeats.advance('s', '', 1), crew.heartbeats.postpone('gone', '', 1)], [false, false, false]);
  assert.equal(crew.heartbeats.get('s')!.next, t0 + 20 * min);
});

// ---------- the dispatcher ----------
test('an attempt that ends after its row changed never touches the new one', async () => {
  let clock = 1000;
  const effects = new Effects(() => clock); const ran: string[] = [];
  const holds = [gate(), gate(), gate()]; let n = 0;
  effects.handle('worker_result', async (p) => { ran.push(p.notice); const i = n++; await holds[i]?.shut; if (i === 1) throw new Error('old failure'); });
  effects.start();
  effects.enqueue('worker_result', 'k', notice({ notice: 'one' }));
  const first = row('worker_result', 'k')!;
  assert.deepEqual([first.generation, first.attempts, first.since], [0, 0, 1000]);
  await waitFor(() => ran.length === 1);
  clock = 2000;
  effects.enqueue('worker_result', 'k', notice({ notice: 'two' }));
  assert.deepEqual(row('worker_result', 'k'), { ...first, payload: JSON.stringify(notice({ notice: 'two' })), generation: 1, due: 2000 }, 'its place and age stay');
  await pause();
  assert.deepEqual(ran, ['one'], 'never two attempts on one key at once');
  holds[0].open();
  await waitFor(() => ran.length === 2);
  assert.equal(row('worker_result', 'k')!.generation, 1, 'the old success did not cross off the new payload');

  // Cancelled and owed anew while the second runs: another row, whatever its key.
  assert.equal(effects.cancel('worker_result', 'k'), true);
  effects.enqueue('worker_result', 'k', notice({ notice: 'three' }));
  const third = row('worker_result', 'k')!;
  assert.ok(third.seq > first.seq && third.generation === 0);
  holds[1].open();
  await waitFor(() => ran.length === 3);
  assert.deepEqual(row('worker_result', 'k'), third, 'the old failure is not counted against it');
  holds[2].open();
  await effects.idle();
  assert.deepEqual([ran, effects.pending('worker_result')], [['one', 'two', 'three'], false]);
  effects.stop();
});

test('cancelled in the same breath, nothing is tried', async () => {
  const effects = new Effects(); let ran = 0;
  effects.handle('heartbeat', async () => { ran++; });
  effects.start();
  effects.enqueue('heartbeat', 's', { sid: 's', uuid: 'u', text: 't', every: 5, until: 1, rev: 'r' });
  effects.cancel('heartbeat', 's');
  await effects.idle(); await pause();
  assert.equal(ran, 0);
  effects.stop();
});

test('"later" is no failure; failures wait longer each time, show in health after three, and recover', async () => {
  let clock = 0, how: Error | null = new Later('busy'), ran = 0;
  const effects = new Effects(() => clock);
  effects.handle('worker_result', async () => { ran++; if (how) throw how; }, { retry: [100, 500] });
  effects.start();
  effects.enqueue('worker_result', 'k', notice());
  const again = async () => { clock = row('worker_result', 'k')!.due; effects.kick(); await effects.idle(); };
  await effects.idle();
  for (let i = 1; i <= 5; i++) { assert.deepEqual([ran, row('worker_result', 'k')!.attempts, row('worker_result', 'k')!.due], [i, 0, clock + 100]); await again(); }
  assert.deepEqual(effects.health().worker_result, { state: 'ready', waiting: 1, since: 0, maxAttempts: 0, lastError: '' });

  how = new Error('down');
  const waits: number[] = [];
  for (let i = 0; i < 5; i++) {
    await again(); waits.push(row('worker_result', 'k')!.due - clock);
    assert.equal(effects.health().worker_result.state, i + 1 >= FAILURES_BEFORE_ERROR ? 'error' : 'ready');
  }
  assert.deepEqual(waits, [100, 200, 400, 500, 500]);
  assert.deepEqual(effects.health().worker_result, { state: 'error', waiting: 1, since: 0, maxAttempts: 5, lastError: 'down' });
  assert.equal(said.filter((s) => s.includes('keeps failing')).length, 1, 'said once');
  how = null;
  await again();
  assert.deepEqual(effects.health().worker_result, { state: 'ready', waiting: 0, since: null, maxAttempts: 0, lastError: '' });
  assert.equal(said.filter((s) => s.includes('works again')).length, 1);
  effects.stop();
});

test('the timer wakes for the next retry, also while another attempt hangs, and an unreadable payload only fails itself', async () => {
  const effects = new Effects(); const ran: string[] = []; const hang = gate();
  effects.handle('worker_result', async (p) => { ran.push(p.parent); if (p.parent === 'stuck') await hang.shut; else if (ran.filter((x) => x === p.parent).length < 3) throw new Error('not yet'); },
    { retry: [10, 40], group: (p) => p.parent });
  effectsDb.upsert('worker_result', 'broken', '{', 1, 0, 0);
  effects.start();
  effects.enqueue('worker_result', 'a', notice({ parent: 'stuck' }));
  effects.enqueue('worker_result', 'b', notice({ parent: 'fine' }));
  await waitFor(() => ran.filter((x) => x === 'fine').length === 3 && !effects.pending('worker_result', 'b'), 'the retries');
  assert.ok(row('worker_result', 'broken')!.attempts > 0);
  effects.cancel('worker_result', 'broken');
  hang.open(); await effects.idle();
  await pause();
  assert.equal((effects as any).timer, null, 'nothing left to wake for');
});

test('one chat that hangs holds up only its own notices, however many wait', async () => {
  const effects = new Effects(); const ran: string[] = []; const hang = gate(); let now = 0, most = 0;
  effects.handle('worker_result', async (p, key) => { ran.push(key); most = Math.max(most, ++now); if (p.parent === 'A') await hang.shut; else await pause(5); now--; }, { limit: () => 2, group: (p) => p.parent });
  tx(() => { for (let i = 0; i < 6; i++) effects.enqueue('worker_result', `a${i}`, notice({ parent: 'A' })); for (let i = 0; i < 3; i++) effects.enqueue('worker_result', `b${i}`, notice({ parent: `B${i}` })); });
  await pause();
  assert.deepEqual(ran, [], 'not started yet');
  effects.start();
  await waitFor(() => ran.length === 4 && now === 1);
  assert.deepEqual(ran, ['a0', 'b0', 'b1', 'b2']);
  hang.open();
  await waitFor(() => !effects.pending('worker_result'));
  assert.deepEqual([ran.slice(4), most], [['a1', 'a2', 'a3', 'a4', 'a5'], 2]);
  effects.stop();
});

test('stopping: work that gets done is crossed off, a failure counts for nothing, and what ends too late changes nothing', async () => {
  const run = async (ends: 'well' | 'badly' | 'late') => {
    const effects = new Effects(); const hold = gate(); let started = false, ended = false;
    effects.handle('worker_result', async () => { started = true; await hold.shut; ended = true; if (ends === 'badly') throw new Error('cut off'); });
    effects.start();
    effects.enqueue('worker_result', ends, notice());
    await waitFor(() => started);
    const before = row('worker_result', ends);
    const drained = effects.drain(ends === 'late' ? 20 : 2000);
    effects.enqueue('worker_result', `${ends}-new`, notice());
    if (ends === 'late') assert.equal(await drained, false);
    hold.open();
    if (ends !== 'late') assert.equal(await drained, true);
    await waitFor(() => ended); await pause();
    assert.equal(row('worker_result', `${ends}-new`)?.attempts, 0, 'nothing new is started');
    assert.equal((effects as any).timer, null);
    return { before, after: row('worker_result', ends) };
  };
  assert.equal((await run('well')).after, undefined);
  for (const how of ['badly', 'late'] as const) { const r = await run(how); assert.deepEqual(r.after, r.before, how); }

  const next = new Effects(); const keys: string[] = [];
  next.handle('worker_result', async (_p, key) => { keys.push(key); });
  next.start();
  await waitFor(() => !next.pending('worker_result'));
  assert.deepEqual(keys.sort(), ['badly', 'badly-new', 'late', 'late-new', 'well-new'], 'all of it at once at the next start');
  next.stop();
});

// ---------- the worker's answer, read from its transcript ----------
let n = 0;
const T = () => new Date(Date.UTC(2026, 9, 1, 12, 0, n++)).toISOString();
const user = (uuid: string, parentUuid: string | null, text: string) => ({ type: 'user', uuid, parentUuid, timestamp: T(), message: { role: 'user', content: text } });
const asst = (uuid: string, parentUuid: string, ...content: (string | object)[]) =>
  ({ type: 'assistant', uuid, parentUuid, timestamp: T(), message: { id: `m-${uuid}`, role: 'assistant', content: content.map((c) => (typeof c === 'string' ? { type: 'text', text: c } : c)) } });
const joined = (uuid: string, parentUuid: string, sentAs: string, text: string) =>
  ({ type: 'attachment', uuid, parentUuid, timestamp: T(), attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: sentAs, prompt: [{ type: 'text', text }] } });
const tool = { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } };

test('a missed answer is read from its own turn only', () => {
  const conv = (es: object[]) => { const c = new Conversation(); for (const e of es) c.consume(e); return c; };
  const es = [user('old', null, 'Earlier'), asst('r0', 'old', 'Earlier answer'), user('t1', 'r0', 'Task 1'), asst('r1', 't1', 'First', tool), asst('r2', 'r1', 'Second'), user('t2', 'r2', 'Task 2')];
  const open = new Set(['t1', 't2', 'missing']);
  assert.deepEqual(crew.recoverWorkerReply(conv(es), 't1', open), { uuids: ['t1'], text: 'First\n\nSecond' });
  assert.equal(crew.recoverWorkerReply(conv(es), 't2', open), null, 'not answered yet');
  assert.equal(crew.recoverWorkerReply(conv(es), 'missing', open), null, 'not in the transcript: never an earlier turn\'s words');
  const more = conv([...es, asst('r3', 't2', 'Answer 2')]);
  assert.deepEqual(crew.recoverWorkerReply(more, 't1', open)!.text, 'First\n\nSecond');
  assert.deepEqual(crew.recoverWorkerReply(more, 't2', open), { uuids: ['t2'], text: 'Answer 2' });

  // Two that one turn took together, the second written under an id of its own.
  const folded = conv([user('t1', null, 'Task 1'), joined('own', 't1', 't2', 'Task 2'), asst('r', 'own', 'Both')]);
  assert.deepEqual(crew.recoverWorkerReply(folded, 't1', open), { uuids: ['t1', 't2'], text: 'Both' });
  assert.deepEqual(crew.recoverWorkerReply(folded, 't2', open), { uuids: ['t1', 't2'], text: 'Both' }, 'asked for the one that joined, the turn is still read from its start');
  assert.deepEqual(crew.recoverWorkerReply(folded, 't1', new Set(['t1'])), { uuids: ['t1'], text: 'Both' }, 'one that joined is part of the turn, open task or not');
  assert.equal(crew.recoverWorkerReply(conv([user('t1', null, 'Task 1'), user('his', 't1', 'Stop that'), asst('r', 'his', 'Ok')]), 't1', open), null, 'a message that is no open task begins another turn');
  assert.deepEqual(crew.recoverWorkerReply(conv([user('t1', null, 'Task 1'), user('t2', 't1', 'Task 2'), asst('r', 't2', 'Both')]), 't2', open), { uuids: ['t1', 't2'], text: 'Both' });
  assert.deepEqual(crew.recoverWorkerReply(conv([user('t1', null, 'x'), asst('r', 't1', tool)]), 't1', open), { uuids: ['t1'], text: '' }, 'work without words');

  // How it ended is the last thing that happened in it.
  const failed = (parent: string) => ({ type: 'system', subtype: 'api_error', uuid: `e-${parent}`, parentUuid: parent, content: 'API down', timestamp: T() });
  const halt = (parent: string) => user(`i-${parent}`, parent, '[Request interrupted by user]');
  const after = (...es: object[]) => crew.recoverWorkerReply(conv([user('t1', null, 'x'), ...es]), 't1', open);
  assert.deepEqual(after(failed('t1')), { uuids: ['t1'], text: 'API down', error: true });
  assert.deepEqual(after(asst('r', 't1', 'Half'), failed('r')), { uuids: ['t1'], text: 'Half', error: true });
  assert.deepEqual(after(failed('t1'), asst('r', 't1', 'Done after all')), { uuids: ['t1'], text: 'Done after all' });
  assert.deepEqual(after(halt('t1')), { uuids: ['t1'], text: '', stopped: true });
  assert.deepEqual(after(asst('r', 't1', 'Half', tool), halt('r')), { uuids: ['t1'], text: 'Half', stopped: true });
  assert.deepEqual(after(halt('t1'), user('t2', 'i-t1', 'Task 2'), asst('r', 't2', 'Second')), { uuids: ['t1'], text: '', stopped: true }, 'a stopped turn is over: the next task has its own');
});

// ---------- over the real server ----------
const chatDir = projectDirFor(dir);
fs.mkdirSync(chatDir, { recursive: true });
const fileOf = (id: string) => path.join(chatDir, `${id}.jsonl`);
const write = (id: string, ...es: object[]) => fs.appendFileSync(fileOf(id), es.map((e) => `${JSON.stringify(e)}\n`).join(''));
type Sent = { id: string; uuid: string; text: string };

/** A hub with a chat Gemini runs and a worker of it. `free`: the per-chat gate lets everyone through at once, so a race it normally prevents can happen. */
async function hub(t: TestContext, { free = false, clock }: { free?: boolean; clock?: () => number } = {}) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const boss = randomUUID(), worker = randomUUID();
  prefs.set(boss, { created_by: 'ui', cwd: dir });
  prefs.set(worker, { created_by: 'ui', cwd: dir, worker_of: boss, name: 'Coder' });
  atomicJson(statePath(dir, boss), { provider: 'gemini' });
  const registry = Object.assign(new EventEmitter(), { rows: [], forSession: () => [], holders: () => [] }) as any;
  const sent: Sent[] = [];
  const engine = Object.assign(new EventEmitter(), {
    rate: null, runtimes: new Map<string, any>(), lastSlash: [], noteUser() {}, isSettled: () => true,
    onSend: async (_m: Sent): Promise<void> => {},
    async send(id: string, m: { uuid: string; text: string }) { const x = { id, uuid: m.uuid, text: m.text }; sent.push(x); await engine.onSend(x); },
  });
  const catalog = new Catalog(registry, engine as any);
  const own = free ? { exclusive: (_id: string, fn: () => Promise<unknown>) => fn() } : new Ownership(registry, engine as any);
  const effects = new Effects(clock);
  const server = startServer(catalog, engine as any, own as any, effects);
  await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
  t.after(() => server.shutdown(200));
  const origin = `http://127.0.0.1:${port}`;
  const call = async (tool_: string, args: object = {}) => {
    const r = await fetch(`${origin}/api/crew`, { method: 'POST', headers: { origin, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ sid: boss, token: crew.crewToken(boss), tool: tool_, args }) });
    assert.equal(r.status, 200);
    return (await r.json() as any).result;
  };
  /** Holds the next reading of a chat's file until opened. */
  const holdRefresh = (id: string) => {
    const g = gate(), refresh = catalog.refresh.bind(catalog); let entered = false;
    catalog.refresh = async (x) => { if (x === id && !entered) { entered = true; await g.shut; } return refresh(x); };
    return { open: g.open, entered: () => waitFor(() => entered, 'the reading') };
  };
  const busy = (id: string) => engine.runtimes.set(id, { id, state: 'running', pid: null, provider: 'claude', pending: new Map(), turn: true, inFlight: 1, bgTasks: [], permissionMode: '', effort: null, model: '' });
  /** A task the worker has, as start_worker leaves it. */
  const task = () => { const uuid = randomUUID(); crew.dues.add({ worker, parent: boss, uuid, at: Date.now() }); return uuid; };
  return { boss, worker, sent, engine, catalog, effects, server, call, holdRefresh, busy, task, origin, tick: () => t.mock.timers.tick(30_000) };
}

for (const how of ['a transcript that did not exist yet', 'a running turn it joined'] as const) {
  test(`a notice whose sending ended uncertain, but which landed in ${how}, is not sent again`, async (t) => {
    let clock = Date.now();
    const h = await hub(t, { clock: () => clock });
    if (how.startsWith('a running')) { write(h.boss, user('ask', null, 'Get it done'), asst('on', 'ask', 'On it')); await h.catalog.conv(h.boss); }
    else assert.equal(h.catalog.transcriptPath(h.boss), null);
    h.engine.onSend = async (m) => {
      write(m.id, how.startsWith('a running') ? joined(randomUUID(), 'on', m.uuid, m.text) : user(m.uuid, null, m.text));
      throw new AmbiguousError('Delivery not confirmed.');
    };
    const uuid = h.task();
    h.engine.emit('turn', h.worker, { uuids: [uuid], text: 'Fixed.' });
    assert.deepEqual([crew.dues.list(), h.effects.pending('worker_result', uuid)], [[], true], 'closed and owed in one step');
    await waitFor(() => row('worker_result', uuid)?.attempts === 1);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /your worker "Coder" .* finished its turn\.[\s\S]*Fixed\.$/);
    clock += 2000; h.effects.kick();
    await waitFor(() => !h.effects.pending('worker_result'));
    assert.equal(h.sent.length, 1);
    assert.equal((await h.catalog.conv(h.boss))!.list.at(-1)?.origin?.kind, 'worker_result');
  });
}

test('a notice that did not arrive goes again under the same id; an archived parent is told nothing', async (t) => {
  let clock = Date.now();
  const h = await hub(t, { clock: () => clock });
  h.engine.onSend = async () => { if (h.sent.length === 1) throw new AmbiguousError('Dropped.'); };
  const one = h.task();
  h.engine.emit('turn', h.worker, { uuids: [one], text: 'Fixed.' });
  await waitFor(() => row('worker_result', one)?.attempts === 1);
  clock += 2000; h.effects.kick();
  await waitFor(() => !h.effects.pending('worker_result'));
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent[0], h.sent[1]);
  prefs.set(h.boss, { archived: 1 });
  h.engine.emit('turn', h.worker, { uuids: [h.task()], text: 'More.' });
  await waitFor(() => !h.effects.pending('worker_result'));
  assert.equal(h.sent.length, 2);
});

test('a finish the hub missed is reported with the worker\'s words, once for tasks answered together', async (t) => {
  const h = await hub(t);
  const a = h.task(), b = h.task(), c = h.task();
  write(h.worker, user(a, null, 'A'), joined('x1', a, b, 'B'), asst('r1', 'x1', 'Both done'), user(c, 'r1', 'C'));
  h.tick();
  await waitFor(() => h.sent.length === 1 && !h.effects.pending('worker_result'));
  assert.match(h.sent[0].text, /Both done$/);
  assert.deepEqual(crew.dues.list().map((d) => d.uuid), [c], 'the one not answered yet stays');
  assert.deepEqual(origins.get(h.sent[0].uuid), { kind: 'worker_result', sourceSession: h.worker, taskId: a });
});

test('a task that joined a running turn is reported with it, in one notice, and the next turn in its own', async (t) => {
  const h = await hub(t);
  const a = h.task(), b = h.task(), c = h.task();
  write(h.worker, user(a, null, 'A'), asst('p', a, 'Progress'), joined('own-b', 'p', b, 'B'), asst('f', 'own-b', 'Final for A and B'), user(c, 'f', 'C'), asst('rc', c, 'Answer C'));
  h.tick();
  await waitFor(() => h.sent.length === 2 && !h.effects.pending('worker_result'));
  assert.match(h.sent[0].text, /finished its turn\.[\s\S]*\n\nProgress\n\nFinal for A and B$/);
  assert.match(h.sent[1].text, /\n\nAnswer C$/);
  assert.deepEqual(h.sent.map((s) => origins.get(s.uuid)?.taskId), [a, c]);
  assert.deepEqual(crew.dues.list(), []);
});

test('a missed turn that broke or was stopped is reported as that, and its task is closed', async (t) => {
  const h = await hub(t);
  const a = h.task();
  write(h.worker, user(a, null, 'A'), { type: 'system', subtype: 'api_error', uuid: 'err', parentUuid: a, content: 'API down', timestamp: T() });
  h.tick();
  await waitFor(() => h.sent.length === 1 && !h.effects.pending('worker_result'));
  assert.match(h.sent[0].text, /ended its turn with an error\.[\s\S]*\n\nAPI down$/);
  const b = h.task();
  write(h.worker, user(b, 'err', 'B'), user('halt', b, '[Request interrupted by user]'));
  h.tick();
  await waitFor(() => h.sent.length === 2 && !h.effects.pending('worker_result'));
  assert.match(h.sent[1].text, /was stopped\./);
  assert.deepEqual(crew.dues.list(), []);
});

test('the live end of a turn wins from the timer reading the same transcript: one notice', async (t) => {
  const h = await hub(t);
  const uuid = h.task();
  write(h.worker, user(uuid, null, 'Do it'), asst('r1', uuid, 'From the transcript'));
  const hold = h.holdRefresh(h.worker);
  let read = 0; const snapshot = h.catalog.snapshot.bind(h.catalog);
  h.catalog.snapshot = async (id) => { try { return await snapshot(id); } finally { read++; } };
  h.tick();
  await hold.entered();
  h.engine.emit('turn', h.worker, { uuids: [uuid], text: 'Live' });
  await waitFor(() => h.sent.length === 1 && !h.effects.pending('worker_result'));
  hold.open();
  await waitFor(() => read === 1); await pause();
  assert.deepEqual([h.sent.length, h.effects.list(), crew.dues.list()], [1, [], []]);
  assert.match(h.sent[0].text, /Live$/);
  h.engine.emit('turn', h.worker, { uuids: [uuid], text: 'Again' });
  await pause();
  assert.equal(h.sent.length, 1);
});

const beatNow = (sid: string, prompt = 'Next step') => crew.heartbeats.set(sid, { every_minutes: 5, prompt, hours: 1 }, Date.now() - 6 * 60_000);

test('a beat that failed goes again under the same id, and waits without a mark while the chat is busy', async (t) => {
  let clock = Date.now();
  const h = await hub(t, { clock: () => clock });
  h.engine.onSend = async () => { if (h.sent.length === 1) throw new Error('No process'); };
  const { rev } = beatNow(h.boss);
  h.tick();
  await waitFor(() => row('heartbeat', h.boss)?.attempts === 1);
  assert.ok(crew.heartbeats.get(h.boss)!.next > Date.now(), 'the next one is already set');
  h.busy(h.boss);
  for (let i = 0; i < 4; i++) { clock += 5000; h.effects.kick(); await h.effects.idle(); }
  assert.deepEqual([h.sent.length, row('heartbeat', h.boss)!.attempts, h.effects.health().heartbeat.state], [1, 1, 'ready']);
  h.engine.runtimes.clear();
  clock += 5000; h.effects.kick();
  await waitFor(() => !h.effects.pending('heartbeat'));
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent[0], h.sent[1]);
  assert.equal(crew.heartbeats.get(h.boss)!.rev, rev);
  h.tick(); await pause();
  assert.equal(h.sent.length, 2, 'not due again yet');
});

for (const change of ['clear_heartbeat', 'set_heartbeat'] as const) for (const landed of [false, true]) {
  test(`${change} while a beat ${landed ? 'that had already arrived ' : ''}is on its way: the old beat is not sent and changes nothing`, async (t) => {
    const h = await hub(t, { free: true });
    beatNow(h.boss);
    const hold = h.holdRefresh(h.boss);
    h.tick();
    await hold.entered();
    const { uuid } = JSON.parse(row('heartbeat', h.boss)!.payload);
    if (landed) write(h.boss, user(uuid, null, 'Beat'));
    const r = await h.call(change, { every_minutes: 30, hours: 2, prompt: 'New work' });
    assert.equal(h.effects.pending('heartbeat'), false);
    if (change === 'clear_heartbeat') assert.equal(r.was_set, true);
    else { assert.equal(r.every_minutes, 30); assert.equal(crew.heartbeats.get(h.boss)!.prompt, 'New work'); }
    const now = structuredClone(crew.heartbeats.get(h.boss));
    hold.open();
    await h.effects.idle();
    assert.deepEqual(h.sent, []);
    assert.deepEqual(crew.heartbeats.get(h.boss), now);
  });
}

test('a beat that arrived although its sending ended uncertain is not sent again, and the next one counts from it', async (t) => {
  let clock = Date.now();
  const h = await hub(t, { clock: () => clock });
  h.engine.onSend = async (m) => { write(m.id, user(m.uuid, null, m.text)); throw new AmbiguousError('Not confirmed.'); };
  const { rev } = beatNow(h.boss);
  h.tick();
  await waitFor(() => row('heartbeat', h.boss)?.attempts === 1);
  crew.heartbeats.advance(h.boss, rev!, 1);
  clock += 5000; h.effects.kick();
  await waitFor(() => !h.effects.pending('heartbeat'));
  assert.equal(h.sent.length, 1);
  assert.ok(crew.heartbeats.get(h.boss)!.next >= Date.now() + 4 * 60_000);
});

test('a heartbeat that ran out, or whose chat was archived, ends with the beat it still owed', async (t) => {
  const h = await hub(t);
  const beat = (sid: string) => h.effects.enqueue('heartbeat', sid, { sid, uuid: randomUUID(), text: 'x', every: 5, until: 0, rev: 'gone' });
  h.effects.stop(); // so the owed beats stay put until the timer ends them
  crew.heartbeats.set(h.boss, { every_minutes: 5, prompt: 'x', hours: 1 }, Date.now() - 2 * 3600_000);
  crew.heartbeats.set(h.worker, { every_minutes: 5, prompt: 'x', hours: 1 });
  prefs.set(h.worker, { archived: 1 });
  beat(h.boss); beat(h.worker);
  h.tick();
  await waitFor(() => !crew.heartbeats.entries().length);
  assert.deepEqual([h.effects.list(), h.sent], [[], []]);
});

test('notices left in the old record are moved to the outbox at the start and delivered under their own ids', async (t) => {
  const parent = randomUUID(), archived = randomUUID(), worker = randomUUID(), open = randomUUID();
  const [one, two, three] = [randomUUID(), randomUUID(), randomUUID()];
  prefs.set(parent, { created_by: 'ui', cwd: dir }); prefs.set(archived, { archived: 1 }); prefs.set(worker, { created_by: 'ui', cwd: dir });
  for (const [uuid, p] of [[one, parent], [two, archived], [three, randomUUID()], [open, parent]]) crew.dues.add({ worker, parent: p, uuid, at: 5 });
  const nid = crew.dues.settle(one, 'Old notice').nid!;
  crew.dues.settle(two, 'For nobody'); crew.dues.settle(three, 'For nobody');
  const h = await hub(t);
  await waitFor(() => h.sent.length === 1 && !h.effects.pending('worker_result'));
  assert.deepEqual(h.sent, [{ id: parent, uuid: nid, text: 'Old notice' }]);
  assert.deepEqual({ ...origins.row(nid) }, { uuid: nid, session_id: parent, kind: 'worker_result', source_session: worker, task_id: one, at: 5 });
  assert.deepEqual(crew.dues.list().map((d) => d.uuid), [open]);
  assert.equal(crew.migrateSettledDues(h.effects), 0);
});

const page = async (origin: string) => {
  const ws = new WebSocket(`${origin.replace('http', 'ws')}/ws`, { origin });
  const gone = new Promise<number>((done) => ws.once('close', (code) => done(code)));
  await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
  return { ws, gone };
};

test('shutdown: what is under way finishes, nothing new begins, and the server is closed when it returns', async (t) => {
  const h = await hub(t);
  const hold = gate(); h.engine.onSend = () => hold.shut;
  const { gone } = await page(h.origin);
  h.engine.emit('turn', h.worker, { uuids: [h.task()], text: 'Fixed.' });
  await waitFor(() => h.sent.length === 1);
  const open = h.task();
  write(h.worker, user(open, null, 'More'), asst('r', open, 'Done too'));
  beatNow(h.boss);
  let over = false;
  const down = h.server.shutdown(3000); void down.then(() => { over = true; });
  assert.equal(h.server.shutdown(1), down, 'asked twice, done once');
  h.engine.emit('turn', h.worker, { uuids: [open], text: 'Late' });
  h.tick();
  assert.equal(await gone, 1001);
  await pause();
  assert.equal(over, false, 'it waits for the delivery');
  assert.deepEqual([crew.dues.list().map((d) => d.uuid), h.effects.list('heartbeat')], [[open], []], 'the timer and the turn left everything for the next start');
  hold.open();
  await down;
  assert.deepEqual([h.server.listening, h.effects.list(), h.sent.length], [false, [], 1]);
  await assert.rejects(fetch(h.origin));
});

test('shutdown that runs out of time: the row stays as it was, also when the attempt ends well afterwards', async (t) => {
  const h = await hub(t);
  const hold = gate(); let ended = false;
  h.engine.onSend = async () => { await hold.shut; ended = true; };
  // A page that never answers the goodbye, as a phone asleep: it cannot hold the shutdown up.
  const { ws } = await page(h.origin); (ws as any)._socket.pause();
  const uuid = h.task();
  h.engine.emit('turn', h.worker, { uuids: [uuid], text: 'Fixed.' });
  await waitFor(() => h.sent.length === 1);
  const before = row('worker_result', uuid)!;
  const t0 = Date.now();
  await h.server.shutdown(100);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(h.server.listening, false);
  assert.deepEqual(row('worker_result', uuid), before);
  hold.open();
  await waitFor(() => ended); await pause();
  assert.deepEqual(row('worker_result', uuid), before);
  ws.terminate();
});
