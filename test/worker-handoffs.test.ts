// What a boss is told of its workers: a question one waits on, a finish that waits for background tasks, a reply that was
// cut, and where each stands. The settler runs on a fake clock; the rest over the real server, with a stand-in engine.
import { test, after, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-handoffs-'));
// Set before the server modules load: they read the environment once.
Object.assign(process.env, { SB_DATA: dir, SB_RUN: path.join(dir, 'run'), SB_PORT: String(port), SB_ROUTER_CMD: '', SB_CLAUDE_DIR: path.join(dir, 'claude'), SB_CWD: dir });
const { tx, effectsDb, meta, origins, prefs } = await import('../server/db.ts');
const { Effects } = await import('../server/effects.ts');
const { Engine, UserError, validId } = await import('../server/engine.ts');
const { Catalog } = await import('../server/catalog.ts');
const { Ownership } = await import('../server/ownership.ts');
const { startServer } = await import('../server/http.ts');
const { projectDirFor } = await import('../server/config.ts');
const { atomicJson, statePath } = await import('../server/provider-state.ts');
const { Conversation } = await import('../server/transcript.ts');
const crew = await import('../server/crew.ts');

const alive = setInterval(() => {}, 1000); // no timer under test holds a process open
after(() => { clearInterval(alive); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  for (const r of effectsDb.list()) effectsDb.cancel(r.kind, r.key);
  meta.set('crew_due', '[]'); meta.set('crew_settle', '{}');
});
const waitFor = async (fn: () => unknown, what = 'it') => { for (const until = Date.now() + 5000; !fn();) { if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const DASH = /[\u2013\u2014]/;

// ---------- the texts ----------
test('a clipped text never passes its limit, and says what was kept', () => {
  for (const total of [5, 6, 99, 100, 101, 1000, 1001, 5000]) for (const hint of ['', 'Full transcript: /a/b.jsonl']) for (let limit = 0; limit <= 1100; limit += limit < 130 ? 1 : 97) {
    const text = 'x'.repeat(total), r = crew.clipWorkerText(`  ${text}\n`, limit, hint);
    assert.ok(r.text.length <= limit, `${total} in ${limit}: ${r.text.length}`);
    assert.deepEqual([r.total, r.truncated], [total, total > limit]);
    const said = r.text.match(/^(x+)\n\n\[Truncated: showing (\d+) of (\d+) chars\.(.*)\]$/);
    if (said) assert.deepEqual([said[1].length, Number(said[3]), said[4].trim()], [Number(said[2]), total, hint]);
    else assert.equal(r.text, text.slice(0, limit), 'whole, or too little room for the mark');
  }
  assert.ok(crew.clipWorkerText('x'.repeat(7000), 6000).text.length >= 5998, 'the room is used');
  assert.deepEqual(crew.clipWorkerText('', 10), { text: '', truncated: false, total: 0 });
  for (let limit = 60; limit < 64; limit++) assert.doesNotMatch(crew.clipWorkerText('😀'.repeat(200), limit).text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, 'no half characters');
  assert.deepEqual(crew.clipWorkerText('😀😀', 1), { text: '', truncated: true, total: 4 });
  for (let limit = 0; limit <= 10; limit++) for (const text of ['😀😀', '😀'.repeat(200)]) assert.ok(crew.clipWorkerText(text, limit).text.isWellFormed(), `${text.length} in ${limit}`);
  assert.match(crew.clipWorkerText('x'.repeat(400), 100, '', 5000).text, /^x+\n\n\[Truncated: showing \d\d of 5000 chars\.\]$/, 'the start of a longer text');
});

test('the workers always fit as JSON: replies give way first, then the longest lists, and every count stays true', () => {
  const rows = (reply: string, summary: string) => Array.from({ length: 6 }, (_, i) => {
    const r = crew.clipWorkerText(reply, crew.LIST_REPLY_MAX, 'See transcript_path for the rest.');
    return { id: `w${i}`, title: 'Coder', status: 'busy', bg_tasks: Array.from({ length: 12 }, (_, n) => ({ id: `b${n}`, what: summary.slice(0, 80) })), bg_tasks_omitted: 28,
      waiting_for: Array.from({ length: 8 }, (_, n) => ({ requestId: `q${n}`, summary })), last_reply: r.text, last_reply_truncated: r.truncated, last_reply_chars: r.total, transcript_path: '/t.jsonl' };
  });
  const small = rows('ok', 'ls');
  assert.deepEqual(crew.fitWorkersPayload(small), { workers: small }, 'nothing to do');
  for (const [reply, summary] of [['x'.repeat(5000), 'ls'], ['"'.repeat(5000), 's'.repeat(200)], ['\u0001'.repeat(5000), 's'.repeat(200)], ['😀'.repeat(2500), '\u0001'.repeat(200)]]) for (const max of [54_000, 20_000]) {
    const given = rows(reply, summary), all = crew.fitWorkersPayload(given, max), fit = all.workers, text = JSON.stringify(all);
    assert.ok(text.length < max, `${text.length} of ${max}`);
    assert.deepEqual([fit.length, 'workers_omitted' in all], [6, false]);
    fit.forEach((w, i) => {
      assert.deepEqual([w.id, w.status, w.last_reply_truncated, w.last_reply_chars, w.transcript_path], [`w${i}`, 'busy', true, 5000, '/t.jsonl']);
      assert.ok(w.last_reply.isWellFormed());
      const said = w.last_reply.match(/^([^]*)\n\n\[Truncated: showing (\d+) of (\d+) chars\. See transcript_path for the rest\.\]$/);
      if (said) assert.deepEqual([said[1].length, Number(said[3])], [Number(said[2]), 5000]);
      assert.equal(w.bg_tasks.length + w.bg_tasks_omitted, 40);
      assert.equal(w.waiting_for.length + Number((w as any).waiting_for_omitted ?? 0), 8);
      if (w.bg_tasks.length < 12 || w.waiting_for.length < 8) assert.ok(fit.every((x) => !x.last_reply), 'lists only once the replies are gone');
    });
  }
  const [long, short] = crew.fitWorkersPayload([{ ...rows('y'.repeat(3900), 'ls')[0] }, { ...small[0] }], 3500).workers;
  assert.deepEqual([long.last_reply_truncated, long.last_reply_chars, short.last_reply, short.last_reply_truncated], [true, 3900, 'ok', false], 'a short reply is not touched');
  assert.match(long.last_reply, / of 3900 chars\./);
});

test('more workers than can be told: those with nothing going on are left out first, from the end, and counted', () => {
  const at: Record<number, object> = { 3: { status: 'busy' }, 90: { status: 'waiting' }, 158: { settling: true }, 159: { status: 'busy' } };
  const rows = (active: (i: number) => object | undefined) => Array.from({ length: 160 }, (_, i) => ({
    id: randomUUID(), n: i, title: `Coder ${i} ${'t'.repeat(80)}`, status: i % 2 ? 'idle' : 'closed', settling: false,
    bg_tasks: Array.from({ length: 12 }, (_, b) => ({ id: `b${b}`, what: 'w'.repeat(80) })), waiting_for: Array.from({ length: 8 }, () => ({ summary: 's'.repeat(200) })),
    last_reply: '"'.repeat(4000), last_reply_truncated: false, last_reply_chars: 4000, transcript_path: `/srv/x/.claude/projects/${'p'.repeat(150)}/${i}.jsonl`, ...active(i),
  }));
  for (const max of [54_000, 20_000, 3_000]) {
    const given = rows((i) => at[i]), fit = crew.fitWorkersPayload(given, max), text = JSON.stringify(fit), kept = fit.workers.map((w) => w.n);
    assert.ok(text.length < max, `${text.length} of ${max}`);
    assert.deepEqual(JSON.parse(text), fit);
    assert.ok(fit.workers_omitted! > 0); assert.equal(kept.length + fit.workers_omitted!, 160);
    for (const i of Object.keys(at).map(Number)) assert.ok(kept.includes(i), `${i} is active`);
    const idle = kept.filter((i) => !at[i]);
    assert.deepEqual(idle, Array.from({ length: 160 }, (_, i) => i).filter((i) => !at[i]).slice(0, idle.length), 'the first ones stay, in their order');
    const next = given.find((w) => !kept.includes(w.n))!, bare = { ...fit.workers[0], ...next, last_reply: '', bg_tasks: [], waiting_for: [] };
    assert.ok(JSON.stringify({ ...fit, workers: [...fit.workers, bare] }).length >= max, 'no more are left out than must be');
  }
  const busy = crew.fitWorkersPayload(rows(() => ({ status: 'busy' })), 20_000);
  assert.ok(JSON.stringify(busy).length < 20_000); assert.deepEqual(busy.workers.map((w) => w.n), Array.from({ length: 160 - busy.workers_omitted! }, (_, i) => i));
  assert.deepEqual(crew.fitWorkersPayload(rows(() => undefined).slice(0, 2), 100), { workers: [], workers_omitted: 2 });
});

test('what became of a settled task is read on through the turns Claude began by itself', () => {
  const say = (uuid: string, parentUuid: string | null, type: string, content: unknown, over: object = {}) => ({ type, uuid, parentUuid, message: { id: `m-${uuid}`, role: type, content }, ...over });
  const text = (uuid: string, parent: string, t: string, over: object = {}) => say(uuid, parent, 'assistant', [{ type: 'text', text: t }], over);
  const ended = (uuid: string, parent: string) => say(uuid, parent, 'user', '<task-notification><summary>Build done</summary></task-notification>', { origin: { kind: 'task-notification' } });
  const read = (held: string[], at: string | undefined, ...es: object[]) => { const c = new Conversation(); for (const e of [say('a', null, 'user', 'Task a'), text('r1', 'a', 'Started'), ...es]) c.consume(e); return crew.recoverSettledReply(c, held, at); };
  const a = { uuids: ['a'] }, failed = { isApiErrorMessage: true };
  assert.deepEqual(read(['a'], 'Started'), { ...a, text: 'Started' });
  assert.equal(read(['gone'], 'Started'), null);
  assert.equal(read([], ''), null);
  assert.deepEqual(read(['a'], 'Started', ended('n', 'r1'), text('r2', 'n', 'Final')), { ...a, text: 'Final' });
  assert.deepEqual(read(['a'], 'Started', ended('n', 'r1'), text('r2', 'n', 'Final build failed', failed)), { ...a, text: 'Final build failed', error: true });
  assert.deepEqual(read(['a'], 'Started', text('r2', 'r1', 'Final build failed', failed)), { ...a, text: 'Started\n\nFinal build failed', error: true }, 'an error keeps its words also with no sign of a new turn');
  assert.deepEqual(read(['a'], 'Started', text('r2', 'r1', 'Overloaded', failed), text('r3', 'r2', 'Went on')), { ...a, text: 'Started\n\nWent on' }, 'an error that was overcome is none');
  assert.deepEqual(read(['a'], 'Started', ended('n', 'r1'), say('i', 'n', 'user', '[Request interrupted by user]')), { ...a, text: 'Started', stopped: true });
  const b = [ended('n', 'r1'), text('r2', 'n', 'Final'), say('b', 'r2', 'user', 'Task b'), text('r3', 'b', 'B is done')];
  assert.deepEqual(read(['a'], 'Started', ...b), { ...a, text: 'Final' }, 'the next message began another turn');
  assert.deepEqual(read(['a', 'b'], 'Started', ...b), { uuids: ['a', 'b'], text: 'B is done' });
  assert.deepEqual(read(['a'], 'b', ...b), { ...a, text: 'B is done' }, 'a later turn on record never gives way to an older one');
  assert.deepEqual(read(['a'], 'b', ...b, ended('n2', 'r3'), text('r4', 'n2', 'Later')), { ...a, text: 'Later' });
  assert.deepEqual(read(['a', 'b'], 'a', ...b), { uuids: ['a', 'b'], text: 'B is done' }, 'never from before a task held');
  // The same words twice say nothing about which turn is meant.
  const same = [text('r2', 'r1', 'Working'), say('b', 'r2', 'user', 'And this'), text('r3', 'b', 'Working')], broke = [ended('n2', 'r3'), text('r4', 'n2', 'Final build failed', failed)];
  assert.deepEqual(read(['a'], 'b', ...same, ...broke), { ...a, text: 'Final build failed', error: true });
  assert.deepEqual(read(['a'], 'r3', ...same, ...broke), { ...a, text: 'Final build failed', error: true }, 'from any place');
  assert.equal(read(['a'], 'r3', ...same), null, 'nothing since: the record stands');
  assert.deepEqual(read(['a'], 'gone', ...same, ...broke), { ...a, text: 'Started\n\nWorking' }, 'no place known: the turn of the task');
  assert.deepEqual(read(['a'], undefined, ended('n', 'r1'), text('r2', 'n', 'Started'), ended('n2', 'r2'), text('r3', 'n2', 'Broke', failed)), { ...a, text: 'Broke', error: true }, 'words said before end no reading');
  // A message that joined a running turn is written under another id than it was sent under.
  const joined = { type: 'attachment', uuid: 'q', parentUuid: 'r1', attachment: { type: 'queued_command', prompt: 'More', commandMode: 'prompt', source_uuid: 'sent' } };
  assert.deepEqual(read(['a'], 'sent', joined, text('r2', 'q', 'Both'), ended('n', 'r2'), text('r3', 'n', 'Broke', failed)), { ...a, text: 'Broke', error: true });
});

test('a finish note says when the reply was cut and where the rest is', () => {
  const body = (o: object) => crew.finishNote('W', 'id', { text: 'x'.repeat(9000), ...o }).split('not an instruction:\n\n')[1];
  assert.ok(body({}).length <= crew.FINISH_TEXT_MAX);
  assert.match(body({ transcriptPath: '/t/w.jsonl' }), /\[Truncated: showing 59\d\d of 9000 chars\. Full transcript: \/t\/w\.jsonl\]$/);
  assert.match(body({}), /chars\. Call list_workers for status and transcript path\.\]$/);
  assert.doesNotMatch(crew.finishNote('W', 'id', { text: 'x'.repeat(6000), transcriptPath: '/t' }), /Truncated/);
});

test('a finish note says what still ran at the deadline, bounded, and never that a task has ended', () => {
  const many = Array.from({ length: 9 }, (_, i) => `task ${i} ${'y'.repeat(200)}`);
  const s = crew.finishNote('W', 'id', { text: 'Started it.', incomplete: true, bgTimedOut: { requested: many, failed: ['dev\nserver'] } });
  assert.match(s, /finished its turn\. Its background work had not finished\. Stop requested, end not confirmed: task 0 y+; /);
  assert.match(s, / \(\+3 more\)\. Stop request failed, may still be running: dev server\. Its reply/);
  assert.equal(s.match(/task \d y+/g)!.length, 6);
  assert.ok(s.match(/task \d y+/g)!.every((x) => x.length === 80));
  assert.doesNotMatch(s, /were stopped|was stopped|terminated/);
  assert.doesNotMatch(crew.finishNote('W', 'id', { bgTimedOut: { requested: [], failed: [] } }), /Stop/);
});

test('a question is told on one short line', () => {
  const sum = (tool: string, input?: any) => crew.summarizeInteraction({ requestId: 'q', tool, input }).summary;
  assert.equal(sum('AskUserQuestion', { questions: [{ question: ' Which\n  one? ' }, { question: 'second' }] }), 'Which one?');
  assert.equal(sum('AskUserQuestion', { questions: [{ question: 'q'.repeat(999) }] }).length, 200);
  for (const input of [undefined, {}, { questions: 'x' }, { questions: [{ question: 7 }] }]) assert.equal(sum('AskUserQuestion', input), 'question for the owner');
  assert.equal(sum('ExitPlanMode', { plan: 'secret' }), 'plan approval');
  assert.equal(sum('Bash', { command: 'npm  test\n&& ls' }), 'Bash approval: npm test && ls');
  assert.equal(sum('Write', { file_path: '/a.ts', content: 'x' }), 'Write approval: /a.ts');
  assert.equal(sum('Bash', { command: 'c'.repeat(999) }), `Bash approval: ${'c'.repeat(100)}`);
  assert.equal(sum('Bash', { command: 5 }), 'Bash approval');
  const note = crew.attentionNote('Coder', 'w1', [{ requestId: 'a', tool: 'ExitPlanMode' }, { requestId: 'b', tool: 'Bash', input: { command: 'ls' } }]);
  assert.equal(note, 'Standing note (not from the owner): your worker "Coder" (w1) is paused waiting for input (plan approval; Bash approval: ls). The owner can answer it in the worker chat, or you can inspect it with list_workers or stop it with stop_worker.');
  assert.doesNotMatch(note, DASH);
});

test('the note about a question has one id for good, and one the hub accepts', () => {
  const w = randomUUID(), q = randomUUID(), id = crew.attentionUuid(w, q);
  assert.ok(validId(id)); assert.match(id, /^.{14}4.{4}[89ab]/);
  assert.equal(crew.attentionUuid(w, q), id);
  assert.notEqual(crew.attentionUuid(w, randomUUID()), id); assert.notEqual(crew.attentionUuid(randomUUID(), q), id);
  assert.equal(crew.attentionKey('w', 'q'), 'attn:w:q');
});

// ---------- the settler, on a fake clock ----------
type Told = { uuids: string[]; info: any };
function settlerOf(t: TestContext, over: { reconcile?: (worker: string, held: string[]) => Promise<any> } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  t.mock.method(console, 'error', () => {});
  const effects = new Effects();
  const w = { bg: [] as any[], busy: false, told: [] as Told[], stops: [] as string[], stop: async (_id: string): Promise<void> => {}, broken: false, external: false };
  const make = () => new crew.WorkerSettler({
    settle: (id, uuids, title, info) => { if (w.broken) throw new Error('disk'); if (crew.settleWorkerTasks(effects, id, uuids, title, info)) w.told.push({ uuids, info }); },
    stopTask: (_id, task) => { w.stops.push(task); return w.stop(task); },
    workingBg: () => w.bg, isBusy: () => w.busy, openUuids: crew.openTasks, titleOf: () => 'Coder', transcriptOf: () => '/w.jsonl', hasExternalBg: () => w.external, ...over,
  });
  const due = (uuid: string) => { crew.dues.add({ worker: 'w', parent: 'p', uuid, at: 1 }); return uuid; };
  return { w, make, due, s: make(), effects, tick: (ms: number) => t.mock.timers.tick(ms), flush: async () => { for (let i = 0; i < 10; i++) await null; } };
}
const TASK = { task_id: 'b1', description: 'Long build' };
const AMBIENT = { task_id: 'amb', ambient: true };
const state = () => crew.settling.get('w');

test('no background work: told at the end of the turn; ambient tasks hold nothing up', (t) => {
  const h = settlerOf(t); h.due('a'); h.due('b');
  h.s.onTurn('w', { uuids: ['a'], text: 'Done' });
  h.w.bg = [AMBIENT];
  h.s.onTurn('w', { uuids: ['b'], text: 'Done too', error: false });
  assert.deepEqual(h.w.told, [{ uuids: ['a'], info: { text: 'Done', transcriptPath: '/w.jsonl' } }, { uuids: ['b'], info: { text: 'Done too', transcriptPath: '/w.jsonl' } }]);
  h.s.onTurn('w', { uuids: ['owner'], text: 'Hi' }); h.w.bg = [TASK]; h.s.onTurn('w', { uuids: ['owner'], text: 'Hi' });
  assert.deepEqual([h.w.told.length, state()], [2, null], 'a message that is no task owes nobody anything');
});

test('held while a background task runs, and told with the words of the turn Claude begins about it', (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK];
  h.s.onTurn('w', { uuids: ['a'], text: 'Started the build.' });
  assert.deepEqual([h.w.told, h.s.isSettling('w'), state()], [[], true, { deadline: Date.now() + crew.BG_SETTLE_MS, lastText: 'Started the build.', held: ['a'], atKey: 'a' }]);
  h.tick(60_000);
  h.s.onTurn('w', { autonomous: true, uuids: [], text: 'Halfway.' });
  h.s.onTurn('w', { autonomous: true, uuids: [], text: ' ' });
  assert.equal(state()!.lastText, 'Halfway.');
  h.w.bg = []; h.s.onBgChanged('w', [AMBIENT]);
  h.tick(crew.BG_QUIET_MS - 1); h.w.busy = true; h.s.onTurnStart('w');
  h.tick(60_000);
  assert.equal(h.w.told.length, 0, 'the turn about it is running');
  h.w.busy = false; h.s.onTurn('w', { autonomous: true, uuids: [], text: 'The build passed.' });
  assert.deepEqual(h.w.told, [{ uuids: ['a'], info: { text: 'The build passed.', transcriptPath: '/w.jsonl' } }]);
  assert.deepEqual([state(), crew.dues.list()], [null, []]);
  h.tick(crew.BG_SETTLE_MS * 2); h.s.onTurn('w', { autonomous: true, text: 'More.' });
  assert.equal(h.w.told.length, 1);
});

test('tasks that end with no turn about them: told after a quiet moment, which new work or a turn puts off', (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK];
  h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
  h.w.bg = []; h.s.onBgChanged('w', []); h.tick(2000);
  h.w.bg = [TASK]; h.s.onBgChanged('w', [TASK]); h.tick(5000);
  h.w.bg = []; h.w.busy = true; h.s.onBgChanged('w', []); h.tick(5000);
  assert.equal(h.w.told.length, 0);
  h.w.busy = false; h.s.onBgChanged('w', []); h.tick(crew.BG_QUIET_MS - 1);
  assert.equal(h.w.told.length, 0);
  h.tick(1);
  assert.deepEqual(h.w.told.map((x) => x.info.text), ['Started.']);
});

