// Voice: what a reply sounds like once markdown is taken out, the cut near the cap, the voice
// allowlist, the single-use speech ids, and hesitation sounds coming out of a transcript.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// No voice is built in: a test brings its own, as an owner would (server/config.ts).
const TAG = '[calm, even tone]';
Object.assign(process.env, { SB_CLAUDE_VOICE_ID: 'voiceClaude01', SB_GEMINI_VOICE_ID: 'voiceGemini01', SB_CODEX_VOICE_ID: 'voiceCodex01', SB_CODEX_NAME: '', SB_CODEX_HEARD: '', SB_CLAUDE_NAME: '', SB_GEMINI_NAME: '', SB_CLAUDE_HEARD: '', SB_GEMINI_HEARD: '',
  SB_VOICES: JSON.stringify([{ id: 'voiceGemini01', name: 'Second', note: 'deep', model: 'eleven_v3_conversational', tag: TAG, settings: { similarity_boost: 1, style: 0.3, speed: 0.9 } }, { id: 'voicePlain01', name: 'Plain', note: 'steady' }]) });
const { speakable, voiceOf, queue, take, stripFillers, tagged, speechBody, spokenPlan, GEMINI_VOICE, DEFAULT_VOICE, VOICES, REST } = await import('../server/voice.ts');

test('markdown, links, code and tables are not read out', () => {
  const md = [
    '**Short answer:** yes, it works.',
    '',
    '- **Fix the lights:** open the [Google Home](https://home.google.com) app',
    '- Run `npm test` first',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '```bash',
    'rm -rf /tmp/x',
    '```',
    'See https://example.com/page for more.',
  ].join('\n');
  assert.equal(speakable(md), 'Short answer: yes, it works. Fix the lights: open the Google Home app. Run npm test first. See the link for more. The code is on screen.');
});

test('headings, quotes, numbered items and emphasis lose their marks; words with underscores stay', () => {
  assert.equal(speakable('## Next step\n> _quoted_ note\n1. call snake_case_name now'), 'Next step. quoted note. call snake_case_name now.');
});

test('a long reply is cut at a sentence and says the rest is on screen', () => {
  const s = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
  const out = speakable(s, 200);
  assert.ok(out.endsWith(` ${REST}`));
  const body = out.slice(0, -REST.length - 1);
  assert.ok(body.length <= 200 && body.endsWith('here.'), body);
  assert.equal(speakable('Short.', 200), 'Short.');
});

test('a reply with no sentence end near the cap is cut at a word', () => {
  const out = speakable('word '.repeat(100), 50);
  assert.match(out, /^(word ){8,}word\. The rest is on screen\.$/);
});

test('only offered voices are used', () => {
  assert.equal(voiceOf(VOICES[2].id), VOICES[2].id);
  assert.equal(voiceOf('../../v1/user'), DEFAULT_VOICE);
  assert.equal(voiceOf(undefined), DEFAULT_VOICE);
});

test('a speech id works once and expires', () => {
  const id = queue('Hello.', 'nope', 1000);
  assert.match(id, /^[\w-]{24}$/);
  assert.deepEqual(take(id, 2000), { text: 'Hello.', voice: DEFAULT_VOICE, at: 1000 });
  assert.equal(take(id, 2000), null, 'single use');
  const old = queue('Late.', DEFAULT_VOICE, 1000);
  assert.equal(take(old, 1000 + 5 * 60_000 + 1), null, 'expired');
  assert.equal(take('unknown'), null);
});

test('pending speech is bounded', () => {
  const ids = Array.from({ length: 40 }, (_, i) => queue(`n${i}`, DEFAULT_VOICE, 5000));
  assert.equal(take(ids[0], 5000), null, 'oldest dropped');
  assert.equal(take(ids[39], 5000)?.text, 'n39');
});

