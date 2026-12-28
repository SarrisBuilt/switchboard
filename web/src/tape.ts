// The Fleet screen's reading, made ready to show: what failed and what became of it, what runs
// next, where a moment sits on the strip. Pure, so test/ can pin it.
// ok: it did its work. waiting: it did, and the result waits on the owner. skipped: it ended without a result (skipped, cancelled, stopped on a question).
export type Mark = { start: number; end: number; state: 'ok' | 'failed' | 'waiting' | 'running' | 'skipped'; job: string; key: string; note: string; url: string; context: string; row: number; n: number };
export type Lane = { name: string; note: string; marks: Mark[]; next: { at: number; job: string; key: string }[] };
export type Waiting = { label: string; count: number; since: number | null; url: string; items: { label: string; since: number | null; url: string; context: string }[] };
export type Tape = { since: number; lanes: Lane[]; waiting: Waiting[]; home: string };
// `tape` is null until a reading has worked; `at` is when the one shown was taken; `failed`: the latest try did not work.
export type Fleet = { tape: Tape | null; at: number; failed: boolean; you: [start: number, sessions: number][] };

const H = 3600_000;
export const BIN = H / 2; // the width of one bar of the owner's own lane
export const RANGES: [hours: number, label: string][] = [[24, '24 hours'], [72, '3 days'], [168, '7 days']];

/** The stretch a range shows: back from now, and ahead for what is scheduled (a third of the range, 8 to 24 hours: from 3 days up, a whole day, so tonight's jobs are always on it). */
export const span = (hours: number, now: number) => ({ t0: now - hours * H, t1: now + Math.min(24, Math.max(8, hours / 3)) * H });

/** Where a moment sits between t0 and t1, in percent. */
export const at = (t: number, t0: number, t1: number) => ((t - t0) / (t1 - t0)) * 100;

/** The local midnights after t0 and before t1. */
export function midnights(t0: number, t1: number): number[] {
  const out: number[] = [];
  const d = new Date(t0);
  d.setHours(24, 0, 0, 0);
  for (; d.getTime() < t1; d.setDate(d.getDate() + 1)) out.push(d.getTime());
  return out;
}

export type Failure = {
  lane: string; job: string;
  times: number; // failed runs since `from`
  last: Mark; // the latest of them
  // What the record shows after it: a run that did its work, a run under way now, only runs
  // that ended without a result (skipped, cancelled), or nothing (it is the job's latest run).
  then: 'passed' | 'running' | 'since' | 'latest';
  next: number | null; // its next scheduled run, where the command gave one
};
/** Has this job not been seen to work again since it failed? */
export const open = (f: Failure) => f.then === 'latest' || f.then === 'since';

/**
 * Every job with a failed run since `from`: the ones not seen to work since first, then the
 * latest failure first. A job is its lane and its key, so two lanes may each have a "Sync" and
 * two tasks one title. "Passed" is said only on a run on record that did its work and ended
 * after the failure did, by now: never on the absence of a failure, on a run that was skipped
 * or cancelled, or on anything dated ahead of now.
 */
export function failures(lanes: Lane[], from: number, now: number): Failure[] {
  const out: Failure[] = [];
  for (const lane of lanes) {
    const jobs = new Map<string, Mark[]>();
    for (const m of lane.marks) { if (!jobs.has(m.key)) jobs.set(m.key, []); jobs.get(m.key)!.push(m); }
    for (const [key, runs] of jobs) {
      const failed = runs.filter((m) => m.state === 'failed' && m.end >= from);
      if (!failed.length) continue;
      const last = failed.reduce((a, b) => (b.end > a.end ? b : a));
      const later = runs.filter((m) => m.state !== 'failed' && m.start <= now && (m.state === 'running' || (m.end > last.end && m.end <= now)));
      out.push({
        lane: lane.name, job: last.job, last, times: failed.reduce((n, m) => n + m.n, 0),
        then: later.some((m) => m.state === 'running') ? 'running' : later.some((m) => m.state !== 'skipped') ? 'passed' : later.length ? 'since' : 'latest',
        next: lane.next.filter((x) => x.key === key && x.at > now).reduce<number | null>((t, x) => (t === null || x.at < t ? x.at : t), null),
      });
    }
  }
  return out.sort((a, b) => Number(open(b)) - Number(open(a)) || b.last.end - a.last.end);
}

/** The runs scheduled after now, the soonest first. */
export const comingUp = (lanes: Lane[], now: number) =>
  lanes.flatMap((l) => l.next.filter((x) => x.at > now).map((x) => ({ ...x, lane: l.name }))).sort((a, b) => a.at - b.at);

/** How many things wait on the owner, over every group. */
export const waitingTotal = (waiting: Waiting[]) => waiting.reduce((n, w) => n + w.count, 0);

/** The mark at `t`, or the closest one within `reach` ms of it; a failed or waiting one wins over a plain one as close. */
export function nearest(marks: Mark[], t: number, reach: number): Mark | null {
  const off = (m: Mark) => (t < m.start ? m.start - t : t > m.end ? t - m.end : 0);
  const loud = (m: Mark) => Number(m.state === 'failed' || m.state === 'waiting');
  return marks.filter((m) => off(m) <= reach).sort((a, b) => off(a) - off(b) || loud(b) - loud(a))[0] ?? null;
}

/** "45 s", "12 min", "1 h 5 min"; nothing for a moment. */
export function took(ms: number) {
  if (ms < 1000) return '';
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}
