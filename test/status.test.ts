// Which word a list row shows, and which one wins when several apply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowWord, needingYou, recent, activeSessions, activeSections, timeBucket, needsYouSummary, overviewInPlay } from '../web/src/status.ts';

const base = { error: null, status: 'idle', asking: null, compacting: false, unread: false, bgTasks: 0 } as const;
const word = (over: object) => rowWord({ ...base, ...over })?.text ?? null;

test('a quiet session has no word, so its row shows the time', () => {
  assert.equal(word({}), null);
  assert.equal(word({ status: 'closed' }), null);
});

test('each state has its word', () => {
  assert.equal(word({ status: 'busy' }), 'working');
  assert.equal(word({ status: 'busy', compacting: true }), 'compacting');
  assert.equal(word({ status: 'waiting', asking: 'AskUserQuestion' }), 'needs you');
  assert.equal(word({ status: 'waiting', asking: 'ExitPlanMode' }), 'plan ready');
  assert.equal(word({ status: 'starting' }), 'starting');
  assert.equal(word({ unread: true }), 'new reply');
  assert.equal(word({ bgTasks: 2 }), '2 background');
  assert.equal(word({ status: 'closed', error: 'stopped' }), 'error');
});

test('the more pressing state wins', () => {
  assert.equal(word({ status: 'waiting', unread: true }), 'needs you');
  assert.equal(word({ status: 'busy', unread: true, bgTasks: 1 }), 'working');
  assert.equal(word({ status: 'waiting', error: 'stopped' }), 'error');
  assert.equal(word({ unread: true, bgTasks: 3 }), 'new reply');
});

test('a worker tried again, or waiting for its background tasks, says so', () => {
  const retrying = { state: 'waiting' };
  assert.deepEqual([rowWord({ ...base, retrying }), rowWord({ ...base, settling: true })], [{ text: 'retrying', tone: 'warn' }, { text: 'settling', tone: 'info' }]);
  assert.equal(word({ retrying, error: 'stopped' }), 'error');
  assert.equal(word({ retrying, status: 'waiting' }), 'needs you');
  for (const over of [{ status: 'busy' }, { compacting: true }, { unread: true }, { settling: true, bgTasks: 1 }]) assert.equal(word({ retrying, ...over }), 'retrying', JSON.stringify(over));
  assert.equal(word({ settling: true, bgTasks: 2 }), 'settling');
  assert.equal(word({ settling: true, unread: true }), 'new reply');
  assert.equal(word({ settling: true, status: 'busy' }), 'working');
  assert.equal(word({ settling: false, retrying: null }), null);
});

test('who needs the owner: a question, an unseen reply or an error, the latest reply first', () => {
  const s = (id: string, over: object) => ({ id, ...base, archived: false, automation: false, lastAt: 10, lastAsstAt: 0, ...over });
  const got = needingYou([
    s('quiet', {}),
    s('asks', { status: 'waiting', lastAsstAt: 20 }),
    s('unseen', { unread: true, lastAsstAt: 30 }),
    s('still working', { unread: true, status: 'busy' }),
    s('failed', { status: 'closed', error: 'stopped', lastAt: 25 }),
    s('archived', { unread: true, archived: true }),
    s('fleet run', { status: 'waiting', automation: true }),
  ]).map((x) => x.id);
  assert.deepEqual(got, ['unseen', 'failed', 'asks']);
});

test('the recent ones: newest first across groups, at most eight, never archived or another program\'s', () => {
  const s = (id: string, over: object) => ({ id, ...base, archived: false, automation: false, lastAt: 10, lastAsstAt: 0, ...over });
  const got = recent([
    s('old', { lastAt: 1 }),
    s('working', { status: 'busy', lastAt: 9 }),
    s('archived', { archived: true, lastAt: 100 }),
    s('fleet run', { automation: true, lastAt: 100 }),
    s('newest', { lastAt: 50 }),
    s('pinned but older', { lastAt: 20 }),
  ]).map((x) => x.id);
  assert.deepEqual(got, ['newest', 'pinned but older', 'working', 'old']);
  assert.deepEqual(recent([]), []);
  const many = Array.from({ length: 12 }, (_, i) => s(`s${i}`, { lastAt: i }));
  assert.deepEqual(recent(many).map((x) => x.id), ['s11', 's10', 's9', 's8', 's7', 's6', 's5', 's4']);
  assert.deepEqual(recent(many, 2).map((x) => x.id), ['s11', 's10']);
  assert.equal(many.length, 12, 'the list given is not reordered');
  assert.equal(many[0].id, 's0');
});

test('every recent one on request: newest first, the list given left as it was', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, ...base, archived: false, automation: false, lastAt: (i * 7) % 40, lastAsstAt: 0 }));
  const before = structuredClone(many);
  const got = recent(many, Infinity);
  assert.deepEqual(got.map((x) => x.lastAt), Array.from({ length: 40 }, (_, i) => 39 - i));
  assert.deepEqual(many, before);
});