// Real words that start the same way as a hesitation sound stay.
test('stripFillers', () => {
  const cases: [string, string][] = [
    ['Um, can you check the ads?', 'Can you check the ads?'],
    ['Uh, um, play some music.', 'Play some music.'],
    ['Set an alarm for, uh, 6:30.', 'Set an alarm for 6:30.'],
    ['I think, um, we should, uh, wait', 'I think we should wait'],
    ['Hmm. What about tomorrow?', 'What about tomorrow?'],
    ['Ummm, yes', 'Yes'],
    ['Erm what time is it uh', 'What time is it'],
    ['Bring an umbrella to the hummus place', 'Bring an umbrella to the hummus place'],
    ['Uber or Ahmed, error ahead, umpire', 'Uber or Ahmed, error ahead, umpire'],
    ['Um', ''],
    ['Use a 5 mm drill bit.', 'Use a 5 mm drill bit.'],
    ['Go to the ER.', 'Go to the ER.'],
    ['Mhm.', 'Mhm.'],
    ['I want, er, the blue one', 'I want the blue one'],
    ['Call Alice. Um. Then Bob.', 'Call Alice. Then Bob.'],
    ['Um! Can you help?', 'Can you help?'],
    ['Hi. Um. Uh. Go.', 'Hi. Go.'],
    ['What time is it, uh?', 'What time is it?'],
    ['', ''],
  ];
  for (const [input, want] of cases) assert.equal(stripFillers(input), want, input);
});

test('the style tag leads every pair of sentences', () => {
  assert.equal(tagged('One. Two! Three? Four', '[t]'), '[t] One. Two! [t] Three? Four');
  assert.equal(tagged('no stop at all', '[t]'), '[t] no stop at all');
  assert.equal(tagged('It costs $12.50 today. Ok. Done', '[t]'), '[t] It costs $12.50 today. Ok. [t] Done');
});

test('each boss has the voice the settings give it, and a voice is read with its own model, tag and settings', () => {
  assert.equal(GEMINI_VOICE, 'voiceGemini01');
  assert.equal(DEFAULT_VOICE, 'voiceClaude01');
  assert.deepEqual(VOICES.map((v) => v.id), ['voiceClaude01', 'voiceGemini01', 'voiceCodex01', 'voicePlain01'], 'each once, the bosses first');
  assert.equal(voiceOf(GEMINI_VOICE), GEMINI_VOICE, 'offered, so it never falls back to the default voice');
  assert.deepEqual(speechBody('One. Two! Three?', GEMINI_VOICE), {
    text: `${TAG} One. Two! ${TAG} Three?`,
    model_id: 'eleven_v3_conversational',
    seed: 50515,
    voice_settings: { stability: 0.5, similarity_boost: 1, style: 0.3, speed: 0.9 },
  });
});

test('a plain voice sends only the text and the model, and an unknown one falls back to the first', () => {
  const plain = { text: 'One. Two! Three?', model_id: 'eleven_v4_turbo' };
  assert.deepEqual(speechBody('One. Two! Three?', 'voicePlain01'), plain);
  assert.deepEqual(speechBody('One. Two! Three?', 'nope'), plain);
  assert.equal(voiceOf('nope'), DEFAULT_VOICE);
});

