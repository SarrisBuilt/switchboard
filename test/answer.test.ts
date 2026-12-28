// A tap on a lettered option (server/answer.ts): what counts as the open question, and that one answer goes out once. The door
// it comes in by is in decision-options.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { answer, openQuestion, typed } from '../server/answer.ts';

const CALL = ['**Needs your call:** Should the alarm run at night?', '', '**Recommend:** B, because sleep matters.', '', '- **A. Always on.** It can wake you.', '- **B. Days only.** Quiet from 10 PM.'].join('\n');
const said = (uuid: string, text: string) => JSON.stringify({ type: 'assistant', uuid, message: { content: [{ type: 'text', text }] } });
const user = (content: unknown, extra = {}) => ({ type: 'user', message: { content }, ...extra });
const dirOf = (t: { after(fn: () => void): void }) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-answers-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('typed: words and pictures of the owner, also queued while the chat was busy; nothing a program wrote', () => {
  const queued = (a: object) => ({ type: 'attachment', attachment: { type: 'queued_command', ...a } });
  for (const e of [user('A and F'), user([{ type: 'image' }]), queued({ commandMode: 'prompt', prompt: 'B' }), queued({ commandMode: 'prompt', prompt: [{ type: 'text', text: 'A, go' }] })]) assert.equal(typed(e), true, JSON.stringify(e));
  for (const e of [user([{ type: 'tool_result', content: 'x' }]), user('<task-notification>done</task-notification>'), user('<local-command-stdout>ok</local-command-stdout>'), user('hi', { isMeta: true }), user('[Request interrupted by user]'), user(''),
    queued({ commandMode: 'prompt', isMeta: true, prompt: 'hi' }), queued({ commandMode: 'task-notification', prompt: 'x' }), { type: 'attachment', attachment: { type: 'other', prompt: 'B' } }, { type: 'assistant' }]) assert.equal(typed(e), false, JSON.stringify(e));
});

test('openQuestion: the last offer since the owner\'s last message, also at the end of a long transcript', (t) => {
  const f = path.join(dirOf(t), 't.jsonl'), a = randomUUID(), b = randomUUID(), go = JSON.stringify(user('go'));
  const at = (...lines: string[]) => { fs.writeFileSync(f, lines.join('\n')); return openQuestion(f)?.ref; };
  assert.equal(at(go, said(a, CALL), JSON.stringify(user([{ type: 'tool_result', content: 'x' }])), said(b, 'Working on it.')), a);
  assert.deepEqual([openQuestion(f)!.recommend, openQuestion(f)!.options.map((o) => o.letter)], ['B', ['A', 'B']]);
  assert.equal(at(go, said(a, CALL), JSON.stringify(user('B'))), undefined);
  assert.equal(at(go, said(a, CALL), said(b, CALL)), b);
  assert.equal(at(go, said(a, CALL), said('no-id', CALL)), undefined, 'one that cannot be answered still takes the place of the one before');
  assert.equal(at(said(a, 'x'.repeat((1 << 20) + 10)), said(b, CALL), 'not json', 'null'), b);
});

test('one answer per question, on record across a restart', async (t) => {
  const dir = dirOf(t), file = path.join(dir, 't.jsonl'), id = randomUUID(), log = path.join(dir, 's', 'sent.json');
  let how: () => Promise<{ ok: boolean; error?: string; ambiguous?: boolean; alreadyAnswered?: boolean }> = async () => ({ ok: true }), out = 0, reaches = true, view: any = { status: 'idle', title: 'Chat' };
  const tap = (ref: string, letter: string, uuid: string, chat = id) => answer(chat, ref, letter, uuid, { stateDir: path.join(dir, 's'), file: () => file, view: () => view, send: async (sending) => { if (reaches) { sending(); out++; } return how(); } });
  const ask = () => { const ref = randomUUID(); fs.writeFileSync(file, said(ref, CALL)); return ref; };
  const q = ask(), mine = randomUUID();

  reaches = false; how = async () => { throw new Error('No line.'); };
  await assert.rejects(tap(q, 'A', mine), /No line/);
  assert.equal(fs.existsSync(log), false, 'nothing went out, nothing is on record');
  view = null; await assert.rejects(tap(q, 'A', mine), /gone/);
  view = { status: 'busy' }; await assert.rejects(tap(q, 'A', mine), /working right now/);
  view = { status: 'idle', title: 'Chat' }; await assert.rejects(tap(q, 'H', mine), /not one of the options/);
  reaches = true; how = async () => ({ ok: false, error: 'Busy in the terminal.' });
  await assert.rejects(tap(q, 'A', mine), /Busy in the terminal/);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8')), {}, 'refused for certain: off the record again');

  how = async () => ({ ok: true }); out = 0;
  const two = await Promise.all([tap(q, 'A', mine), tap(q, 'B', randomUUID())]);
  assert.deepEqual([two[0], two[1].alreadyAnswered, out], [{ ok: true, text: 'Sent A to Chat.' }, true, 1], 'two taps at once: one letter');
  assert.deepEqual(await tap(q, 'A', mine), { ok: true, text: 'Already sent.' });
  assert.deepEqual(await tap(q, 'B', mine), { ok: false, alreadyAnswered: true, text: 'That question was already answered with A.' }, 'the same id on another letter is no retry');
  assert.equal((await tap(q, 'B', randomUUID(), randomUUID())).ok, true, 'a branch of the chat holds the same question');
  assert.equal((await tap(randomUUID(), 'A', randomUUID())).alreadyAnswered, true, 'a stale card');

  for (const unsure of [async () => { throw new Error('The line dropped.'); }, async () => ({ ok: false, ambiguous: true, error: 'Delivery not confirmed.' })]) {
    const ref = ask(), uuid = randomUUID();
    how = unsure; out = 0;
    assert.equal((await tap(ref, 'A', uuid)).uncertain, true);
    how = async () => ({ ok: true });
    for (const u of [uuid, randomUUID()]) assert.equal((await tap(ref, 'A', u)).uncertain, true);
    assert.equal(out, 1, 'never sent a second time');
  }
  const refs = Object.keys(JSON.parse(fs.readFileSync(log, 'utf8')));
  await Promise.all(Array.from({ length: 5 }, async () => { const c = randomUUID(); assert.equal((await tap(ask(), 'A', randomUUID(), c).catch(() => ({ ok: false }))).ok !== undefined, true); }));
  assert.ok(refs.every((r) => r in JSON.parse(fs.readFileSync(log, 'utf8'))), 'answers in other chats leave the rest of the record');
});
