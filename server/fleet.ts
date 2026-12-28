// The Fleet screen: what the owner's other systems and timed jobs did, as a command of their own
// reports it (SB_FLEET_CMD, see README), beside when the owner's sessions here were at work.
// The command prints one JSON document:
//   { "since": <ms>, "lanes": [{ "name", "note", "marks": [{ "start", "end", "state", "job", "key",
//     "note", "url", "context", "row", "n" }], "next": [{ "at", "job", "key" }] }],
//     "waiting": [{ "label", "count", "since", "url", "items": [{ "label", "since", "url", "context" }] }] }
// Times are milliseconds since 1970. `since` is from when the history is complete: nothing is
// claimed about the time before it. A mark is one run of `job`, or `n` runs of something that
// runs too often to list one by one: ok (it did its work) | failed | waiting (it did, and the
// result waits on the owner) | running | skipped (it ended without a result: skipped, cancelled,
// stopped on a question; neither a failure nor proof that the job works). `key` tells a job
// from every other when the name shown may not (two tasks with one title); without it the name
// is the key. `url` opens the owner's own tool there; `context` is an id their SB_CONTEXT_CMD
// knows, for a chat about it. A command that cannot read one of its sources must fail rather
// than print less: a reading that is missing shows here as missing, never as a quiet week.
import { config } from './config.ts';
import { oneLine, ID } from './context.ts';
import { runTool, spaced, replyTimes } from './usage.ts';

export type Mark = { start: number; end: number; state: 'ok' | 'failed' | 'waiting' | 'running' | 'skipped'; job: string; key: string; note: string; url: string; context: string; row: number; n: number };
export type Lane = { name: string; note: string; marks: Mark[]; next: { at: number; job: string; key: string }[] };
export type Waiting = { label: string; count: number; since: number | null; url: string; items: { label: string; since: number | null; url: string; context: string }[] };
/** home: the owner's own page for the whole fleet; the Fleet button opens it when given. */
export type Tape = { since: number; lanes: Lane[]; waiting: Waiting[]; home: string };
/** `tape` is null until a reading has worked; `at` is when the one shown was taken; `failed`: the latest try did not work. */
export type Fleet = { tape: Tape | null; at: number; failed: boolean; you: [start: number, sessions: number][] };

const DAY = 86400_000;
const STATES = new Set(['ok', 'failed', 'waiting', 'running', 'skipped']);
const SKEW = 5 * 60_000; // how far ahead of this clock a run may claim to be

/**
 * What the command printed, checked field by field. Throws on anything that is not the agreed
 * document and on more than fits: a reading cut short would show less than happened. What it
 * throws never quotes the document.
 */
export function parseTape(out: string, now = Date.now()): Tape {
  const j = JSON.parse(out);
  const bad = (what: string): never => { throw new Error(what); };
  const list = (v: unknown, max: number, what: string): any[] =>
    (v === undefined ? [] : !Array.isArray(v) ? bad(`${what} is not a list`) : v.length > max ? bad(`too many ${what}`) : v);
  const time = (v: unknown, from: number, to: number, what: string) =>
    (typeof v === 'number' && Number.isFinite(v) && v >= from && v <= to ? Math.round(v) : bad(`${what} is not a time in range`));
  const name = (v: unknown, max: number, what: string) => oneLine(v, max) || bad(`no ${what}`);
  const int = (v: unknown, min: number, max: number) => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : null);
  // A link opens only the web; a chat only what the context command can be asked for. Anything else is left out, and the line shows as plain words.
  const url = (v: unknown) => (typeof v === 'string' && v.length <= 500 && /^https?:\/\/\S+$/.test(v) ? v : '');
  const context = (v: unknown) => (typeof v === 'string' && ID.test(v) ? v : '');
  const maybe = (v: unknown) => (v === undefined || v === null ? null : time(v, now - 3650 * DAY, now + DAY, 'since'));

  if (!Array.isArray(j?.lanes)) bad('no lanes');
  return {
    since: time(j.since, now - 400 * DAY, now, 'since'),
    home: url(j.home),
    lanes: list(j.lanes, 12, 'lanes').map((l: any): Lane => ({
      name: name(l?.name, 40, 'lane name'), note: oneLine(l?.note, 80),
      marks: list(l?.marks, 2000, 'marks').map((m: any): Mark => {
        // What ran is in the past: a run dated ahead of now could pass for a recovery that has not happened.
        const start = time(m?.start, now - 60 * DAY, now + SKEW, 'start');
        const job = name(m?.job, 60, 'job');
        return {
          start, end: m?.end === undefined || m.end === null ? start : time(m.end, start, now + SKEW, 'end'),
          state: STATES.has(m?.state) ? m.state : bad('unknown state'), job, key: oneLine(m?.key, 120) || job, note: oneLine(m?.note, 200),
          url: url(m?.url), context: context(m?.context), row: int(m?.row, 0, 2) ?? 0, n: int(m?.n, 1, 1e6) ?? 1,
        };
      }),
      next: list(l?.next, 50, 'next runs').map((x: any) => {
        const job = name(x?.job, 60, 'job');
        return { at: time(x?.at, now - DAY, now + 60 * DAY, 'next run'), job, key: oneLine(x?.key, 120) || job };
      }),
    })),
    waiting: list(j.waiting, 30, 'waiting groups').map((w: any): Waiting => ({
      label: name(w?.label, 40, 'label'), count: int(w?.count, 0, 1e6) ?? bad('no count'), since: maybe(w?.since), url: url(w?.url),
      items: list(w?.items, 50, 'waiting items').map((it: any) => ({ label: name(it?.label, 120, 'label'), since: maybe(it?.since), url: url(it?.url), context: context(it?.context) })),
    })),
  };
}

export const BIN = 30 * 60_000;

/** Per half hour since `since`, how many of the owner's sessions wrote a reply; quiet half hours are left out. */
export function atWork(times: Iterable<[session: string, at: number]>, own: (session: string) => boolean, since: number): [number, number][] {
  const bins = new Map<number, Set<string>>();
  for (const [session, at] of times) {
    if (at < since || !own(session)) continue;
    const b = Math.floor(at / BIN) * BIN;
    if (!bins.has(b)) bins.set(b, new Set());
    bins.get(b)!.add(session);
  }
  return [...bins].map(([b, s]): [number, number] => [b, s.size]).sort((a, b) => a[0] - b[0]);
}

// At most once a minute (every 20 s when the owner asks for a fresh reading): it reads their other systems.
const read = spaced('fleet command', async () => {
  const out = await runTool(config.fleetCmd, 30_000, 1 << 20);
  // Never the parser's own words for broken JSON: they quote the text.
  try { return parseTape(out); } catch (e: any) { throw new Error(`did not print the agreed document (${e instanceof SyntaxError ? 'not JSON' : e.message})`); }
}, 60_000, 20_000);

/** What the Fleet screen shows. Null = no command is set. `own`: is this session one of the owner's (not another program's run)? */
export async function reading(fresh: boolean, own: (session: string) => boolean): Promise<Fleet | null> {
  if (!config.fleetCmd.length) return null;
  const [r, times] = await Promise.all([read(fresh), replyTimes()]);
  return { tape: r.v, at: r.at, failed: r.failed, you: atWork(times, own, Date.now() - 7 * DAY) };
}
