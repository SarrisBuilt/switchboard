// Fixtures pin the transcript adapter: rewinds, compaction, parallel tools, interrupts,
// queued prompts, harness turns, partial writes. Shapes copied from real 2.1.28x transcripts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Conversation, MetaAcc, classifyUserText, toolSummary, promptTitle, pictureIn } from '../server/transcript.ts';
import { readLines, readAt, parse } from '../server/jsonl.ts';

let n = 0;
const T = (s: number) => new Date(Date.UTC(2026, 9, 1, 12, 0, s)).toISOString();
const user = (uuid: string, parentUuid: string | null, content: unknown, extra: object = {}) =>
  ({ type: 'user', uuid, parentUuid, isSidechain: false, timestamp: T(n++), message: { role: 'user', content }, ...extra });
const asst = (uuid: string, parentUuid: string | null, mid: string, block: object, extra: object = {}) =>
  ({ type: 'assistant', uuid, parentUuid, isSidechain: false, timestamp: T(n++), message: { id: mid, role: 'assistant', content: [block] }, ...extra });
const sys = (uuid: string, parentUuid: string | null, subtype: string, extra: object = {}) =>
  ({ type: 'system', uuid, parentUuid, subtype, isSidechain: false, timestamp: T(n++), ...extra });

const run = (entries: object[]) => {
  const c = new Conversation();
  const changes = entries.map((e) => c.consume(e));
  return { c, changes, kinds: c.list.map((i) => `${i.k}${i.note ? `:${i.note}` : ''}`) };
};

test('linear chat with a tool call pairs the result', () => {
  const { c, kinds } = run([
    user('u1', null, 'hello', { origin: { kind: 'human' }, promptSource: 'typed' }),
    asst('a1', 'u1', 'm1', { type: 'thinking', thinking: '' }),
    asst('a2', 'a1', 'm1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la\necho hi' } }),
    user('r1', 'a2', [{ type: 'tool_result', tool_use_id: 't1', content: 'file.txt' }]),
    asst('a3', 'r1', 'm2', { type: 'text', text: 'Done.' }),
  ]);
  assert.deepEqual(kinds, ['user', 'tool', 'text']);
  const tool = c.list[1];
  assert.equal(tool.summary, 'ls -la');
  assert.equal(tool.result, 'file.txt');
  assert.equal(tool.done, true);
  // empty thinking block still counts as block 0 of m1, so the tool is block 1
  assert.equal(tool.bi, 1);
  assert.equal(c.list[2].mid, 'm2');
  assert.equal(c.list[2].bi, 0);
});

