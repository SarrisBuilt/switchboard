// Usage: a reply is counted once whatever its lines and files, the reading follows files as
// they grow and change, the owner's command is checked field by field and run no more than
// needed, and a plan window is only shown while it still holds.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set before the server modules load: they read the environment once.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-usage-'));
const cmd = path.join(dir, 'cmd.mjs');
const mode = path.join(dir, 'mode'); // what the stand-in command does: ok | fail | junk
const runs = path.join(dir, 'runs');
fs.writeFileSync(cmd, `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(runs)}, 'x');
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
if (mode === 'fail') { console.log('secret balance 123'); console.error('secret detail'); process.exit(3); }
if (mode === 'junk') { console.log('secret balance, not json'); process.exit(0); }
console.log(JSON.stringify({ items: [{ name: 'Codex', note: 'weekly limit', used: 15, limit: 100, unit: '%', resets: 1791600000 }] }));
`);
fs.writeFileSync(mode, 'ok');
process.env.SB_DATA = dir;
process.env.SB_CLAUDE_DIR = path.join(dir, 'claude');
process.env.SB_USAGE_CMD = `${process.execPath} ${cmd}`;
const usage = await import('../server/usage.ts');
const { planWindows, modelName, tokens } = await import('../web/src/limits.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const MIN = 60_000;
const DAY = 86400_000;
const T = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const USE = { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 };
const reply = (mid: string, model: string, over: { usage?: object; at?: string; [k: string]: unknown } = {}) => {
  const { usage: u = USE, at = T(MIN), ...rest } = over;
  return JSON.stringify({ type: 'assistant', uuid: `u-${mid}`, requestId: `r-${mid}`, timestamp: at, message: { id: mid, model, usage: u, content: [] }, ...rest });
};

test('a transcript line gives its reply under an id that counts it once', () => {
  const [key, r] = usage.replyOf(reply('m1', 'claude-opus-5-5'))!;
  assert.equal(key, 'm1:r-m1');
  assert.deepEqual({ model: r.model, tokens: r.tokens, out: r.out }, { model: 'claude-opus-5-5', tokens: 1115, out: 5 });
  assert.ok(r.at > Date.now() - 2 * MIN);
  assert.equal(usage.replyOf(reply('m1', 'claude-opus-5-5').replace('"usage":{', '"usage" : {'))![1].tokens, 1115, 'spacing in the JSON does not hide it');
  assert.equal(usage.replyOf(JSON.stringify({ type: 'assistant', uuid: 'only-uuid', timestamp: T(0), message: { model: 'claude-opus-5-5', usage: USE } }))![0], 'only-uuid', 'no message id: the entry id');
  assert.equal(usage.replyOf(JSON.stringify({ type: 'assistant', timestamp: T(0), message: { model: 'claude-opus-5-5', usage: USE } })), null, 'no id at all: not countable');
  assert.equal(usage.replyOf(JSON.stringify({ type: 'user', uuid: 'x', message: { content: 'the "usage" of words' } })), null);
  assert.equal(usage.replyOf(reply('m2', '<synthetic>')), null, 'an error message Claude made up itself is no model reply');
  assert.equal(usage.replyOf(JSON.stringify({ type: 'assistant', uuid: 'x', message: { id: 'm3', model: 'claude-opus-5-5' } })), null);
  assert.equal(usage.replyOf('{"type":"assistant","message":{"usage":{"input_tok'), null, 'a broken line is skipped');
  assert.equal(usage.replyOf(reply('m4', 'claude-opus-5-5', { usage: { input_tokens: -5, output_tokens: 'many' } }))![1].tokens, 0, 'only real counts are counted');
  assert.equal(usage.replyOf(reply('m5', 'claude-opus-5-5').replace('"input_tokens":10', '"input_tokens":1e999'))![1].tokens, 1105, 'a number too big to be one is not counted');
  // Fields of the wrong kind are passed over; they never throw.
  const odd = usage.replyOf(reply('m6', 'claude-opus-5-5', { requestId: { toString: null }, at: { toString: null } as unknown as string }))!;
  assert.deepEqual([odd[0], odd[1].at, odd[1].tokens], ['m6:', 0, 1115]);
});

test('per model: the largest line of a reply counts, a copy in another file does not, the window cuts', () => {
  const a = new Map<string, any>(); const b = new Map<string, any>();
  const put = (m: Map<string, any>, line: string) => { const r = usage.replyOf(line)!; usage.keep(m, r[0], r[1]); };
  put(a, reply('m1', 'claude-opus-5-5', { usage: { ...USE, output_tokens: 5 } }));
  put(a, reply('m1', 'claude-opus-5-5', { usage: { ...USE, output_tokens: 50 } }));
  put(a, reply('m1', 'claude-opus-5-5', { usage: { ...USE, output_tokens: 20 } }));
  put(a, reply('m2', 'claude-fable-5-1', { usage: { ...USE, cache_read_input_tokens: 9000 } }));
  put(b, reply('m1', 'claude-opus-5-5', { usage: { ...USE, output_tokens: 50 } })); // a fork carries m1 along
  put(b, reply('m3', 'claude-opus-5-5'));
  put(b, reply('old', 'claude-haiku-4-5', { at: T(3 * DAY) }));
  assert.deepEqual(usage.perModel([a, b], Date.now() - DAY), [
    { model: 'claude-fable-5-1', replies: 1, tokens: 9115, out: 5 },
    { model: 'claude-opus-5-5', replies: 2, tokens: 1160 + 1115, out: 55 },
  ]);
  assert.equal(usage.perModel([a, b], Date.now() - 4 * DAY).length, 3, 'a wider window takes the older reply in');
});

test('the reading follows the files: half-written lines, growth, a replaced file, subagents, a deleted file', async () => {
  const p1 = path.join(dir, 'claude/projects/p1');
  fs.mkdirSync(path.join(p1, 's1/subagents'), { recursive: true });
  const s1 = path.join(p1, 's1.jsonl');
  const half = reply('m9', 'claude-sonnet-5-5');
  fs.writeFileSync(s1, `${reply('m1', 'claude-opus-5-5')}\n${reply('m1', 'claude-opus-5-5', { usage: { ...USE, output_tokens: 50 } })}\nnot json at all "usage"\n${reply('odd', 'claude-opus-5-5', { requestId: { toString: null }, timestamp: 7 })}\n${half.slice(0, 80)}`);
  fs.writeFileSync(path.join(p1, 's1/subagents/agent-a.jsonl'), `${reply('sub1', 'claude-haiku-4-5')}\n`);
  fs.writeFileSync(path.join(p1, 'notes.txt'), reply('nope', 'claude-opus-5-5'));

  // Two askers at once share one reading of the folder.
  const listed = mock.method(fs, 'readdirSync');
  const [one, two] = await Promise.all([usage.byModel(null), usage.byModel(null)]);
  const rootReads = listed.mock.calls.filter((c) => String(c.arguments[0]).endsWith('/projects')).length;
  listed.mock.restore();
  assert.equal(rootReads, 1);
  // Each asker's seven days end at its own clock, which may have ticked in between.
  assert.deepEqual({ ...one, since: 0 }, { ...two, since: 0 });
  assert.ok(Math.abs(one.since - two.since) < 1000);
  assert.equal(one.rolling, true, 'no plan week known: the last seven days');
  assert.ok(Date.now() - one.at < 5000, 'it says when the transcripts were read');
  const names = (r: { models: { model: string; replies: number; tokens: number }[] }) => r.models.map((m) => `${m.model} ${m.replies} ${m.tokens}`);
  assert.deepEqual(names(one), ['claude-opus-5-5 1 1160', 'claude-haiku-4-5 1 1115'], 'the half-written line waits; the subagent counts; other files do not');

  fs.appendFileSync(s1, `${half.slice(80)}\n`);
  await usage.readNew();
  assert.deepEqual(names(await usage.byModel(null)), ['claude-opus-5-5 1 1160', 'claude-haiku-4-5 1 1115', 'claude-sonnet-5-5 1 1115'], 'finished, it counts, and nothing before it counts twice');

  // A fork in another folder carries m1 along, and adds one reply from 6.5 days ago.
  fs.mkdirSync(path.join(dir, 'claude/projects/p2'));
  fs.writeFileSync(path.join(dir, 'claude/projects/p2/s2.jsonl'), `${reply('m1', 'claude-opus-5-5', { usage: { ...USE, output_tokens: 50 } })}\n${reply('early', 'claude-opus-5-5', { at: T(6.5 * DAY) })}\n`);
  await usage.readNew();
  assert.deepEqual(names(await usage.byModel(null))[0], 'claude-opus-5-5 2 2275');
  // The plan week, while Claude's report of it is current: it ends at the reset, here one day from now.
  const week = await usage.byModel({ unifiedWindows: { seven_day: { utilization: 0.2, resetsAt: Math.round((Date.now() + DAY) / 1000) } } });
  assert.equal(week.rolling, false);
  assert.ok(Math.abs(week.since - (Date.now() - 6 * DAY)) < 5000);
  assert.deepEqual(names(week)[0], 'claude-opus-5-5 1 1160', 'what was said before the plan week began is left out');
  assert.equal((await usage.byModel({ unifiedWindows: { seven_day: { utilization: 0.2, resetsAt: Math.round((Date.now() - DAY) / 1000) } } })).rolling, true, 'a week that has already reset is no guide');

  // The same name, another file: read from the start, the old replies are gone.
  fs.writeFileSync(`${s1}.new`, `${reply('fresh', 'claude-fable-5-1')}\n`);
  fs.renameSync(`${s1}.new`, s1);
  fs.rmSync(path.join(p1, 's1/subagents/agent-a.jsonl'));
  await usage.readNew();
  assert.deepEqual(names(await usage.byModel(null)), ['claude-opus-5-5 2 2275', 'claude-fable-5-1 1 1115']);
});

test('what the command prints is checked field by field', () => {
  const items = usage.parseUsage(JSON.stringify({ items: [
    { name: 'Codex', note: 'weekly\nlimit', used: 15, limit: 100, unit: '%', resets: 1791600000 },
    { name: 'Gemini', used: 3.41, limit: 25, unit: 'USD', resets: '2026-11-01T00:00:00Z' },
    { name: 'VideoTool', used: '12', limit: -1, unit: 'units', resets: 'soon' },
    { name: 'Voices', error: 'could not\tbe read', used: Infinity, limit: 0 },
    { note: 'no name' },
    { name: 'x'.repeat(100), unit: 'u'.repeat(100), resets: 1791600000000 },
    ...Array.from({ length: 30 }, (_, i) => ({ name: `n${i}` })),
  ] }));
  assert.equal(items.length, 19, 'at most 20 are read, and one without a name is dropped');
  assert.deepEqual(items[0], { name: 'Codex', note: 'weekly limit', used: 15, limit: 100, unit: '%', resets: 1791600000000, error: '' });
  assert.deepEqual(items[1], { name: 'Gemini', note: '', used: 3.41, limit: 25, unit: 'USD', resets: Date.parse('2026-11-01T00:00:00Z'), error: '' });
  assert.deepEqual(items[2], { name: 'VideoTool', note: '', used: null, limit: null, unit: 'units', resets: null, error: '' }, 'only real, non-negative numbers and real dates');
  assert.deepEqual(items[3], { name: 'Voices', note: '', used: null, limit: null, unit: '', resets: null, error: 'could not be read' });
  assert.deepEqual([items[4].name.length, items[4].unit.length, items[4].resets], [40, 16, 1791600000000]);
  assert.deepEqual(usage.parseUsage('{"items":"no"}'), []);
  assert.deepEqual(usage.parseUsage('[]'), []);
  assert.throws(() => usage.parseUsage('not json'));
});

test('plan windows: a fixed order, Claude\'s own names, nothing guessed, nothing past its reset', () => {
  const now = 1_800_000_000_000;
  const soon = now / 1000 + 3600;
  const ws = planWindows({ unifiedWindows: {
    zeta_bucket: { utilization: 0.5, resetsAt: soon },
    seven_day_overage_included: { utilization: 0.384, resetsAt: soon, at: now - 5 },
    seven_day: { utilization: 0.26, resetsAt: soon },
    five_hour: { utilization: 1.04, resetsAt: now / 1000 - 60 },
    seven_day_opus: { resetsAt: soon },
  } }, now);
  assert.deepEqual(ws.map((w) => `${w.short}|${w.long}|${w.pct}|${w.reset}`), [
    '5h|5-hour limit|104|true',
    'week|Weekly limit, all models|26|false',
    'Fable|Weekly Fable limit|38|false',
    'zeta bucket|Limit: zeta bucket|50|false',
  ]);
  assert.equal(ws[2].at, now - 5);
  assert.equal(ws[1].at, null);
  assert.deepEqual(planWindows(null, now), []);
  assert.deepEqual(planWindows({ unifiedWindows: 'x' }, now), []);
  assert.deepEqual(planWindows({ unifiedWindows: { seven_day: { utilization: 0.4 } } }, now).map((w) => [w.resetsAt, w.reset]), [[null, false]], 'no reset time known: shown, with none');
  assert.deepEqual(planWindows({ unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: now / 1000 - 86400 }, seven_day: { utilization: 0.4, resetsAt: now / 1000 - 86399 } } }, now).map((w) => w.key), ['seven_day'], 'a day after its reset a window says nothing any more');
  // Whatever arrives is shown or passed over, never thrown on: this runs while the list is drawn.
  const odd = planWindows({ unifiedWindows: {
    five_hour: { utilization: 0.5, resetsAt: null, at: 'yesterday' }, seven_day: { utilization: 0.3, resetsAt: { toString: null } },
    seven_day_opus: { utilization: Infinity, resetsAt: soon }, seven_day_sonnet: 'full', seven_day_overage_included: null,
  } }, now);
  assert.deepEqual(odd.map((w) => [w.key, w.pct, w.resetsAt, w.at, w.reset]), [['five_hour', 50, null, null, false], ['seven_day', 30, null, null, false]]);
  assert.deepEqual([modelName('claude-haiku-4-5-20251001'), modelName('claude-fable-5-1'), tokens(1_380_000_000), tokens(41_300_000), tokens(12_400), tokens(999)], ['haiku-4-5', 'fable-5-1', '1.38B', '41.3M', '12k', '999']);
});

