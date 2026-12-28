// What an Edit card shows as a diff (web/src/tool-diff.ts), and when the setup form has something to save (web/src/setup-draft.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { parseEditTool, isNewlineOnlyEdit } from '../web/src/tool-diff.ts';
import { diffLines } from '../web/src/diff.ts';
import { isSetupDirty, normalizeSetupDraft, type SetupDraft } from '../web/src/setup-draft.ts';
import { Conversation } from '../server/transcript.ts';

const edit = (o: object) => parseEditTool('Edit', JSON.stringify(o));

test('an edit is read from its JSON', () => {
  assert.deepEqual(edit({ file_path: '/a/b.ts', old_string: 'x', new_string: 'y' }), { filePath: '/a/b.ts', oldText: 'x', newText: 'y', replaceAll: false });
  assert.equal(edit({ file_path: '/a', old_string: 'x', new_string: 'y', replace_all: true })?.replaceAll, true);
  for (const replace_all of [false, 'true', 1, null]) assert.equal(edit({ old_string: 'x', new_string: 'y', replace_all })?.replaceAll, false, `only true counts, not ${replace_all}`);
  assert.deepEqual(edit({ old_string: '', new_string: '' }), { filePath: null, oldText: '', newText: '', replaceAll: false }, 'empty texts are texts');
});

test('the path is trimmed, and nothing when there is none', () => {
  assert.equal(edit({ file_path: '  /a/b.ts\n', old_string: 'x', new_string: 'y' })?.filePath, '/a/b.ts');
  for (const file_path of ['', '  \n', undefined, null, 7]) assert.equal(edit({ file_path, old_string: 'x', new_string: 'y' })?.filePath, null);
});

test('anything that is not a whole edit gives nothing', () => {
  const good = JSON.stringify({ file_path: '/a', old_string: 'x', new_string: 'y' });
  for (const name of ['Write', 'Bash', 'MultiEdit', 'NotebookEdit', 'edit', 'mcp__x__Edit', '', undefined]) assert.equal(parseEditTool(name, good), null, `not for ${name}`);
  for (const input of [undefined, '', '{', good.slice(0, -5), 'null', '3', '"text"', '[]', '/a\n--- old\nx\n+++ new\ny']) assert.equal(parseEditTool('Edit', input), null, `not from ${input}`);
  for (const o of [{}, { old_string: 'x' }, { new_string: 'y' }, { old_string: 1, new_string: 'y' }, { old_string: 'x', new_string: null }, { old_string: ['x'], new_string: 'y' }]) assert.equal(edit(o), null);
});

test('a parsed edit goes straight into the line diff, small or past its ceiling', () => {
  const small = edit({ old_string: 'a\nb\nc', new_string: 'a\nB\nc\nd' })!;
  const d = diffLines(small.oldText, small.newText);
  assert.deepEqual([d.added, d.removed, d.fallback], [2, 1, false]);
  assert.deepEqual(d.lines.map((l) => (l.kind === 'fold' ? l.count : `${l.kind} ${l.text}`)), ['same a', 'del b', 'ins B', 'same c', 'ins d']);
  const many = (c: string) => Array.from({ length: 2500 }, (_, i) => `${c}${i}`).join('\n');
  const huge = edit({ old_string: many('a'), new_string: many('b') })!;
  assert.deepEqual(diffLines(huge.oldText, huge.newText), { lines: [], added: 2500, removed: 2500, fallback: true });
  // Newline-only or CRLF-only edits are flagged so the card never hides them behind "+0 -0".
  for (const [old_string, new_string, want] of [['a', 'a\n', true], ['a\r\n', 'a\n', true], ['a', 'a', false], ['a', 'b', false]] as const) {
    const e = edit({ old_string, new_string })!;
    assert.equal(isNewlineOnlyEdit(e, diffLines(e.oldText, e.newText)), want, `${JSON.stringify(old_string)} -> ${JSON.stringify(new_string)}`);
  }
});

test('the server sends an edit in the form the card reads, and one too long for that as text', () => {
  const sent = (input: object) => {
    const c = new Conversation();
    c.consume({ type: 'assistant', uuid: 'a1', parentUuid: null, isSidechain: false, timestamp: '2026-10-01T12:00:00Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input }] } });
    return c.list[0];
  };
  const file_path = `${os.homedir()}/x/a.ts`;
  const it = sent({ file_path, old_string: 'a\n+++ new\nb', new_string: 'c', replace_all: true });
  assert.deepEqual(parseEditTool(it.name, it.input), { filePath: '~/x/a.ts', oldText: 'a\n+++ new\nb', newText: 'c', replaceAll: true });
  const long = sent({ file_path, old_string: 'x'.repeat(5000), new_string: 'y' });
  assert.match(long.input!, /^~\/x\/a\.ts\n--- old\nx+\n… \(\d+ more characters\)$/);
  assert.equal(parseEditTool(long.name, long.input), null);
});

const saved: SetupDraft = { id: 'i', name: 'Coder', boss: 'claude', model: 'opus', effort: 'high', mode: 'manual', prompt: 'Be brief.', notes: 'For code.' };

test('gaps in a setup are filled with what the form shows', () => {
  assert.deepEqual(normalizeSetupDraft({ boss: 'gemini' }), { name: '', boss: 'gemini', model: null, effort: null, mode: 'bypassPermissions', prompt: '', notes: '' });
  assert.deepEqual(normalizeSetupDraft({ boss: 'claude', model: '', effort: '', mode: '' }), normalizeSetupDraft({ boss: 'claude', model: null, effort: null, mode: null }));
  const { id: _, ...fields } = saved;
  assert.deepEqual(normalizeSetupDraft(saved), fields, 'what is set stays as it is');
});

test('an untouched form has nothing to save, however its defaults are written', () => {
  assert.equal(isSetupDirty(saved, saved), false);
  assert.equal(isSetupDirty(saved, { ...saved }), false);
  const blank: SetupDraft = { name: '', boss: 'claude', model: null, effort: null, mode: null, prompt: '', notes: '' };
  assert.equal(isSetupDirty(blank, { boss: 'claude' }), false);
  assert.equal(isSetupDirty(blank, { ...blank, mode: 'bypassPermissions' }), false);
  assert.equal(isSetupDirty(blank, { ...blank, model: '', effort: '' }), false);
});

test('a change to any field is one to save, until it is put back', () => {
  const changes: Partial<SetupDraft>[] = [{ name: 'Coder 2' }, { boss: 'gemini' }, { model: 'sonnet' }, { model: null }, { effort: 'low' }, { effort: null }, { mode: 'auto' }, { mode: null }, { prompt: '' }, { prompt: 'Be brief. ' }, { notes: 'x' }];
  for (const patch of changes) {
    const now = { ...saved, ...patch };
    assert.equal(isSetupDirty(saved, now), true, JSON.stringify(patch));
    const [k] = Object.keys(patch) as (keyof SetupDraft)[];
    assert.equal(isSetupDirty(saved, { ...now, [k]: saved[k] }), false, `${k} put back`);
  }
});
