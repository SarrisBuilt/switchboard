// Attached files: names, the note a message carries and reading it back, saving with its caps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { safeName, fileNote, splitFiles, save, find, adopt, MAX_FILE, FileError } from '../server/files.ts';
import { classifyUserText } from '../server/transcript.ts';

const SID = '0f8c2a6e-1b2d-4c3e-9f00-123456789abc';

test('safeName keeps a name usable as one path part and one note line', () => {
  assert.equal(safeName('report.pdf'), 'report.pdf');
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('C:\\Users\\me\\plan (1).docx'), 'plan (1).docx');
  assert.equal(safeName('.bashrc'), '_bashrc');
  assert.equal(safeName('a]b[c\nd'), 'a_b_c_d');
  assert.equal(safeName(''), 'file');
  const long = safeName(`${'x'.repeat(300)}.xlsx`);
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('.xlsx'));
});

test('the note reads back as file cards, and the text around it is kept', () => {
  const files = [
    { id: 'AbCdEfGhIjKl', name: 'Q3 plan (final).pdf', size: 1_258_291, path: `/srv/x/.local/share/switchboard/files/${SID}/AbCdEfGhIjKl/Q3 plan (final).pdf` },
    { id: 'mnopqrstuv_-', name: 'data.csv', size: 900, path: `/srv/x/.local/share/switchboard/files/${SID}/mnopqrstuv_-/data.csv` },
  ];
  const text = `Summarize these\n\n${fileNote(files)}`;
  assert.match(text, /\[Read the attached files before answering\.\]$/);
  const back = splitFiles(text);
  assert.equal(back.text, 'Summarize these');
  assert.deepEqual(back.files, [
    { name: 'Q3 plan (final).pdf', size: '1.2 MB', ref: `${SID}/AbCdEfGhIjKl/Q3 plan (final).pdf` },
    { name: 'data.csv', size: '900 B', ref: `${SID}/mnopqrstuv_-/data.csv` },
  ]);
  // Through the transcript adapter: a message that is only files still shows, with no text.
  const only = classifyUserText(fileNote([files[1]]));
  assert.deepEqual(only, { k: 'user', text: '', files: [back.files![1]] });
  // Lines that only look alike stay text.
  assert.deepEqual(splitFiles('[Attached file: x (1 KB) at /tmp/x]'), { text: '[Attached file: x (1 KB) at /tmp/x]' });
  assert.deepEqual(splitFiles('[Read the attached file before answering.]'), { text: '[Read the attached file before answering.]' });
});

test('save keeps a file under its session, refuses one too big, and leaves nothing of a failed one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-files-'));
  try {
    const f = await save(root, SID, 'notes.txt', 5, Readable.from([Buffer.from('hello')]));
    assert.equal(f.size, 5);
    assert.equal(fs.readFileSync(f.path, 'utf8'), 'hello');
    assert.deepEqual(find(root, SID, f.id), f);
    assert.equal(find(root, SID, 'nope'), null);
    assert.equal(find(root, '0f8c2a6e-1b2d-4c3e-9f00-000000000000', f.id), null);

    await assert.rejects(save(root, 'not-a-session', 'a', 1, Readable.from([Buffer.from('a')])), FileError);
    await assert.rejects(save(root, SID, 'big.bin', MAX_FILE + 1, Readable.from([Buffer.from('a')])), /up to 25\.0 MB/);
    // A body bigger than it said: counted as it arrives, and its folder removed.
    const chunk = Buffer.alloc(1024 * 1024);
    await assert.rejects(save(root, SID, 'liar.bin', 10, Readable.from(Array.from({ length: 26 }, () => chunk))), /up to 25\.0 MB/);
    assert.deepEqual(fs.readdirSync(path.join(root, SID)), [f.id]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a file saved for one new session moves to the session its message finally starts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-files-'));
  const OTHER = '1f8c2a6e-1b2d-4c3e-9f00-123456789abc';
  try {
    const f = await save(root, SID, 'plan.pdf', 3, Readable.from([Buffer.from('pdf')]));
    const moved = adopt(root, SID, f.id, OTHER);
    assert.equal(moved?.path, path.join(root, OTHER, f.id, 'plan.pdf'));
    assert.equal(find(root, SID, f.id), null);
    assert.equal(adopt(root, SID, f.id, OTHER), null); // gone from where it was
    assert.equal(adopt(root, OTHER, f.id, 'not-a-session'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