test('a turn that broke or was stopped is told at once, with every task held; one still unanswered keeps its own finish', (t) => {
  for (const how of ['error', 'stopped'] as const) {
    const h = settlerOf(t); h.due('a'); h.due('b'); h.due('c'); h.w.bg = [TASK];
    h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
    h.s.onTurn('w', { uuids: ['b'], text: '', [how]: true });
    assert.deepEqual(h.w.told, [{ uuids: ['a', 'b'], info: { text: 'Started.', transcriptPath: '/w.jsonl', [how]: true, ...(how === 'stopped' ? { incomplete: true } : {}) } }]);
    assert.deepEqual([crew.openTasks('w'), state()], [['c'], null]);
    h.s.onTurn('w', { uuids: ['c'], text: 'C started.' });
    h.w.bg = []; h.due('d');
    h.s.onTurn('w', { autonomous: true, text: 'C done.' });
    assert.deepEqual([h.w.told[1].uuids, crew.openTasks('w')], [['c'], ['d']], 'd came while c was held');
    meta.set('crew_due', '[]'); t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test('the deadline: tasks are asked to stop, and the note says which requests went through', async (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK, { task_id: 'b2' }, AMBIENT];
  h.w.stop = async (id) => { if (id === 'b2') throw new Error('no answer'); };
  h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
  h.tick(crew.BG_SETTLE_MS - 1); assert.deepEqual(h.w.stops, []);
  h.tick(1);
  assert.deepEqual(h.w.stops, ['b1', 'b2']);
  h.w.bg = []; h.s.onBgChanged('w', []); // Claude says so before the answers are in, and speaks of it
  h.s.onTurn('w', { autonomous: true, text: 'The build was stopped.' });
  assert.equal(h.w.told.length, 0);
  await h.flush();
  assert.deepEqual(h.w.told, [{ uuids: ['a'], info: { text: 'The build was stopped.', transcriptPath: '/w.jsonl', bgTimedOut: { requested: ['Long build'], failed: ['b2'] }, incomplete: true } }]);
  h.s.onTurn('w', { autonomous: true, text: 'Late.' }); h.tick(crew.BG_SETTLE_MS); await h.flush();
  assert.deepEqual([h.w.told.length, state()], [1, null], 'never twice');
});

test('the deadline waits for a turn that is running, and settles as it ends', async (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK];
  h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
  h.w.busy = true; h.tick(crew.BG_SETTLE_MS); await h.flush();
  assert.deepEqual([h.w.told, h.w.stops, state()!.deadlineHit], [[], [], true]);
  h.w.busy = false; h.s.onTurn('w', { autonomous: true, text: 'Still building.' }); await h.flush();
  assert.deepEqual(h.w.told, [{ uuids: ['a'], info: { text: 'Still building.', transcriptPath: '/w.jsonl', bgTimedOut: { requested: ['Long build'], failed: [] }, incomplete: true } }]);
  // The same, but the end of that turn is never seen.
  h.due('b'); h.s.onTurn('w', { uuids: ['b'], text: 'Again.' });
  h.w.busy = true; h.tick(crew.BG_SETTLE_MS); h.w.busy = false; h.w.bg = []; h.tick(30_000);
  assert.deepEqual(h.w.told[1], { uuids: ['b'], info: { text: 'Again.', transcriptPath: '/w.jsonl' } }, 'done by then: nothing was cut short');
});

test('the process ends while tasks run: told with the last words, as broken when nobody asked for it', (t) => {
  const h = settlerOf(t); h.w.bg = [TASK];
  for (const unexpected of [true, false]) { h.due('a'); h.s.onTurn('w', { uuids: ['a'], text: 'Started.' }); h.s.onExit('w', unexpected); }
  assert.deepEqual(h.w.told.map((x) => [x.info.text, x.info.error, x.info.incomplete]), [['Started.', true, true], ['Started.', undefined, undefined]]);
  h.s.onExit('w', true); h.tick(crew.BG_SETTLE_MS * 2);
  assert.equal(h.w.told.length, 2);
});

test('stopped while its finish waits: told as stopped with its work unfinished, never as done', async (t) => {
  const h = settlerOf(t), hold = () => { h.due('a'); h.w.bg = [TASK]; h.w.busy = false; h.s.onTurn('w', { uuids: ['a'], text: 'Started.' }); };
  const last = () => { const { text, transcriptPath: _, ...rest } = h.w.told.at(-1)!.info; assert.equal(text, 'Started.'); assert.deepEqual([state(), crew.openTasks('w')], [null, []]); return rest; };
  // Its process is stopped. Its tasks end first, as Claude shuts down, and long before the process does.
  hold(); let report = h.s.onStopping('w')!;
  assert.equal(state()!.cancelled, true, 'on record before anything is waited for');
  h.w.bg = []; h.s.onBgChanged('w', []); h.tick(crew.BG_QUIET_MS * 3);
  assert.equal(h.w.told.length, 0);
  h.s.onExit('w', false);
  assert.deepEqual(last(), { stopped: true, incomplete: true });
  report(null); report({ turn: true, tasks: { requested: ['x'], failed: [] } });
  assert.equal(h.w.told.length, 1, 'once');
  // Stopped some other way (a move to a terminal): the engine says what was still running. Nothing running: it had finished.
  hold(); h.s.onExit('w', false, true); assert.deepEqual(last(), { stopped: true, incomplete: true });
  hold(); h.w.bg = []; h.s.onExit('w', false, false); assert.deepEqual(last(), {});
  hold(); h.w.bg = []; assert.equal(h.s.onStopping('w'), null, 'nothing left to stop'); h.s.onExit('w', false); assert.deepEqual(last(), {});
  // Only its tasks are asked to stop: what came of each is said.
  hold(); h.s.onStopping('w')!({ turn: false, tasks: { requested: ['Long build'], failed: ['b2'] } });
  assert.deepEqual(last(), { stopped: true, incomplete: true, bgTimedOut: { requested: ['Long build'], failed: ['b2'] } });
  hold(); h.s.onStopping('w')!({ turn: false, tasks: { requested: [], failed: ['Long build'] } });
  assert.deepEqual(last(), { incomplete: true, bgTimedOut: { requested: [], failed: ['Long build'] } }, 'not stopped, and not done either');
  // Nothing could be asked: it waits on as before.
  hold(); h.s.onStopping('w')!(null);
  assert.equal(state()!.cancelled, undefined);
  h.w.bg = []; h.s.onBgChanged('w', []); h.tick(crew.BG_QUIET_MS); assert.deepEqual(last(), {});
  // The owner stops the one task it waits for.
  hold(); h.s.onTaskStopping('w', 'b1', 'Long build')!(false); h.w.bg = []; h.s.onBgChanged('w', []); h.tick(crew.BG_QUIET_MS);
  assert.deepEqual(last(), { incomplete: true, bgTimedOut: { requested: ['Long build'], failed: [] } });
  // A task that is answered meanwhile is not told as stopped with it.
  hold(); h.due('b'); h.s.onStopping('w'); h.w.bg = []; h.s.onTurn('w', { uuids: ['b'], text: 'B done.' });
  assert.deepEqual(h.w.told.slice(-2).map((x) => [x.uuids, x.info.text, x.info.stopped, x.info.incomplete]), [[['a'], 'Started.', true, true], [['b'], 'B done.', undefined, undefined]]);
  // The hub goes down in between: the next one still tells it as stopped.
  hold(); h.s.onStopping('w'); h.s.dispose(); h.w.bg = [];
  h.make().restore(); h.tick(crew.BG_QUIET_MS);
  assert.deepEqual(last(), { stopped: true, incomplete: true });
});

test('one task being stopped: nothing is told before its answer, however late, and a refusal leaves no trace', (t) => {
  const h = settlerOf(t), CUT = { incomplete: true, bgTimedOut: { requested: ['Long build'], failed: [] } };
  const hold = (...bg: any[]) => { h.due('a'); h.w.bg = bg; h.s.onTurn('w', { uuids: ['a'], text: 'Started.' }); };
  const gone = () => { h.w.bg = []; h.s.onBgChanged('w', []); h.tick(crew.BG_QUIET_MS * 3); };
  const last = (n: number) => { assert.equal(h.w.told.length, n); const { text: _, transcriptPath: __, ...rest } = h.w.told.at(-1)!.info; assert.deepEqual([state(), crew.openTasks('w')], [null, []]); return rest; };
  // The task ends long before the answer is in, with a turn about it or without.
  hold(TASK); let answer = h.s.onTaskStopping('w', 'b1', 'Long build')!;
  assert.deepEqual(state()!.stops, { b1: 'Long build' }, 'on record before the request goes out');
  assert.equal(h.s.onTaskStopping('w', 'b1', 'Long build'), null, 'asked once');
  gone(); h.s.onTurn('w', { autonomous: true, text: 'It was stopped.' }); h.tick(crew.BG_SETTLE_MS * 2);
  assert.deepEqual([h.w.told, h.w.stops], [[], []], 'not even past the deadline');
  answer(false); assert.deepEqual([last(1), h.w.told[0].info.text], [CUT, 'It was stopped.']);
  hold(TASK); answer = h.s.onTaskStopping('w', 'b1', 'Long build')!; gone(); answer(false); h.tick(crew.BG_QUIET_MS);
  assert.deepEqual(last(2), CUT);
  // Refused: it waits on as before, and a task that then ends by itself was not cut short.
  hold(TASK); const before = state(); answer = h.s.onTaskStopping('w', 'b1', 'Long build')!; answer(true);
  assert.deepEqual(state(), before); gone(); assert.deepEqual(last(3), {});
  hold(TASK); h.s.onTaskStopping('w', 'b1', 'Long build')!(true); h.tick(crew.BG_SETTLE_MS); assert.deepEqual(h.w.stops.splice(0), ['b1'], 'its deadline holds');
  h.s.onExit('w', false); assert.equal(h.w.told.length, 4);
  // Two of one name, one refused: what is said of the other stays.
  hold(TASK, { task_id: 'b2' }); const one = h.s.onTaskStopping('w', 'b1', 'Long build')!, two = h.s.onTaskStopping('w', 'b2', 'Long build')!;
  one(false); gone(); assert.equal(h.w.told.length, 4, 'the other is still being asked'); two(true); h.tick(crew.BG_QUIET_MS);
  assert.deepEqual(last(5), CUT);
  // A turn that broke meanwhile is told with the answer; the end of the process, or the next start, waits for none.
  hold(TASK); answer = h.s.onTaskStopping('w', 'b1', 'Long build')!; h.s.onTurn('w', { autonomous: true, text: 'Broke', error: true });
  assert.equal(h.w.told.length, 5); answer(false); assert.deepEqual(last(6), { error: true, ...CUT });
  hold(TASK); answer = h.s.onTaskStopping('w', 'b1', 'Long build')!; h.w.bg = []; h.s.onExit('w', false); assert.deepEqual(last(7), CUT); answer(true); assert.equal(h.w.told.length, 7);
  hold(TASK); h.s.onTaskStopping('w', 'b1', 'Long build'); h.s.dispose(); h.w.bg = []; h.make().restore(); h.tick(crew.BG_QUIET_MS); assert.deepEqual(last(8), CUT);
});

test('a stop that cannot be put on record is not made, and leaves the finish as it was', (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK]; h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
  const before = state(), put = t.mock.method(crew.settling, 'put', () => { throw new Error('disk'); });
  for (const stop of [() => h.s.onStopping('w'), () => h.s.onTaskStopping('w', 'b1', 'Long build')]) assert.throws(stop, /could not be put on record, so nothing was stopped \(disk\)/);
  put.mock.restore();
  assert.deepEqual(state(), before);
  h.w.bg = []; h.s.onBgChanged('w', []); h.tick(crew.BG_QUIET_MS); // neither held up, nor counted as stopped
  assert.deepEqual(h.w.told, [{ uuids: ['a'], info: { text: 'Started.', transcriptPath: '/w.jsonl' } }]);
});

