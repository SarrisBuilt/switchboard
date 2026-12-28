// The optional personality hook (server/persona.ts): nothing when unset, absent or broken, its words when it runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const swearFile = path.join(dir, 'conf', 'swear');
process.env.SB_SWEAR_FILE = swearFile;
delete process.env.SB_PERSONA_HOOK;
const { hasPersona, personaNote, setSwear, swearOn } = await import('../server/persona.ts');
const env = { PATH: process.env.PATH! };
const script = (name: string, body: string, mode = 0o755) => { const f = path.join(dir, name); fs.writeFileSync(f, `#!/usr/bin/env node\n${body}\n`, { mode }); return f; };

test('no hook, or a path that names nothing: no personality, no switch, no error', () => {
  assert.equal(hasPersona(), false);
  assert.equal(hasPersona(path.join(dir, 'gone')), false);
  assert.equal(personaNote(undefined, 's1', true, env), '');
  assert.equal(personaNote({ hook: '', name: 'Gemini', swearFile }, 's1', true, env), '');
  assert.equal(personaNote({ hook: path.join(dir, 'gone'), name: 'Gemini', swearFile }, 's1', true, env), '');
});

test('the hook is told the chat, the moment, the boss and the switch file, and its words come back', () => {
  const hook = script('hook.cjs', `const e = JSON.parse(require('fs').readFileSync(0, 'utf8')); console.log([e.session_id, e.hook_event_name, process.env.SB_BOSS, process.env.SB_BOSS_NAME, process.env.SB_SWEAR_FILE].join(' '));`);
  assert.equal(hasPersona(hook), true);
  assert.equal(personaNote({ hook, name: 'Max', swearFile }, 's1', true, env), `s1 SessionStart gemini Max ${swearFile}`);
  assert.equal(personaNote({ hook, name: 'Max', swearFile }, 's1', false, env), `s1 UserPromptSubmit gemini Max ${swearFile}`);
});

test('a hook that fails, or cannot be run, says nothing', () => {
  assert.equal(personaNote({ hook: script('bad.cjs', 'process.exit(3)'), name: 'Max', swearFile }, 's1', true, env), '');
  assert.equal(personaNote({ hook: script('plain.txt', '', 0o644), name: 'Max', swearFile }, 's1', true, env), '');
});

test('the switch is off until it is turned on, and is kept in its file', () => {
  assert.equal(swearOn(), false);
  assert.equal(setSwear(true), true);
  assert.equal(fs.readFileSync(swearFile, 'utf8'), 'on\n');
  assert.equal(setSwear(false), false);
});
