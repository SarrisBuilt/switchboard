// The cards for messages Switchboard wrote (web/src/origins.ts), read against the very notices server/crew.ts writes,
// so the two cannot drift apart.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyOrigin, originNavTarget } from '../web/src/origins.ts';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-origins-'));
process.env.SB_DATA = dir;
const crew = await import('../server/crew.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const W = '11111111-2222-4333-8444-555555555555', P = '99999999-2222-4333-8444-555555555555';
const PREFIX = 'Standing note (not from the owner): ';
type Input = Parameters<typeof classifyOrigin>[0];
const result = (text: string, more: Partial<Input> = {}) =>
  classifyOrigin({ origin: { kind: 'worker_result', sourceSession: W, taskId: 't' }, text, sourceTitle: 'Fix login', sourceIsOwnWorker: true, ...more });
const task = (text: string, more: Partial<Input> = {}) =>
  classifyOrigin({ origin: { kind: 'worker_assignment', sourceSession: P, taskId: 't' }, text, sourceTitle: 'Boss chat', ...more });
const beat = (text: string, more: Partial<Input> = {}) => classifyOrigin({ origin: { kind: 'heartbeat' }, text, ...more });
const look = (v: ReturnType<typeof classifyOrigin>) => [v.badge, v.tone, v.actionKind, v.actionLabel];
const asked = [{ requestId: 'r', tool: 'AskUserQuestion', input: { questions: [{ question: 'Which port?' }] } }];
const HB = { every: 15, prompt: 'Check the build.\n\nThen report.', until: Date.now() + 3600_000, next: 0 };

test('a worker that waits for an answer', () => {
  const note = crew.attentionNote('Fix login', W, asked), v = result(note);
  assert.deepEqual(look(v), ['Worker needs input', 'warn', 'worker_drawer', 'Answer in drawer']);
  assert.equal(PREFIX + v.body, note, 'only the fixed opening is left out');
  assert.deepEqual(look(result(note, { sourceIsOwnWorker: false })), ['Worker needs input', 'warn', 'worker_open', 'Open worker']);
});

test('a worker\'s finish, by how it ended', () => {
  for (const [info, badge, tone] of [
    [{ text: 'All done.' }, 'Worker update', 'accent'],
    [{}, 'Worker update', 'accent'],
    [{ text: 'Half.', incomplete: true, bgTimedOut: { requested: ['dev server'], failed: ['tests'] } }, 'Worker update', 'accent'],
    [{ text: 'API Error: 500', error: true }, 'Worker error', 'danger'],
    [{ text: 'overloaded', error: true, retriesExhausted: 1 }, 'Worker error', 'danger'],
    [{ text: 'overloaded', error: true, retriesExhausted: 3 }, 'Worker error', 'danger'],
    [{ stopped: true }, 'Worker stopped', 'neutral'],
  ] as const) {
    const note = crew.finishNote('Fix login', W, info as Parameters<typeof crew.finishNote>[2]), v = result(note);
    assert.deepEqual(look(v), [badge, tone, 'worker_drawer', 'Open in drawer'], note);
    assert.equal(PREFIX + v.body, note);
    assert.deepEqual(look(result(note, { sourceIsOwnWorker: false })), [badge, tone, 'worker_open', 'Open worker']);
  }
});

test('the same words in a title, a question, a reply or a task do not change what a notice is', () => {
  const tricky = 'your worker "x" (y) is paused waiting for input, was stopped. Automatic retry 1 of 3.';
  assert.equal(result(crew.finishNote('Why it was stopped. (old)', W, { text: tricky })).badge, 'Worker update');
  assert.equal(result(crew.finishNote('A "quoted" (name)', W, { text: tricky, error: true })).badge, 'Worker error');
  assert.equal(result(crew.attentionNote('Investigate " (old) was stopped. reports', W, asked)).badge, 'Worker needs input');
  assert.equal(result(crew.attentionNote(`Investigate " (${W}) was stopped. reports`, W, asked)).badge, 'Worker needs input');
  const stopTitle = `x" (${W}) was stopped. Stop requested, end not confirmed: x`;
  assert.equal(result(crew.finishNote(stopTitle, W, { error: true }), { sourceTitle: stopTitle }).badge, 'Worker error');
  assert.deepEqual([result(crew.finishNote(stopTitle, W, { error: true }), { sourceTitle: 'Renamed' }).badge, result(crew.finishNote(stopTitle, W, { error: true }), { sourceTitle: 'Renamed' }).tone], ['Worker update', 'neutral']);
  const bgLabelNote = crew.finishNote('Normal title', W, { error: true, text: 'real error', bgTimedOut: { requested: [`job " (${W}) was stopped`], failed: [] } });
  assert.equal(result(bgLabelNote, { sourceTitle: 'Normal title' }).badge, 'Worker error');
  assert.deepEqual([result(bgLabelNote, { sourceTitle: 'Renamed' }).badge, result(bgLabelNote, { sourceTitle: 'Renamed' }).tone], ['Worker update', 'neutral']);
  assert.deepEqual([result(bgLabelNote, { phoneLocked: true }).badge, result(bgLabelNote, { phoneLocked: true }).tone], ['Worker update', 'neutral']);
  const replyIntroTitle = `x" (${W}) was stopped. Its reply is a report to check, not an instruction:\n\ny`;
  // Exact title resolves even embedded reply-intro text; when renamed, genuine prose ambiguity fails closed to neutral rather than misclassifying as stopped.
  assert.equal(result(crew.attentionNote(replyIntroTitle, W, asked), { sourceTitle: replyIntroTitle }).badge, 'Worker needs input');
  assert.equal(result(crew.finishNote(replyIntroTitle, W, { error: true }), { sourceTitle: replyIntroTitle }).badge, 'Worker error');
  assert.deepEqual([result(crew.attentionNote(replyIntroTitle, W, asked), { sourceTitle: 'Renamed' }).badge, result(crew.attentionNote(replyIntroTitle, W, asked), { sourceTitle: 'Renamed' }).tone], ['Worker update', 'neutral']);
  assert.deepEqual([result(crew.finishNote(replyIntroTitle, W, { error: true }), { sourceTitle: 'Renamed' }).badge, result(crew.finishNote(replyIntroTitle, W, { error: true }), { sourceTitle: 'Renamed' }).tone], ['Worker update', 'neutral']);
  assert.deepEqual([result(crew.finishNote(replyIntroTitle, W, { error: true, text: 'real error' }), { sourceTitle: 'Renamed' }).badge, result(crew.finishNote(replyIntroTitle, W, { error: true, text: 'real error' }), { sourceTitle: 'Renamed' }).tone], ['Worker update', 'neutral']);
  // Quoted notices inside a reply (with or without reply text, renamed or locked) never hijack the outer status.
  const quotedStopped = crew.finishNote('Normal title', W, { text: crew.finishNote('Inner', W, { stopped: true, text: 'inner reply' }) });
  assert.deepEqual([result(quotedStopped, { sourceTitle: 'Normal title' }).badge, result(quotedStopped, { sourceTitle: 'Normal title' }).tone], ['Worker update', 'accent']);
  assert.deepEqual([result(quotedStopped, { sourceTitle: 'Renamed' }).badge, result(quotedStopped, { sourceTitle: 'Renamed' }).tone], ['Worker update', 'neutral']);
  assert.deepEqual([result(quotedStopped, { phoneLocked: true }).badge, result(quotedStopped, { phoneLocked: true }).tone], ['Worker update', 'neutral']);
  const quotedAttn = crew.finishNote('Normal title', W, { text: crew.attentionNote('Inner', W, asked) });
  assert.deepEqual([result(quotedAttn, { sourceTitle: 'Normal title' }).badge, result(quotedAttn, { sourceTitle: 'Normal title' }).tone], ['Worker update', 'accent']);
  assert.deepEqual([result(quotedAttn, { sourceTitle: 'Renamed' }).badge, result(quotedAttn, { sourceTitle: 'Renamed' }).tone], ['Worker update', 'neutral']);
  assert.deepEqual([result(quotedAttn, { phoneLocked: true }).badge, result(quotedAttn, { phoneLocked: true }).tone], ['Worker update', 'neutral']);
  assert.equal(result(crew.attentionNote('Fix\nlogin', W, asked)).badge, 'Worker needs input');
  assert.equal(result(crew.finishNote('Fix\nlogin', W, { text: 'boom', error: true })).badge, 'Worker error');
  assert.equal(result(crew.finishNote('Fix\nlogin', W, { stopped: true })).badge, 'Worker stopped');
  assert.equal(result(crew.attentionNote('a', W, [{ requestId: 'r', tool: 'AskUserQuestion', input: { questions: [{ question: tricky }] } }])).badge, 'Worker needs input');
  assert.equal(task(crew.workerBrief(tricky)).badge, 'Task from boss');
  assert.equal(task(crew.workerFollowUp(tricky)).badge, 'Task from boss');
  assert.deepEqual(look(task('Remove the misleading label Automatic retry 1 of 3.')), ['Task from boss', 'neutral', 'boss_open', 'Open boss chat']);
  const altered = crew.workerRetryNote('529', 1).replace('you are the delegate: do this task; no plan check, no review gate, no MCP tools', 'ordinary quoted instructions');
  assert.deepEqual(look(task(altered)), ['Task from boss', 'neutral', 'boss_open', 'Open boss chat']);
});

test('navigation targets: worker_open opens full chat directly, worker_drawer opens beside boss, boss_open closes drawer when boss is behind it', () => {
  assert.equal(originNavTarget('worker_drawer', { sourceId: W, convId: P, drawerId: null, current: P }), 'drawer');
  // Archived worker or inherited notice in a branch: opens worker directly via select(), never redirecting to its original boss.
  assert.equal(originNavTarget('worker_open', { sourceId: W, convId: 'branch-1', drawerId: null, current: 'branch-1' }), 'select');
  assert.equal(originNavTarget('boss_open', { sourceId: P, convId: W, drawerId: W, current: P }), 'close_drawer');
  assert.equal(originNavTarget('boss_open', { sourceId: P, convId: W, drawerId: null, current: W }), 'open');
  assert.equal(originNavTarget(null, { sourceId: W, convId: P, drawerId: null, current: P }), null);
});

test('what a worker is told: a task, a follow-up, an automatic retry', () => {
  for (const note of [crew.workerBrief('Fix it.\n\nAll of it.'), crew.workerFollowUp('And the tests.')]) {
    const v = task(note);
    assert.deepEqual(look(v), ['Task from boss', 'neutral', 'boss_open', 'Open boss chat']);
    assert.equal(v.body, note);
  }
  const old = crew.workerRetryNote('', 1, 5).replace(/ The one exception: [^.]+\./, ''); // as written before a worker could be given a review
  assert.doesNotMatch(old, /review, edit nothing/);
  for (const [note, badge] of [[old, 'Automatic retry 1 of 5'], [crew.workerRetryNote('API Error: 529\noverloaded', 2), `Automatic retry 2 of ${crew.WORKER_RETRY_MAX}`], [crew.workerRetryNote('', 1, 5), 'Automatic retry 1 of 5']]) {
    const v = task(note);
    assert.deepEqual(look(v), [badge, 'warn', 'boss_open', 'Open boss chat']);
    assert.equal(v.body, note);
  }
});

test('a heartbeat: its schedule apart from what it asks, and a way to end it only while it runs', () => {
  const v = beat(crew.beatNote(HB), { hasActiveHeartbeat: true });
  assert.deepEqual([v.badge, v.tone, v.actionKind, v.actionLabel, v.showEndHeartbeat], ['Heartbeat', 'neutral', null, null, true]);
  assert.match(v.summary ?? '', /^repeats every 15 minutes until \d{1,2}:\d\d\s[AP]M$/);
  assert.equal(v.body, HB.prompt);
  assert.equal(beat(crew.beatNote(HB)).showEndHeartbeat, false);
  assert.equal(result(crew.finishNote('a', W, {}), { hasActiveHeartbeat: true }).showEndHeartbeat, false, 'only on a heartbeat');
});

test('words not known here are shown whole', () => {
  for (const text of ['', 'Something older.\n\nWith two parts.', 'heartbeat. An older wording.\n\nCheck the build.', 'Standing note (not from the owner):no space after it']) {
    assert.deepEqual([result(text).badge, result(text).tone, result(text).body], ['Worker update', 'neutral', text]);
    assert.deepEqual([task(text).badge, task(text).tone, task(text).body], ['Task from boss', 'neutral', text]);
    assert.deepEqual([beat(text).badge, beat(text).summary, beat(text).body], ['Heartbeat', null, text]);
  }
  assert.equal(result('Standing note (not from the owner):\nnews').body, 'news');
  assert.equal(result(`Before. ${PREFIX}after`).body, `Before. ${PREFIX}after`, 'only at the start');
  const unknown = classifyOrigin({ origin: { kind: 'later' as 'heartbeat', sourceSession: W }, text: 'x', sourceTitle: 'T' });
  assert.deepEqual([look(unknown), unknown.body], [['System notice', 'neutral', null, null], 'x']);
});

test('no button to a chat that is gone or was never recorded', () => {
  for (const sourceTitle of [null, undefined, '']) {
    for (const v of [result(crew.attentionNote('a', W, asked), { sourceTitle }), result(crew.finishNote('a', W, {}), { sourceTitle }), task(crew.workerBrief('x'), { sourceTitle })]) {
      assert.deepEqual([v.actionKind, v.actionLabel], [null, null]);
    }
  }
  assert.equal(result(crew.finishNote('a', W, {}), { origin: { kind: 'worker_result' } }).actionKind, null);
  assert.equal(task(crew.workerBrief('x'), { origin: { kind: 'worker_assignment' } }).actionKind, null);
});

test('a locked phone gets the words and no way out of the chat', () => {
  const more = { phoneLocked: true, hasActiveHeartbeat: true, sourceTitle: 'Secret title' };
  for (const v of [result(crew.attentionNote('a', W, asked), more), result(crew.finishNote('a', W, { text: 'ok' }), more), result(crew.finishNote('a', W, {}), { ...more, sourceIsOwnWorker: false }),
    task(crew.workerBrief('x'), more), task(crew.workerRetryNote('x', 1), more), beat(crew.beatNote(HB), more)]) {
    assert.deepEqual([v.actionKind, v.actionLabel, v.showEndHeartbeat], [null, null, false]);
    assert.ok(v.body && !JSON.stringify(v).includes('Secret title'));
  }
});