test('a finish that could not be written stays owed, and is told later exactly as it was', async (t) => {
  const h = settlerOf(t); h.due('a'); h.due('b'); h.w.bg = [TASK];
  h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
  h.w.broken = true; h.s.onTurn('w', { uuids: ['b'], text: 'Final build failed', error: true });
  const info = { text: 'Final build failed', transcriptPath: '/w.jsonl', error: true };
  assert.deepEqual([h.w.told, crew.openTasks('w'), h.s.isSettling('w'), h.s.hasReply('w'), state()!.held, state()!.pending], [[], ['a', 'b'], true, true, ['a', 'b'], info]);
  h.tick(30_000);
  assert.deepEqual([h.w.told, state()!.pending], [[], info], 'still broken, still the same');
  h.w.broken = false; h.tick(30_000);
  assert.deepEqual([h.w.told, state()], [[{ uuids: ['a', 'b'], info }], null]);

  // The finish after the deadline, with what became of the tasks; the hub restarts before it can be told.
  h.due('c'); h.w.stop = async (id) => { if (id === 'b2') throw new Error('no answer'); }; h.w.bg = [TASK, { task_id: 'b2' }];
  h.s.onTurn('w', { uuids: ['c'], text: 'C started.' });
  h.w.broken = true; h.tick(crew.BG_SETTLE_MS); await h.flush();
  const late = { text: 'C started.', transcriptPath: '/w.jsonl', bgTimedOut: { requested: ['Long build'], failed: ['b2'] }, incomplete: true };
  assert.deepEqual([h.w.told.length, state()!.pending], [1, late]);
  h.s.dispose(); h.w.bg = []; h.w.broken = false;
  h.make().restore();
  assert.deepEqual([h.w.told[1], h.w.stops, state()], [{ uuids: ['c'], info: late }, ['b1', 'b2'], null], 'nothing is asked twice');
});