test('a branch cut: the tip, where it ends on screen, and what it may be cut at', () => {
  const { c } = run([
    user('u1', null, 'go'),
    asst('a1', 'u1', 'm1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }),
    user('r1', 'a1', [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }]),
    asst('a2', 'r1', 'm2', { type: 'text', text: 'Done.' }),
  ]);
  assert.equal(c.tip, 'a2');
  assert.equal(c.cutKey('r1'), 'a1'); // the result entry has no item of its own: its call's card
  assert.equal(c.cutKey('a2'), 'a2');
  assert.equal(c.cutKey('nope'), null);
  assert.equal(c.cutOk('a1'), false); // a call still waiting for its answer
  assert.ok(c.cutOk('r1') && c.cutOk('a2'));
  // A text block with a call in the same entry is no cut either.
  const two = asst('a4', 'a2', 'm4', { type: 'text', text: 'Let me look' });
  two.message.content.push({ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/x' } });
  c.consume(two);
  assert.equal(c.tip, 'a4');
  assert.equal(c.cutOk('a4'), false);
  // A rewind: the abandoned replies are no cut, and the tip moves with the new one.
  c.consume(user('u2', 'u1', 'again'));
  c.consume(asst('a3', 'u2', 'm3', { type: 'text', text: 'Again.' }));
  assert.equal(c.tip, 'a3');
  assert.equal(c.cutOk('a2'), false); // abandoned by the rewind
  assert.equal(c.cutKey('a2'), 'u1'); // off the path now; the last surviving item before it
  assert.equal(c.cutKey('a3'), 'a3');
});

test('a branch cut is refused over an unfinished call, and (when picked) off a reply', () => {
  const { c } = run([
    user('u1', null, 'go'),
    asst('a1', 'u1', 'm1', { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x' } }),
    asst('a2', 'a1', 'm1', { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/y' } }),
    user('r1', 'a2', [{ type: 'tool_result', tool_use_id: 't1', content: 'one' }]), // only t1 answered so far
    asst('a3', 'r1', 'm2', { type: 'text', text: 'partial' }),
  ]);
  // t2 is still open before a3, so a fork cut there would carry a call with no result.
  assert.equal(c.cutOk('a3'), false);
  assert.equal(c.cutOk('a3', true), false);
  c.consume(user('r2', 'a3', [{ type: 'tool_result', tool_use_id: 't2', content: 'two' }]));
  c.consume(asst('a4', 'r2', 'm3', { type: 'text', text: 'done' }));
  assert.equal(c.cutOk('a4'), true);
  assert.equal(c.cutOk('a4', true), true);
  // Picked by the owner, the point must be one of Claude's replies: not a user message, not a bare result.
  assert.equal(c.cutOk('u1', true), false);
  assert.equal(c.cutOk('r2', true), false);
  assert.equal(c.cutOk('u1'), true); // from-now never lands here, but no call is open either
});

test('endCut picks Claude\'s last reply, past a trailing entry that has no card', () => {
  const { c } = run([
    user('u1', null, 'go'),
    asst('a1', 'u1', 'm1', { type: 'text', text: 'done' }),
    sys('s1', 'a1', 'turn_duration'), // included on the path but shows nothing
  ]);
  assert.equal(c.tip, 's1'); // the leaf is the trailing entry
  assert.equal(c.endCut(), 'a1'); // but a branch from now cuts at the visible reply
  assert.equal(c.cutKey(c.endCut()!), 'a1');
  // No reply yet: nothing to branch from now.
  const { c: c2 } = run([user('u1', null, 'just asking')]);
  assert.equal(c2.endCut(), null);
});

test('cutKey survives a branch rewound past its cut (the inherited boundary moves back, not to null)', () => {
  const { c } = run([
    user('u1', null, 'hi'),
    asst('a1', 'u1', 'm1', { type: 'text', text: 'first' }),
  ]);
  assert.equal(c.cutKey('a1'), 'a1');
  c.consume(user('u2', 'u1', 'again')); // parented to u1: abandons a1
  c.consume(asst('a3', 'u2', 'm2', { type: 'text', text: 'second' }));
  assert.equal(c.cutKey('a1'), 'u1'); // a1 off the path now; the last surviving item before it
  assert.equal(c.cutKey('never-seen'), null);
});

test('a branch\'s meta: the title copied in with its parent\'s entries is not its own; one written after the cut is', () => {
  const acc = new MetaAcc(undefined, 'a1');
  acc.consume({ type: 'ai-title', aiTitle: 'Parent title' });
  acc.consume(user('u1', null, 'hello'));
  acc.consume(asst('a1', 'u1', 'm1', { type: 'text', text: 'ok' }));
  assert.equal(acc.m.aiTitle, '');
  assert.equal(acc.m.pastCut, 1);
  acc.consume(user('u2', 'a1', 'more'));
  acc.consume({ type: 'ai-title', aiTitle: 'Parent title' }); // written again by the branch's own process: still the parent's
  assert.equal(acc.m.aiTitle, '');
  acc.consume({ type: 'ai-title', aiTitle: 'Own title' });
  assert.equal(acc.m.aiTitle, 'Own title');
  // Resumed from its saved state after a restart, it keeps taking titles.
  const again = new MetaAcc(JSON.parse(JSON.stringify(acc.m)), 'a1');
  again.consume({ type: 'custom-title', customTitle: 'Named' });
  assert.equal(again.m.customTitle, 'Named');
  // Not a branch: a title is a title.
  const plain = new MetaAcc();
  plain.consume({ type: 'ai-title', aiTitle: 'Mine' });
  assert.equal(plain.m.aiTitle, 'Mine');
});

test('parallel tool results attach without resetting', () => {
  const { c, changes } = run([
    user('u1', null, 'go'),
    asst('a1', 'u1', 'm1', { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${os.homedir()}/x.txt` } }),
    asst('a2', 'a1', 'm1', { type: 'tool_use', id: 't2', name: 'Grep', input: { pattern: 'foo', path: '/tmp' } }),
    user('r1', 'a1', [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'one' }] }]),
    user('r2', 'a2', [{ type: 'tool_result', tool_use_id: 't2', content: 'boom', is_error: true }]),
    asst('a3', 'r2', 'm2', { type: 'text', text: 'ok' }),
  ]);
  assert.ok(changes.every((ch) => !ch?.reset));
  assert.equal(c.list[1].summary, 'x.txt · ~');
  assert.equal(c.list[1].result, 'one');
  assert.equal(c.list[2].isError, true);
  assert.equal(c.list.at(-1)!.text, 'ok');
});

test('a call says what it did: the words Claude gave it, the file name first, a telling field', () => {
  assert.equal(toolSummary('Bash', { command: 'cd /x && npm run build', description: 'Build the web UI\nsecond line' }), 'Build the web UI');
  assert.equal(toolSummary('Bash', { command: 'ls -la\necho hi', description: '  ' }), 'ls -la', 'no description: the command');
  assert.equal(toolSummary('Bash', { command: 'pwd', description: { toString: null } }), 'pwd', 'a description that is not text is passed over, never thrown on');
  assert.equal(toolSummary('AskUserQuestion', { questions: [{ question: { toString: null } }] }), '');
  assert.equal(toolSummary('Edit', { file_path: `${os.homedir()}/projects/x/web/src/Sidebar.tsx` }), 'Sidebar.tsx · ~/projects/x/web/src');
  assert.equal(toolSummary('Read', { file_path: '/hosts' }), '/hosts');
  assert.equal(toolSummary('Write', { file_path: 'notes.md' }), 'notes.md');
  assert.equal(toolSummary('mcp__codex__codex_review', { artifact: 'long text', cwd: '/x', goal: 'Check the plan\nfor gaps' }), 'Check the plan');
  assert.equal(toolSummary('mcp__crm__list_meetings', { clientId: 12, limit: 5, filter: { a: 1 }, open: true }), 'clientId 12 · limit 5 · open true');
  assert.equal(toolSummary('mcp__codex__codex_status', {}), '');
  assert.equal(toolSummary('SomeTool', { rows: [1, 2] }), '{"rows":[1,2]}', 'nothing plain to show: the JSON, as before');
  assert.equal(toolSummary('AskUserQuestion', { questions: [{ question: 'Which one?', options: [] }] }), 'Which one?');
  assert.equal(toolSummary('mcp__x__y', { prompt: 'p'.repeat(400) }).length, 161, 'a long field is cut');
});

test('real 2.1.288 parallel tool shape: results point back at their own tool_use', () => {
  const { c, changes } = run([
    user('u1', null, 'go'),
    asst('t43', 'u1', 'm1', { type: 'tool_use', id: 'x43', name: 'Bash', input: { command: 'a' } }),
    asst('t44', 't43', 'm1', { type: 'tool_use', id: 'x44', name: 'Bash', input: { command: 'b' } }),
    asst('t45', 't44', 'm1', { type: 'tool_use', id: 'x45', name: 'Bash', input: { command: 'c' } }),
    asst('t46', 't45', 'm1', { type: 'tool_use', id: 'x46', name: 'Bash', input: { command: 'd' } }),
    user('r47', 't43', [{ type: 'tool_result', tool_use_id: 'x43', content: 'A' }]),
    user('r48', 't46', [{ type: 'tool_result', tool_use_id: 'x46', content: 'D' }]),
    user('r49', 't44', [{ type: 'tool_result', tool_use_id: 'x44', content: 'B' }]),
    user('r50', 't45', [{ type: 'tool_result', tool_use_id: 'x45', content: 'C' }]),
    { type: 'attachment', uuid: 'att', parentUuid: 'r50', timestamp: T(n++), attachment: { type: 'total_tokens_reminder' } },
    asst('a51', 'att', 'm2', { type: 'text', text: 'all four done' }),
  ]);
  assert.ok(changes.every((ch) => !ch?.reset));
  assert.deepEqual(c.list.map((i) => i.result ?? i.text), ['go', 'A', 'B', 'C', 'D', 'all four done']);
});

test('rewind hides the abandoned branch', () => {
  const { kinds, c, changes } = run([
    user('u1', null, 'first'),
    asst('a1', 'u1', 'm1', { type: 'text', text: 'reply one' }),
    user('u2', 'a1', 'second (later rewound)'),
    asst('a2', 'u2', 'm2', { type: 'text', text: 'abandoned reply' }),
    sys('s1', 'a2', 'turn_duration'),
    user('u3', 'a1', 'second, take two'),
    asst('a3', 'u3', 'm3', { type: 'text', text: 'new reply' }),
  ]);
  assert.equal(changes[5]?.reset, true);
  assert.deepEqual(kinds, ['user', 'text', 'user', 'text']);
  assert.deepEqual(c.list.map((i) => i.text), ['first', 'reply one', 'second, take two', 'new reply']);
});

test('compaction keeps earlier history and marks the boundary', () => {
  const { kinds } = run([
    user('u1', null, 'before compact'),
    asst('a1', 'u1', 'm1', { type: 'text', text: 'old answer' }),
    sys('b1', null, 'compact_boundary', { logicalParentUuid: 'a1', content: 'Conversation compacted' }),
    user('u2', 'b1', 'This session is being continued from a previous conversation that ran out of context. Summary...', { isCompactSummary: true }),
    user('u3', 'u2', 'after compact'),
    asst('a2', 'u3', 'm2', { type: 'text', text: 'new answer' }),
  ]);
  assert.deepEqual(kinds, ['user', 'text', 'note:compact', 'note:summary', 'user', 'text']);
});

test('interrupts, queued prompts, task notifications, recaps, peers, sidechains', () => {
  const { kinds, c } = run([
    user('u1', null, 'count to 400', { promptSource: 'sdk' }),
    asst('a1', 'u1', 'm1', { type: 'text', text: '1 2 3' }),
    user('u2', 'a1', [{ type: 'text', text: '[Request interrupted by user]' }]),
    { type: 'attachment', uuid: 'q1', parentUuid: 'u2', timestamp: T(n++), attachment: { type: 'queued_command', prompt: 'also do this', commandMode: 'prompt' } },
    { type: 'attachment', uuid: 'q2', parentUuid: 'q1', timestamp: T(n++), attachment: { type: 'queued_command', prompt: '<task-notification>\n<summary>Agent finished</summary>\n</task-notification>', commandMode: 'task-notification' } },
    user('u3', 'q2', '<task-notification><status>completed</status><summary>Build done</summary></task-notification>', { origin: { kind: 'task-notification' } }),
    sys('s1', 'u3', 'away_summary', { content: 'You were fixing X.' }),
    user('p1', 's1', 'hi from another session', { isMeta: true, origin: { kind: 'peer' } }),
    user('m1x', 'p1', '<system-reminder>hidden</system-reminder>', { isMeta: true }),
    asst('side', 'p1', 'm9', { type: 'text', text: 'subagent noise' }, { isSidechain: true }),
    user('c1', 'm1x', '<command-name>/effort</command-name>\n<command-args>max</command-args>'),
    user('c2', 'c1', '<local-command-stdout>Set effort level to max</local-command-stdout>'),
    user('c3', 'c2', '<local-command-caveat>Caveat: ...</local-command-caveat>'),
  ]);
  assert.deepEqual(kinds, ['user', 'text', 'note:interrupt', 'user', 'note:task', 'note:task', 'note:recap', 'note:peer', 'note:command', 'note:output']);
  assert.equal(c.list[0].src, 'sdk');
  assert.equal(c.list[3].src, 'queued');
  assert.equal(c.list[5].text, 'Build done');
  assert.equal(c.list[8].text, '/effort max');
});

const png = (data: unknown = 'AAAA') => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });

test('system reminders are stripped from prompts; an attached picture is named', () => {
  const { c } = run([
    user('u1', null, [png(), { type: 'text', text: 'what is this<system-reminder>ctx</system-reminder>' }]),
    user('u2', 'u1', [png()]),
    user('u3', 'u2', [{ type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } }]),
  ]);
  assert.equal(c.list[0].text, 'what is this');
  assert.deepEqual(c.list[0].imgs, ['u1/0']);
  assert.deepEqual([c.list[1].text, c.list[1].imgs], ['', ['u2/0']], 'a picture with no words is still a message');
  assert.equal(c.list.length, 2, 'nothing to show, nothing listed');
  assert.equal(classifyUserText('<system-reminder>only</system-reminder>').k, 'skip');
});

test('pictures are named by their entry and their place in it, and found again by that name', () => {
  const r1 = user('r1', 'a2', [
    { type: 'tool_result', tool_use_id: 'gone', content: [png('R09ORQ==')] }, // a call this file never showed: counted all the same
    { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'two shots' }, png('T05F'), { type: 'image', source: { type: 'url', url: 'https://example.com/y.png' } }, png('VFdP')] },
    { type: 'tool_result', tool_use_id: 't2', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'PHN2Zz4=' } }, png(7)] },
  ]);
  const { c } = run([
    user('u1', null, [png(), { type: 'text', text: 'compare these' }, png('QkJCQg==')], { origin: { kind: 'human' } }),
    asst('a1', 'u1', 'm1', { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a.png' } }),
    asst('a2', 'a1', 'm1', { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/tmp/b.svg' } }),
    r1,
    r1, // the same entry twice in a file changes nothing
    // Nor do the same ids with something else under them: the first of each is the one shown.
    user('u1', null, [png('WFhY')], { origin: { kind: 'human' } }),
    user('r1', 'a2', [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'another' }, png('WFhY')] }]),
    user('s1', 'a2', [{ type: 'tool_result', tool_use_id: 't1', content: [png()] }], { isSidechain: true }),
  ]);
  assert.deepEqual(c.list[0].imgs, ['u1/0', 'u1/1']);
  assert.deepEqual(c.list[1].imgs, ['r1/1', 'r1/3'], 'numbered across the whole entry; one given as a link is counted, not shown');
  assert.equal(c.list[1].result, 'two shots\n[3 images]');
  assert.equal(c.list[2].imgs, undefined, 'never SVG, never data that is not text');
  assert.equal(pictureIn(r1, 0)!.type, 'image/png');
  assert.equal(pictureIn(r1, 1)!.bytes.toString(), 'ONE');
  assert.equal(pictureIn(r1, 3)!.bytes.toString(), 'TWO');
  for (const n of [2, 4, 5, 6, -1, 0.5]) assert.equal(pictureIn(r1, n), null, `no picture ${n} to hand out`);
});

test('a picture is read back from where its line sits in the file', async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sbt-')), 'x.jsonl');
  const shot = crypto.randomBytes(3_500_000); // a line longer than one 4 MB read
  const entries = [
    user('u1', null, 'héllo '.repeat(1000)), // places are bytes, not characters
    asst('a1', 'u1', 'm1', { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a.png' } }),
    user('r1', 'a1', [{ type: 'tool_result', tool_use_id: 't1', content: [png(shot.toString('base64'))] }]),
    user('u2', 'r1', [png('QkJCQg=='), { type: 'text', text: 'and this one' }]),
  ];
  fs.writeFileSync(f, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  // Read in two goes, as a growing file is: the second from where the first stopped.
  const c = new Conversation();
  const mid = await readLines(f, 0, (l, at, n) => c.consume(parse(l), [at, n]), Buffer.byteLength(JSON.stringify(entries[0])) + 1);
  const end = await readLines(f, mid, (l, at, n) => c.consume(parse(l), [at, n]));
  const pic = async (ref: string) => {
    const [uuid, n] = ref.split('/');
    const e = await readAt(f, ...c.span(uuid)!);
    return e?.uuid === uuid ? pictureIn(e, Number(n)) : null;
  };
  assert.ok((await pic(c.list[1].imgs![0]))!.bytes.equals(shot));
  assert.equal((await pic(c.list[2].imgs![0]))!.bytes.toString(), 'BBBB');
  assert.equal(c.span('u1'), undefined, 'only kept for an entry that holds pictures');
  // The same id again further down with another picture: the place read from stays the first one's.
  fs.appendFileSync(f, `${JSON.stringify(user('u2', 'r1', [png('WFhY')]))}\n`);
  await readLines(f, end, (l, at, n) => c.consume(parse(l), [at, n]));
  assert.equal((await pic('u2/0'))!.bytes.toString(), 'BBBB');
  // Not there any more (another line at that place, a shorter file, no file): nothing, never an error.
  const [at, n] = c.span('r1')!;
  assert.equal(await readAt(f, at + 1, n), null);
  assert.equal((await readAt(f, ...c.span('u2')!)).uuid, 'u2');
  assert.equal(await readAt(f, at, n + 10_000_000), null);
  assert.equal(await readAt(`${f}.gone`, at, n), null);
});

test('meta accumulator: titles, prompt counts, last reply time', () => {
  const acc = new MetaAcc();
  const es = [
    user('u1', null, 'first prompt here', { sessionId: 's', cwd: '/srv/owner', entrypoint: 'cli', version: '2.1.288' }),
    asst('a1', 'u1', 'm1', { type: 'text', text: 'hi' }),
    { type: 'ai-title', aiTitle: 'Auto title', sessionId: 's' },
    user('u2', 'a1', '<command-name>/clear</command-name>'),
    user('u3', 'u2', 'second prompt'),
    { type: 'custom-title', customTitle: 'my name', sessionId: 's' },
  ];
  for (const e of es) acc.consume(e);
  assert.equal(acc.m.nPrompts, 2);
  assert.equal(acc.m.firstPrompt, 'first prompt here');
  assert.equal(acc.m.lastPrompt, 'second prompt');
  assert.equal(acc.m.aiTitle, 'Auto title');
  assert.equal(acc.m.customTitle, 'my name');
  assert.equal(acc.m.entrypoint, 'cli');
  assert.ok(acc.m.lastAsstAt > 0);
});

test('jsonl reader leaves a partial last line unread', async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sbt-')), 'x.jsonl');
  fs.writeFileSync(f, '{"a":1}\n{"b":2}\n{"c":');
  const got: unknown[] = [];
  const off = await readLines(f, 0, (l) => got.push(parse(l)));
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }]);
  assert.equal(off, 16);
  fs.appendFileSync(f, '3}\n');
  const off2 = await readLines(f, off, (l) => got.push(parse(l)));
  assert.deepEqual(got.at(-1), { c: 3 });
  assert.equal(off2, fs.statSync(f).size);
  // multibyte characters split across reads stay intact
  fs.writeFileSync(f, `${JSON.stringify({ t: 'é'.repeat(3_000_000) })}\n`);
  let len = 0;
  await readLines(f, 0, (l) => { len = parse(l).t.length; });
  assert.equal(len, 3_000_000);
});

test('background tasks: only real launches count; notifications and TaskStop finish them', () => {
  const acc = new MetaAcc();
  acc.consume(asst('l1', null, 'm1', { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'sleep 9', run_in_background: true } }));
  acc.consume(user('r1', 'l1', [{ type: 'tool_result', tool_use_id: 'b1', content: 'Command running in background with ID: task00001. Output is being written to: /tmp/x' }]));
  acc.consume(asst('l2', 'r1', 'm2', { type: 'tool_use', id: 'g1', name: 'Agent', input: { description: 'x', prompt: 'y' } }));
  acc.consume(user('r2', 'l2', [{ type: 'tool_result', tool_use_id: 'g1', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: a1b2c3d4 (internal)' }] }]));
  acc.consume(asst('l3', 'r2', 'm3', { type: 'tool_use', id: 'b3', name: 'Bash', input: { command: 'sleep 9', run_in_background: true } }));
  acc.consume(user('r3', 'l3', [{ type: 'tool_result', tool_use_id: 'b3', content: 'Command running in background with ID: task00002.' }]));
  // A foreground command whose output merely quotes a task id is not a launch.
  acc.consume(asst('l4', 'r3', 'm4', { type: 'tool_use', id: 'g9', name: 'Bash', input: { command: 'grep running log' } }));
  acc.consume(user('r4', 'l4', [{ type: 'tool_result', tool_use_id: 'g9', content: 'Command running in background with ID: zzzzzz' }]));
  assert.deepEqual(Object.keys(acc.m.bg!).sort(), ['a1b2c3d4', 'task00001', 'task00002']);
  acc.consume(user('n1', 'r4', '<task-notification>\n<task-id>task00001</task-id>\n<status>completed</status>\n</task-notification>', { origin: { kind: 'task-notification' } }));
  acc.consume({ type: 'attachment', uuid: 'q1', parentUuid: 'n1', timestamp: T(n++), attachment: { type: 'queued_command', prompt: '<task-notification><task-id>a1b2c3d4</task-id></task-notification>', commandMode: 'task-notification' } });
  acc.consume(asst('l5', 'q1', 'm5', { type: 'tool_use', id: 's1', name: 'TaskStop', input: { task_id: 'task00002' } }));
  acc.consume(user('r5', 'l5', [{ type: 'tool_result', tool_use_id: 's1', content: 'Successfully stopped task' }]));
  assert.deepEqual(Object.keys(acc.m.bg!), []);
});

test('has() knows every entry id: hidden entries and abandoned branches too', () => {
  const { c, kinds } = run([
    user('u1', null, 'first'),
    asst('a1', 'u1', 'm1', { type: 'text', text: 'one' }),
    user('u2', 'a1', 'sent, then rewound away'),
    asst('a2', 'u2', 'm2', { type: 'text', text: 'two' }),
    user('u3', 'a1', 'the branch that is shown'),
    user('u4', 'u3', 'harness text with no card', { isMeta: true }),
  ]);
  assert.deepEqual(kinds, ['user', 'text', 'user']);
  assert.ok(!c.list.some((i) => i.key === 'u2' || i.key === 'u4'));
  for (const id of ['u1', 'a1', 'u2', 'a2', 'u3', 'u4']) assert.equal(c.has(id), true, id);
  assert.equal(c.has('never-sent'), false);
});

test('a message that joined a running turn is read from its content blocks and known by the id it was sent under', () => {
  const joined = (uuid: string, parentUuid: string, attachment: object) => ({ type: 'attachment', uuid, parentUuid, timestamp: T(n++), attachment: { type: 'queued_command', commandMode: 'prompt', ...attachment } });
  const es = [
    user('u1', null, 'first'),
    asst('a1', 'u1', 'm1', {}, { message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] } }),
    joined('own', 'a1', { source_uuid: 'sent', prompt: [{ type: 'text', text: 'also' }, { type: 'text', text: 'this' }] }),
    joined('note', 'own', { source_uuid: 'told', commandMode: 'task-notification', prompt: [{ type: 'text', text: '<task-notification><task-id>a1b2c3d4</task-id><summary>Agent finished</summary></task-notification>' }] }),
    joined('empty', 'note', { source_uuid: 'blank', prompt: [] }),
    joined('odd', 'empty', { source_uuid: 'none' }),
  ];
  const { c } = run(es);
  assert.deepEqual(c.list.map((i) => [i.key, i.k, i.text]), [['u1', 'user', 'first'], ['a1:0', 'text', 'one'], ['a1:1', 'text', 'two'], ['own', 'user', 'also\nthis'], ['note', 'note', 'Agent finished']]);
  assert.equal(c.list[3].src, 'queued');
  for (const id of ['own', 'sent', 'told', 'blank', 'none']) assert.equal(c.has(id), true, id);
  assert.deepEqual(['u1', 'a1', 'own', 'sent', 'told', 'blank', 'never'].map((id) => c.indexOf(id)), [0, 1, 3, 3, 4, -1, -1]);
  c.consume(user('u2', 'u1', 'rewound to before it'));
  assert.deepEqual([c.has('sent'), c.indexOf('sent'), c.indexOf('u2')], [true, -1, 1], 'known, but no longer shown');

  const acc = new MetaAcc();
  acc.m.bg = { a1b2c3d4: Date.parse(T(0)) };
  for (const e of es) acc.consume(e);
  assert.deepEqual([acc.m.nPrompts, acc.m.lastPrompt, acc.m.bg], [2, 'also this', {}]);
});

test('a session nobody named is titled from its first prompt: a link by its site, a path by its file, cut at a word', () => {
  assert.equal(promptTitle('https://mail.google.com/mail/u/0/#drafts/draft0000000000000000000000000001 -- read this'), 'mail.google.com -- read this');
  assert.equal(promptTitle('look at this... https://www.github.com/someone/x and report back'), 'look at this... github.com and report back');
  assert.equal(promptTitle('/srv/owner/Downloads/Example-App-2606.x64.deb -- install it'), 'Example-App-2606.x64.deb -- install it');
  assert.equal(promptTitle('open ~/projects/board/web/src/Sidebar.tsx please'), 'open Sidebar.tsx please');
  assert.equal(promptTitle('we are open 24/7/365 and/or on call'), 'we are open 24/7/365 and/or on call', 'not everything with a slash is a path');
  assert.equal(promptTitle('<!-- requires: knowledge/x.md --> EXECUTE THIS RUN NOW.'), 'EXECUTE THIS RUN NOW.');
  assert.equal(promptTitle('please check the weekly summary table and verify the totals. then list what is missing'), 'please check the weekly summary table and verify the totals…');
  assert.equal(promptTitle('x'.repeat(100)), `${'x'.repeat(60)}…`, 'no space to cut at: cut at the limit');
  assert.equal(promptTitle('what does this mean?'), 'what does this mean?');
  assert.equal(promptTitle('<!-- only a comment -->'), '');
});
