// The Fleet reading: the owner's command is checked field by field and never cut short, a
// reading that cannot be taken shows as missing (the last good one stays, with its own time),
// the command runs no more than needed, and the owner's own lane counts their sessions only.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-fleet-'));
const cmd = path.join(dir, 'cmd.mjs');
const mode = path.join(dir, 'mode'); // what the stand-in command does: ok | fail | junk | cut | flood
const runs = path.join(dir, 'runs');
fs.writeFileSync(cmd, `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(runs)}, 'x');
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
const now = Date.now();
const doc = { since: now - 7 * 86400e3, lanes: [{ name: 'Jobs', marks: [{ start: now - 3600e3, end: now - 3500e3, state: 'failed', job: 'Backup', note: 'secret reason' }] }], waiting: [{ label: 'results', count: 2 }] };
if (mode === 'fail') { console.log(JSON.stringify(doc)); console.error('secret detail'); process.exit(3); }
if (mode === 'junk') { console.log('secret words, not json'); process.exit(0); }
if (mode === 'cut') { doc.lanes[0].marks[0].state = 'exploded'; }
if (mode === 'flood') { doc.lanes[0].note = 'x'.repeat(2 << 20); }
console.log(JSON.stringify(doc));
`);
fs.writeFileSync(mode, 'ok');
process.env.SB_DATA = dir;
process.env.SB_CLAUDE_DIR = path.join(dir, 'claude');
process.env.SB_FLEET_CMD = `${process.execPath} ${cmd}`;
const fleet = await import('../server/fleet.ts');
const { spaced } = await import('../server/usage.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const NOW = 1_800_000_000_000;
const H = 3600_000;
const DAY = 24 * H;
const doc = (over: object = {}) => JSON.stringify({
  since: NOW - 7 * DAY,
  lanes: [{ name: 'Jobs', note: '2 jobs', marks: [{ start: NOW - 2 * H, end: NOW - H, state: 'ok', job: 'Backup' }], next: [{ at: NOW + H, job: 'Backup' }] }],
  waiting: [{ label: 'results', count: 3, since: NOW - DAY, items: [{ label: 'One result' }] }],
  ...over,
});
const lane = (marks: object[], over: object = {}) => doc({ lanes: [{ name: 'Jobs', marks, ...over }] });
const mark = (over: object = {}) => ({ start: NOW - 2 * H, state: 'ok', job: 'Backup', ...over });

test('a good document is taken field by field, with what it leaves out filled in', () => {
  const t = fleet.parseTape(doc(), NOW);
  assert.deepEqual(t, {
    since: NOW - 7 * DAY,
    home: "",
    lanes: [{ name: 'Jobs', note: '2 jobs', marks: [{ start: NOW - 2 * H, end: NOW - H, state: 'ok', job: 'Backup', key: 'Backup', note: '', url: '', context: '', row: 0, n: 1 }], next: [{ at: NOW + H, job: 'Backup', key: 'Backup' }] }],
    waiting: [{ label: 'results', count: 3, since: NOW - DAY, url: '', items: [{ label: 'One result', since: null, url: '', context: '' }] }],
  }, 'a job without a key of its own is told apart by its name');
  const keyed = fleet.parseTape(lane([mark({ key: 'task:7', state: 'skipped' })], { next: [{ at: NOW + H, job: 'Backup', key: 'task:7' }] }), NOW).lanes[0];
  assert.deepEqual([keyed.marks[0].key, keyed.marks[0].state, keyed.next[0].key], ['task:7', 'skipped', 'task:7']);
  const m = fleet.parseTape(lane([mark({ job: 'Back\nup\tnow', note: `two\nlines ${'x'.repeat(400)}`, row: 2, n: 14, url: 'https://crm.example/runs/7', context: 'task:7' })]), NOW).lanes[0].marks[0];
  assert.deepEqual([m.job, m.note.length, m.note.startsWith('two lines x'), m.end, m.row, m.n, m.url, m.context], ['Back up now', 200, true, NOW - 2 * H, 2, 14, 'https://crm.example/runs/7', 'task:7'], 'one line each, cut to length; no end = a moment');
  assert.deepEqual(fleet.parseTape(doc({ waiting: undefined }), NOW).waiting, [], 'nothing waiting may be left out');
});

test('a link opens only the web, a chat only what the context command can be asked for', () => {
  const links = (over: object) => { const m = fleet.parseTape(lane([mark(over)]), NOW).lanes[0].marks[0]; return [m.url, m.context]; };
  assert.deepEqual(links({ url: 'javascript:alert(1)', context: '--help' }), ['', '']);
  assert.deepEqual(links({ url: 'https://crm.example/a b', context: 'task 7' }), ['', '']);
  assert.deepEqual(links({ url: `https://crm.example/${'x'.repeat(600)}`, context: 7 }), ['', '']);
  assert.deepEqual(links({ url: 'http://localhost:3000/today?open=7#t7', context: 'task:7' }), ['http://localhost:3000/today?open=7#t7', 'task:7']);
  const w = fleet.parseTape(doc({ waiting: [{ label: 'rows', count: 1, url: 'file:///etc/passwd', items: [{ label: 'x', url: 'data:text/html,x', context: 'a/b' }] }] }), NOW).waiting[0];
  assert.deepEqual([w.url, w.items[0].url, w.items[0].context], ['', '', '']);
});

test('anything that is not the agreed document is refused whole, in words that never quote it', () => {
  const refuse = (text: string, why: RegExp) => assert.throws(() => fleet.parseTape(text, NOW), (e: Error) => why.test(e.message) && !/Backup|secret/.test(e.message), text.slice(0, 60));
  refuse('{}', /no lanes/);
  refuse(doc({ since: undefined }), /since is not a time in range/);
  refuse(doc({ since: NOW + DAY }), /since/);
  refuse(doc({ lanes: 'secret' }), /no lanes/);
  refuse(lane([mark({ state: 'exploded' })]), /unknown state/);
  refuse(lane([mark({ start: 'yesterday' })]), /start/);
  refuse(lane([mark({ start: NOW - 90 * DAY })]), /start/);
  refuse(lane([mark({ start: NOW + 6 * 60_000 })]), /start/); // what ran is in the past; a clock a little ahead is forgiven
  assert.equal(fleet.parseTape(lane([mark({ start: NOW + 60_000 })]), NOW).lanes[0].marks.length, 1);
  refuse(lane([mark({ end: NOW + H })]), /end/);
  refuse(lane([mark({ end: NOW - 3 * H })]), /end/);
  refuse(lane([mark({ job: ' \n ' })]), /no job/);
  refuse(lane([], { name: '' }), /no lane name/);
  refuse(lane([], { next: [{ at: NOW + H }] }), /no job/);
  refuse(lane({ secret: 1 } as unknown as object[]), /marks is not a list/);
  refuse(doc({ waiting: [{ label: 'results' }] }), /no count/);
  refuse(doc({ waiting: [{ label: 'results', count: 2.5 }] }), /no count/);
  assert.throws(() => fleet.parseTape('secret words', NOW), SyntaxError);
});

test('more than fits is refused, never cut short: a shorter list would show less than happened', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => mark({ start: NOW - 2 * H + i }));
  assert.equal(fleet.parseTape(lane(many(2000)), NOW).lanes[0].marks.length, 2000);
  assert.throws(() => fleet.parseTape(lane(many(2001)), NOW), /too many marks/);
  assert.throws(() => fleet.parseTape(doc({ lanes: Array.from({ length: 13 }, (_, i) => ({ name: `L${i}` })) }), NOW), /too many lanes/);
  assert.throws(() => fleet.parseTape(doc({ waiting: [{ label: 'x', count: 99, items: Array.from({ length: 51 }, () => ({ label: 'y' })) }] }), NOW), /too many waiting items/);
});