const NOW = new Date(2026, 5, 15, 12).getTime(), HOUR = 3600_000;
/** A quiet, closed session last active `hours` ago, with none of the optional fields. */
const chat = (id: string, hours: number, over: object = {}) =>
  ({ id, ...base, status: 'closed', where: 'closed', pinned: false, archived: false, automation: false, lastAt: NOW - hours * HOUR, lastAsstAt: 0, ...over });
const activeIds = (xs: ReturnType<typeof chat>[], opts: Parameters<typeof activeSessions>[1] = {}) => {
  const { live, today } = activeSessions(xs, { now: NOW, ...opts });
  return { live: live.map((s) => s.id), today: today.map((s) => s.id) };
};

test('active: fifteen working at once all stay, newest first', () => {
  const xs = Array.from({ length: 15 }, (_, i) => chat(`s${i}`, 15 - i, { status: 'busy', where: 'here' }));
  assert.deepEqual(activeIds(xs), { live: xs.map((s) => s.id).reverse(), today: [] });
  assert.equal(xs[0].id, 's0', 'the list given is not reordered');
  const quiet = Array.from({ length: 15 }, (_, i) => chat(`q${i}`, i));
  assert.equal(activeIds(quiet).today.length, 15, 'nor is the last day cut short');
});

test('active: each sign of life keeps an old session live; none of them leaves it out', () => {
  const signs: Record<string, object> = {
    pinned: { pinned: true }, busy: { status: 'busy' }, waiting: { status: 'waiting' }, starting: { status: 'starting' }, stopping: { status: 'stopping' },
    background: { bgTasks: 1 }, terminal: { where: 'terminal', status: 'idle' }, unread: { unread: true }, error: { error: 'stopped' },
    heartbeat: { heartbeat: { every: 5, until: NOW } }, retrying: { retrying: { n: 1 } }, settling: { settling: true },
  };
  for (const [id, over] of Object.entries(signs)) assert.deepEqual(activeIds([chat(id, 100, over)]), { live: [id], today: [] }, id);
  assert.deepEqual(activeIds([chat('off', 100, { heartbeat: null, retrying: null, settling: false })]), { live: [], today: [] });
  assert.deepEqual(activeIds([chat('open', 100), chat('other', 100)], { currentId: 'open' }), { live: ['open'], today: [] });
  assert.deepEqual(activeIds([chat('boss', 100), chat('other', 100)], { crewActive: new Set(['boss']) }), { live: ['boss'], today: [] }, 'an old chat whose worker is at something');
});

test('active: a quiet one counts for 24 hours, and never when archived or another program\'s', () => {
  assert.deepEqual(activeIds([
    chat('day old', 24), chat('just inside', 23.99), chat('fresh', 1), chat('never', 0, { lastAt: 0 }), chat('working', 2, { status: 'busy' }),
    chat('archived', 1, { archived: true }), chat('archived, pinned', 1, { archived: true, pinned: true }), chat('fleet run', 1, { automation: true, status: 'busy' }),
  ], { currentId: 'archived' }), { live: ['working'], today: ['fresh', 'just inside'] });
  assert.deepEqual(activeSessions([]), { live: [], today: [] });
});

test('time buckets turn at local midnight', () => {
  const at = (day: number, ...t: number[]) => new Date(2026, 5, day, ...t).getTime(); // NOW is June 15, noon
  const b = (ms: number) => timeBucket(ms, NOW);
  assert.equal(b(NOW), 'today');
  assert.equal(b(at(15)), 'today');
  assert.equal(b(at(15) - 1), 'yesterday');
  assert.equal(b(at(14)), 'yesterday');
  assert.equal(b(at(14) - 1), 'week');
  assert.equal(b(at(9)), 'week', 'six days ago, from its midnight');
  assert.equal(b(at(9) - 1), 'older');
  assert.equal(b(at(8, 23)), 'older', 'seven days ago');
  assert.equal(b(0), 'older');
  assert.equal(timeBucket(at(1) - 1, at(1, 0, 5)), 'yesterday', 'across the end of a month');
});

test('active sections: old closed errored or unread chats appear once in Needs you and match the badge count', () => {
  const oldErr = chat('old-err', 20 * 24, { error: 'stopped' });
  const oldUnread = chat('old-unread', 20 * 24, { unread: true, lastAsstAt: NOW - 20 * 24 * HOUR });
  const busy = chat('busy', 1, { status: 'busy', where: 'here' });
  const recentQuiet = chat('quiet', 2);
  const tuckedWaiting = chat('worker', 0.5, { status: 'waiting' });
  const s = activeSections([oldErr, oldUnread, busy, recentQuiet, tuckedWaiting], [oldErr, oldUnread, busy, recentQuiet], { now: NOW });
  assert.deepEqual(s.queue.map((x) => x.id), ['worker', 'old-err', 'old-unread']);
  assert.deepEqual(s.inPlay.map((x) => x.id), ['busy']);
  assert.deepEqual(s.lastDay.map((x) => x.id), ['quiet']);
  const unique = new Set([...s.queue, ...s.inPlay, ...s.lastDay].map((x) => x.id));
  assert.equal(s.count, unique.size);
  assert.equal(s.count, 5);
});