test('a finish not yet told goes before what a later turn answers, which stays open until then', (t) => {
  const h = settlerOf(t); h.due('a'); h.due('b');
  h.w.broken = true; h.s.onTurn('w', { uuids: ['a'], text: 'A broke', error: true });
  h.s.onTurn('w', { uuids: ['b'], text: 'B is fine' });
  assert.deepEqual([state()!.held, state()!.pending!.text, crew.openTasks('w')], [['a'], 'A broke', ['a', 'b']]);
  h.w.broken = false; h.s.onTurn('w', { uuids: ['b'], text: 'B is fine' });
  assert.deepEqual(h.w.told.map((x) => [x.uuids, x.info.text, x.info.error]), [[['a'], 'A broke', true], [['b'], 'B is fine', undefined]]);
});

test('a record that could not be written still counts', (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK];
  const put = t.mock.method(crew.settling, 'put', () => { throw new Error('disk'); });
  h.s.onTurn('w', { uuids: ['a'], text: 'Broke', error: true });
  assert.deepEqual([h.w.told, state(), h.s.isSettling('w')], [[], null, true]);
  put.mock.restore(); h.w.bg = []; h.tick(30_000);
  assert.deepEqual([h.w.told, h.s.isSettling('w')], [[{ uuids: ['a'], info: { text: 'Broke', transcriptPath: '/w.jsonl', error: true } }], false]);
});

