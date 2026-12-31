// Filed by topic: what the reader sees, how its answer is taken, which chats are read when, and
// how a decision is applied (their own moves and renames always win; undo restores).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-filing-'));
process.env.SB_DATA = dir;
process.env.SB_FILING_SKIP = 'Alerts';
const { chatOf, promptFor, parseDecision, due, place, fileable, vague, sweep, bossOf } = await import('../server/filing.ts');
const { prefs, groups, undo, mutate, meta, voiceGroup, voiceGroupId, voiceGroupIdsFor } = await import('../server/db.ts');
const { EventEmitter } = await import('node:events');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const user = (text: string) => ({ key: text, k: 'user' as const, at: 0, text });
const reply = (text: string) => ({ key: text, k: 'text' as const, at: 0, text });
const envelope = (result: string, is_error = false) => JSON.stringify({ result, is_error });

test('the reader sees the owner\'s first messages without the voice note, and the start of the first reply', () => {
  const c = chatOf([user('Turn the lights pink.\n\n(Sent by voice. The first lines of your reply are read aloud.)'), reply('Done, pink.'), user('brighter'), user('more'), user('even more')], 'Lights', null);
  assert.deepEqual(c.asks, ['Turn the lights pink.', 'brighter', 'more']);
  assert.equal(c.reply, 'Done, pink.');
  const p = promptFor(c, [{ name: 'Acme', examples: ['Acme ads'] }, { name: 'Personal', examples: [] }]);
  assert.ok(p.includes('- Acme\n    e.g. Acme ads') && p.includes('- Personal (no chats yet)'));
  assert.ok(!p.includes('Sent by voice'));
  assert.ok(p.trimEnd().endsWith('[END OF CHAT]'));
});

test('only a group that was offered, "none" or "unclear" is taken', () => {
  const allowed = ['Acme', 'Chatting with Claude'];
  assert.deepEqual(parseDecision(envelope('{"group": "Acme", "title": null}'), allowed), { group: 'Acme', title: null });
  assert.deepEqual(parseDecision(envelope('ok {"group": "chatting with claude", "title": "Kitchen lights \u2014 warm"}'), allowed), { group: 'Chatting with Claude', title: 'Kitchen lights, warm' });
  assert.equal(parseDecision(envelope('{"group": "none", "title": null}'), allowed)?.group, 'none');
  assert.equal(parseDecision(envelope('{"group": "unclear", "title": null}'), allowed)?.group, 'unclear');
  assert.equal(parseDecision(envelope('{"group": "Alerts", "title": null}'), allowed), null, 'not offered');
  assert.equal(parseDecision(envelope('{"group": "Acme"}', true), allowed), null, 'an error');
  assert.equal(parseDecision('not json', allowed), null);
  assert.equal(parseDecision(envelope('no json here'), allowed), null);
});

test('vague titles only', () => {
  for (const t of ['', 'New session', 'Voice session with Claude', 'Voice session with Gemini', 'Chatting with Gemini', 'Chatting with Claude', 'Brainstorming session', 'quick question']) assert.ok(vague(t), t);
  for (const t of ['Acme pricing page copy', 'Kitchen lights warm scene']) assert.ok(!vague(t), t);
});

const now = 10_000_000;
const base = { archived: false, automation: false, hasTranscript: true, nPrompts: 1, lastAsstAt: now - 1000, status: 'idle' as const, firstAt: now - 5000, groupId: null, branchOf: null };
const o = { from: now - 60_000, voiceId: 'voice', now };