test('the owner\'s own lane: their sessions per half hour, a session once however much it wrote', () => {
  const t0 = Math.floor(NOW / fleet.BIN) * fleet.BIN;
  const times: [string, number][] = [
    ['a', t0 + 1], ['a', t0 + 2], ['b', t0 + fleet.BIN - 1], // two sessions in one half hour
    ['a', t0 + fleet.BIN], // the next one
    ['fleet-run', t0 + 5], // another program's
    ['a', t0 - 9 * DAY], // before the cut
  ];
  assert.deepEqual(fleet.atWork(times, (s) => s !== 'fleet-run', t0 - DAY), [[t0, 2], [t0 + fleet.BIN, 1]]);
  assert.deepEqual(fleet.atWork([], () => true, 0), []);
});

test('a spaced reading: one run for everyone waiting, a failed try counts as a try, the last good one stays', async () => {
  const logged = mock.method(console, 'error', () => {});
  mock.timers.enable({ apis: ['Date'], now: NOW });
  try {
    let n = 0;
    let fail: string | null = 'down';
    const read = spaced('thing', async () => { n += 1; await Promise.resolve(); if (fail) throw new Error(fail); return `v${n}`; }, 60_000, 20_000);
    assert.deepEqual(await read(), { v: null, at: 0, failed: true }, 'nothing has worked yet: no reading, and it says so');
    await read(true);
    assert.equal(n, 1, 'asked again at once, even for a fresh one: the failed try still counts');
    mock.timers.tick(20_001);
    await read();
    assert.equal(n, 1, 'not asked for fresh: a minute between tries');
    fail = null;
    const [a, b] = await Promise.all([read(true), read(true)]);
    assert.equal(n, 2, 'two askers, one run');
    assert.deepEqual(a, { v: 'v2', at: NOW + 20_001, failed: false });
    assert.deepEqual(a, b);
    fail = 'down again';
    mock.timers.tick(60_001);
    assert.deepEqual(await read(), { v: 'v2', at: NOW + 20_001, failed: true }, 'the last good reading stays, with its own time');
    assert.deepEqual(logged.mock.calls.map((c) => String(c.arguments[0])), ['thing: down', 'thing: down again']);
  } finally {
    mock.timers.reset();
    logged.mock.restore();
  }
});

