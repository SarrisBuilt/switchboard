// A group's colour hangs on `n`, its place among all groups ever made: reordering, renaming and
// deleting groups leave every `n` alone, and a new group takes the next place.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-groups-'));
process.env.SB_DATA = dir;
const { groups, meta, mutate, undo, chatGroup, chatGroupId, chatGroupIds, chatGroupIdsFor, CHAT_GROUP, CHAT_GROUP_GEMINI, CHAT_GROUP_CODEX, chatGroupSpec } = await import('../server/db.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const byName = () => Object.fromEntries(groups.all().map((g) => [g.name, g.n]));

test('n follows the group through reorder, rename and delete', () => {
  for (const name of ['Alpha', 'Beta', 'Gamma']) groups.insert(name.toLowerCase(), name);
  assert.deepEqual(byName(), { Alpha: 0, Beta: 1, Gamma: 2 });

  groups.update('gamma', { sort: -1 });
  assert.deepEqual(groups.all().map((g) => g.name), ['Gamma', 'Alpha', 'Beta'], 'the list follows sort');
  assert.deepEqual(byName(), { Alpha: 0, Beta: 1, Gamma: 2 }, 'n does not');

  groups.update('alpha', { name: 'Zeta' });
  groups.update('beta', { deleted: 1 });
  assert.deepEqual(byName(), { Zeta: 0, Gamma: 2 }, 'the deleted group keeps its place in the count');

  groups.insert('delta', 'Delta');
  assert.equal(byName().Delta, 3, 'a new group takes the next place');
});

test('the chatting group is made once, follows a rename and comes back after a delete', () => {
  const a = chatGroup();
  assert.equal(a.made, true);
  assert.deepEqual(chatGroup(), { id: a.id, made: false });
  groups.update(a.id, { name: 'Talk' });
  assert.deepEqual(chatGroup(), { id: a.id, made: false });
  groups.update(a.id, { deleted: 1 });
  const b = chatGroup();
  assert.equal(b.made, true);
  assert.notEqual(b.id, a.id);
  assert.equal(groups.all().find((g) => g.id === b.id)?.name, CHAT_GROUP);
});

test("Gemini's chatting group is made once, follows a rename, comes back after a delete and stays apart from Claude's", () => {
  const claude = chatGroup('claude');
  const a = chatGroup('gemini');
  assert.equal(a.made, true);
  assert.notEqual(a.id, claude.id);
  assert.equal(groups.all().find((g) => g.id === a.id)?.name, CHAT_GROUP_GEMINI);
  assert.deepEqual(chatGroup('gemini'), { id: a.id, made: false });
  assert.deepEqual(chatGroup('claude'), { id: claude.id, made: false }, "Claude's is untouched");
  assert.deepEqual([...chatGroupIds()].sort(), [claude.id, a.id].sort(), 'both ids');

  groups.update(a.id, { name: 'Gemini talk' });
  assert.deepEqual(chatGroup('gemini'), { id: a.id, made: false }, 'a rename keeps it');

  groups.update(a.id, { deleted: 1 });
  assert.deepEqual([...chatGroupIds()], [claude.id], 'a deleted one drops out');
  const b = chatGroup('gemini');
  assert.equal(b.made, true);
  assert.notEqual(b.id, a.id);
  assert.equal(groups.all().find((g) => g.id === b.id)?.name, CHAT_GROUP_GEMINI);
  assert.deepEqual(chatGroup('claude'), { id: claude.id, made: false });
  assert.equal(groups.all().filter((g) => g.name === CHAT_GROUP_GEMINI).length, 1, 'never two');
});

const dropGemini = () => {
  for (const g of groups.all()) if (g.name === CHAT_GROUP_GEMINI || g.id === chatGroupId('gemini')) groups.update(g.id, { deleted: 1 });
  meta.set('voiceGroupGemini', '');
};

test("Claude's group renamed to Chatting with Gemini stays Claude's: Gemini gets its own", () => {
  dropGemini();
  const claude = chatGroup('claude').id;
  groups.update(claude, { name: CHAT_GROUP_GEMINI });
  const gemini = chatGroup('gemini');
  assert.equal(gemini.made, true);
  assert.notEqual(gemini.id, claude);
  assert.equal(chatGroupId('claude'), claude);
  assert.equal(chatGroupId('gemini'), gemini.id);
  groups.update(claude, { name: CHAT_GROUP });
});

test('both bosses bound to one group: Claude keeps it and Gemini gets its own', () => {
  dropGemini();
  const shared = chatGroup('claude').id;
  meta.set('voiceGroup', shared);
  meta.set('voiceGroupGemini', shared);
  const gemini = chatGroup('gemini');
  assert.notEqual(gemini.id, shared, 'the alias is broken');
  assert.equal(meta.get('voiceGroupGemini'), gemini.id);
  assert.equal(chatGroupId('claude'), shared, 'Claude keeps its own');
  assert.equal(chatGroupId('gemini'), gemini.id);
  assert.deepEqual([...chatGroupIds()].sort(), [shared, gemini.id].sort());
});

test("Gemini's group renamed Chatting with Claude, deleted, remade and restored stays Gemini's alone", () => {
  const old = chatGroup('gemini').id;
  groups.update(old, { name: CHAT_GROUP });
  const token = mutate('Deleted', [['groups', old, ['deleted']]], () => groups.update(old, { deleted: 1 }));
  const fresh = chatGroup('gemini');
  assert.equal(fresh.made, true);
  assert.ok(undo(token).ok);

  const claudeIds = chatGroupIdsFor('claude');
  const geminiIds = chatGroupIdsFor('gemini');
  assert.ok(geminiIds.has(old) && geminiIds.has(fresh.id));
  assert.ok(!claudeIds.has(old), 'not Claude\'s, whatever its name');
  assert.deepEqual([...claudeIds].filter((id) => geminiIds.has(id)), [], 'never shared');

  // Claude's own group goes: it gets a new one, never Gemini's restored group of the same name.
  const claude = chatGroup('claude').id;
  groups.update(claude, { deleted: 1 });
  const claudeAgain = chatGroup('claude');
  assert.equal(claudeAgain.made, true);
  assert.notEqual(claudeAgain.id, old);
  assert.deepEqual([...chatGroupIdsFor('claude')].filter((id) => chatGroupIdsFor('gemini').has(id)), []);
});

test("Codex's chatting group is made once, comes back after a delete, and no group is ever two bosses'", () => {
  const ids = () => ['claude', 'gemini', 'codex'].map((b) => [...chatGroupIdsFor(b as any)]);
  const before = ids();
  assert.equal(chatGroupId('codex'), null, 'not there until it is asked for');
  const a = chatGroup('codex');
  assert.deepEqual([a.made, groups.get(a.id)?.name, chatGroupSpec('codex')], [true, CHAT_GROUP_CODEX, { key: 'voiceGroupCodex', name: 'Chatting with Codex', historyKey: 'voiceGroupCodexHistory' }]);
  assert.deepEqual([chatGroup('codex'), ids().slice(0, 2)], [{ id: a.id, made: false }, before.slice(0, 2)], 'the other two are untouched');
  assert.ok(chatGroupIds().has(a.id));
  groups.update(a.id, { deleted: 1 });
  const b = chatGroup('codex');
  assert.deepEqual([b.made, b.id === a.id], [true, false]);
  groups.update(a.id, { deleted: 0 });
  assert.deepEqual([...chatGroupIdsFor('codex')].sort(), [a.id, b.id].sort(), 'one brought back is still its own');

  // One id claimed by more than one: Claude's before Gemini's before Codex's, and whoever yields gets a new one.
  const gemini = chatGroup('gemini').id, claude = chatGroup('claude').id;
  meta.set('voiceGroupCodex', gemini);
  assert.equal(chatGroupId('gemini'), gemini);
  assert.notEqual(chatGroup('codex').id, gemini);
  meta.set('voiceGroupCodex', claude); meta.set('voiceGroupGemini', claude);
  assert.equal(new Set([chatGroup('codex').id, chatGroup('gemini').id, chatGroup('claude').id]).size, 3);
  assert.equal(chatGroupId('claude'), claude);
  // A group that only carries another boss's name stays whoever's it is.
  const own = chatGroup('codex').id; groups.update(own, { name: CHAT_GROUP });
  assert.ok(!chatGroupIdsFor('claude').has(own) && chatGroupIdsFor('codex').has(own));
  const all = ids().flat();
  assert.equal(new Set(all).size, all.length);
});
