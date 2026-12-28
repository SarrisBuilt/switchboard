// What the Fleet screen says in words: which jobs failed and what became of each, what runs
// next, and which mark a tap on the strip means.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failures, open, comingUp, waitingTotal, nearest, span, at, midnights, took, type Lane, type Mark } from '../web/src/tape.ts';

const NOW = 1_800_000_000_000;
const H = 3600_000;
const DAY = 24 * H;
const run = (job: string, hoursAgo: number, state: Mark['state'] = 'ok', over: Partial<Mark> = {}): Mark =>
  ({ start: NOW - hoursAgo * H, end: NOW - hoursAgo * H + 60_000, state, job, key: job, note: '', url: '', context: '', row: 0, n: 1, ...over });
const lane = (name: string, marks: Mark[], next: { at: number; job: string; key?: string }[] = []): Lane => ({ name, note: '', marks, next: next.map((x) => ({ key: x.job, ...x })) });
const said = (lanes: Lane[], from = NOW - 7 * DAY) => failures(lanes, from, NOW).map((f) => `${f.lane}/${f.job} x${f.times} ${f.then}${f.next ? ` next+${(f.next - NOW) / H}h` : ''}`);

test('a failure is followed up only by what is on record', () => {
  const jobs = lane('Jobs', [
    run('Backup', 80, 'failed'), run('Backup', 56), run('Backup', 32, 'failed'), run('Backup', 8, 'failed', { note: 'cannot reach the other machine' }),
    run('Sync', 50, 'failed'), run('Sync', 26),
    run('Review', 30, 'failed'), run('Review', 1, 'running', { end: NOW }),
    run('Report', 20, 'failed'), run('Report', 10, 'waiting'),
    run('Quiet', 40),
  ], [{ at: NOW + 16 * H, job: 'Backup' }, { at: NOW + 40 * H, job: 'Backup' }, { at: NOW - H, job: 'Sync' }]);
  assert.deepEqual(said([jobs]), [
    'Jobs/Backup x3 latest next+16h', // its latest run is the failure: first, with its next run
    'Jobs/Report x1 passed', // a result waiting on the owner is a run that worked
    'Jobs/Review x1 running',
    'Jobs/Sync x1 passed',
  ]);
  assert.equal(failures([jobs], NOW - 7 * DAY, NOW)[0].last.note, 'cannot reach the other machine', 'the latest failure speaks for the job');
  assert.deepEqual(said([jobs], NOW - 24 * H), ['Jobs/Backup x1 latest next+16h', 'Jobs/Report x1 passed'], 'a shorter range counts only its own failures, and still knows what came after');
  assert.deepEqual(said([lane('Jobs', [run('Backup', 8)])]), []);
});

test('no later run on record is never told as a pass, and a later failure is the one that counts', () => {
  assert.deepEqual(said([lane('Jobs', [run('Backup', 30), run('Backup', 6, 'failed')])]), ['Jobs/Backup x1 latest'], 'the good run was before it');
  assert.deepEqual(said([lane('Jobs', [run('Backup', 30, 'failed'), run('Backup', 20), run('Backup', 6, 'failed')])]), ['Jobs/Backup x2 latest'], 'passed in between, failed again');
  assert.deepEqual(said([lane('Jobs', [run('Weekly', 150, 'failed')])], NOW - 24 * H), [], 'outside the range it is not counted there');
  assert.deepEqual(said([lane('Jobs', [run('Weekly', 150, 'failed')])], 0), ['Jobs/Weekly x1 latest'], 'but it is still the job\'s latest run');
});

test('a run that ended without a result is no pass, and neither is one dated ahead of now', () => {
  assert.deepEqual(said([lane('Jobs', [run('Review', 30, 'failed'), run('Review', 6, 'skipped')], [{ at: NOW + 2 * H, job: 'Review' }])]), ['Jobs/Review x1 since next+2h'], 'skipped since: it ran, it did not pass');
  assert.deepEqual(said([lane('Jobs', [run('Review', 30, 'failed'), run('Review', 20, 'skipped'), run('Review', 6)])]), ['Jobs/Review x1 passed']);
  assert.deepEqual(said([lane('Jobs', [run('Review', 30, 'failed'), run('Review', 6, 'skipped'), run('Review', 0.1, 'running', { end: NOW })])]), ['Jobs/Review x1 running']);
  assert.deepEqual(said([lane('Jobs', [run('Backup', 6, 'failed'), run('Backup', -1)])]), ['Jobs/Backup x1 latest'], 'a good run an hour from now has not happened');
  assert.deepEqual(said([lane('Jobs', [run('Backup', 6, 'failed'), run('Backup', 0.01, 'ok', { end: NOW + 60_000 })])]), ['Jobs/Backup x1 latest'], 'nor has one that says it ends a minute from now');
  assert.deepEqual(said([lane('Jobs', [run('Backup', 6, 'failed'), run('Backup', 0.01, 'running', { end: NOW })])]), ['Jobs/Backup x1 running']);
  const order = failures([lane('Jobs', [run('A', 9, 'failed'), run('A', 2), run('B', 20, 'failed'), run('B', 3, 'skipped'), run('C', 30, 'failed')])], 0, NOW).map((f) => `${f.job} ${open(f)}`);
  assert.deepEqual(order, ['B true', 'C true', 'A false'], 'what has not been seen to work since comes first');
});