test('which chats are read', () => {
  assert.ok(due(base, undefined, undefined, o), 'new, ungrouped, first reply in');
  assert.ok(due({ ...base, groupId: 'voice' }, undefined, undefined, o), 'in the voice group');
  assert.ok(!due({ ...base, groupId: 'acme' }, undefined, undefined, o), 'already in another group');
  assert.ok(!due(base, { group_by: 'owner' }, undefined, o), 'placed by hand');
  assert.ok(!due({ ...base, firstAt: o.from - 1 }, undefined, undefined, o), 'from before the rollout');
  assert.ok(!due({ ...base, branchOf: 'x' }, undefined, undefined, o), 'a branch');
  assert.ok(!due({ ...base, lastAsstAt: 0 }, undefined, undefined, o), 'no reply yet');
  assert.ok(!due({ ...base, automation: true }, undefined, undefined, o), 'a robot run');
  assert.ok(!due({ ...base, status: 'busy' }, undefined, undefined, o), 'first turn still running');
  assert.ok(due({ ...base, status: 'busy', firstAt: now - 11 * 60_000 }, undefined, undefined, { ...o, from: 0 }), 'running a long while: read anyway');
  const row = (outcome: 'filed' | 'kept' | 'unclear' | 'failed', tries: number, at: number, nprompts = 1) => ({ session_id: 's', outcome, at, tries, unclear: 0, nprompts, group_name: null, title: null, model: null, undo: null });
  assert.ok(!due(base, undefined, row('filed', 1, now), o), 'settled');
  assert.ok(!due(base, undefined, row('kept', 1, now), o), 'settled');
  assert.ok(!due(base, undefined, row('failed', 1, now - 60_000), o), 'failed: waits');
  assert.ok(due(base, undefined, row('failed', 1, now - 16 * 60_000), o), 'failed: tried again');
  assert.ok(!due(base, undefined, row('failed', 3, now - 16 * 60_000), o), 'failed: gives up');
  assert.ok(!due(base, undefined, row('unclear', 1, now - 60_000), o), 'unclear: waits');
  assert.ok(due({ ...base, nPrompts: 2 }, undefined, row('unclear', 1, now - 60_000), o), 'unclear: more was said');
  assert.ok(due(base, undefined, row('unclear', 1, now - 61 * 60_000), o), 'unclear: an hour on');
  // Three readings in all, whatever each said: failed and unclear taking turns cannot loop.
  assert.ok(due({ ...base, nPrompts: 3 }, undefined, row('unclear', 2, now - 61 * 60_000), o), 'two readings so far');
  assert.ok(!due({ ...base, nPrompts: 9 }, undefined, row('unclear', 3, now - 61 * 60_000), o), 'three readings: stays (unclear)');
  assert.ok(!due(base, undefined, row('failed', 3, now - 99 * 60_000), o), 'three readings: stays (failed)');
});

test('a decision is applied, never over the owner\'s own move or rename, and undo puts it back', () => {
  groups.insert('g-acme', 'Acme');
  groups.insert('g-alerts', 'Alerts');
  groups.insert('voice', 'Chatting with Claude');
  assert.deepEqual(fileable().map((g) => g.name).sort(), ['Acme', 'Chatting with Claude'], 'robot groups are not offered');

  // Filed, and its vague title replaced.
  prefs.set('a', { group_id: null });
  const r = place('a', prefs.get('a'), { group: 'Acme', title: 'Acme release notes' }, 'New session');
  assert.equal(r.outcome, 'filed');
  assert.equal(r.name, 'Acme release notes');
  assert.equal(prefs.get('a')?.group_id, 'g-acme');
  assert.equal(prefs.get('a')?.group_by, 'filer');

  // A good title stays.
  prefs.set('b', { group_id: 'voice' });
  assert.equal(place('b', prefs.get('b'), { group: 'Acme', title: 'Other' }, 'Acme pricing page copy').name, null);

  // They moved it while it was read: nothing changes.
  prefs.set('c', { group_id: null });
  const before = prefs.get('c');
  mutate('Moved', [['prefs', 'c', ['group_id', 'group_by']]], () => prefs.set('c', { group_id: 'voice', group_by: 'owner' }));
  assert.equal(place('c', before, { group: 'Acme', title: null }, 't').outcome, 'skipped');
  assert.equal(prefs.get('c')?.group_id, 'voice');

  // They renamed it while it was read: nothing changes.
  prefs.set('d', { group_id: null });
  const beforeD = prefs.get('d');
  prefs.set('d', { name: 'mine' });
  assert.equal(place('d', beforeD, { group: 'Acme', title: null }, 't').outcome, 'skipped');

  // "none" leaves it where it is; a group that went meanwhile is a failed reading.
  prefs.set('e', { group_id: 'voice' });
  assert.equal(place('e', prefs.get('e'), { group: 'none', title: null }, 'Kitchen lights').outcome, 'kept');
  assert.equal(prefs.get('e')?.group_id, 'voice');
  assert.equal(place('e', prefs.get('e'), { group: 'Gone', title: null }, 't').outcome, 'failed');

  // A chat with no prefs row yet (started in a terminal) is filed too.
  assert.equal(place('f', undefined, { group: 'Acme', title: null }, 'Acme report').outcome, 'filed');
  assert.equal(prefs.get('f')?.group_id, 'g-acme');

  // Undo restores the group and the name.
  prefs.set('h', { group_id: null });
  const h = place('h', prefs.get('h'), { group: 'Acme', title: 'Acme thing' }, 'Brainstorming session');
  assert.ok(h.undo && undo(h.undo).ok);
  assert.equal(prefs.get('h')?.group_id, null);
  assert.equal(prefs.get('h')?.name, null);
  assert.equal(prefs.get('h')?.group_by, null);
});

