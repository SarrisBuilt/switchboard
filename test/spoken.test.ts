// What they can say to the voice page itself: a whole short phrase that leaves Claude, never a message that starts like one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setNames } from '../web/src/called.ts';
import { said, extractUnlockPhrase, hidesUnlock, isExitPhrase, isLockPhrase, isUnlockAttempt, DROP_SAID, MUTE_SAID } from '../web/src/spoken.ts';

const EXITS = ['done', 'Done.', "I'm done", 'I’m done.', 'im done', "We're done!", 'All done.', "That's all.", 'back to music', 'Back to music, please.', 'Resume music', 'bye Gemini', 'Bye, Claude!', 'Goodbye.',
  'exit please', 'Please exit.', 'Close.', 'Leave', 'Dismiss', 'Go away, Gemini.', "Hey Gemini, I'm done.", 'Claude, exit.', 'Okay Claude, back to music'];
const MESSAGES = ["I'm done with the report", "I'm done with the invoice", 'close up shop', 'call Sam', 'Gemini, close up shop', 'Close the garage', 'Leave the lights on', 'Is it done?', "That's all I need for the Acme report",
  'Exit the program and tell me why', 'Resume music in the studio', 'Say bye to Sam', 'done and done', 'Claude', '', '...'];

test('a whole exit phrase leaves, however it is written and whoever it calls', () => {
  for (const s of EXITS) assert.equal(isExitPhrase(s), true, s);
});

test('a longer sentence is a message', () => {
  for (const s of MESSAGES) assert.equal(isExitPhrase(s), false, s);
});

test('no phrase means two things', () => {
  for (const s of EXITS.map(said)) assert.ok(!MUTE_SAID.test(s) && !DROP_SAID.test(s), s);
  for (const s of ['stop', 'never mind', 'cancel', 'be quiet', 'hold on', 'wait', 'stop listening', 'mute', 'Claude, mute yourself.', 'turn off the mic']) {
    assert.ok(!isExitPhrase(s), s);
    assert.ok(DROP_SAID.test(said(s)) || MUTE_SAID.test(said(s)), s);
  }
});

test('the voice page leaves before anything can be sent, and tells the app each way', () => {
  // voice.ts runs in a browser only, so its order is read here.
  const src = fs.readFileSync(new URL('../web/src/voice.ts', import.meta.url), 'utf8');
  const finish = src.slice(src.indexOf('async function finish('), src.indexOf('function chime('));
  const at = finish.search(/if \(isExitPhrase\(text\)\) \{\s+exitApp\(true\);/);
  assert.ok(at > 0 && at < finish.indexOf('sendMessage(') && at < finish.indexOf('keep(r.sid, text,'), 'no message and no draft first');
  assert.match(finish.slice(at), /^[^}]*\breturn;\n {2}\}/);
  const exit = src.slice(src.indexOf('export function exitApp('), src.indexOf('export function unmute('));
  assert.match(exit, /if \(spokenExit && inPhoneApp\) toPhone\(\{ op: 'exit' \}\);/);
  assert.match(src, /if \(m\?\.op === 'exit'\) exitApp\(\);/, 'told by the app, it does not tell the app again');
});

test('the passcode after "unlock", however it is asked for', () => {
  for (const [words, phrase] of [['Unlock four two nine one.', 'four two nine one'], ['Claude, unlock 4291', '4291'], ['Hey Gemini, please unlock the phone 4-2-9-1!', '4 2 9 1'], ['Voice unlock, purple monkey', 'purple monkey'], ['unlock 4291, please.', '4291'], ['unlock please my phone 4291', '4291'], ['unlock phone phone 4291', 'phone 4291'], ['Unlock Claude open sesame', 'open sesame'],
    ['Passcode: 4291', '4291'], ['pass code four two nine one', 'four two nine one'], ['Okay, passphrase crème brûlée', 'creme brulee'], ['please voice unlock chat 4291', '4291'], ['unlock claudette', 'claudette']]) {
    assert.deepEqual([extractUnlockPhrase(words), isUnlockAttempt(words)], [phrase, true], words);
  }
  for (const s of ['Unlock.', 'Claude, unlock', 'unlock please', 'Unlock my phone', 'unlock the phone please', 'Unlock Gemini', 'Passcode?', 'un lock', 'Hey, voice unlock']) assert.deepEqual([extractUnlockPhrase(s), isUnlockAttempt(s)], [null, true], `${s}: an attempt with no passcode`);
  for (const s of ['What is my passcode?', 'Tell Sam to unlock the door', 'Unlocked phones are cheaper', 'unlocking', 'Lock', 'Claude', '']) assert.deepEqual([extractUnlockPhrase(s), isUnlockAttempt(s)], [null, false], s);
});

test('an unlock inside a longer message is found, in any part and after any name, pause or "and"', () => {
  const named = ['Claude, lights on, and Gemini, unlock four two nine one', 'Gemini, unlock 4291, and Claude, lights on', 'Claude and Gemini, unlock 4291', 'Lights on, and Gemini, unlock 4291', 'Claude, lights on, and Gemini, fan off, and Claude, passcode 4291', 'Claude, lights on. Claude, unlock 4291', 'Unlock 4291'];
  const loose = ['Claude, lights on, and unlock 4291', 'lights on and then unlock 4291', 'Fan off. Passcode 4291'];
  for (const s of [...named, ...loose]) assert.equal(hidesUnlock(s), true, s);
  for (const s of ['Claude, lights on, and Gemini, turn the fan off', 'Tell Sam to unlock the door', 'Gemini, what is my passcode?', 'Claudette unlocked it', '']) assert.equal(hidesUnlock(s), false, s);
});

test('"lock claude" locks; their focus routine is never taken for it', () => {
  for (const s of ['Lock', 'Lock up.', 'lock Claude', 'Gemini, lock up', 'Claude, please lock the phone', 'Lock phone please', 'lock chat', 'relock', 'Re-lock.', 'lock gemini']) assert.equal(isLockPhrase(s), true, s);
  for (const s of ['Time to lock in', 'time to lock in, Claude', 'Lock in', 'Claude, lock in', 'lock in please', 'Lock the front door', 'unlock', 'lock up shop', 'close up shop', 'locked', '']) assert.equal(isLockPhrase(s), false, s);
  for (const s of ['lock', 'lock up', 'relock', 'unlock 4291']) assert.ok(!MUTE_SAID.test(said(s)) && !DROP_SAID.test(said(s)) && !isExitPhrase(s), s);
});

test('all of it follows the names the owner gave the bosses, and the default names mean nothing then', (t) => {
  t.after(() => setNames('Claude', 'Gemini'));
  setNames('Zoë', 'Ada-Bot', { gemini: 'aida' });
  for (const s of ['bye Zoë', 'Goodbye, Ada Bot.', 'Aida, I\'m done']) assert.equal(isExitPhrase(s), true, s);
  for (const s of ['bye Claude', 'Gemini, exit']) assert.equal(isExitPhrase(s), false, s);
  for (const s of ['lock Zoë', 'Lock ada-bot', 'Aida, lock up']) assert.equal(isLockPhrase(s), true, s);
  assert.equal(isLockPhrase('lock Gemini'), false);
  assert.equal(extractUnlockPhrase('Zoë, unlock 4291'), '4291');
  assert.equal(extractUnlockPhrase('Unlock Ada-Bot open sesame'), 'open sesame');
  assert.equal(extractUnlockPhrase('unlock Claude 4291'), 'claude 4291');
  assert.equal(hidesUnlock('Zoë, lights on Ada-Bot unlock 4291'), true);
  assert.equal(hidesUnlock('Zoëlle unlock'), false);
});
