// The sidebar's "All | Gemini | Claude | Codex" (web/src/boss-filter.ts): whose chat a chat is, the counts on the pills, and how it
// sits over the list's own views.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesBossFilter, bossFilterCounts } from '../web/src/boss-filter.ts';
import { activeSections, recent } from '../web/src/status.ts';
import { tucked } from '../web/src/drawer.ts';

const chat = (id: string, over: object = {}) => ({
  id, provider: undefined as string | undefined, workerOf: null as string | null, archived: false, automation: false, pinned: false, unread: false,
  error: null, status: 'idle', asking: null, compacting: false, bgTasks: 0, where: 'here', lastAt: 1000, lastAsstAt: 1000, ...over,
});
const map = (...xs: ReturnType<typeof chat>[]) => Object.fromEntries(xs.map((s) => [s.id, s]));
const ids = (xs: { id: string }[]) => xs.map((s) => s.id);

test('All is every chat; else the one who runs it, and only Gemini is Gemini', () => {
  const none = {};
  for (const provider of ['gemini', 'claude', 'codex', undefined]) {
    const s = chat('a', { provider }), gem = provider === 'gemini';
    assert.deepEqual((['all', 'gemini', 'claude'] as const).map((f) => matchesBossFilter(s, f, none)), [true, gem, !gem], String(provider));
  }
});

test('a worker goes with its boss\'s chat, whoever runs the worker', () => {
  const gem = chat('gem', { provider: 'gemini' }), w = chat('w', { provider: 'claude', workerOf: 'gem' }), all = map(gem, w);
  assert.deepEqual([matchesBossFilter(w, 'gemini', all), matchesBossFilter(w, 'claude', all)], [true, false]);
  // Its boss is archived: still his. Its boss is gone: it stands for itself.
  assert.equal(matchesBossFilter(w, 'gemini', map({ ...gem, archived: true }, w)), true);
  assert.deepEqual([matchesBossFilter(w, 'gemini', map(w)), matchesBossFilter(w, 'claude', map(w))], [false, true]);
  // Why the whole map is asked for: in a list already cut down to Claude's chats its boss could not be found.
  assert.equal(matchesBossFilter(w, 'claude', all), false);
});

test('the pills count listed chats, never archived ones or other programs\' runs', () => {
  const xs = [chat('i1', { provider: 'gemini' }), chat('i2', { provider: 'gemini', archived: true }), chat('v1'), chat('v2', { provider: 'codex' }), chat('v3', { automation: true }),
    chat('w', { workerOf: 'i2' })]; // listed because its boss's chat is archived
  assert.deepEqual(bossFilterCounts(xs, map(...xs)), { all: 4, gemini: 2, claude: 2, codex: 0 }, 'v2: Codex stands in for Claude there, so it stays Claude\'s');
  assert.deepEqual(bossFilterCounts([], {}), { all: 0, gemini: 0, claude: 0, codex: 0 });
});

test('a chat Codex runs is Codex\'s; one it only stands in on, a Claude limit being used up, is Claude\'s', () => {
  const own = chat('own', { provider: 'codex', boss: 'codex' }), standIn = chat('standIn', { provider: 'codex', boss: 'claude' }), old = chat('old', { provider: 'codex' }), gem = chat('gem', { provider: 'gemini', boss: 'gemini' });
  const xs = [own, standIn, old, gem], all = map(...xs);
  assert.deepEqual(xs.map((s) => ['claude', 'gemini', 'codex'].filter((b) => matchesBossFilter(s, b as any, all))), [['codex'], ['claude'], ['claude'], ['gemini']]);
  assert.deepEqual(bossFilterCounts(xs, all), { all: 4, gemini: 1, claude: 2, codex: 1 });
});

test('over a view: each choice shows its part of it, and the two parts are the whole', () => {
  const xs = [chat('i1', { provider: 'gemini', lastAt: 5 }), chat('i2', { provider: 'gemini', status: 'busy', lastAt: 4 }), chat('v1', { unread: true, lastAt: 3 }), chat('v2', { status: 'busy', lastAt: 2 }),
    chat('w', { workerOf: 'i1', status: 'waiting', lastAt: 1 })]; // Claude at work for an Gemini chat, asking something
  const sessions = map(...xs), listed = xs.filter((s) => !tucked(s, sessions));
  const view = (f: 'all' | 'gemini' | 'claude') => {
    const mine = (ys: typeof xs) => ys.filter((s) => matchesBossFilter(s, f, sessions));
    const { queue, inPlay, count } = activeSections(mine(xs), mine(listed), { now: 10 });
    return { queue: ids(queue).sort(), inPlay: ids(inPlay), recent: ids(recent(mine(listed), Infinity)), count };
  };
  assert.deepEqual(view('gemini'), { queue: ['w'], inPlay: ['i2'], recent: ['i1', 'i2'], count: 3 });
  assert.deepEqual(view('claude'), { queue: ['v1'], inPlay: ['v2'], recent: ['v1', 'v2'], count: 2 });
  assert.deepEqual(view('all'), { queue: ['v1', 'w'], inPlay: ['i2', 'v2'], recent: ['i1', 'i2', 'v1', 'v2'], count: 5 });
  assert.equal(bossFilterCounts(listed, sessions).gemini, view('gemini').recent.length, 'the pill says what the list holds');
});