// Last: it moves the clock.
test('the command: read once a minute at most, its failures shown as failures, nothing it printed logged', async () => {
  const count = () => fs.readFileSync(runs, 'utf8').length;
  const p = path.join(dir, 'claude/projects/home');
  fs.mkdirSync(path.join(p, 'mine/subagents'), { recursive: true });
  const reply = (id: string, msAgo: number) => `${JSON.stringify({ type: 'assistant', uuid: id, timestamp: new Date(Date.now() - msAgo).toISOString(), message: { id, model: 'claude-opus-5-5', usage: { output_tokens: 5 } } })}\n`;
  fs.writeFileSync(path.join(p, 'mine.jsonl'), reply('m1', 2 * DAY));
  fs.writeFileSync(path.join(p, 'mine/subagents/agent-a.jsonl'), reply('m2', DAY)); // its subagent's work is its own
  fs.writeFileSync(path.join(p, 'theirs.jsonl'), reply('m3', DAY));
  const own = (s: string) => s === 'mine';
  const logged = mock.method(console, 'error', () => {});
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const [a, b] = await Promise.all([fleet.reading(false, own), fleet.reading(true, own)]);
    assert.equal(count(), 1, 'two askers, one run');
    assert.deepEqual(a, b);
    assert.deepEqual([a!.failed, a!.tape!.lanes[0].marks[0].job, a!.tape!.waiting[0].count, a!.you.map(([, n]) => n)], [false, 'Backup', 2, [1, 1]]);
    const firstAt = a!.at;

    for (const [what, said] of [['fail', 'failed: 3'], ['junk', 'did not print the agreed document (not JSON)'], ['cut', 'did not print the agreed document (unknown state)'], ['flood', 'failed: ERR_CHILD_PROCESS_STDIO_MAXBUFFER']]) {
      fs.writeFileSync(mode, what);
      mock.timers.tick(60_001);
      const r = await fleet.reading(false, own);
      assert.deepEqual([r!.failed, r!.at, r!.tape!.lanes[0].marks[0].state], [true, firstAt, 'failed'], `${what}: the last good reading stays, marked, with its own time`);
      assert.equal(String(logged.mock.calls.at(-1)!.arguments[0]), `fleet command: ${said}`);
    }
    assert.equal(count(), 5);
    assert.ok(!logged.mock.calls.some((c) => /secret/.test(String(c.arguments[0]))), 'nothing the command printed reaches the log');

    fs.writeFileSync(mode, 'ok');
    await fleet.reading(true, own);
    assert.equal(count(), 5, 'asked for fresh at once: still spaced');
    mock.timers.tick(20_001);
    const back = await fleet.reading(true, own);
    assert.deepEqual([count(), back!.failed, back!.at > firstAt], [6, false, true]);
  } finally {
    mock.timers.reset();
    logged.mock.restore();
  }
});

test('the fleet home page is kept only as a web link (2026-11-08)', () => {
  assert.equal(fleet.parseTape(doc({ home: 'https://crm.example/floor' }), NOW).home, 'https://crm.example/floor');
  assert.equal(fleet.parseTape(doc({ home: 'javascript:alert(1)' }), NOW).home, '');
  assert.equal(fleet.parseTape(doc(), NOW).home, '');
});
