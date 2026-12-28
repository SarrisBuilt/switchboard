// Left unfinished: what the judge reads, how its answer is taken, which chats are judged when,
// which ones the list shows, and the owner's Mark done with its undo.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-progress-'));
process.env.SB_DATA = dir;
const { promptFor, parseVerdict, due, shown, QUIET } = await import('../server/progress.ts');
const { prefs, progressDb, mutate, undo } = await import('../server/db.ts');
const { unfinished } = await import('../web/src/status.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const user = (text: string) => ({ key: text, k: 'user' as const, at: 0, text });
const reply = (text: string) => ({ key: text, k: 'text' as const, at: 0, text });
const envelope = (result: string, is_error = false) => JSON.stringify({ result, is_error });

test('the judge reads the end in order and the first message when the end does not reach it', () => {
  const items = [user('build the report for Acme'), ...Array.from({ length: 40 }, (_, i) => reply(`step ${i} ${'x'.repeat(500)}`)), user('ok go'), reply('Done, shipped.')];
  const p = promptFor(items, 'Acme report', 3000);
  assert.ok(p.includes('OWNER: build the report for Acme'), 'first message kept');
  assert.match(p, /\[\.\.\. \d+ entries left out \.\.\.\]/);
  assert.ok(p.indexOf('OWNER: ok go') < p.indexOf('CLAUDE: Done, shipped.'), 'in order');
  assert.ok(p.trimEnd().endsWith('[END OF CHAT]'));
  assert.ok(p.length < 3000 + 600, 'within the budget');
  const short = promptFor([user('hi'), reply('hello')], 't');
  assert.ok(!short.includes('left out'), 'nothing left out of a short chat');
  assert.equal((short.match(/OWNER: hi/g) ?? []).length, 1, 'the first message is not repeated');
});

test("the owner's latest message is always read, however much work came after it", () => {
  const long = (i: number) => reply(`work ${i} ${'y'.repeat(2000)}`);
  const a = promptFor([user('start'), long(0), user('Update the report and deploy the app'), long(1), long(2), long(3), long(4), long(5)], 't', 3000);
  const b = promptFor([user('start'), long(0), user('Update the report only'), long(1), long(2), long(3), long(4), long(5)], 't', 3000);
  assert.ok(a.includes('OWNER: Update the report and deploy the app'));
  assert.notEqual(a, b);
  assert.ok(a.indexOf('OWNER: start') < a.indexOf('deploy the app') && a.indexOf('deploy the app') < a.indexOf('work 5'), 'in order');
});

test("the owner's answers to Claude's questions are read, and an open question says so", () => {
  const ask = (result?: string) => ({ key: 'q', k: 'tool' as const, at: 0, name: 'AskUserQuestion', summary: 'Deploy now?', done: result !== undefined, ...(result !== undefined ? { result } : {}) });
  const cancel = promptFor([user('go'), ask('Never mind, cancel this job')], 't');
  const yes = promptFor([user('go'), ask('Yes, deploy now')], 't');
  assert.notEqual(cancel, yes);
  assert.ok(cancel.includes('OWNER ANSWERED: Never mind, cancel this job'));
  assert.ok(promptFor([user('go'), ask()], 't').includes('UNANSWERED'));
});

test('a message with only a picture or a file is a request too', () => {
  const pic = { key: 'p', k: 'user' as const, at: 0, text: '', imgs: ['e/0'] };
  const done = [user('review this'), reply('Done: reviewed')];
  const p = promptFor([...done, pic], 't');
  assert.notEqual(p, promptFor(done, 't'));
  assert.ok(p.includes('OWNER: [attached: 1 picture]'));
  const file = { key: 'f', k: 'user' as const, at: 0, text: 'see this', files: [{ name: 'a.pdf', size: '1 KB', ref: 'x' }] };
  assert.ok(promptFor([file], 't').includes('OWNER: see this [attached: file a.pdf]'));
});

test('a long reply keeps its end, where the conclusion is', () => {
  const p = promptFor([user('go'), reply(`${'a'.repeat(5000)} THE END`)], 't');
  assert.ok(p.includes('THE END') && p.includes('[...]'));
});

test('a usable verdict is taken, anything else is not', () => {
  assert.deepEqual(parseVerdict(envelope('{"state":"stalled","line":"Left: ship it \u2014 then check"}')), { state: 'stalled', line: 'Left: ship it, then check' });
  assert.deepEqual(parseVerdict(envelope('Sure.\n{"state":"done","line":"Done: x"}')), { state: 'done', line: 'Done: x' });
  assert.equal(parseVerdict(envelope('{"state":"maybe","line":"x"}')), null);
  assert.equal(parseVerdict(envelope('{"state":"done","line":"  "}')), null);
  assert.equal(parseVerdict(envelope('{"state":"done","line":"x"}', true)), null);
  assert.equal(parseVerdict('not json'), null);
});

const now = 10 * QUIET;
const quiet = { archived: false, automation: false, hasTranscript: true, nPrompts: 3, status: 'closed' as const, bgTasks: 0, lastAt: now - QUIET - 1 };
const row = (over: object) => ({ session_id: 's', judged_at: quiet.lastAt, state: 'done' as const, line: 'Done: x', at: now, fails: 0, model: null, ...over });

test('a chat is judged once it is quiet, once per end', () => {
  assert.equal(due(quiet, undefined, null, now), true);
  assert.equal(due({ ...quiet, lastAt: now - 60_000 }, undefined, null, now), false, 'not quiet long enough');
  assert.equal(due({ ...quiet, status: 'busy' }, undefined, null, now), false);
  assert.equal(due({ ...quiet, bgTasks: 1 }, undefined, null, now), false);
  assert.equal(due({ ...quiet, archived: true }, undefined, null, now), false);
  assert.equal(due({ ...quiet, automation: true }, undefined, null, now), false);
  assert.equal(due(quiet, row({}), null, now), false, 'already read');
  assert.equal(due(quiet, row({ judged_at: quiet.lastAt - 5 }), null, now), true, 'new activity since the reading');
  assert.equal(due(quiet, undefined, quiet.lastAt, now), false, 'marked done');
  assert.equal(due(quiet, undefined, quiet.lastAt - 5, now), true, 'activity after the mark');
  assert.equal(due(quiet, row({ state: 'failed', fails: 1, at: now - 3600_000 }), null, now), true, 'a failure is tried again');
  assert.equal(due(quiet, row({ state: 'failed', fails: 1, at: now - 60_000 }), null, now), false, 'not straight away');
  assert.equal(due(quiet, row({ state: 'failed', fails: 3, at: 0 }), null, now), false, 'nor forever');
});

test('only the reading of the current end is shown', () => {
  assert.deepEqual(shown(row({ state: 'waiting', line: 'Needs you: pick' }), quiet.lastAt), { state: 'waiting', line: 'Needs you: pick' });
  assert.equal(shown(row({}), quiet.lastAt + 1), null);
  assert.equal(shown(row({ state: 'failed' }), quiet.lastAt), null);
  assert.equal(shown(undefined, quiet.lastAt), null);
});

test('Left unfinished lists waiting and stalled chats, the longest forgotten first', () => {
  const s = (id: string, over: object) => ({ id, archived: false, automation: false, status: 'closed', error: null, unread: false, lastAt: 100, lastAsstAt: 100, markedDone: false, progress: null, ...over });
  const xs = [
    s('new', { lastAt: 300, progress: { state: 'stalled', line: 'Left: a' } }),
    s('old', { lastAt: 100, progress: { state: 'waiting', line: 'Needs you: b' } }),
    s('finished', { progress: { state: 'done', line: 'Done: c' } }),
    s('marked', { markedDone: true, progress: { state: 'stalled', line: 'Left: d' } }),
    s('unread', { unread: true, progress: { state: 'stalled', line: 'Left: e' } }),
    s('archived', { archived: true, progress: { state: 'stalled', line: 'Left: f' } }),
    s('unread-yet', {}),
  ] as any[];
  assert.deepEqual(unfinished(xs).map((x) => x.id), ['old', 'new']);
});

test('Mark done is undone like any other edit', () => {
  const token = mutate('Marked done', [['prefs', 'chat', ['done_at']]], () => prefs.set('chat', { done_at: 123 }));
  assert.equal(prefs.get('chat')?.done_at, 123);
  assert.equal(undo(token).ok, true);
  assert.equal(prefs.get('chat')?.done_at, null);
  progressDb.put(row({ session_id: 'chat' }));
  assert.equal(progressDb.get('chat')?.line, 'Done: x');
});

test('Switchboard\'s own messages are named as notices, never as the owner, and never take the place of the owner\'s asks', () => {
  const from = (kind: 'heartbeat' | 'worker_result' | 'worker_assignment', text: string) => ({ ...user(text), origin: { kind } });
  const items = [from('worker_assignment', 'the brief'), user('first ask'), reply('ok'), user('latest ask'), ...Array.from({ length: 12 }, (_, i) => from('heartbeat', `beat ${i} ${'b'.repeat(900)}`)),
    from('worker_result', `result ${'r'.repeat(2000)}`), reply('Going on.')];
  const p = promptFor(items, 't', 3000);
  assert.ok(p.includes('OWNER: first ask') && p.includes('OWNER: latest ask'), 'both kept');
  assert.equal(p.match(/OWNER:/g)!.length, 2);
  assert.match(p, /\nWORKER RESULT: result r{100,} \[\.\.\.\]\n/);
  const all = promptFor(items, 't', 100_000);
  assert.ok(all.includes('WORKER ASSIGNMENT: the brief'));
  assert.equal(all.match(/HEARTBEAT: beat \d+ b+ \[\.\.\.\]/g)!.length, 12, 'cut to size');
  assert.ok(!promptFor([user('a'), from('heartbeat', ' ')], 't').includes('HEARTBEAT'), 'an empty one says nothing');
  assert.ok(promptFor([user('Standing note (not from the owner): heartbeat.')], 't').includes('OWNER: Standing note'), 'the words decide nothing');
});

test('a worker chat is not judged: it answers to its boss', () => {
  assert.equal(due({ ...quiet, workerOf: 'boss' }, undefined, null, now), false);
  assert.equal(due({ ...quiet, workerOf: null }, undefined, null, now), true);
});
