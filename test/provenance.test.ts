// Who wrote a message: what Switchboard puts in a chat (heartbeats, worker tasks, their finish notices) is on
// record by message id before it is sent, and everything that reads a chat goes by that record, never by the words.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-provenance-'));
const policy = path.join(dir, 'policy.mjs');
fs.writeFileSync(policy, `console.log(JSON.stringify({ main: { provider: 'claude', alias: 'opus', effort: 'high' } }))`);
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CLAUDE_DIR: path.join(dir, 'claude'), SB_CWD: dir, SB_POLICY_RESOLVER: policy });
const { origins, prefs, files, meta, progressDb } = await import('../server/db.ts');
const { Conversation, MetaAcc, isHumanUser } = await import('../server/transcript.ts');
const { Catalog } = await import('../server/catalog.ts');
const { startServer } = await import('../server/http.ts');
const { projectDirFor } = await import('../server/config.ts');
const { atomicJson, statePath, readOriginsFromDb } = await import('../server/provider-state.ts');
const { due: judgeable, QUIET } = await import('../server/progress.ts');
const crew = await import('../server/crew.ts');
const search = await import('../server/search.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
const T = () => new Date(Date.UTC(2026, 9, 1, 12, 0, n++)).toISOString();
const user = (uuid: string, parentUuid: string | null, text: string, extra: object = {}) =>
  ({ type: 'user', uuid, parentUuid, isSidechain: false, timestamp: T(), message: { role: 'user', content: text }, origin: { kind: 'human' }, ...extra });
const asst = (uuid: string, parentUuid: string, text: string) =>
  ({ type: 'assistant', uuid, parentUuid, isSidechain: false, timestamp: T(), message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } });
