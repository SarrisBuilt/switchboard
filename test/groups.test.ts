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
const { groups, meta, mutate, undo, voiceGroup, voiceGroupId, voiceGroupIds, voiceGroupIdsFor, VOICE_GROUP, VOICE_GROUP_GEMINI } = await import('../server/db.ts');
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

test('the voice group is made once, follows a rename and comes back after a delete', () => {
  const a = voiceGroup();
  assert.equal(a.made, true);
  assert.deepEqual(voiceGroup(), { id: a.id, made: false });
  groups.update(a.id, { name: 'Talk' });
  assert.deepEqual(voiceGroup(), { id: a.id, made: false });
  groups.update(a.id, { deleted: 1 });
  const b = voiceGroup();
  assert.equal(b.made, true);
  assert.notEqual(b.id, a.id);
  assert.equal(groups.all().find((g) => g.id === b.id)?.name, VOICE_GROUP);
});

test("Gemini's chatting group is made once, follows a rename, comes back after a delete and stays apart from Claude's", () => {
  const claude = voiceGroup('claude');
  const a = voiceGroup('gemini');
  assert.equal(a.made, true);
  assert.notEqual(a.id, claude.id);
  assert.equal(groups.all().find((g) => g.id === a.id)?.name, VOICE_GROUP_GEMINI);
  assert.deepEqual(voiceGroup('gemini'), { id: a.id, made: false });
  assert.deepEqual(voiceGroup('claude'), { id: claude.id, made: false }, "Claude's is untouched");
  assert.deepEqual([...voiceGroupIds()].sort(), [claude.id, a.id].sort(), 'both ids');

  groups.update(a.id, { name: 'Gemini talk' });
  assert.deepEqual(voiceGroup('gemini'), { id: a.id, made: false }, 'a rename keeps it');

  groups.update(a.id, { deleted: 1 });
  assert.deepEqual([...voiceGroupIds()], [claude.id], 'a deleted one drops out');
  const b = voiceGroup('gemini');
  assert.equal(b.made, true);
  assert.notEqual(b.id, a.id);
  assert.equal(groups.all().find((g) => g.id === b.id)?.name, VOICE_GROUP_GEMINI);
  assert.deepEqual(voiceGroup('claude'), { id: claude.id, made: false });
  assert.equal(groups.all().filter((g) => g.name === VOICE_GROUP_GEMINI).length, 1, 'never two');
});

const dropGemini = () => {
  for (const g of groups.all()) if (g.name === VOICE_GROUP_GEMINI || g.id === voiceGroupId('gemini')) groups.update(g.id, { deleted: 1 });
  meta.set('voiceGroupGemini', '');
};

test("Claude's group renamed to Chatting with Gemini stays Claude's: Gemini gets its own", () => {
  dropGemini();
  const claude = voiceGroup('claude').id;
  groups.update(claude, { name: VOICE_GROUP_GEMINI });
  const gemini = voiceGroup('gemini');
  assert.equal(gemini.made, true);
  assert.notEqual(gemini.id, claude);
  assert.equal(voiceGroupId('claude'), claude);
  assert.equal(voiceGroupId('gemini'), gemini.id);
  groups.update(claude, { name: VOICE_GROUP });
});

test('both bosses bound to one group: Claude keeps it and Gemini gets its own', () => {
  dropGemini();
  const shared = voiceGroup('claude').id;
  meta.set('voiceGroup', shared);
  meta.set('voiceGroupGemini', shared);
  const gemini = voiceGroup('gemini');
  assert.notEqual(gemini.id, shared, 'the alias is broken');
  assert.equal(meta.get('voiceGroupGemini'), gemini.id);
  assert.equal(voiceGroupId('claude'), shared, 'Claude keeps its own');
  assert.equal(voiceGroupId('gemini'), gemini.id);
  assert.deepEqual([...voiceGroupIds()].sort(), [shared, gemini.id].sort());
});

test("Gemini's group renamed Chatting with Claude, deleted, remade and restored stays Gemini's alone", () => {
  const old = voiceGroup('gemini').id;
  groups.update(old, { name: VOICE_GROUP });
  const token = mutate('Deleted', [['groups', old, ['deleted']]], () => groups.update(old, { deleted: 1 }));
  const fresh = voiceGroup('gemini');
  assert.equal(fresh.made, true);
  assert.ok(undo(token).ok);

  const claudeIds = voiceGroupIdsFor('claude');
  const geminiIds = voiceGroupIdsFor('gemini');
  assert.ok(geminiIds.has(old) && geminiIds.has(fresh.id));
  assert.ok(!claudeIds.has(old), 'not Claude\'s, whatever its name');
  assert.deepEqual([...claudeIds].filter((id) => geminiIds.has(id)), [], 'never shared');

  // Claude's own group goes: it gets a new one, never Gemini's restored group of the same name.
  const claude = voiceGroup('claude').id;
  groups.update(claude, { deleted: 1 });
  const claudeAgain = voiceGroup('claude');
  assert.equal(claudeAgain.made, true);
  assert.notEqual(claudeAgain.id, old);
  assert.deepEqual([...voiceGroupIdsFor('claude')].filter((id) => voiceGroupIdsFor('gemini').has(id)), []);
});
