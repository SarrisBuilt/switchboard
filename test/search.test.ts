// The search index holds what a conversation shows, follows the file, and forgets what is gone.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-'));
process.env.SB_DATA = dir;
const { sync, search, ftsQuery } = await import('../server/search.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
const T = () => new Date(Date.UTC(2026, 9, 1, 12, 0, n++)).toISOString();
const user = (uuid: string, parentUuid: string | null, text: string) =>
  ({ type: 'user', uuid, parentUuid, isSidechain: false, timestamp: T(), message: { role: 'user', content: text }, origin: { kind: 'human' } });
const asst = (uuid: string, parentUuid: string, block: object) =>
  ({ type: 'assistant', uuid, parentUuid, isSidechain: false, timestamp: T(), message: { id: `m-${uuid}`, role: 'assistant', content: [block] } });
const lines = (entries: object[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
const keys = (q: string) => search(q).flatMap((s) => s.hits.map((h) => `${s.id}/${h.key}`)).sort();

test('the words become a query that cannot break out of its quotes', () => {
  assert.equal(ftsQuery('w-9 form'), '"w-9"* "form"*');
  assert.equal(ftsQuery('"tax form" 2026'), '"tax form" "2026"*');
  assert.equal(ftsQuery('say "hi'), '"say"* "hi"*');
  assert.equal(ftsQuery('- & ""'), '');
  assert.equal(ftsQuery('a plan'), '"a" "plan"*', 'one letter is a whole word, not a start');
  assert.deepEqual(search('body: OR NOT ('), [], 'operators are just words');
  assert.deepEqual(search('a\x00b "c\x00d"'), [], 'control characters cannot end the query early');
});

test('prompts, replies and tool one-liners are found; thinking, tool output and rewound branches are not', async () => {
  const p = path.join(dir, 'aaaa.jsonl');
  fs.writeFileSync(p, lines([
    user('u1', null, 'Where is the W-9 for the new bank?'),
    asst('a1', 'u1', { type: 'thinking', thinking: 'secretword in thought' }),
    asst('a2', 'a1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls ~/taxes/fw9-2026.pdf\ncat secondline.txt', description: 'Look for the signed form' } }),
    { type: 'user', uuid: 'r1', parentUuid: 'a2', isSidechain: false, timestamp: T(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'outputword' }] } },
    asst('a3', 'r1', { type: 'text', text: 'The current W-9 is in the taxes folder.' }),
    user('u2', 'a3', 'abandonedword please'),
    asst('a4', 'u2', { type: 'text', text: 'abandonedword answer' }),
    user('u3', 'a3', 'Send it to the accountant instead.'), // rewind: u2 and a4 leave the conversation
  ]));
  await sync(p);

  assert.deepEqual(keys('w-9'), ['aaaa/a3', 'aaaa/u1']);
  assert.deepEqual(keys('signed form'), ['aaaa/a2'], 'the tool call by its one-liner');
  assert.deepEqual(keys('fw9'), ['aaaa/a2'], 'and by the first line of what it ran');
  assert.deepEqual(keys('secondline'), [], 'not by the rest of the command');
  assert.deepEqual(keys('accountant'), ['aaaa/u3']);
  assert.deepEqual(keys('acc'), ['aaaa/u3'], 'the start of a word is enough');
  assert.deepEqual(keys('"taxes folder"'), ['aaaa/a3']);
  assert.deepEqual(keys('secretword'), []);
  assert.deepEqual(keys('outputword'), []);
  assert.deepEqual(keys('abandonedword'), []);
  const [s] = search('w-9');
  assert.equal(s.n, 2);
  assert.deepEqual(s.hits.map((h) => [h.key, h.snip]).sort(), [
    ['a3', 'The current \x01W-9\x02 is in the taxes folder.'],
    ['u1', 'Where is the \x01W-9\x02 for the new bank?'],
  ], 'each hit shows its own text, matched words marked');
});

test('an edit is found by its path, not by the texts it swaps', async () => {
  const p = path.join(dir, 'edit.jsonl');
  fs.writeFileSync(p, lines([
    user('e1', null, 'Change it'),
    asst('e2', 'e1', { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/srv/panel/widget.ts', old_string: 'swappedout', new_string: 'swappedin' } }),
  ]));
  await sync(p);
  assert.deepEqual(keys('panel/widget.ts'), ['edit/e2']);
  assert.deepEqual(keys('swappedout'), []);
  assert.deepEqual(keys('swappedin'), []);
});

test('the index follows appends, rewrites and deletion without leftovers', async () => {
  const p = path.join(dir, 'bbbb.jsonl');
  fs.writeFileSync(p, lines([user('u1', null, 'first topic kiwi')]));
  await sync(p);
  assert.deepEqual(keys('kiwi'), ['bbbb/u1']);

  fs.appendFileSync(p, lines([asst('a1', 'u1', { type: 'text', text: 'kiwi it is, and mango' })]));
  fs.appendFileSync(p, '{"type":"user","uuid":"half'); // a line still being written
  await sync(p);
  await sync(p); // unchanged: nothing doubles
  assert.deepEqual(keys('kiwi'), ['bbbb/a1', 'bbbb/u1']);
  assert.deepEqual(keys('mango'), ['bbbb/a1']);

  fs.writeFileSync(p, lines([user('u9', null, 'replaced with papaya')]));
  await sync(p);
  assert.deepEqual(keys('kiwi'), []);
  assert.deepEqual(keys('papaya'), ['bbbb/u9']);

  fs.rmSync(p);
  await sync(p);
  assert.deepEqual(keys('papaya'), []);
  assert.deepEqual(keys('w-9'), ['aaaa/a3', 'aaaa/u1'], 'other sessions stay');
});