test('with no voice id set there is no voice, and nothing breaks', () => {
  const env = { ...process.env, SB_CLAUDE_VOICE_ID: '', SB_GEMINI_VOICE_ID: '', SB_CODEX_VOICE_ID: '', SB_VOICES: '' };
  const code = `const v = await import(${JSON.stringify(new URL('../server/voice.ts', import.meta.url).href)}); console.log(JSON.stringify([v.VOICES.length, v.DEFAULT_VOICE, v.GEMINI_VOICE, v.available(), v.spokenPlan('hello', null, 'gemini')]));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), [0, '', '', false, [{ boss: null, who: 'gemini', text: 'hello', here: false }]]);
});

// ---------- called by name ----------
import { called, elsewhere, fullNameOf, nameOf, parts, setNames, withoutCall } from '../web/src/called.ts';
const { bossFor, canPickBoss } = await import('../server/launch.ts');
import { bossName, bossSetting, voiceList } from '../server/names.ts';

test('a spoken message is for the boss it names first, and for nobody when it names none', () => {
  for (const t of ['Gemini, what is on my calendar?', 'hey Gemini play some music', 'Okay, Jemini. Next page.', 'gemini', 'Yo, Gemini, change my lights', 'Okay, so Gemini, what is next?']) assert.equal(called(t), 'gemini', t);
  for (const t of ['Claude, goodnight', 'Hey Claude what time is it', 'ok claude.', 'Alright Claude, lights off', 'yo claude', 'Cloud, run the tests', 'Hey Clod what is left']) assert.equal(called(t), 'claude', t);
  for (const t of ['Cloud storage is full', 'Tell Gemini that is wrong', 'Claudette called', "Claude's answer was wrong", 'Geminids tonight', 'What did Claude say?', 'Claude’s answer was wrong', 'Gemini’s turn', '']) assert.equal(called(t), null, t);
});

test('a message called by name moves only when the other boss runs the chat spoken to', () => {
  assert.equal(elsewhere(null, 'claude', 'a'), null); // no name: stays
  assert.equal(elsewhere('claude', 'claude', 'a'), null); // already their chat
  assert.equal(elsewhere('gemini', 'claude', 'a'), 'a'); // back to the Gemini chat they last spoke to
  assert.equal(elsewhere('gemini', 'claude', null), 'new'); // none yet: a new one
  assert.equal(elsewhere('claude', 'gemini', null), 'new');
});

test('the master switch decides a new chat, except for a spoken message that names the other boss', () => {
  assert.equal(bossFor('claude', 'default', false, undefined), 'claude');
  assert.equal(bossFor('gemini', 'default', false, undefined), 'gemini');
  assert.equal(bossFor('claude', 'default', true, 'gemini'), 'gemini');
  assert.equal(bossFor('gemini', 'default', true, 'claude'), 'claude');
  assert.equal(bossFor('claude', 'default', false, 'gemini'), 'claude'); // typed, not spoken: the switch stands
  assert.equal(bossFor('claude', 'default', true, 'codex'), 'codex');
  assert.equal(bossFor('codex', 'default', false, undefined), 'codex');
  assert.equal(bossFor('codex', 'default', true, 'gemini'), 'gemini');
  assert.equal(bossFor('claude', 'default', true, 'astra'), 'claude', 'no such boss: the switch stands');
});

test('a chat started on the locked phone follows the switch, or the boss named out loud', () => {
  for (const master of ['claude', 'gemini'] as const) {
    assert.equal(bossFor(master, 'locked', true, undefined), master, 'spoken, nobody named');
    assert.equal(bossFor(master, 'locked', false, undefined), master, 'typed');
    assert.equal(bossFor(master, 'locked', true, 'claude'), 'claude');
    assert.equal(bossFor(master, 'locked', true, 'gemini'), 'gemini');
    assert.equal(bossFor(master, 'locked', true, 'codex'), 'codex', 'who is meant; that Codex may not answer there is held apart (http.ts)');
    assert.equal(bossFor(master, 'locked', true, 'astra'), master);
    for (const asked of ['claude', 'gemini']) {
      assert.equal(bossFor(master, 'locked', false, asked), master, 'typed: a name in the request changes nothing');
      assert.equal(bossFor(master, 'locked', false, asked, true), master, 'a task\'s say never reaches a locked chat');
    }
  }
});

test('a task opened from this computer may name its boss; nothing else typed may', () => {
  assert.equal(canPickBoss('local', 'task:42'), true);
  for (const via of ['public', 'tailnet']) assert.equal(canPickBoss(via, 'task:42'), false, via);
  for (const ctx of [undefined, null, '', 'client:1', 'task:abc', 'task:', 'task:42x', ' task:42', 42]) assert.equal(canPickBoss('local', ctx), false, String(ctx));
  const allow = (via: string, ctx: unknown) => canPickBoss(via, ctx);
  assert.equal(bossFor('claude', 'default', false, 'gemini', allow('local', 'task:42')), 'gemini');
  assert.equal(bossFor('gemini', 'default', false, 'claude', allow('local', 'task:42')), 'claude');
  assert.equal(bossFor('claude', 'default', false, 'gemini', allow('public', 'task:42')), 'claude');
  assert.equal(bossFor('gemini', 'default', false, 'claude', allow('tailnet', 'task:42')), 'gemini');
  for (const ctx of [undefined, 'client:1', 'task:abc']) assert.equal(bossFor('claude', 'default', false, 'gemini', allow('local', ctx)), 'claude', String(ctx));
  assert.equal(bossFor('claude', 'default', false, 'codex', true), 'codex');
  assert.equal(bossFor('claude', 'default', false, 'astra', true), 'claude');
  assert.equal(bossFor('gemini', 'default', false, 'astra', true), 'gemini');
  assert.equal(bossFor('claude', 'default', false, undefined, true), 'claude', 'allowed but not asked: the switch stands');
  assert.equal(bossFor('gemini', 'default', false, 'claude'), 'gemini', 'typed, allow omitted');
  assert.equal(bossFor('gemini', 'default', false, 'claude', false), 'gemini', 'typed, allow false');
});

test('who runs a new chat, first come first: spoken, a task, a name typed first, the switch', () => {
  const all = ['claude', 'gemini', 'codex'] as const;
  for (const master of all) for (const named of all) for (const other of all.filter((b) => b !== named)) {
    for (const mode of ['default', 'locked']) {
      assert.equal(bossFor(master, mode, false, undefined, false, named), named, `typed, ${mode}: the name decides`);
      assert.equal(bossFor(master, mode, false, other, false, named), named, `typed, ${mode}: over what the request asks for`);
      assert.equal(bossFor(master, mode, false, other, false, null), master, `typed, ${mode}, no name: the request alone changes nothing`);
      assert.equal(bossFor(master, mode, true, other, false, named), other, `spoken, ${mode}: the page has worked out who`);
      assert.equal(bossFor(master, mode, true, undefined, false, named), master, `spoken, ${mode}: nobody asked for`);
      assert.equal(bossFor(master, mode, true, 'astra', false, named), master, `spoken, ${mode}: no such boss`);
    }
    assert.equal(bossFor(master, 'default', false, other, true, named), other, 'the task\'s own say');
    assert.equal(bossFor(master, 'default', false, undefined, true, named), master, 'the task asked for nobody');
    assert.equal(bossFor(master, 'locked', false, other, true, named), named, 'no task on a locked phone: typed like any other');
  }
});

test('one breath that calls both gives each his own part, and talk that only mentions them stays whole', () => {
  const split = (t: string) => parts(t).map((p) => `${p.boss}: ${p.text}`);
  assert.deepEqual(split('claude fix the build and gemini you check the calendar'), ['claude: Claude, fix the build', 'gemini: Gemini, you check the calendar']);
  assert.deepEqual(split('Claude, fix the build, and Gemini, you check the calendar.'), ['claude: Claude, fix the build', 'gemini: Gemini, you check the calendar.']);
  assert.deepEqual(split('Gemini, check the mail. Claude, fix the header.'), ['gemini: Gemini, check the mail', 'claude: Claude, fix the header.']);
  assert.deepEqual(split('Claude, run the tests and Jemini, take notes'), ['claude: Claude, run the tests', 'gemini: Gemini, take notes']);
  assert.deepEqual(split('Claude, start the build and Gemini can you draft the note'), ['claude: Claude, start the build', 'gemini: Gemini, can you draft the note']);
  // Opened with "Yo," and spoken as people do, with a word said twice.
  assert.deepEqual(split("Yo, Gemini, change the title to something else, but keep the, the same length. And Claude, you change the header to, to something else. Make sure it's set to six, but regular, not bold."),
    ['gemini: Gemini, change the title to something else, but keep the, the same length', "claude: Claude, you change the header to, to something else. Make sure it's set to six, but regular, not bold."]);
  // Two names with nothing between them: both get what follows.
  assert.deepEqual(split('Claude and Gemini, what time is it?'), ['claude: Claude, what time is it?', 'gemini: Gemini, what time is it?']);
  // Called twice: their two instructions travel as one message.
  assert.deepEqual(split('Hey Gemini, take notes, and then Claude, run the tests, and Gemini, you also tell me a joke.'), ['gemini: Gemini, take notes, and you also tell me a joke.', 'claude: Claude, run the tests']);
  // Whole, word for word: the other one is only mentioned, the same one is called again, no name opens it, or nothing follows the second name.
  for (const t of ['Claude, tell me what Gemini said', 'Claude, compare yourself and Gemini.', 'Claude, do the lights and Claude, do the heater', 'I talked to Claude and Gemini, and they agreed',
    'Claude, lights off. And Gemini.', 'Claude, ask Gemini and Gemini will tell you', 'Change the lights and Gemini, you change the heater', 'Gemini, is Claude\'s answer right?', 'what time is it']) {
    assert.deepEqual(parts(t), [{ boss: called(t), text: t }], t);
  }
});

test('Codex is called like the other two, also as it is often heard, and an ordinary word is not a call', () => {
  for (const t of ['Codex, run the tests', 'hey codex what is left', 'Code X, go on', 'Codec, stop', 'ok Codex']) assert.equal(called(t), 'codex', t);
  for (const t of ['Code this for me', 'Code X is a platform', 'Codec support is missing', 'Codecs are fun', "Codex's answer", 'Codex-based plan', 'Ask Codex about it', 'So code it']) assert.equal(called(t), null, t);
  const split = (t: string) => parts(t).map((p) => `${p.boss}: ${p.text}`);
  assert.deepEqual(split('Codex, fix the build, and Claude, you check the calendar'), ['codex: Codex, fix the build', 'claude: Claude, you check the calendar']);
  assert.deepEqual(split('Gemini, take notes. Codex, run the tests. And Claude, please draft the mail'), ['gemini: Gemini, take notes', 'codex: Codex, run the tests', 'claude: Claude, please draft the mail'], 'all three, in the order they are called');
  assert.deepEqual(split('Claude, Gemini and Codex, what time is it?'), ['claude: Claude, what time is it?', 'gemini: Gemini, what time is it?', 'codex: Codex, what time is it?']);
  for (const t of ['Claude, compare Gemini and Codex', 'Codex, lights off. And Gemini.', 'Claude, fix it, and Gemini, you check it, and Codex.']) assert.deepEqual(parts(t), [{ boss: called(t), text: t }], t);
  assert.equal(withoutCall('hey codex stop'), 'stop');
  try {
    setNames('Ada', 'Max', { codex: 'dexter' }, 'Dex');
    assert.deepEqual([called('Dex, go'), called('Dexter, go'), called('Codex, go'), nameOf('codex'), fullNameOf('codex')], ['codex', 'codex', null, 'Dex', 'Dex (Codex)']);
    setNames('Ada', 'Max'); // as callers from before there were three do
    assert.deepEqual([called('Codex, go'), nameOf('codex')], ['codex', 'Codex']);
  } finally { setNames('Claude', 'Gemini'); }
  assert.deepEqual(spokenPlan('Codex, fix it', 'claude', 'gemini'), [{ boss: 'codex', who: 'codex', text: 'Codex, fix it', here: false, voice: 'voiceCodex01' }]);
  assert.deepEqual(spokenPlan('what time is it', 'codex', 'gemini'), [{ boss: null, who: 'codex', text: 'what time is it', here: true, voice: 'voiceCodex01' }]);
});

test('the settings that name a boss are checked', () => {
  assert.equal(bossSetting('SB_DEFAULT_BOSS', undefined, 'claude'), 'claude');
  assert.equal(bossSetting('SB_JUDGE_PROVIDER', ' ', ''), '');
  assert.equal(bossSetting('SB_DEFAULT_BOSS', ' Codex ', 'claude'), 'codex');
  assert.throws(() => bossSetting('SB_DEFAULT_BOSS', 'astra', 'claude'), /SB_DEFAULT_BOSS must be claude, gemini or codex, not "astra"/);
  const load = (env: Record<string, string>) => execFileSync(process.execPath, ['--input-type=module', '-e', `const { config: c } = await import(${JSON.stringify(new URL('../server/config.ts', import.meta.url).href)}); console.log(JSON.stringify([c.codexName, c.defaultBoss, c.judgeProvider, c.codexRules]));`],
    { env: { ...process.env, SB_NO_DOTENV: '1', HOME: '/h', SB_CLAUDE_NAME: '', SB_GEMINI_NAME: '', SB_CODEX_NAME: '', SB_CODEX_RULES: '', ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.deepEqual(JSON.parse(load({})), ['Codex', 'claude', '', '/h/.config/switchboard/codex-rules.md']);
  assert.deepEqual(JSON.parse(load({ SB_CODEX_NAME: 'Dex', SB_DEFAULT_BOSS: 'codex', SB_JUDGE_PROVIDER: 'gemini', SB_CODEX_RULES: '/r.md' })), ['Dex', 'codex', 'gemini', '/r.md']);
  for (const [env, why] of [[{ SB_CLAUDE_NAME: 'codex' }, /must differ/], [{ SB_CODEX_NAME: 'GEMINI' }, /must differ/], [{ SB_DEFAULT_BOSS: 'nobody' }, /SB_DEFAULT_BOSS must be/], [{ SB_JUDGE_PROVIDER: 'openai' }, /SB_JUDGE_PROVIDER must be/], [{ SB_CODEX_NAME: '<b>' }, /Not a usable boss name/]] as const) {
    assert.throws(() => load(env as Record<string, string>), (e: any) => why.test(e.stderr), JSON.stringify(env));
  }
});

test('the owner\'s own names for the bosses are called, split and shown, with what they are heard as', () => {
  try {
    setNames('Ada', 'Mr. Max', { gemini: 'macks max*' });
    for (const t of ['Ada, run the tests', 'hey ada fix it']) assert.equal(called(t), 'claude', t);
    for (const t of ['Mr. Max, take notes', 'Macks what is next', 'Max, go on']) assert.equal(called(t), 'gemini', t);
    for (const t of ['Claude, hello', 'Gemini, hello', 'Adam called', 'Max volume please', "Ada's idea"]) assert.equal(called(t), null, t);
    assert.deepEqual(parts('Ada, run the tests, and Macks, you take notes').map((p) => p.text), ['Ada, run the tests', 'Mr. Max, you take notes']);
    assert.equal(withoutCall('hey ada stop'), 'stop');
    assert.equal(withoutCall('Mr. Max, stop.'), 'stop');
    assert.deepEqual([nameOf('claude'), fullNameOf('claude'), fullNameOf('gemini')], ['Ada', 'Ada (Claude)', 'Mr. Max (Gemini)']);
  } finally { setNames('Claude', 'Gemini'); }
  assert.deepEqual([fullNameOf('claude'), fullNameOf('gemini'), withoutCall('okay gemini stop talking')], ['Claude', 'Gemini', 'stop talking']);
});

test('a name with a dash is called, split and shown, however it is written down, and the hub starts with it', () => {
  try {
    setNames('Ada-Bot', 'Max', { gemini: 'mac-s' });
    for (const t of ['Ada-Bot, run the tests', 'hey ada bot fix it', 'ADA-BOT']) assert.equal(called(t), 'claude', t);
    for (const t of ["Ada-Bot's idea", 'Ada-Bots', 'Ada, hello', 'Max-based plan']) assert.equal(called(t), null, t);
    assert.deepEqual(parts('Max, take notes, and Ada-Bot, you run the tests').map((p) => `${p.boss}: ${p.text}`), ['gemini: Max, take notes', 'claude: Ada-Bot, you run the tests']);
    assert.deepEqual([withoutCall('Ada-Bot, stop.'), withoutCall('Mac-s, stop.'), fullNameOf('claude')], ['stop', 'stop', 'Ada-Bot (Claude)']);
    setNames('Ada', 'Ada-Bot'); // one name inside the other: the longer one wins where it is said
    assert.deepEqual([called('Ada-Bot, go'), called('Ada, go'), called("Ada-Bot's idea")], ['gemini', 'claude', null]);
    for (const [claude, gemini, heard] of [['Ada', 'Ada-Bot'], ['Ada-Bot', 'Ada'], ['Ada', 'Max', { gemini: 'ada-bot' }]] as const) { // the longest comes off whole, whoever's it is
      setNames(claude, gemini, heard);
      for (const t of ['Ada-Bot, stop', 'Ada Bot, stop', 'Ada, stop']) assert.equal(withoutCall(t), 'stop', `${claude} / ${gemini}: ${t}`);
    }
    for (const mark of '^$.*+?()[]{}|/\\-#&~\'') setNames(`A${mark}b`, `C${mark}`, { claude: `d${mark}e` }); // no mark breaks the patterns
  } finally { setNames('Claude', 'Gemini'); }
  const code = `const v = await import(${JSON.stringify(new URL('../server/voice.ts', import.meta.url).href)}); const f = await import(${JSON.stringify(new URL('../server/filing.ts', import.meta.url).href)}); console.log(JSON.stringify([v.spokenPlan('Ada-Bot, go', null, 'gemini')[0].boss, f.vague('Voice session with Ada-Bot')]));`;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-names-'));
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, SB_DATA: data, SB_CLAUDE_NAME: 'Ada-Bot', SB_GEMINI_NAME: 'Max-Two' }, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), ['claude', true]);
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
});

test('boss names and voice lists from the settings are checked', () => {
  assert.equal(bossName(undefined, 'Claude'), 'Claude');
  assert.equal(bossName(' Ada ', 'Claude'), 'Ada');
  for (const bad of ['<b>', '9lives', 'x'.repeat(25), 'a|b']) assert.throws(() => bossName(bad, 'Claude'), /Not a usable boss name/, bad);
  assert.deepEqual(voiceList(''), []);
  for (const bad of ['{', '{}', '[{"name":"x"}]', '[{"id":"../x"}]']) assert.throws(() => voiceList(bad), /SB_VOICES/, bad);
});

test('the desktop talk keys get the same split, with the chat each part goes to and the voice it is read in', () => {
  // No name: the open chat (or a new one on the master switch), read in the voice of whoever answers.
  assert.deepEqual(spokenPlan('what time is it', 'claude', 'gemini'), [{ boss: null, who: 'claude', text: 'what time is it', here: true }]);
  assert.deepEqual(spokenPlan('what time is it', 'gemini', 'claude'), [{ boss: null, who: 'gemini', text: 'what time is it', here: true, voice: GEMINI_VOICE }]);
  assert.deepEqual(spokenPlan('what time is it', null, 'gemini'), [{ boss: null, who: 'gemini', text: 'what time is it', here: false, voice: GEMINI_VOICE }]);
  // A name: the open chat only when that boss runs it.
  assert.deepEqual(spokenPlan('Gemini, heater on', 'claude', 'claude'), [{ boss: 'gemini', who: 'gemini', text: 'Gemini, heater on', here: false, voice: GEMINI_VOICE }]);
  assert.deepEqual(spokenPlan('Claude, lights off', 'claude', 'gemini'), [{ boss: 'claude', who: 'claude', text: 'Claude, lights off', here: true }]);
  // Both in one breath: one stays in the open chat, the other needs one of its own.
  assert.deepEqual(spokenPlan('Yo, Gemini, heater on, and Claude, you get the lights', 'gemini', 'gemini'),
    [{ boss: 'gemini', who: 'gemini', text: 'Gemini, heater on', here: true, voice: GEMINI_VOICE }, { boss: 'claude', who: 'claude', text: 'Claude, you get the lights', here: false }]);
});

test('who answers a spoken part: the boss named, else who runs the open chat, else the master switch', () => {
  const who = (...a: Parameters<typeof spokenPlan>) => spokenPlan(...a).map((p) => p.who);
  // The open chat disagrees with the switch: the open chat wins.
  assert.deepEqual(who('what time is it', 'claude', 'gemini'), ['claude']);
  assert.deepEqual(who('what time is it', 'gemini', 'claude'), ['gemini']);
  // A name said out loud beats the open chat, whatever the switch says.
  for (const master of ['claude', 'gemini'] as const) {
    assert.deepEqual(who('Gemini, heater on', 'claude', master), ['gemini'], master);
    assert.deepEqual(who('Claude, lights off', 'gemini', master), ['claude'], master);
  }
  // Both in one breath, whichever chat is open.
  for (const open of ['claude', 'gemini', null] as const) {
    assert.deepEqual(who('Gemini, heater on, and Claude, you get the lights', open, 'claude'), ['gemini', 'claude'], String(open));
  }
  // No chat open: the switch.
  assert.deepEqual(who('what time is it', null, 'claude'), ['claude']);
  assert.deepEqual(who('what time is it', null, 'gemini'), ['gemini']);
});