test('runs that overlap: a good run that ended after the failure did is the later one', () => {
  const failed = run('Weekly', 10, 'failed', { end: NOW - 8 * H });
  assert.deepEqual(said([lane('Jobs', [failed, run('Weekly', 9, 'ok', { end: NOW - 7 * H })])]), ['Jobs/Weekly x1 passed'], 'started while the other ran, finished after it');
  assert.deepEqual(said([lane('Jobs', [failed, run('Weekly', 11, 'ok', { end: NOW - 9 * H })])]), ['Jobs/Weekly x1 latest'], 'finished before the failure did');
});

test('a job is its key, not the name shown for it', () => {
  const a = run('Fix the header', 9, 'failed', { key: 'task:1' });
  const b = run('Fix the header', 2, 'ok', { key: 'task:2' }); // another task under the same title
  assert.deepEqual(said([lane('Tasks', [a, b], [{ at: NOW + H, job: 'Fix the header', key: 'task:2' }])]), ['Tasks/Fix the header x1 latest'], 'one task passing says nothing about the other, and its next run is not the other\'s');
  const renamed = [run('Fix the header', 9, 'failed', { key: 'task:1' }), run('Fix the page header', 2, 'failed', { key: 'task:1' })];
  assert.deepEqual(said([lane('Tasks', renamed)]), ['Tasks/Fix the page header x2 latest'], 'one job under two names counts once, by its latest name');
});

test('jobs are told apart by lane, and something that runs too often to list counts by its number', () => {
  const a = lane('Site', [run('Sync', 9, 'failed'), run('Sync', 2)]);
  const b = lane('Mail', [run('Sync', 5, 'failed')], [{ at: NOW + H, job: 'Sync' }]);
  assert.deepEqual(said([a, b]), ['Mail/Sync x1 latest next+1h', 'Site/Sync x1 passed'], 'one lane\'s good run says nothing about the other\'s');
  const poller = lane('Jobs', [
    run('Poller', 30, 'failed', { n: 40, end: NOW - 29 * H }), run('Poller', 12, 'failed', { n: 3, end: NOW - 11.5 * H }),
    run('Poller', 0.05), // its latest good run, the only good one listed
  ]);
  assert.deepEqual(said([poller]), ['Jobs/Poller x43 passed']);
  assert.deepEqual(said([lane('Jobs', poller.marks.slice(0, 2))]), ['Jobs/Poller x43 latest']);
});

test('coming up: the soonest first, nothing already past; waiting adds up', () => {
  const lanes = [lane('A', [], [{ at: NOW + 5 * H, job: 'Late' }, { at: NOW - 1, job: 'Gone' }]), lane('B', [], [{ at: NOW + H, job: 'Soon' }])];
  assert.deepEqual(comingUp(lanes, NOW).map((x) => `${x.lane}/${x.job}`), ['B/Soon', 'A/Late']);
  assert.equal(waitingTotal([{ label: 'results', count: 6, since: null, url: '', items: [] }, { label: 'drafts', count: 9, since: null, url: '', items: [] }]), 15);
  assert.equal(waitingTotal([]), 0);
});

test('a tap means the mark under it, else the closest within reach, the loud one on a tie', () => {
  const quiet = run('Sync', 10);
  const loud = run('Backup', 9, 'failed');
  const long = run('Review', 6, 'ok', { end: NOW - 4 * H });
  const marks = [quiet, loud, long];
  assert.equal(nearest(marks, NOW - 5 * H, 60_000), long, 'inside a long run');
  assert.equal(nearest(marks, NOW - 8.6 * H, H), loud, 'the closest');
  assert.equal(nearest(marks, quiet.end + (loud.start - quiet.end) / 2, H), loud, 'as close to both: the one that wants the owner');
  assert.equal(nearest(marks, NOW - 2 * H, 30 * 60_000), null, 'nothing within reach');
  assert.equal(nearest([], NOW, H), null);
});

test('the strip\'s scale: a range reaches back from now and a little ahead', () => {
  assert.deepEqual([24, 72, 168].map((h) => { const s = span(h, NOW); return [(NOW - s.t0) / H, (s.t1 - NOW) / H]; }), [[24, 8], [72, 24], [168, 24]]);
  const { t0, t1 } = span(24, NOW);
  assert.deepEqual([at(t0, t0, t1), at(t1, t0, t1), at(NOW, t0, t1)], [0, 100, 75]);
  const mids = midnights(NOW - 72 * H, NOW);
  assert.equal(mids.length, 3);
  assert.ok(mids.every((m) => new Date(m).getHours() === 0 && m > NOW - 72 * H && m < NOW), 'local midnights inside the stretch');
  assert.deepEqual([took(0), took(45_000), took(12 * 60_000), took(65 * 60_000), took(2 * H)], ['', '45 s', '12 min', '1 h 5 min', '2 h']);
});
