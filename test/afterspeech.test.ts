// The optional routine that waits for a reply to be heard (server/afterspeech.ts): who may claim an armed one, that it
// fires once, only for the reply that claimed it, and that nothing happens with no script set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afterspeech-'));
const script = path.join(dir, 'routine.mjs');
const ran = path.join(dir, 'ran.json');
fs.writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(`${ran}.tmp`)}, JSON.stringify(process.argv.slice(2))); fs.renameSync(${JSON.stringify(`${ran}.tmp`)}, ${JSON.stringify(ran)});`);
process.env.SB_ROUTINE_DIR = dir;
process.env.SB_ROUTINE_SCRIPT = script;
const { claim, ended } = await import('../server/afterspeech.ts');
const arm = (o: object) => fs.writeFileSync(path.join(dir, 'armed.json'), JSON.stringify(o));
const has = (f: string) => fs.existsSync(path.join(dir, f));

test('nothing armed: nothing claimed, an end fires nothing', () => {
  assert.equal(claim('a', 's1'), false);
  assert.equal(ended('a', () => assert.fail('fired')), false);
});

test('another chat cannot claim it; the arming chat can, once', () => {
  arm({ at: 1000 + Date.now(), sid: 's1' });
  assert.equal(claim('x', 's2'), false);
  assert.ok(has('armed.json'));
  assert.equal(claim('b', 's1'), true);
  assert.ok(!has('armed.json') && has('claimed.json'));
  assert.equal(claim('c', 's1'), false); // already taken
});

test('only the claiming reply fires it, and only once', () => {
  const runs: string[][] = [];
  assert.equal(ended('c', (a) => runs.push(a)), false);
  assert.equal(ended('b', (a) => runs.push(a)), true);
  assert.equal(ended('b', (a) => runs.push(a)), false);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].slice(0, 2), ['fire', 'claimed']);
  assert.match(runs[0][2], /^\d+$/); // the arm's token, so an older reply never fires a newer one
});

test('a stale arm is left to the backstop; one with no chat is open to any', () => {
  fs.rmSync(path.join(dir, 'claimed.json'), { force: true });
  arm({ at: Date.now() - 4 * 60_000, sid: 's1' });
  assert.equal(claim('d', 's1'), false);
  arm({ at: Date.now(), sid: null });
  assert.equal(claim('e', null), true);
});

test('the script itself is run with the arm it was claimed for', async () => {
  assert.equal(ended('e'), true);
  for (let i = 0; i < 100 && !fs.existsSync(ran); i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(JSON.parse(fs.readFileSync(ran, 'utf8')).slice(0, 2), ['fire', 'claimed']);
});

test('no script, or one that is not there: an armed file is left alone and nothing is claimed', () => {
  arm({ at: Date.now(), sid: null });
  for (const SB_ROUTINE_SCRIPT of ['', path.join(dir, 'gone.mjs')]) {
    const code = `const a = await import(${JSON.stringify(new URL('../server/afterspeech.ts', import.meta.url).href)}); console.log(a.claim('x', null), a.ended('x'));`;
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, SB_ROUTINE_SCRIPT }, encoding: 'utf8' }).trim(), 'false false');
  }
  assert.ok(has('armed.json'));
});