const lines = (entries: object[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
const waitFor = async (fn: () => unknown) => { for (const until = Date.now() + 5000; !fn();) { if (Date.now() > until) throw new Error('Timed out'); await new Promise((r) => setTimeout(r, 10)); } };

test('an origin is recorded once, read back by message id, and never changed', () => {
  assert.equal(origins.put({ uuid: 'full', session_id: 's1', kind: 'worker_result', source_session: 'w1', task_id: 't1', at: 5 }), true);
  assert.deepEqual(origins.get('full'), { kind: 'worker_result', sourceSession: 'w1', taskId: 't1' });
  assert.deepEqual({ ...origins.row('full') }, { uuid: 'full', session_id: 's1', kind: 'worker_result', source_session: 'w1', task_id: 't1', at: 5 });
  assert.equal(origins.put({ uuid: 'bare', session_id: 's1', kind: 'heartbeat' }), true);
  assert.deepEqual(origins.get('bare'), { kind: 'heartbeat' });
  assert.equal(origins.get('nobody'), undefined);
  assert.equal(origins.row('nobody'), undefined);

  assert.equal(origins.put({ uuid: 'full', session_id: 's1', kind: 'worker_result', source_session: 'w1', task_id: 't1', at: 99 }), false, 'a retry changes nothing');
  assert.equal(origins.put({ uuid: 'bare', session_id: 's1', kind: 'heartbeat', source_session: null, task_id: null }), false, 'left out and null are the same');
  assert.equal(origins.row('full')?.at, 5);
  const same = { uuid: 'full', session_id: 's1', kind: 'worker_result' as const, source_session: 'w1', task_id: 't1' };
  for (const other of [{ session_id: 's2' }, { kind: 'heartbeat' as const }, { source_session: 'w2' }, { source_session: null }, { task_id: 't2' }])
    assert.throws(() => origins.put({ ...same, ...other }), /never changed/, JSON.stringify(other));
  assert.throws(() => origins.put({ uuid: 'x', session_id: 's1', kind: 'human' as any }), /Unknown message origin/);
  assert.equal(origins.get('x'), undefined);
  assert.deepEqual(origins.get('full'), { kind: 'worker_result', sourceSession: 'w1', taskId: 't1' });
});

const known = (o: Record<string, any>) => (uuid: string) => o[uuid];

test('a message Switchboard wrote carries its origin; the same words from the owner do not', () => {
  const beat = 'Standing note (not from the owner): heartbeat. Go on.';
  const png = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const originOf = known({ hb: { kind: 'heartbeat' }, pic: { kind: 'worker_result', sourceSession: 'w' }, sent: { kind: 'worker_result', sourceSession: 'w', taskId: 't' }, direct: { kind: 'heartbeat' } });
  const c = new Conversation(originOf);
  for (const e of [
    user('u1', null, 'Start'),
    user('hb', 'u1', beat, { promptSource: 'typed' }),
    user('quote', 'hb', beat),
    { ...user('pic', 'quote', ''), message: { role: 'user', content: [png, { type: 'text', text: '<system-reminder>x</system-reminder>' }] } },
    // Joined a running turn: an attachment with an id of its own, naming the id it was sent under.
    { type: 'attachment', uuid: 'q1', parentUuid: 'pic', timestamp: T(), attachment: { type: 'queued_command', prompt: 'Worker done', commandMode: 'prompt', source_uuid: 'sent' } },
    { type: 'attachment', uuid: 'direct', parentUuid: 'q1', timestamp: T(), attachment: { type: 'queued_command', prompt: 'Beat', commandMode: 'prompt' } },
    { type: 'attachment', uuid: 'q3', parentUuid: 'direct', timestamp: T(), attachment: { type: 'queued_command', prompt: 'also this', commandMode: 'prompt', source_uuid: 'his' } },
  ]) c.consume(e);
  const seen = Object.fromEntries(c.list.map((i) => [i.key, i]));
  assert.deepEqual(seen.hb.origin, { kind: 'heartbeat' });
  assert.equal(seen.hb.src, undefined, 'never "typed"');
  assert.deepEqual([seen.pic.origin?.kind, seen.pic.src, seen.pic.imgs], ['worker_result', undefined, ['pic/0']]);
  assert.deepEqual([seen.q1.origin, seen.q1.src], [{ kind: 'worker_result', sourceSession: 'w', taskId: 't' }, undefined]);
  assert.equal(seen.direct.origin?.kind, 'heartbeat');
  assert.deepEqual([seen.q3.src, 'origin' in seen.q3], ['queued', false]);
  for (const k of ['u1', 'quote']) assert.deepEqual([seen[k].src, 'origin' in seen[k]], ['typed', false], 'the words alone say nothing');
  assert.deepEqual(c.list.filter(isHumanUser).map((i) => i.key), ['u1', 'quote', 'q3']);
});

test('Switchboard\'s messages are activity, never a prompt of the owner\'s', () => {
  const originOf = known({ brief: { kind: 'worker_assignment' }, hb: { kind: 'heartbeat' }, sent: { kind: 'worker_result' } });
  const es = [
    user('brief', null, 'Fix the parser'), user('u1', 'brief', 'First ask'), user('u2', 'u1', 'Second ask'), user('hb', 'u2', 'Beat'),
    { type: 'attachment', uuid: 'q1', parentUuid: 'hb', timestamp: T(), attachment: { type: 'queued_command', prompt: 'Worker done', commandMode: 'prompt', source_uuid: 'sent' } },
  ];
  const acc = new MetaAcc(undefined, null, originOf);
  for (const e of es) acc.consume(e);
  const at = (i: number) => Date.parse(es[i].timestamp);
  assert.deepEqual([acc.m.nPrompts, acc.m.firstPrompt, acc.m.lastPrompt, acc.m.lastUserAt], [2, 'First ask', 'Second ask', at(2)]);
  assert.deepEqual([acc.m.firstAt, acc.m.lastAt], [at(0), at(4)]);
});

test('a branch that carries its parent\'s entries knows who wrote them', () => {
  origins.put({ uuid: 'inherited', session_id: 'parent-chat', kind: 'heartbeat' });
  const branch = new Conversation(origins.get);
  branch.consume(user('inherited', null, 'Beat', { sessionId: 'branch-chat' }));
  assert.deepEqual(branch.list[0].origin, { kind: 'heartbeat' });
});

test('the index names a notice by its origin, puts the owner\'s words first, and reads an unchanged file again when told', async () => {
  const p = path.join(dir, 'indexed.jsonl');
  fs.writeFileSync(p, lines([
    user('n1', null, 'mango mango mango'), user('n2', 'n1', 'mango mango'), user('n3', 'n2', 'mango mango'),
    user('h1', 'n3', 'could you look, among the many other things on the list today, at the mango order'),
    asst('r1', 'h1', 'the order for the shop, which went out on Monday with the rest of it, has a mango in it'),
  ]));
  const kinds = () => search.search('mango').flatMap((s) => s.hits.map((h) => h.k));
  await search.sync(p);
  assert.deepEqual(kinds(), ['user', 'user', 'user'], 'nothing on record yet');
  origins.put({ uuid: 'n1', session_id: 'indexed', kind: 'heartbeat' });
  origins.put({ uuid: 'n2', session_id: 'indexed', kind: 'worker_result' });
  origins.put({ uuid: 'n3', session_id: 'indexed', kind: 'worker_assignment' });
  await search.sync(p);
  assert.deepEqual(kinds(), ['user', 'user', 'user'], 'the file did not change, so it is not read');
  search.invalidate('indexed');
  assert.deepEqual(kinds(), []);
  await search.sync(p);
  const [s] = search.search('mango');
  assert.equal(s.n, 5);
  assert.deepEqual(s.hits.slice(0, 2).map((h) => h.key).sort(), ['h1', 'r1'], 'the owner\'s message and the reply, however often a notice says it');
  assert.ok(['heartbeat', 'worker_result', 'worker_assignment'].includes(s.hits[2].k));

  // Told while a reading is under way: what that reading saw is not kept.
  fs.appendFileSync(p, lines([user('late', 'r1', 'papaya')]));
  const reading = search.sync(p);
  origins.put({ uuid: 'late', session_id: 'indexed', kind: 'heartbeat' });
  search.invalidate('indexed');
  await reading;
  assert.deepEqual(search.search('papaya').flatMap((x) => x.hits.map((h) => h.k)), ['heartbeat']);
});

/** The real catalog, with nothing running and nothing watched: a test hands it each file. */
const realCatalog = () => new Catalog(Object.assign(new EventEmitter(), { rows: [], forSession: () => [] }) as any, Object.assign(new EventEmitter(), { runtimes: new Map() }) as any);
const pendingReads = () => JSON.parse(meta.get('origin_reparse') ?? '[]');

test('at startup the tasks still on record get their origins, and the chats they are in are read again', async () => {
  const worker = randomUUID(), parent = randomUUID(), task = randomUUID();
  crew.dues.add({ worker, parent, uuid: task, at: 7 });
  const { nid } = crew.dues.settle(task, 'Your worker finished.');
  const at = projectDirFor(dir);
  fs.mkdirSync(at, { recursive: true });
  const file = (id: string) => path.join(at, `${id}.jsonl`);
  fs.writeFileSync(file(worker), lines([user(task, null, 'Fix the parser'), asst('wa', task, 'Fixed')]));
  fs.writeFileSync(file(parent), lines([user('ask', null, 'Get it fixed'), asst('pa', 'ask', 'On it'), user(nid!, 'pa', 'Your worker finished.')]));

  const catalog = realCatalog();
  await catalog.update(file(worker)); await catalog.update(file(parent));
  const before = (await catalog.conv(parent))!;
  assert.equal(before.list.at(-1)?.origin, undefined);
  assert.deepEqual([catalog.view(parent)?.nPrompts, catalog.view(parent)?.lastPrompt, catalog.view(worker)?.nPrompts], [2, 'Your worker finished.', 1]);
  files.put(file(parent), parent, 1, 0, 1, {});
  const resets: string[] = [];
  catalog.on('conv', (id, ch) => { if (ch.reset) resets.push(id); });

  await crew.backfillDueOrigins(catalog);
  assert.deepEqual({ ...origins.row(task) }, { uuid: task, session_id: worker, kind: 'worker_assignment', source_session: parent, task_id: task, at: 7 });
  assert.deepEqual({ ...origins.row(nid!) }, { uuid: nid, session_id: parent, kind: 'worker_result', source_session: worker, task_id: task, at: 7 });
  assert.deepEqual(resets, [parent], 'the open conversation is told');
  assert.equal(files.get(file(parent)), undefined, 'the stored reading is gone');
  assert.deepEqual([catalog.view(parent)?.nPrompts, catalog.view(parent)?.lastPrompt, catalog.view(worker)?.nPrompts, catalog.view(worker)?.firstPrompt], [1, 'Get it fixed', 0, '']);
  assert.ok(catalog.view(worker)!.lastAt > 0);
  assert.deepEqual((await catalog.conv(parent))!.list.at(-1)?.origin, { kind: 'worker_result', sourceSession: worker, taskId: task });
  assert.deepEqual((await catalog.snapshot(worker))!.list[0].origin, { kind: 'worker_assignment', sourceSession: parent, taskId: task });

  resets.length = 0;
  await crew.backfillDueOrigins(catalog);
  assert.deepEqual(resets, [], 'a second start changes nothing');
  // One that cannot be recorded, or a chat that cannot be read, stops neither the rest nor the start.
  const odd = randomUUID(), fine = randomUUID();
  origins.put({ uuid: odd, session_id: 'elsewhere', kind: 'heartbeat' });
  crew.dues.add({ worker, parent, uuid: odd, at: 8 }); crew.dues.add({ worker, parent, uuid: fine, at: 9 });
  const quiet = console.error; const said: string[] = []; console.error = (m) => { said.push(String(m)); };
  try { await crew.backfillDueOrigins({ invalidate: async () => { throw new Error('unreadable'); } }); } finally { console.error = quiet; }
  assert.equal(said.length, 2);
  assert.equal(origins.get(fine)?.kind, 'worker_assignment');
  for (const d of crew.dues.list()) crew.dues.remove(d.uuid);
  meta.set('origin_reparse', '[]');
});

test('a branch that inherited a message is read again with its parent, however far down and whatever was stored for it', async () => {
  const parent = randomUUID(), branch = randomUUID(), twig = randomUUID(), other = randomUUID(), worker = randomUUID();
  const nids = [1, 2].map((at) => { const uuid = randomUUID(); crew.dues.add({ worker, parent, uuid, at }); return crew.dues.settle(uuid, `Worker notice ${at}`).nid!; });
  prefs.set(branch, { branch_of: parent, branch_at: 'pc' });
  prefs.set(twig, { branch_of: branch, branch_at: 'pc' });
  prefs.set(parent, { branch_of: twig }); // a loop in hand-edited data
  prefs.set(other, { branch_of: randomUUID() });
  const es = [user(nids[0], null, 'Worker notice 1'), asst('pa', nids[0], 'Noted'), user('ask', 'pa', 'Real ask'), asst('pb', 'ask', 'On it'), user(nids[1], 'pb', 'Worker notice 2'), asst('pc', nids[1], 'All in')];
  const at = projectDirFor(dir);
  fs.mkdirSync(at, { recursive: true });
  const catalog = realCatalog();
  const facts = (id: string) => { const v = catalog.view(id)!; return [v.nPrompts, v.firstPrompt, v.lastPrompt]; };
  for (const id of [parent, branch, twig]) {
    const p = path.join(at, `${id}.jsonl`);
    fs.writeFileSync(p, lines(es));
    // As an earlier run of the hub stored it: read to the end, every message taken for the owner's.
    const stored = new MetaAcc(undefined, prefs.get(id)?.branch_at ?? null);
    for (const e of es) stored.consume(e);
    const { size } = fs.statSync(p);
    files.put(p, id, size, 0, size, stored.m);
    await catalog.update(p);
    assert.deepEqual(facts(id), [3, 'Worker notice 1', 'Worker notice 2'], 'the stored reading, the file being unchanged');
  }
  assert.equal((await catalog.conv(branch))!.list[0].origin, undefined);
  const resets: string[] = [];
  catalog.on('conv', (id, ch) => { if (ch.reset) resets.push(id); });
  const read: string[] = [];
  await crew.backfillDueOrigins({ invalidate: (id) => { read.push(id); return catalog.invalidate(id); } });

  assert.deepEqual(read.sort(), [parent, branch, twig, worker].sort(), 'each once, and no other chat');
  for (const id of [parent, branch, twig]) assert.deepEqual(facts(id), [1, 'Real ask', 'Real ask']);
  assert.deepEqual(resets, [branch]);
  assert.deepEqual((await catalog.conv(branch))!.list.map((i) => i.origin?.kind), ['worker_result', undefined, undefined, undefined, 'worker_result', undefined]);
  assert.deepEqual(pendingReads(), []);
  for (const d of crew.dues.list()) crew.dues.remove(d.uuid);
});

test('a chat not found yet loses its stored reading too, so finding it later reads it afresh', async () => {
  const worker = randomUUID(), task = randomUUID(), at = projectDirFor(dir), p = path.join(at, `${worker}.jsonl`);
  fs.mkdirSync(at, { recursive: true });
  const es = [user(task, null, 'Fix the parser'), asst('fixed', task, 'Fixed')];
  fs.writeFileSync(p, lines(es));
  const stored = new MetaAcc();
  for (const e of es) stored.consume(e);
  assert.equal(stored.m.nPrompts, 1);
  const { size } = fs.statSync(p);
  files.put(p, worker, size, 0, size, stored.m);
  const other = path.join(at, 'other.jsonl');
  files.put(other, 'other', 1, 0, 1, {});
  crew.dues.add({ worker, parent: randomUUID(), uuid: task, at: 1 });

  const catalog = realCatalog();
  await crew.backfillDueOrigins(catalog);
  assert.equal(catalog.view(worker), null, 'not found yet');
  assert.equal(files.get(p), undefined);
  assert.ok(files.get(other), 'no other chat\'s reading is touched');
  assert.deepEqual(pendingReads(), []);

  await catalog.update(p); // found: the same file, unchanged
  const v = catalog.view(worker)!;
  assert.deepEqual([v.nPrompts, v.firstPrompt, v.lastPrompt], [0, '', '']);
  assert.ok(v.lastAt > 0 && v.lastAsstAt > 0);
  crew.dues.remove(task);
});

test('a chat that could not be read again is tried at the next start, even once its task is gone', async () => {
  const worker = randomUUID(), parent = randomUUID(), branch = randomUUID(), task = randomUUID();
  prefs.set(branch, { branch_of: worker, branch_at: 'x' });
  crew.dues.add({ worker, parent, uuid: task, at: 1 });
  const { nid } = crew.dues.settle(task, 'Done');
  const quiet = console.error; console.error = () => {};
  try {
    await crew.backfillDueOrigins({ invalidate: async (id) => {
      assert.ok(origins.get(task) && origins.get(nid!));
      assert.ok(pendingReads().includes(id), 'on record before it is tried');
      if (id !== parent) throw new Error('disk');
    } });
  } finally { console.error = quiet; }
  assert.deepEqual(pendingReads().sort(), [worker, branch].sort(), 'the one that worked is off the list');

  crew.dues.remove(task);
  const read: string[] = [];
  await crew.backfillDueOrigins({ invalidate: async (id) => { read.push(id); } });
  assert.deepEqual(read.sort(), [worker, branch].sort());
  assert.deepEqual(pendingReads(), []);
  await crew.backfillDueOrigins({ invalidate: async () => { assert.fail('nothing left to read'); } });
});

test('a verdict made on the old reading goes with it, the owner\'s Mark done stays, and a worker never shows one', async () => {
  const chat = randomUUID(), worker = randomUUID(), at = projectDirFor(dir);
  fs.mkdirSync(at, { recursive: true });
  prefs.set(worker, { worker_of: chat });
  const catalog = realCatalog();
  for (const id of [chat, worker]) {
    const p = path.join(at, `${id}.jsonl`);
    fs.writeFileSync(p, lines([user(`u-${id}`, null, 'Do it'), asst(`a-${id}`, `u-${id}`, 'Half done')]));
    await catalog.update(p);
    progressDb.put({ session_id: id, judged_at: catalog.view(id)!.lastAt, state: 'stalled', line: 'Left: the rest', at: 1, fails: 0, model: null });
  }
  const last = catalog.view(chat)!.lastAt, now = last + QUIET + 1;
  const due = () => judgeable(catalog.view(chat)!, progressDb.get(chat), null, now);
  assert.deepEqual(catalog.view(chat)!.progress, { state: 'stalled', line: 'Left: the rest' });
  assert.equal(progressDb.get(worker)?.judged_at, catalog.view(worker)!.lastAt);
  assert.equal(catalog.view(worker)!.progress, null, 'one from before workers were left out');
  assert.equal(due(), false);

  prefs.set(chat, { done_at: last + 5 });
  await catalog.invalidate(chat);
  assert.equal(progressDb.get(chat), undefined);
  assert.equal(catalog.view(chat)!.progress, null);
  assert.equal(due(), true, 'read again');
  assert.deepEqual([prefs.get(chat)?.done_at, catalog.view(chat)!.markedDone], [last + 5, true]);
  assert.ok(progressDb.get(worker), 'no other chat\'s verdict is touched');
});

test('over the real server: each message is on record before it goes out, and its id is closed to anyone else', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const catalog = Object.assign(new EventEmitter(), {
    list: () => [], open: () => null, close() {}, conv: async () => null, view: () => ({ status: 'idle', archived: false, title: 'Chat' }),
    ids: () => [], transcriptPath: () => null, touch() {}, addDir() {}, cutFor: () => null, viewing: () => false,
  });
  const sent: { id: string; uuid: string; text: string; row: any }[] = [];
  const engine = Object.assign(new EventEmitter(), {
    rate: null, runtimes: new Map(), lastSlash: [], noteUser() {}, isSettled: () => true,
    send: async (id: string, m: { uuid: string; text: string }) => { sent.push({ id, ...m, row: origins.row(m.uuid) }); }, // the record as it stands when the message goes
  });
  const own = { exclusive: (_id: string, fn: () => Promise<unknown>) => fn() };
  const server = startServer(catalog as any, engine as any, own as any);
  await new Promise<void>((done) => (server.listening ? done() : server.once('listening', () => done())));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const boss = randomUUID();
  prefs.set(boss, { created_by: 'ui', cwd: dir });
  atomicJson(statePath(dir, boss), { provider: 'gemini' });
  engine.runtimes.set(boss, { locked: false, conn: {}, pending: new Map(), bgTasks: [], userCids: new Set(), inFlight: 0, turn: false });
  const origin = `http://127.0.0.1:${port}`;
  const res = await fetch(`${origin}/api/crew`, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ sid: boss, token: crew.crewToken(boss), tool: 'start_worker', args: { who: 'claude', task: 'Fix the parser' } }) });
  const made = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(made));
  const worker = made.result.id;
  const task = sent[0].uuid;
  assert.equal(sent[0].id, worker);
  assert.deepEqual([sent[0].row?.session_id, origins.get(task)], [worker, { kind: 'worker_assignment', sourceSession: boss, taskId: task }]);
  assert.ok(sent[0].row, 'recorded before the send');

  engine.emit('turn', worker, { uuids: [task], text: 'Fixed.' });
  await waitFor(() => sent.length === 2);
  assert.deepEqual([sent[1].id, sent[1].row?.kind, sent[1].row?.source_session, sent[1].row?.task_id], [boss, 'worker_result', worker, task]);

  crew.heartbeats.set(boss, { every_minutes: 5, prompt: 'Next step', hours: 1 }, Date.now() - 6 * 60_000);
  t.mock.timers.tick(30_000);
  await waitFor(() => sent.length === 3);
  assert.deepEqual([sent[2].id, sent[2].row?.kind, sent[2].row?.session_id, sent[2].row?.source_session], [boss, 'heartbeat', boss, null]);
  crew.heartbeats.clear(boss);

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin });
  await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
  let rid = 0;
  const ask = (m: object) => new Promise<any>((done) => {
    const r = ++rid;
    const on = (d: any) => { const x = JSON.parse(String(d)); if (x.t === 'res' && x.rid === r) { ws.off('message', on); done(x); } };
    ws.on('message', on); ws.send(JSON.stringify({ ...m, rid: r }));
  });
  try {
    for (const m of [{ t: 'send', id: boss }, { t: 'send', id: worker }, { t: 'new', id: randomUUID() }]) {
      const r = await ask({ ...m, uuid: sent[2].uuid, text: 'mine' });
      assert.deepEqual([!!r.ok, r.error], [false, 'That message id is reserved.'], JSON.stringify(m));
    }
    assert.equal(sent.length, 3, 'nothing went out');
    const uuid = randomUUID();
    assert.equal((await ask({ t: 'send', id: boss, uuid, text: 'mine' })).ok, true);
    assert.deepEqual([sent[3].uuid, sent[3].row], [uuid, undefined], 'the owner\'s own message has no origin on record');
  } finally { ws.close(); }

  // What a shim reads of all this, while the hub still holds the database open.
  const read = readOriginsFromDb(dir);
  assert.equal(read.available, true);
  assert.deepEqual(read.lookup(task), origins.get(task));
});