test("chats in either chatting group are read; other groups are not", () => {
  const both = { from: now - 60_000, voiceIds: ['claude-voice', 'gemini-voice'], now };
  assert.ok(due({ ...base, groupId: 'claude-voice' }, undefined, undefined, both), "in Claude's");
  assert.ok(due({ ...base, groupId: 'gemini-voice' }, undefined, undefined, both), "in Gemini's");
  assert.ok(!due({ ...base, groupId: 'acme' }, undefined, undefined, both), 'in another group');
  assert.ok(due(base, undefined, undefined, both), 'in no group');
  assert.ok(!due({ ...base, groupId: 'gemini-voice' }, undefined, undefined, o), 'only voiceId given: just that one');
});

test("a chat is only offered its own boss's chatting group, even after a rename", () => {
  // Runs after the test above that made "Chatting with Claude" (id "voice"); binding it by id follows a rename.
  const claude = voiceGroup('claude').id;
  const gemini = voiceGroup('gemini').id;
  const names = (p?: 'claude' | 'codex' | 'gemini') => fileable(p).map((g) => g.id);
  assert.ok(names('gemini').includes(gemini) && !names('gemini').includes(claude), 'Gemini: its own, not Claude\'s');
  for (const p of ['claude', 'codex'] as const) assert.ok(names(p).includes(claude) && !names(p).includes(gemini), `${p}: Claude's, not Gemini's`);
  assert.ok(names().includes(claude) && names().includes(gemini), 'no provider: both');

  groups.update(claude, { name: 'Claude renamed' });
  groups.update(gemini, { name: 'Gemini renamed' });
  assert.ok(!names('gemini').includes(claude), "renamed Claude's still left out for Gemini");
  assert.ok(!names('claude').includes(gemini), "renamed Gemini's still left out for Claude");

  // Placing refuses the other boss's group too.
  prefs.set('x1', { group_id: null });
  assert.equal(place('x1', prefs.get('x1'), { group: 'Claude renamed', title: null }, 't', 'gemini').outcome, 'failed');
  assert.equal(place('x1', prefs.get('x1'), { group: 'Gemini renamed', title: null }, 't', 'claude').outcome, 'failed');
  assert.equal(prefs.get('x1')?.group_id, null);
  groups.update(claude, { name: 'Chatting with Claude' });
  groups.update(gemini, { name: 'Chatting with Gemini' });
});

test("a quick Gemini chat still has Chatting with Gemini to go to after it was deleted", () => {
  const gone = voiceGroupId('gemini')!;
  groups.update(gone, { deleted: 1 });
  assert.equal(voiceGroupId('gemini'), null);
  assert.ok(!fileable('gemini').some((g) => g.name === 'Chatting with Gemini'), 'gone until made again');

  const back = voiceGroup('gemini'); // what filing does before it lists the options
  assert.equal(back.made, true);
  const offered = fileable('gemini').map((g) => g.name);
  assert.ok(offered.includes('Chatting with Gemini'));
  assert.ok(!offered.includes('Chatting with Claude'));

  prefs.set('gemini-quick', { group_id: null });
  const r = place('gemini-quick', prefs.get('gemini-quick'), { group: 'Chatting with Gemini', title: 'Lights off' }, 'Voice session with Gemini', 'gemini');
  assert.equal(r.outcome, 'filed');
  assert.equal(prefs.get('gemini-quick')?.group_id, back.id);
  assert.equal(prefs.get('gemini-quick')?.name, 'Lights off');
});