test('needs you summary: the error, else the question, else the retry, on one line', () => {
  const sum = (over: object) => needsYouSummary({ ...base, ...over });
  const retrying = { attempt: 2, max: 4, reason: 'API  overloaded\n(529)' };
  assert.equal(sum({ error: ' stopped:\n\n  exit 1 ', status: 'waiting', askingSummary: 'Bash approval: ls', retrying }), 'stopped: exit 1');
  assert.equal(sum({ error: ' \n ', status: 'waiting', asking: 'Bash', askingSummary: ' Bash approval:\n\tnpm   test ', retrying }), 'Bash approval: npm test', 'a blank error does not count');
  assert.equal(sum({ status: 'waiting', asking: 'ExitPlanMode' }), 'Plan ready for approval');
  assert.equal(sum({ status: 'waiting', asking: 'ExitPlanMode', askingSummary: 'Plan: tidy up' }), 'Plan: tidy up');
  assert.equal(sum({ status: 'waiting', asking: 'Bash', askingSummary: ' \n ' }), 'Waiting on Bash');
  assert.equal(sum({ status: 'waiting', askingSummary: null }), 'Waiting for your answer');
  assert.equal(sum({ retrying }), 'Retry 2/4: API overloaded (529)');
  assert.equal(sum({ retrying: { ...retrying, reason: ' ' } }), 'Retry 2/4: temporary error');
  for (const over of [{}, { unread: true }, { status: 'busy' }, { retrying: null }, { askingSummary: 'left over' }]) assert.equal(sum(over), null, JSON.stringify(over));
});

test('home screen: every sign of work running now counts, a pin or a recent time does not', () => {
  const ids = (xs: ReturnType<typeof chat>[], opts: Parameters<typeof overviewInPlay>[2] = {}) => {
    const { queue, working } = overviewInPlay(xs, xs, { now: NOW, ...opts });
    return { queue: queue.map((s) => s.id), working: working.map((s) => s.id) };
  };
  const signs: Record<string, object> = {
    busy: { status: 'busy' }, starting: { status: 'starting' }, stopping: { status: 'stopping' }, background: { bgTasks: 1 }, terminal: { where: 'terminal', status: 'idle' },
    heartbeat: { heartbeat: { every: 5, until: NOW } }, retrying: { retrying: { state: 'waiting' } }, settling: { settling: true },
  };
  for (const [id, over] of Object.entries(signs)) {
    assert.deepEqual(ids([chat(id, 100, over)]), { queue: [], working: [id] }, id);
    assert.deepEqual(ids([chat(id, 1, { ...over, archived: true }), chat(id, 1, { ...over, automation: true })]), { queue: [], working: [] }, `${id}, archived or another program's`);
    assert.deepEqual(ids([chat(id, 1, { ...over, error: 'stopped' })]), { queue: [id], working: [] }, `${id}, in Needs you only`);
  }
  assert.deepEqual(ids([chat('boss', 100), chat('other', 100)], { crewActive: new Set(['boss']) }), { queue: [], working: ['boss'] });
  assert.deepEqual(ids([chat('pinned', 100, { pinned: true }), chat('just now', 0, { status: 'idle', where: 'here' }), chat('off', 1, { heartbeat: null, retrying: null, settling: false })]), { queue: [], working: [] });
});

test('home screen: Needs you and in play never share a session, and in play is newest first', () => {
  const asks = chat('asks', 1, { status: 'waiting' }), unread = chat('unread', 2, { unread: true, bgTasks: 1 });
  const tuckedAsks = chat('worker asks', 0.5, { status: 'waiting' }), tuckedBusy = chat('worker busy', 0.5, { status: 'busy' });
  const older = chat('older', 5, { status: 'busy' }), newer = chat('newer', 3, { status: 'busy', unread: true });
  const listed = [asks, older, unread, newer];
  const { queue, working } = overviewInPlay([...listed, tuckedAsks, tuckedBusy], listed, { crewActive: new Set(['asks', 'unread']) });
  assert.deepEqual(queue.map((s) => s.id), ['worker asks', 'asks', 'unread']);
  assert.deepEqual(working.map((s) => s.id), ['newer', 'older'], 'a tucked worker counts through its boss');
  assert.deepEqual(listed.map((s) => s.id), ['asks', 'older', 'unread', 'newer'], 'the list given is not reordered');
  assert.deepEqual(overviewInPlay([], []), { queue: [], working: [] });
});