test('a command that will not stop is stopped: nothing waits on it for ever', async () => {
  const stubborn = path.join(dir, 'stubborn.mjs');
  fs.writeFileSync(stubborn, `process.on('SIGTERM', () => {}); console.log('still here'); setInterval(() => {}, 1000);`);
  const t0 = Date.now();
  await assert.rejects(usage.runTool([process.execPath, stubborn], 300), /timed out/);
  assert.ok(Date.now() - t0 < 2500, `ended after ${Date.now() - t0} ms`);
  assert.equal(await usage.runTool([process.execPath, '-e', 'console.log("ok")'], 5000), 'ok\n');
  await assert.rejects(usage.runTool([path.join(dir, 'no-such-command')], 5000), /failed: ENOENT/);
});

// Last: it moves the clock.
test('the command runs no more than needed; when it fails the last reading stays, and nothing it printed is logged', async () => {
  const count = () => fs.readFileSync(runs, 'utf8').length;
  const logged = mock.method(console, 'error', () => {});
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const [a, b] = await Promise.all([usage.others(), usage.others()]);
    assert.equal(count(), 1, 'two askers, one run');
    assert.deepEqual(a, b);
    assert.deepEqual([a!.items.map((i) => i.name), a!.failed], [['Codex'], false]);
    const firstAt = a!.at;
    await usage.others(true);
    assert.equal(count(), 1, 'asked again at once, even for a fresh reading: the last one is given');
    mock.timers.tick(31_000);
    await usage.others();
    assert.equal(count(), 1, 'not asked for fresh: five minutes between runs');

    fs.writeFileSync(mode, 'fail');
    const failed = await usage.others(true);
    assert.equal(count(), 2);
    assert.deepEqual([failed!.failed, failed!.items.map((i) => i.name), failed!.at], [true, ['Codex'], firstAt], 'the last good reading stays, with its own time');
    fs.writeFileSync(mode, 'junk');
    mock.timers.tick(5 * 60_000 + 1);
    assert.equal((await usage.others())!.failed, true);
    assert.equal(count(), 3);
    const said = logged.mock.calls.map((c) => String(c.arguments[0]));
    assert.deepEqual(said, ['usage command: failed: 3', 'usage command: did not print the expected JSON']);

    fs.writeFileSync(mode, 'ok');
    mock.timers.tick(31_000);
    const back = await usage.others(true);
    assert.deepEqual([back!.failed, back!.at > firstAt], [false, true]);
  } finally {
    mock.timers.reset();
    logged.mock.restore();
  }
});