for (const renamed of [false, true]) {
  test(`a Gemini group deleted, made again, then restored by undo is still Gemini's${renamed ? ' (renamed first)' : ''}`, () => {
    const old = voiceGroup('gemini').id;
    if (renamed) groups.update(old, { name: 'Gemini talk' });
    const oldName = renamed ? 'Gemini talk' : 'Chatting with Gemini';
    const token = mutate('Deleted', [['groups', old, ['deleted']]], () => groups.update(old, { deleted: 1 }));
    const fresh = voiceGroup('gemini');
    assert.equal(fresh.made, true);
    assert.ok(undo(token).ok);
    assert.ok(groups.all().some((g) => g.id === old), 'the old one is back');

    const forClaude = fileable('claude').map((g) => g.id);
    assert.ok(!forClaude.includes(old) && !forClaude.includes(fresh.id), 'neither Gemini group is offered to Claude');
    assert.ok(forClaude.includes(voiceGroupId('claude')!), "Claude's own is");
    prefs.set('undo-c', { group_id: null });
    assert.equal(place('undo-c', prefs.get('undo-c'), { group: oldName, title: null }, 't', 'claude').outcome, 'failed');
    assert.equal(place('undo-c', prefs.get('undo-c'), { group: 'Chatting with Gemini', title: null }, 't', 'claude').outcome, 'failed');
    assert.equal(prefs.get('undo-c')?.group_id, null);
    for (const id of [old, fresh.id]) groups.update(id, { deleted: 1 }); // clean slate for the next test
  });
}

test('a sweep files a quick Gemini chat into Chatting with Gemini, making it again if it was deleted', async () => {
  voiceGroup('gemini');
  for (const id of voiceGroupIdsFor('gemini')) groups.update(id, { deleted: 1 });
  assert.equal(voiceGroupId('gemini'), null);
  meta.set('filingFrom', '0');
  const id = 'gemini-sweep';
  const view = { id, title: 'Voice session with Gemini', claudeTitle: '', firstPrompt: 'Lights off', context: null, provider: 'gemini' as const,
    ...base, firstAt: Date.now() - 60_000, lastAsstAt: Date.now() - 1000, lastAt: Date.now() };
  const emitted: string[] = [];
  const catalog = Object.assign(new EventEmitter(), {
    ids: () => [id], view: (x: string) => (x === id ? view : null), touch() {},
    snapshot: async () => ({ list: [user('Lights off'), reply('Done.')] }),
  });
  catalog.on('groups', () => emitted.push('groups'));
  let offered: string[] = [];
  const fakeDecide = async (_prompt: string, allowed: string[]) => {
    offered = allowed;
    return { group: 'Chatting with Gemini', title: 'Lights off', model: 'fake' };
  };
  assert.equal(await sweep(catalog as any, [id], fakeDecide), 1);
  const gemini = voiceGroupId('gemini');
  assert.ok(gemini, 'made again');
  assert.deepEqual(emitted, ['groups'], 'open pages are told');
  assert.ok(offered.includes('Chatting with Gemini') && !offered.includes('Chatting with Claude'));
  assert.equal(prefs.get(id)?.group_id, gemini);
  assert.equal(prefs.get(id)?.group_by, 'filer');
});