test('a finish that could not even be put on record is not replaced by what a later turn says', (t) => {
  const failed = { uuids: ['a'], info: { text: 'A failed', transcriptPath: '/w.jsonl', error: true } }, fine = { uuids: ['b'], info: { text: 'B succeeded', transcriptPath: '/w.jsonl' } };
  for (const end of ['turn', 'exit'] as const) for (const back of ['before', 'after'] as const) {
    const h = settlerOf(t); h.due('a'); h.due('b');
    if (end === 'exit') { h.w.bg = [TASK]; h.s.onTurn('w', { uuids: ['a'], text: 'A failed' }); }
    const put = t.mock.method(crew.settling, 'put', () => { throw new Error('disk'); });
    if (end === 'exit') { h.s.onExit('w', true); h.w.bg = []; } else h.s.onTurn('w', { uuids: ['a'], text: 'A failed', error: true });
    assert.deepEqual([h.w.told, h.s.isSettling('w')], [[], true]);
    if (back === 'before') put.mock.restore();
    h.s.onTurn('w', { uuids: ['b'], text: 'B succeeded' });
    const a = end === 'exit' ? { ...failed, info: { ...failed.info, incomplete: true } } : failed;
    if (back === 'after') { // still no disk: a is owed as it was, and b stays open for a finish of its own
      assert.deepEqual([h.w.told, crew.openTasks('w')], [[], ['a', 'b']]);
      put.mock.restore(); h.tick(30_000);
      assert.deepEqual([h.w.told, crew.openTasks('w')], [[a], ['b']]);
      h.s.onTurn('w', { uuids: ['b'], text: 'B succeeded' });
    }
    assert.deepEqual([h.w.told, crew.openTasks('w'), h.s.isSettling('w')], [[a, fine], [], false]);
    t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test('the place a record has reached is the last message that began a turn, and never goes back', (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK];
  const at = (turn: object) => { h.s.onTurn('w', turn); return state()!.atKey; };
  assert.equal(at({ uuids: ['a'], text: '' }), 'a');
  assert.equal(at({ uuids: ['x', 'owner'], text: '' }), 'owner');
  assert.equal(at({ autonomous: true, uuids: [], text: 'Halfway' }), 'owner');
  assert.equal(at({ uuids: ['a'], text: 'Started' }), 'owner', 'read from the transcript again');
});

test('a turn that begins while tasks are asked to stop is never cut off: its end tells its words and what became of them', async (t) => {
  for (const seen of [true, false]) {
    const h = settlerOf(t); h.due('a'); h.w.bg = [TASK, { task_id: 'b2' }];
    const answer: (() => void)[] = [];
    h.w.stop = (id) => new Promise((ok, no) => { answer.push(() => (id === 'b2' ? no(new Error('no answer')) : ok())); });
    h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
    h.tick(crew.BG_SETTLE_MS);
    h.w.busy = true; h.s.onTurnStart('w'); h.w.bg = []; h.s.onBgChanged('w', []);
    for (const fn of answer) fn();
    await h.flush(); h.tick(60_000); await h.flush();
    const bgTimedOut = { requested: ['Long build'], failed: ['b2'] };
    assert.deepEqual([h.w.told, state()!.bgTimedOut, state()!.incomplete, state()!.deadlineHit], [[], bgTimedOut, true, true]);
    h.w.busy = false;
    if (seen) h.s.onTurn('w', { autonomous: true, text: 'It was stopped halfway.' }); else h.tick(30_000);
    await h.flush(); h.tick(crew.BG_SETTLE_MS);
    assert.deepEqual(h.w.told, [{ uuids: ['a'], info: { text: seen ? 'It was stopped halfway.' : 'Started.', transcriptPath: '/w.jsonl', bgTimedOut, incomplete: true } }]);
    assert.equal(state(), null);
    t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test('a rolled back settlement keeps the record of it', (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK];
  h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
  const was = state();
  assert.throws(() => tx(() => { crew.settleWorkerTasks(h.effects, 'w', ['a'], 'Coder', {}); assert.equal(state(), null); throw new Error('no'); }), /no/);
  assert.deepEqual([state(), crew.openTasks('w')], [was, ['a']]);
});

test('a restart keeps the deadline; one that has passed is settled at once, or when the running turn ends', async (t) => {
  const h = settlerOf(t); h.due('a'); h.w.bg = [TASK];
  h.s.onTurn('w', { uuids: ['a'], text: 'Started.' });
  const deadline = state()!.deadline;
  h.tick(9 * 60_000); h.s.dispose();
  h.tick(30_000); assert.deepEqual([h.w.stops, h.w.told, state()!.deadline, crew.openTasks('w')], [[], [], deadline, ['a']], 'a disposed one does nothing, and leaves all on record');
  const two = h.make(); two.restore();
  h.tick(29_999); assert.deepEqual(h.w.stops, []);
  h.tick(1); await h.flush();
  assert.deepEqual([h.w.stops, h.w.told.length], [['b1'], 1]);
  two.dispose();

  for (const busy of [false, true]) {
    h.w.stops.length = h.w.told.length = 0; h.w.busy = busy;
    h.due('b'); crew.settling.put('w', { deadline: Date.now() - 1, lastText: 'Old words.', held: ['b'] });
    const next = h.make(); next.restore(); await h.flush();
    if (busy) { assert.deepEqual([h.w.told, state()!.deadlineHit], [[], true]); h.w.busy = false; next.onTurn('w', { autonomous: true, text: '' }); await h.flush(); }
    assert.deepEqual(h.w.told.map((x) => [x.info.text, x.info.incomplete]), [['Old words.', true]]);
    next.dispose();
  }
});

test('a restart drops what nobody waits for, finishes what went quiet, and takes on a worker whose turn ended unseen', (t) => {
  const h = settlerOf(t);
  crew.settling.put('w', { deadline: Date.now() + 1000, lastText: 'x', held: ['gone'] });
  h.s.restore(); assert.equal(state(), null);
  h.due('a'); crew.settling.put('w', { deadline: Date.now() + 60_000, lastText: 'Quiet.', held: ['a'] });
  h.s.restore(); h.tick(crew.BG_QUIET_MS);
  assert.deepEqual(h.w.told.map((x) => x.info.text), ['Quiet.']);
  h.due('b'); h.s.restore(); assert.equal(state(), null, 'no tasks running: the transcript is read as ever');
  h.w.bg = [TASK]; h.s.restore();
  assert.deepEqual([state(), h.s.hasReply('w')], [null, false], 'an open task may never have reached the worker: only its transcript says');
});

test('after a restart the transcript is read before a finish is told, whichever way it comes to that', async (t) => {
  for (const how of ['quiet', 'deadline', 'exit', 'turn'] as const) {
    const asked: string[][] = [], h = settlerOf(t, { reconcile: async (_id, held) => { asked.push(held); return { uuids: held, text: 'Final build failed', error: true }; } });
    h.due('a'); h.due('b');
    crew.settling.put('w', { deadline: Date.now() + (how === 'deadline' ? -1 : 60_000), lastText: 'Started', held: ['a'] });
    if (how === 'exit' || how === 'turn') h.w.bg = [TASK];
    h.s.restore();
    if (how === 'quiet') h.tick(crew.BG_QUIET_MS);
    if (how === 'exit') h.s.onExit('w', false);
    if (how === 'turn') { h.w.bg = []; h.s.onTurn('w', { autonomous: true, text: ' ' }); }
    assert.deepEqual(h.w.told, [], how);
    await h.flush();
    assert.deepEqual([h.w.told, asked, crew.openTasks('w'), state()], [[{ uuids: ['a'], info: { text: 'Final build failed', transcriptPath: '/w.jsonl', error: true } }], [['a']], ['b'], null], how);
    meta.set('crew_due', '[]'); t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test('reading the transcript: a failure is tried again, a turn meanwhile is waited for, and words heard live are newer', async (t) => {
  let answer: () => Promise<any> = async () => { throw new Error('unreadable'); };
  const h = settlerOf(t, { reconcile: () => answer() }), again = (lastText: string) => { crew.settling.put('w', { deadline: Date.now() + 60_000, lastText, held: ['a'] }); h.s.restore(); h.tick(crew.BG_QUIET_MS); };
  h.due('a'); again('Started'); await h.flush();
  assert.deepEqual([h.w.told, state()!.lastText], [[], 'Started']);
  let ready = (_: any) => {}; answer = () => new Promise((done) => { ready = done; });
  h.tick(30_000); await h.flush();
  h.w.busy = true; h.s.onTurnStart('w'); ready({ uuids: ['a'], text: 'Old' }); await h.flush();
  assert.equal(h.w.told.length, 0);
  h.w.busy = false; h.s.onTurn('w', { autonomous: true, text: 'Live' });
  assert.deepEqual(h.w.told.map((x) => x.info.text), ['Live']);

  // A new task's turn does not hide what was missed about the one before it.
  h.due('a'); h.due('b'); h.w.bg = [TASK]; answer = async () => ({ uuids: ['a'], text: 'Missed', error: true });
  again('Started'); h.w.bg = []; h.s.onTurn('w', { uuids: ['b'], text: 'B is done' }); await h.flush();
  assert.deepEqual([h.w.told[1].uuids, h.w.told[1].info.text, h.w.told[1].info.error, crew.openTasks('w')], [['a'], 'Missed', true, ['b']]);
});

test('after a restart, how a worker ended is final before its transcript is read: no later turn replaces it', async (t) => {
  // disk: the first write of it fails. reading: the later turn ends while the transcript is read. restart: the hub stops during that.
  for (const how of ['disk', 'reading', 'restart'] as const) for (const missed of ['Missed while down', null]) for (const later of ['owner', 'b']) {
    let hold = how !== 'disk'; const asked: string[][] = [];
    const h = settlerOf(t, { reconcile: (_id, held) => { asked.push(held); return hold ? new Promise(() => {}) : Promise.resolve(missed && { uuids: held, text: missed }); } });
    h.due('a'); h.due('b'); h.w.bg = [TASK];
    crew.settling.put('w', { deadline: Date.now() + 60_000, lastText: 'A started', held: ['a'], atKey: 'a' });
    let s = h.s; s.restore();
    const put = how === 'disk' ? t.mock.method(crew.settling, 'put', () => { throw new Error('disk'); }) : null;
    s.onExit('w', true); h.w.bg = []; await h.flush();
    assert.deepEqual([h.w.told, s.isSettling('w')], [[], true]);
    put?.mock.restore(); hold = false;
    if (how === 'restart') { s.dispose(); s = h.make(); s.restore(); }
    s.onTurnStart('w'); s.onTurn('w', { uuids: [later], text: 'Follow-up is fine' }); await h.flush();
    const a = { uuids: ['a'], info: { text: missed ?? 'A started', transcriptPath: '/w.jsonl', error: true, incomplete: true } };
    assert.deepEqual([h.w.told, crew.openTasks('w'), state()], [[a], ['b'], null], `${how}, ${missed}, ${later}`);
    assert.ok(asked.every((held) => held.join() === 'a'));
    h.tick(crew.BG_SETTLE_MS); await h.flush();
    assert.deepEqual([h.w.told.length, h.w.stops], [1, []], 'never twice');
    s.dispose(); meta.set('crew_due', '[]'); t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test('a decided finish that is still to be read keeps what became of its tasks, also when the later process runs on or ends', async (t) => {
  for (const later of ['busy', 'exit', 'deadline'] as const) {
    let ready = (_: any) => {}; const h = settlerOf(t, { reconcile: () => new Promise((done) => { ready = done; }) });
    h.due('a'); h.w.bg = [TASK];
    crew.settling.put('w', { deadline: Date.now() - 1, lastText: 'A started', held: ['a'] });
    h.s.restore(); await h.flush();
    const bgTimedOut = { requested: ['Long build'], failed: [] };
    assert.deepEqual([h.w.told, state()!.decided, state()!.bgTimedOut], [[], true, bgTimedOut]);
    h.w.bg = [{ task_id: 'other' }];
    if (later === 'busy') h.w.busy = true;
    if (later === 'exit') h.s.onExit('w', true);
    if (later === 'deadline') h.s.onDeadline('w');
    ready({ uuids: ['a'], text: 'Missed' }); await h.flush();
    assert.deepEqual([h.w.told, h.w.stops, state()], [[{ uuids: ['a'], info: { text: 'Missed', transcriptPath: '/w.jsonl', bgTimedOut, incomplete: true } }], ['b1'], null], later);
    t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test('a record from before held tasks were kept closes only what the transcript shows as answered', async (t) => {
  const h = settlerOf(t, { reconcile: async (_id, held) => { assert.deepEqual(held, []); return { uuids: ['a'], text: 'A is done' }; } });
  h.due('a'); h.due('b'); crew.settling.put('w', { deadline: Date.now() - 1, lastText: 'Old' });
  assert.equal(h.s.hasReply('w'), false, 'the hub reads it for this one too');
  h.s.restore(); await h.flush();
  assert.deepEqual([h.w.told.map((x) => [x.uuids, x.info.text]), crew.openTasks('w'), state()], [[[['a'], 'A is done']], ['b'], null]);
  const none = h.make(); crew.settling.put('w', { deadline: Date.now() - 1, lastText: 'Old' });
  (none as any).d.reconcile = async () => null; none.restore(); await h.flush();
  assert.deepEqual([h.w.told.length, crew.openTasks('w')], [1, ['b']], 'the transcript shows none as answered: none is closed');
});

test('a worker a terminal has open is waited for, past the deadline too, and then read from its transcript', async (t) => {
  for (const how of ['busy', 'external'] as const) for (const late of [true, false]) {
    let reads = 0; const h = settlerOf(t, { reconcile: async (_id, held) => { reads++; return { uuids: held, text: 'Done in the terminal' }; } });
    h.due('a'); crew.settling.put('w', { deadline: Date.now() + (late ? -1 : 45_000), lastText: 'Started', held: ['a'] });
    h.w[how] = true; h.s.restore();
    for (let i = 0; i < 5; i++) { h.tick(30_000); await h.flush(); }
    assert.deepEqual([h.w.told, reads, h.w.stops], [[], 0, []]);
    h.w[how] = false; h.tick(30_000); await h.flush();
    assert.deepEqual([h.w.told, reads], [[{ uuids: ['a'], info: { text: 'Done in the terminal', transcriptPath: '/w.jsonl' } }], 1]);
    t.mock.timers.reset(); t.mock.restoreAll();
  }
});

// ---------- the engine ----------
test('the engine tells of every turn that begins, and of one Claude ran by itself', () => {
  const engine = new Engine(Object.assign(new EventEmitter(), { rows: [], forSession: () => [], holders: () => [] }) as any), rt = (engine as any).blank('w', '', '', 'running'), heard: any[] = [];
  for (const name of ['turnStart', 'turn']) engine.on(name, (...a) => heard.push([name, ...a]));
  const ev = (e: object, fresh = true) => (engine as any).onEvent(rt, e, fresh);
  ev({ type: 'system', subtype: 'init' }, false); ev({ type: 'system', subtype: 'init' });
  ev({ type: 'result', autonomous: true, result: 'z'.repeat(9000) });
  ev({ type: 'result', user_message_uuids: ['u'], result: 'ok' });
  ev({ type: 'result', result: 'a slash command' });
  assert.deepEqual(heard, [['turnStart', 'w'], ['turn', 'w', { uuids: [], text: 'z'.repeat(9000), error: false, stopped: false, autonomous: true }], ['turn', 'w', { uuids: ['u'], text: 'ok', error: false, stopped: false, autonomous: false }]]);
});

// ---------- over the real server ----------
const chatDir = projectDirFor(dir);
fs.mkdirSync(chatDir, { recursive: true });
let n = 0;
const T = () => new Date(Date.UTC(2026, 9, 1, 12, 0, n++)).toISOString();
const write = (id: string, ...es: object[]) => fs.appendFileSync(path.join(chatDir, `${id}.jsonl`), es.map((e) => `${JSON.stringify(e)}\n`).join(''));
const user = (uuid: string, parentUuid: string | null, text: string) => ({ type: 'user', uuid, parentUuid, timestamp: T(), message: { role: 'user', content: text } });
const asst = (uuid: string, parentUuid: string, text: string) => ({ type: 'assistant', uuid, parentUuid, timestamp: T(), message: { id: `m-${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } });
const origin = `http://127.0.0.1:${port}`;

function family() {
  const boss = randomUUID(), worker = randomUUID();
  prefs.set(boss, { created_by: 'ui', cwd: dir }); prefs.set(worker, { created_by: 'ui', cwd: dir, worker_of: boss, name: 'Coder' });
  atomicJson(statePath(dir, boss), { provider: 'gemini' });
  return { boss, worker };
}
/** A hub. `runtimes`: what the engine already holds at the start, as after a restart. `paused`: nothing is delivered until effects.start(). */
async function hub(t: TestContext, f = family(), { runtimes = new Map<string, any>(), paused = false } = {}) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const rows: any[] = []; // what runs outside this hub: a terminal
  const registry = Object.assign(new EventEmitter(), { rows, forSession: (id: string) => rows.filter((r) => r.sessionId === id), holders: () => [] }) as any;
  const sent: { id: string; uuid: string; text: string }[] = [], did: any[] = [];
  const engine = Object.assign(new EventEmitter(), {
    rate: null, runtimes, lastSlash: [], noteUser() {}, isSettled: () => true, refuse: new Set<string>(),
    starting: null as null | (() => Promise<void>), // what happens while the chat's process starts
    async send(id: string, m: { uuid: string; text: string }, _opts?: unknown, check?: () => void) { await engine.starting?.(); check?.(); sent.push({ id, uuid: m.uuid, text: m.text }); },
    async interrupt(id: string) { did.push(['interrupt', id]); if (engine.refuse.has('interrupt')) throw new UserError('refused'); },
    async control(id: string, r: any) { did.push([r.subtype, id, r.task_id]); if (engine.refuse.has(r.task_id)) throw new Error('refused'); },
  });
  const effects = new Effects();
  if (paused) { const start = effects.start.bind(effects); effects.start = () => { effects.start = start; }; }
  const catalog = new Catalog(registry, engine as any);
  const server = startServer(catalog, engine as any, new Ownership(registry, engine as any), effects);
  if (!server.listening) await once(server, 'listening');
  t.after(() => server.shutdown(200));
  const call = async (tool: string, args: object = {}) => {
    const r = await fetch(`${origin}/api/crew`, { method: 'POST', headers: { origin, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ sid: f.boss, token: crew.crewToken(f.boss), tool, args }) });
    const b = await r.json() as any;
    return b.ok ? b.result : b;
  };
  const run = (over: object = {}) => { const rt = { id: f.worker, state: 'running', pid: null, provider: 'claude', pending: new Map(), turn: false, inFlight: 0, userCids: new Set<string>(), bgTasks: [] as any[], permissionMode: '', effort: null, model: '', ...over }; runtimes.set(f.worker, rt); return rt; };
  /** The worker's open questions are now these. */
  const asks = (...list: any[]) => { runtimes.get(f.worker).pending = new Map(list.map((q) => [q.requestId, q])); engine.emit('interactions', f.worker, list); };
  const task = () => { const uuid = randomUUID(); crew.dues.add({ worker: f.worker, parent: f.boss, uuid, at: Date.now() - 200_000 }); return uuid; };
  const quiet = async () => { await effects.idle(); await pause(); };
  return { ...f, rows, engine, runtimes, effects, catalog, server, sent, did, call, run, asks, task, quiet, tick: () => t.mock.timers.tick(30_000) };
}
const ask = (over: object = {}) => ({ requestId: randomUUID(), tool: 'AskUserQuestion', input: { questions: [{ question: 'Which database?' }] }, at: 1, ...over });

test('a worker\'s question reaches its boss once, however often it is told, and not again after a restart', async (t) => {
  const h = await hub(t); h.run({ turn: true });
  const q = ask(), plan = ask({ tool: 'ExitPlanMode' });
  h.asks(q); h.asks(q);
  await waitFor(() => h.sent.length === 1); await h.quiet();
  h.asks(q, plan);
  await waitFor(() => h.sent.length === 2); await h.quiet();
  assert.deepEqual(h.sent.map((s) => [s.id, s.uuid]), [[h.boss, crew.attentionUuid(h.worker, q.requestId)], [h.boss, crew.attentionUuid(h.worker, plan.requestId)]]);
  assert.match(h.sent[0].text, /your worker "Coder" .* is paused waiting for input \(Which database\?\)\./);
  assert.deepEqual(origins.get(h.sent[0].uuid), { kind: 'worker_result', sourceSession: h.worker, taskId: q.requestId });
  await h.server.shutdown(200); t.mock.timers.reset();

  const again = await hub(t, h, { runtimes: h.runtimes });
  again.asks(q, plan); again.tick(); await again.quiet();
  assert.deepEqual([again.sent, again.effects.list()], [[], []]);
});

test('a question asked while the hub was away is told at the start', async (t) => {
  const f = family(), q = ask();
  const h = await hub(t, f, { runtimes: new Map([[f.worker, { id: f.worker, state: 'running', pending: new Map([[q.requestId, q]]), turn: true, inFlight: 1, bgTasks: [] }]]) });
  await waitFor(() => h.sent.length === 1);
  assert.equal(h.sent[0].uuid, crew.attentionUuid(f.worker, q.requestId));
});

test('answered, or its process gone, before the note went out: nothing is sent', async (t) => {
  const h = await hub(t, family(), { paused: true }); h.run({ turn: true });
  const q = ask(), other = ask();
  h.asks(q, other);
  assert.equal(h.effects.list().length, 2);
  h.asks(other);
  assert.deepEqual(h.effects.list().map((r) => r.key), [crew.attentionKey(h.worker, other.requestId)], 'the answered one is no longer owed');
  h.engine.emit('exit', h.worker, { code: 1, signal: null, expected: true });
  assert.deepEqual(h.effects.list(), []);

  // Owed from before a restart, with nobody left to cancel it: looked at again right before it goes.
  for (const gone of ['answered', 'no process']) {
    const id = randomUUID();
    h.effects.enqueue('worker_result', crew.attentionKey(h.worker, id), { taskId: id, worker: h.worker, parent: h.boss, nid: crew.attentionUuid(h.worker, id), requestId: id, notice: gone });
  }
  h.runtimes.clear(); h.effects.start();
  await waitFor(() => !h.effects.pending('worker_result'));
  assert.equal(h.sent.length, 0);
});

test('a worker that is still starting has not said what it waits for: the note is kept until it has', async (t) => {
  const h = await hub(t, family(), { paused: true }); const rt = h.run({ turn: true }), q = ask(), key = crew.attentionKey(h.worker, q.requestId);
  h.asks(q);
  rt.state = 'starting'; rt.pending = new Map();
  h.effects.start();
  await waitFor(() => effectsDb.get('worker_result', key)!.due > Date.now() + 1000); await h.quiet();
  assert.deepEqual([h.sent, effectsDb.get('worker_result', key)!.attempts], [[], 0], 'put off, and no failure');
  rt.state = 'running'; rt.pending = new Map([[q.requestId, q]]);
  h.effects.retryNow('worker_result', key);
  await waitFor(() => h.sent.length === 1);
});

test('answered, or its process gone, while the boss was starting: the note is not sent, and that is no failure', async (t) => {
  for (const how of ['answered', 'gone', 'stopping', 'starting'] as const) {
    const h = await hub(t); const rt = h.run({ turn: true }), q = ask(), key = crew.attentionKey(h.worker, q.requestId);
    let begun = false, go = () => {};
    h.engine.starting = () => { begun = true; return new Promise<void>((done) => { go = done; }); };
    h.asks(q);
    await waitFor(() => begun);
    if (how === 'answered') rt.pending = new Map(); else if (how === 'gone') h.runtimes.clear(); else rt.state = how;
    go(); await h.quiet();
    assert.deepEqual(h.sent, [], how);
    const row = effectsDb.get('worker_result', key);
    if (how === 'starting') { // it has not said yet: put off, and told once it has
      assert.deepEqual([row!.attempts, row!.due > Date.now()], [0, true]);
      rt.state = 'running'; h.engine.starting = null; h.effects.retryNow('worker_result', key);
      await waitFor(() => h.sent.length === 1);
    } else assert.equal(row, undefined, how);
    await h.server.shutdown(200); t.mock.timers.reset();
  }
});

test('no note for a chat that is no worker, or when the worker or its boss is archived', async (t) => {
  const h = await hub(t); h.run({ turn: true });
  h.engine.emit('interactions', h.boss, [ask()]);
  prefs.set(h.worker, { archived: 1 }); h.asks(ask());
  prefs.set(h.worker, { archived: 0 }); prefs.set(h.boss, { archived: 1 }); h.asks(ask());
  await h.quiet();
  assert.deepEqual([h.sent, h.effects.list()], [[], []]);
});

test('over the server, a finish waits for background tasks, and pages hear only of turns that answered someone', async (t) => {
  const h = await hub(t), rt = h.run({ bgTasks: [TASK] }), a = h.task();
  const ws = new WebSocket(`${origin.replace('http', 'ws')}/ws`, { origin }), turns: any[] = [];
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'turn') turns.push(m); });
  await once(ws, 'open');
  h.engine.emit('turn', h.worker, { uuids: [a], text: 'S'.repeat(9000), error: false, stopped: false, autonomous: false });
  h.tick(); await h.quiet();
  assert.deepEqual([h.sent, crew.openTasks(h.worker)], [[], [a]]);
  assert.deepEqual((await h.call('list_workers')).workers.map((w: any) => [w.settling, w.open_tasks]), [[true, 1]]);
  rt.bgTasks = []; h.engine.emit('bg', h.worker, []); h.engine.emit('turnStart', h.worker);
  h.engine.emit('turn', h.worker, { uuids: [], text: 'B'.repeat(9000), error: false, stopped: false, autonomous: true });
  await waitFor(() => h.sent.length === 1);
  assert.match(h.sent[0].text, /finished its turn\.[\s\S]*B\n\n\[Truncated: showing 59\d\d of 9000 chars\. /, 'the real length is told');
  h.engine.emit('turn', h.worker, { uuids: ['x'], text: 'last', error: false, stopped: false, autonomous: false });
  await waitFor(() => turns.some((m) => m.text === 'last'));
  assert.deepEqual(turns, [{ t: 'turn', id: h.worker, uuids: [a], text: 'S'.repeat(8000), error: false, stopped: false }, { t: 'turn', id: h.worker, uuids: ['x'], text: 'last', error: false, stopped: false }]);
  ws.terminate();
});

test('over the server, a worker that dies with tasks running is told as broken, with its last words', async (t) => {
  const h = await hub(t); h.run({ bgTasks: [TASK] });
  h.engine.emit('turn', h.worker, { uuids: [h.task()], text: 'Build started.', autonomous: false });
  h.runtimes.clear(); h.engine.emit('bg', h.worker, []); h.engine.emit('exit', h.worker, { code: 1, signal: null, expected: false });
  await waitFor(() => h.sent.length === 1);
  assert.match(h.sent[0].text, /ended its turn with an error\. Its background work had not finished\.[\s\S]*\n\nBuild started\.$/);
});

test('over the server, stopping a worker whose finish waits is told to its boss as stopped, whoever stops it and however', async (t) => {
  const h = await hub(t);
  const held = () => crew.settling.get(h.worker);
  const hold = () => { h.run({ bgTasks: [TASK] }); h.engine.emit('turn', h.worker, { uuids: [h.task()], text: 'Build started.', autonomous: false }); };
  const told = async (what: string) => { await waitFor(() => h.sent.length === 1, what); const { text } = h.sent.splice(0)[0]; assert.doesNotMatch(text, /finished its turn/, what); return text; };
  const ws = new WebSocket(`${origin.replace('http', 'ws')}/ws`, { origin }), answers = new Map<number, (m: any) => void>(); let rid = 0;
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.t === 'res') answers.get(m.rid)?.(m); });
  await once(ws, 'open'); t.after(() => ws.terminate());
  const say = (m: object) => new Promise<any>((done) => { answers.set(++rid, done); ws.send(JSON.stringify({ ...m, id: h.worker, rid })); });
  // The owner stops its process: the tasks go first, then the process, as asked.
  Object.assign(h.engine, { stop: async (id: string) => { h.runtimes.get(id).bgTasks = []; h.engine.emit('bg', id, []); await pause(); h.runtimes.delete(id); h.engine.emit('exit', id, { code: 0, signal: null, expected: true }); } });
  hold(); assert.equal((await say({ t: 'stop' })).ok, true);
  assert.match(await told('stop'), /your worker "Coder" .* was stopped\. Its background work had not finished\.[\s\S]*\n\nBuild started\.$/);
  // Its boss does.
  hold(); assert.deepEqual((await h.call('stop_worker', { id: h.worker })).bg_stop_requested, ['Long build']);
  assert.match(await told('stop_worker'), /was stopped\. Its background work had not finished\. Stop requested, end not confirmed: Long build\./);
  h.engine.emit('bg', h.worker, []); await h.quiet();
  assert.deepEqual([h.sent, crew.openTasks(h.worker), held()], [[], [], null], 'once');
  // The stop cannot be put on record: whoever asks is told, and nothing is sent to the worker.
  hold(); h.did.length = 0;
  const put = t.mock.method(crew.settling, 'put', () => { throw new Error('disk'); });
  assert.match((await h.call('stop_worker', { id: h.worker })).error, /nothing was stopped/);
  for (const m of [{ t: 'stop' }, { t: 'stopTask', taskId: 'b1' }]) { const r = await say(m); assert.deepEqual([r.ok, /nothing was stopped/.test(r.error)], [false, true], m.t); }
  put.mock.restore();
  assert.deepEqual([h.did, h.runtimes.has(h.worker), crew.dues.stoppingTasks(h.worker), held()!.cancelled, held()!.stops], [[], true, [], undefined, undefined]);
  // One task: it ends and Claude speaks of it before the request is confirmed.
  const control = h.engine.control; let confirm = () => {}, seen: unknown;
  h.engine.control = async () => { seen = held()!.stops; await new Promise<void>((done) => { confirm = done; }); };
  const stopping = say({ t: 'stopTask', taskId: 'b1' });
  await waitFor(() => seen); assert.deepEqual(seen, { b1: 'Long build' });
  h.runtimes.get(h.worker).bgTasks = []; h.engine.emit('bg', h.worker, []);
  h.engine.emit('turn', h.worker, { uuids: [], text: 'The build was stopped.', autonomous: true }); await h.quiet();
  assert.equal(h.sent.length, 0, 'nothing is told while the answer is out');
  h.engine.control = control; confirm(); assert.equal((await stopping).ok, true);
  await waitFor(() => h.sent.length === 1, 'the finish');
  assert.match(h.sent[0].text, /Its background work had not finished\. Stop requested, end not confirmed: Long build\.[\s\S]*The build was stopped\.$/);
});

test('a finish the hub missed is not told while background tasks still run: its words are held until they end', async (t) => {
  const h = await hub(t), rt = h.run({ bgTasks: [TASK] }), a = h.task();
  write(h.worker, user(a, null, 'Build it'), asst('r1', a, 'Build started.'));
  h.tick();
  await waitFor(() => crew.settling.get(h.worker)?.lastText === 'Build started.'); await h.quiet();
  assert.equal(h.sent.length, 0);
  rt.bgTasks = [];
  h.engine.emit('turn', h.worker, { uuids: [], text: 'Build passed.', autonomous: true });
  await waitFor(() => h.sent.length === 1);
  assert.match(h.sent[0].text, /\n\nBuild passed\.$/);
});

const taskOver = (uuid: string, parentUuid: string) => ({ ...user(uuid, parentUuid, '<task-notification><summary>Build ended</summary></task-notification>'), origin: { kind: 'task-notification' } });

test('a turn that ended while the hub was down is told as it ended, not as things stood before', async (t) => {
  const f = family(), a = randomUUID();
  crew.dues.add({ worker: f.worker, parent: f.boss, uuid: a, at: Date.now() - 200_000 });
  crew.settling.put(f.worker, { deadline: Date.now() - 1, lastText: 'Started', held: [a] });
  write(f.worker, user(a, null, 'Build it'), asst('r1', a, 'Started'), taskOver('n1', 'r1'), { ...asst('r2', 'n1', 'Final build failed'), isApiErrorMessage: true });
  const h = await hub(t, f);
  await waitFor(() => h.sent.length === 1); await h.quiet();
  assert.match(h.sent[0].text, /ended its turn with an error\.[^]*\n\nFinal build failed$/);
  assert.deepEqual([h.sent.length, crew.openTasks(f.worker), crew.settling.get(f.worker)], [1, [], null]);
});

test('two turns that ended in the same words: what broke after the second, while the hub was down, is told', async (t) => {
  const f = family(), a = randomUUID(), b = randomUUID(), r = randomUUID();
  const h = await hub(t, f); h.run({ bgTasks: [TASK] });
  crew.dues.add({ worker: f.worker, parent: f.boss, uuid: a, at: Date.now() });
  // The hub hears of both ends before any of it is in the transcript.
  h.engine.emit('turn', f.worker, { uuids: [a], text: 'Working', error: false, stopped: false, autonomous: false });
  h.engine.emit('turn', f.worker, { uuids: [b], text: 'Working', error: false, stopped: false, autonomous: false });
  assert.deepEqual([crew.settling.get(f.worker)!.held, crew.settling.get(f.worker)!.atKey], [[a], b]);
  await h.server.shutdown(200); t.mock.timers.reset();
  write(f.worker, user(a, null, 'Build it'), asst(`1${r}`, a, 'Working'), user(b, `1${r}`, 'How is it going?'), asst(`2${r}`, b, 'Working'),
    taskOver(`3${r}`, `2${r}`), { ...asst(`4${r}`, `3${r}`, 'Final build failed'), isApiErrorMessage: true });
  crew.settling.put(f.worker, { ...crew.settling.get(f.worker)!, deadline: Date.now() - 1 });
  const again = await hub(t, f);
  await waitFor(() => again.sent.length === 1); await again.quiet();
  assert.match(again.sent[0].text, /ended its turn with an error\.[^]*\n\nFinal build failed$/);
  assert.deepEqual([again.sent.length, crew.openTasks(f.worker), crew.settling.get(f.worker)], [1, [], null]);
});

test('after a restart only the task the transcript shows as answered is closed; one that never arrived stays open', async (t) => {
  for (const legacy of [false, true]) {
    const f = family(), a = randomUUID(), b = randomUUID();
    for (const uuid of [a, b]) crew.dues.add({ worker: f.worker, parent: f.boss, uuid, at: Date.now() - 200_000 });
    if (legacy) crew.settling.put(f.worker, { deadline: Date.now() - 1, lastText: 'Build started.' });
    write(f.worker, user(a, null, 'Build it'), asst(`r-${a}`, a, 'Build started.'));
    const bgTasks = legacy ? [] : [TASK], rt = { id: f.worker, state: 'running', pending: new Map(), turn: false, inFlight: 0, userCids: new Set<string>(), bgTasks };
    const h = await hub(t, f, { runtimes: new Map([[f.worker, rt]]) });
    if (!legacy) {
      assert.equal(crew.settling.get(f.worker), null);
      h.tick(); await waitFor(() => crew.settling.get(f.worker)); await h.quiet();
      assert.deepEqual([crew.settling.get(f.worker)!.held, h.sent], [[a], []]);
      rt.bgTasks = []; h.engine.emit('turn', f.worker, { uuids: [], text: 'Build passed.', autonomous: true });
    }
    await waitFor(() => h.sent.length === 1); h.tick(); await h.quiet();
    assert.deepEqual([h.sent.length, crew.openTasks(f.worker), crew.settling.get(f.worker)], [1, [b], null]);
    meta.set('crew_due', '[]'); await h.server.shutdown(200); t.mock.timers.reset();
  }
});

test('a worker open in a terminal is not told as finished while it works there, or its tasks still run', async (t) => {
  for (const how of ['busy', 'waiting', 'tasks'] as const) {
    const f = family(), a = randomUUID();
    crew.dues.add({ worker: f.worker, parent: f.boss, uuid: a, at: Date.now() - 200_000 });
    crew.settling.put(f.worker, { deadline: Date.now() - 1, lastText: 'Started', held: [a] });
    write(f.worker, user(a, null, 'Build it'), asst(`r1-${a}`, a, 'Started'));
    // The timers of the settler are real here, so it is stepped by hand: what this pins is what http.ts tells it.
    const deps: any[] = [], made = t.mock.method(crew.WorkerSettler.prototype, 'restore', function (this: any) { deps.push(this.d); });
    const h = await hub(t, f); made.mock.restore();
    const row = { sessionId: f.worker, alive: true, pid: 77, kind: 'interactive', entrypoint: 'cli', status: how === 'tasks' ? 'idle' : how, startedAt: 1 };
    h.rows.push(row);
    const [d] = deps;
    const view = h.catalog.view.bind(h.catalog); let bgTasks = how === 'tasks' ? 1 : 0;
    t.mock.method(h.catalog, 'view', (id: string) => { const v = view(id); return v && id === f.worker ? { ...v, bgTasks } : v; });
    assert.equal(h.catalog.view(f.worker)!.where, 'terminal');
    assert.deepEqual([d.isBusy(f.worker), d.hasExternalBg(f.worker)], [how !== 'tasks', how === 'tasks']);
    h.run(); assert.deepEqual([d.isBusy(f.worker), d.hasExternalBg(f.worker)], [false, false], 'its process here counts first'); h.runtimes.clear();
    const s = new crew.WorkerSettler(d); s.restore(); await pause();
    assert.deepEqual([h.sent, crew.openTasks(f.worker)], [[], [a]]);
    write(f.worker, taskOver(`n-${a}`, `r1-${a}`), asst(`r2-${a}`, `n-${a}`, 'Done in the terminal'));
    row.status = 'idle'; bgTasks = 0; s.onDeadline(f.worker);
    await waitFor(() => h.sent.length === 1);
    assert.match(h.sent[0].text, /finished its turn\.[^]*\n\nDone in the terminal$/);
    s.dispose(); await h.server.shutdown(200); t.mock.timers.reset(); t.mock.restoreAll();
  }
});

/** What Gemini is given for a tool call: scripts/boss-mcp.mjs itself, over its own stdio. */
async function bossTool(boss: string, name: string, url = origin): Promise<string> {
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../scripts/boss-mcp.mjs')], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH, SB_URL: url, SB_SESSION: boss, SB_TOKEN: crew.crewToken(boss) } });
  let out = ''; child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })}\n`);
    await waitFor(() => out.includes('\n'), 'the tool');
    return JSON.parse(out).result.content[0].text;
  } finally { child.kill('SIGKILL'); await once(child, 'exit'); }
}

test('the boss is never given cut JSON: spacing goes first, and what is still too long is said to be', async (t) => {
  let result: string[] = [];
  const stub = http.createServer((q, r) => { q.resume(); r.end(JSON.stringify({ ok: true, result })); }).listen(0, '127.0.0.1');
  await once(stub, 'listening'); t.after(() => { stub.closeAllConnections(); stub.close(); });
  const url = `http://127.0.0.1:${(stub.address() as net.AddressInfo).port}`, told = () => bossTool('boss', 'list_workers', url);
  result = ['short']; assert.equal(await told(), JSON.stringify(result, null, 1));
  result = Array.from({ length: 10_000 }, () => 'xyz'); result[0] = 'xy'; // 6 each with its comma, and one bracket more
  assert.equal(JSON.stringify(result).length, 60_000); assert.equal(await told(), JSON.stringify(result), 'whole, without spacing');
  result[0] = 'xyz'; assert.deepEqual(JSON.parse(await told()), { truncated: true, error: 'Tool output exceeded 60000 characters.' });
});

test('six workers with much to tell of each: list_workers is still whole JSON', async (t) => {
  const f = family(), ids = [f.worker, ...Array.from({ length: 5 }, () => randomUUID())];
  for (const id of ids.slice(1)) prefs.set(id, { created_by: 'ui', cwd: dir, worker_of: f.boss, name: 'Coder' });
  const h = await hub(t, f);
  for (const reply of ['R', '"', '\u0001']) {
    for (const id of ids) {
      write(id, user(randomUUID(), null, 'Go'), asst(randomUUID(), '', reply.repeat(5000)));
      await h.catalog.refresh(id);
      const qs = Array.from({ length: 15 }, () => ask({ input: { questions: [{ question: 'Which "one"? '.repeat(30) }] } }));
      h.runtimes.set(id, { ...h.run(), id, turn: true, pending: new Map(qs.map((q) => [q.requestId, q])), bgTasks: Array.from({ length: 40 }, (_, i) => ({ task_id: `bash_${i}`, description: `Build ${i} ${'d'.repeat(200)}`, task_type: 'shell' })) });
    }
    h.runtimes.set(f.worker, { ...h.runtimes.get(ids[1]), id: f.worker });
    const whole = JSON.stringify(await h.call('list_workers')), told = await bossTool(f.boss, 'list_workers');
    assert.ok(whole.length < 54_000 && told.length < 60_000, `${whole.length}, ${told.length}`);
    const { workers } = JSON.parse(told);
    assert.deepEqual(workers, JSON.parse(whole).workers);
    assert.deepEqual(workers.map((w: any) => w.id).sort(), [...ids].sort());
    for (const w of workers) assert.deepEqual([w.status, w.title, w.bg_tasks.length, w.bg_tasks_omitted, w.waiting_for.length, w.waiting_for_omitted, w.last_reply_truncated, w.last_reply_chars, w.transcript_path],
      ['waiting', 'Coder', 12, 28, 8, 7, true, 5000, path.join(chatDir, `${w.id}.jsonl`)]);
  }
});

test('list_workers says where each worker stands, and what of its reply was cut', async (t) => {
  const h = await hub(t), a = h.task(), q = ask({ tool: 'Bash', input: { command: 'npm test' } });
  write(h.worker, user(a, null, 'Go'), asst('r1', a, 'R'.repeat(5000)));
  await h.catalog.refresh(h.worker);
  h.run({ turn: true, inFlight: 1, bgTasks: [{ ...TASK, task_type: 'shell' }, AMBIENT], pending: new Map([[q.requestId, q]]), effort: 'high' });
  const [w] = (await h.call('list_workers')).workers;
  assert.match(w.last_reply, /^R+\n\n\[Truncated: showing \d+ of 5000 chars\. See transcript_path for the rest\.\]$/);
  assert.ok(w.last_reply.length <= crew.LIST_REPLY_MAX);
  assert.deepEqual({ ...w, last_reply: '' }, {
    id: h.worker, title: 'Coder', status: 'waiting', model: '', effort: 'high', settling: false, open_tasks: 1, bg_tasks: [{ id: 'b1', what: 'Long build', type: 'shell' }],
    waiting_for: [{ requestId: q.requestId, tool: 'Bash', summary: 'Bash approval: npm test' }],
    last_reply: '', last_reply_truncated: true, last_reply_chars: 5000, transcript_path: path.join(chatDir, `${h.worker}.jsonl`),
  });
});

test('stop_worker stops the turn and the background tasks, and says which requests failed', async (t) => {
  const h = await hub(t), stop = () => h.call('stop_worker', { id: h.worker });
  assert.equal((await stop()).error, 'Not running here.');
  const rt = h.run({ turn: true, inFlight: 1, bgTasks: [TASK, { task_id: 'b2' }, AMBIENT] });
  h.engine.refuse.add('b2');
  assert.deepEqual(await stop(), { ok: true, stopped_turn: true, bg_stop_requested: ['Long build'], bg_stop_failed: ['b2'] });
  assert.deepEqual(h.did.splice(0), [['interrupt', h.worker], ['stop_task', h.worker, 'b1'], ['stop_task', h.worker, 'b2']]);
  Object.assign(rt, { turn: false, inFlight: 0, bgTasks: [TASK] });
  assert.deepEqual(await stop(), { ok: true, stopped_turn: false, bg_stop_requested: ['Long build'], bg_stop_failed: [] });
  assert.deepEqual(h.did.splice(0), [['stop_task', h.worker, 'b1']], 'no turn: nothing to interrupt');
  rt.turn = true; h.engine.refuse.add('interrupt');
  assert.equal((await stop()).error, 'refused', 'a turn that could not be stopped is not called stopped');
});
