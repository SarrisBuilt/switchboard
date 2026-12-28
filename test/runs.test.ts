// How calls between two messages fold into one line of kinds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rows, kinds, toolKind, kindLabel } from '../web/src/runs.ts';

const tool = (name: string) => ({ k: 'tool', name });
const think = { k: 'think' };
const text = { k: 'text' };
const user = { k: 'user' };
const shape = (items: { k: string; name?: string }[]) => rows(items).map((r) => (Array.isArray(r) ? r.map((it) => toolKind(it)) : r.k));

test('a call is grouped under its tool, an MCP call under its server', () => {
  assert.equal(toolKind(tool('Bash')), 'Bash');
  assert.equal(toolKind(tool('mcp__codex__codex_review')), 'Codex');
  assert.equal(toolKind(tool('mcp__claude_ai_Google_Drive__search_files')), 'Google Drive');
  assert.equal(toolKind(tool('mcp__media-tools__generate_image')), 'Media-tools');
  assert.equal(toolKind(think), 'Thinking');
});

test('two or more calls between messages become one stretch; a single call stays a single item', () => {
  assert.deepEqual(shape([user, tool('Read'), text]), ['user', 'tool', 'text']);
  assert.deepEqual(shape([user, think, tool('Read'), text]), ['user', 'think', 'tool', 'text'], 'thinking alone does not make a stretch');
  assert.deepEqual(shape([user, tool('Bash'), think, tool('Read'), tool('Bash'), text, tool('Edit'), tool('Edit')]),
    ['user', ['Bash', 'Thinking', 'Read', 'Bash'], 'text', ['Edit', 'Edit']], 'thinking between calls belongs to the stretch; a message ends it');
  assert.deepEqual(shape([]), []);
});

test('kinds keep the order they first appeared in, with their calls', () => {
  const run = [tool('Bash'), tool('Read'), tool('mcp__codex__codex_run'), tool('Bash'), tool('mcp__codex__codex_review')];
  assert.deepEqual(kinds(run).map(([k, xs]) => [k, xs.length]), [['Bash', 2], ['Read', 1], ['Codex', 2]]);
});

test('a kind reads as a count in words; a tool with no word of its own is counted as calls', () => {
  assert.equal(kindLabel('Bash', 4), '4 commands');
  assert.equal(kindLabel('Bash', 1), '1 command');
  assert.equal(kindLabel('Edit', 11), '11 edits');
  assert.equal(kindLabel('Read', 1), '1 read');
  assert.equal(kindLabel('Thinking', 2), '2 thoughts');
  assert.equal(kindLabel('Codex', 2), '2 Codex calls');
  assert.equal(kindLabel('Google Drive', 1), '1 Google Drive call');
});
