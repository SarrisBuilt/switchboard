// Background for a new session: only what the owner's command offers can be picked, a failed
// refresh falls back to the session's own saved copy, and with no copy nothing starts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-context-'));
const cmd = path.join(dir, 'cmd.mjs');
const mode = path.join(dir, 'mode'); // what the stand-in command does: ok | fail | big
fs.writeFileSync(cmd, `
import fs from 'node:fs';
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
if (mode === 'fail') { console.error('secret detail'); process.exit(3); }
const [what, id] = process.argv.slice(2);
if (what === 'list') console.log(JSON.stringify({ label: 'Client', items: [
  { id: '7', name: "O'Brien\\n& Co" }, { id: '--help', name: 'An option, not an id' }, { id: '8' }, { id: 9, name: 'Nine' } ] }));
else if (what === 'name') { fs.appendFileSync(${JSON.stringify(mode + '.named')}, id + '\\n'); if (!id.startsWith('task:')) process.exit(1); console.log('Task\\n' + id.slice(5) + '  \\n'); }
else console.log(mode === 'big' ? 'x'.repeat(70_000) : 'about ' + id + ' at ' + mode);
`);
fs.writeFileSync(mode, 'ok');
process.env.SB_DATA = dir;
process.env.SB_CONTEXT_CMD = `${process.execPath} ${cmd}`;
const context = await import('../server/context.ts');
const { prefs } = await import('../server/db.ts');
const { shq } = await import('../server/ownership.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const SID = '11111111-1111-4111-8111-111111111111';

test('only well-formed entries of the list can be picked', async () => {
  assert.deepEqual(await context.choices(), { label: 'Client', items: [{ id: '7', name: "O'Brien & Co" }, { id: '9', name: 'Nine' }] });
  assert.deepEqual(await context.pick('7'), { id: '7', name: "O'Brien & Co" });
  assert.equal(await context.pick(''), null);
  await assert.rejects(context.pick('--help'), /no longer in the list/);
  await assert.rejects(context.pick('12'), /no longer in the list/);
});

test('an id the list does not offer can be picked when the command names it', async () => {
  // A link carries such an id (#/new?context=task:5): the name is the command's, on one line.
  assert.deepEqual(await context.pick('task:5'), { id: 'task:5', name: 'Task 5' });
  assert.deepEqual(await context.resolve('7'), { id: '7', name: "O'Brien & Co" });
  assert.equal(await context.resolve('12'), null);
  // Anything that is not a plain token never reaches the command.
  for (const bad of ['--help', '-x', 'a b', 'task:5;id', '../x', 'x'.repeat(65), 5, null]) assert.equal(await context.resolve(bad), null);
  // (the first '12' was the pick in the test above; what the list offers is never asked by name)
  assert.deepEqual(fs.readFileSync(`${mode}.named`, 'utf8').trim().split('\n'), ['12', 'task:5', '12']);
  // A command that fails (or lacks the verb) knows nothing by name; what the list offers still works.
  fs.writeFileSync(mode, 'fail');
  assert.equal(await context.resolve('task:5'), null);
  assert.deepEqual(await context.pick('7'), { id: '7', name: "O'Brien & Co" });
  fs.writeFileSync(mode, 'ok');
});

test('a session without a pick launches with nothing extra', async () => {
  assert.deepEqual(await context.launchExtra(SID), { note: null, env: {} });
});

test('the text is saved for the session and Claude is pointed at the file', async () => {
  prefs.set(SID, { context_id: '7', context_name: "O'Brien & Co" });
  const { note: text, env } = await context.launchExtra(SID);
  assert.ok(text);
  // Fixed wording: the file is named by a variable (never a path Claude has to copy), and
  // nothing the command printed, the name included, is in Claude's instructions.
  assert.ok(text.includes('cat "$SB_CONTEXT_FILE"') && !text.includes(context.fileFor(SID)) && !text.includes('Brien'));
  assert.deepEqual(env, { SB_CONTEXT_FILE: context.fileFor(SID) });
  assert.equal(fs.readFileSync(context.fileFor(SID), 'utf8').trim(), 'about 7 at ok');
  assert.equal(fs.statSync(context.fileFor(SID)).mode & 0o777, 0o600);
  // The same flags go to a terminal through a shell: the apostrophe must survive.
  assert.equal(shq("O'Brien"), `'O'\\''Brien'`);
});

test('a failed or oversized refresh keeps the saved copy', async () => {
  for (const m of ['fail', 'big']) {
    fs.writeFileSync(mode, m);
    assert.ok((await context.launchExtra(SID)).note);
    assert.equal(fs.readFileSync(context.fileFor(SID), 'utf8').trim(), 'about 7 at ok');
  }
});

test('with no saved copy a failed load stops the launch, without the command\'s own output', async () => {
  const other = '22222222-2222-4222-8222-222222222222';
  prefs.set(other, { context_id: '9', context_name: 'Nine' });
  fs.writeFileSync(mode, 'fail');
  await assert.rejects(context.launchExtra(other), (e: Error) => /Could not load the background on Nine/.test(e.message) && !e.message.includes('secret'));
  assert.equal(fs.existsSync(context.fileFor(other)), false);
});