test("a Claude group from before the history, renamed, deleted, remade and restored is still never offered to Gemini", () => {
  for (const id of voiceGroupIdsFor('claude')) groups.update(id, { deleted: 1 });
  groups.insert('legacy-claude', 'Chatting with Claude');
  meta.set('voiceGroup', 'legacy-claude');
  meta.set('voiceGroupHistory', '[]'); // as a database from before the history was kept
  groups.update('legacy-claude', { name: 'Old Claude talk' });
  const token = mutate('Deleted', [['groups', 'legacy-claude', ['deleted']]], () => groups.update('legacy-claude', { deleted: 1 }));
  const fresh = voiceGroup('claude');
  assert.equal(fresh.made, true);
  assert.ok(undo(token).ok);

  const forGemini = fileable('gemini').map((g) => g.id);
  assert.ok(!forGemini.includes('legacy-claude') && !forGemini.includes(fresh.id), 'neither Claude group is offered to Gemini');
  prefs.set('legacy-g', { group_id: null });
  assert.equal(place('legacy-g', prefs.get('legacy-g'), { group: 'Old Claude talk', title: null }, 't', 'gemini').outcome, 'failed');
  assert.equal(prefs.get('legacy-g')?.group_id, null);
  assert.ok(fileable('claude').some((g) => g.id === 'legacy-claude'), 'Claude is still offered it');
});

test('Switchboard\'s own messages are not read as the owner\'s, and a worker chat is not filed', () => {
  const beat = { ...user('Beat'), origin: { kind: 'heartbeat' as const } };
  const c = chatOf([beat, user('one'), beat, reply('ok'), user('two'), { ...user('Done'), origin: { kind: 'worker_result' as const } }, user('three')], 'T', null);
  assert.deepEqual(c.asks, ['one', 'two', 'three']);
  assert.ok(promptFor(c, []).includes('OWNER (message 1): one'));
  assert.equal(due({ ...base, workerOf: 'boss' }, undefined, undefined, o), false);
  assert.equal(due({ ...base, workerOf: null }, undefined, undefined, o), true);
});

test("a chat Codex runs goes with Codex's own; one it only stands in on is filed as the Claude chat it is", async () => {
  assert.deepEqual([bossOf('codex'), bossOf('codex', 'claude'), bossOf('codex', 'codex'), bossOf('gemini'), bossOf(undefined), bossOf('claude', 'claude')], ['claude', 'claude', 'codex', 'gemini', 'claude', 'claude']);
  for (const b of ['claude', 'gemini', 'codex'] as const) voiceGroup(b);
  const names = (...a: Parameters<typeof fileable>) => fileable(...a).filter((g) => /^Chatting with/.test(g.name)).map((g) => g.name);
  assert.deepEqual([names('codex', 'codex'), names('codex', 'claude'), names('codex'), names('gemini', 'gemini')], [['Chatting with Codex'], ['Chatting with Claude'], ['Chatting with Claude'], ['Chatting with Gemini']]);
  assert.equal(names().length, 3, 'said of nobody: every one');
  prefs.set('codex-place', { created_by: 'ui' });
  assert.equal(place('codex-place', prefs.get('codex-place'), { group: 'Chatting with Claude', title: null }, 't', 'codex', 'codex').outcome, 'failed');
  assert.equal(place('codex-place', prefs.get('codex-place'), { group: 'Chatting with Codex', title: null }, 't', 'codex', 'codex').outcome, 'filed');
  assert.ok(vague('Voice session with Codex') && vague('Chatting with Codex') && !vague('Codex setup notes'));

  // The filer's own round reads who the boss is from the chat, and makes its group again when it is gone.
  for (const id of voiceGroupIdsFor('codex')) groups.update(id, { deleted: 1 });
  meta.set('filingFrom', '0');
  const at = Date.now(), chat = (id: string, boss: 'claude' | 'codex') => ({ id, title: 'Voice session with Codex', claudeTitle: '', firstPrompt: 'Lights off', context: null, provider: 'codex' as const, boss, ...base, firstAt: at - 60_000, lastAsstAt: at - 1000, lastAt: at });
  const views = [chat('codex-own', 'codex'), chat('codex-stand-in', 'claude')], offered: string[][] = [];
  const catalog = Object.assign(new EventEmitter(), { ids: () => views.map((v) => v.id), view: (x: string) => views.find((v) => v.id === x) ?? null, touch() {}, snapshot: async () => ({ list: [user('Lights off'), reply('Done.')] }) });
  for (const v of views) await sweep(catalog as any, [v.id], async (_p, allowed) => { offered.push(allowed.filter((n) => /^Chatting with/.test(n))); return { group: 'none', title: null, model: 'fake' }; });
  assert.deepEqual(offered, [['Chatting with Codex'], ['Chatting with Claude']]);
});
